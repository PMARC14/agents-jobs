import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, meta, until } from '../jobs/test-helpers.js';
import { JobStore } from '../jobs/store.js';
import type { JobManager } from '../jobs/manager.js';
import { registerJobTools } from '../jobs/tools.js';
import { registerMcpTasks, taskCapabilities, MODERN_PROTOCOL } from './mcp-tasks.js';
import type { UnifiedTool } from './registry.js';
import { runSelftest } from './debug-tools.js';
import { TrafficLog } from './traffic-log.js';

const suffixes = [
  'agent',
  'agent_status',
  'agent_result',
  'agent_follow',
  'agent_message',
  'agent_resume',
  'agent_answer',
  'agent_stop',
  'agent_list',
  'agent_read',
  'agent_retry',
  'agent_collect',
  'usage',
];

test('node dist/index.js lists identical tool sets with disabled or missing CLIs', async () => {
  for (const disabled of [false, true]) {
    const f = fixture();
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({
        wakeHold: false,
        connectors: {
          codex: { enabled: !disabled },
          agy: { enabled: disabled },
        },
      })
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../index.js', import.meta.url))],
      env: {
        ...(process.env as Record<string, string>),
        AGENTS_JOBS_HOME: f.home,
        CODEX_CLI_PATH: join(f.home, 'missing-codex'),
        PATH: f.home,
      },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'merged-test', version: '1' });
    try {
      await client.connect(transport);
      assert.equal(client.getServerVersion()?.name, 'agents');
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map(tool => tool.name).sort(),
        [
          ...['codex', 'agy'].flatMap(prefix => ['agent', 'usage'].map(suffix => `${prefix}_${suffix}`)),
          ...suffixes.filter(suffix => suffix !== 'agent' && suffix !== 'usage'),
          'health',
          'selftest',
          'debug_log',
        ].sort()
      );
      for (const suffix of ['agent', 'usage']) {
        assert.deepEqual(
          tools.find(tool => tool.name === `codex_${suffix}`)!.inputSchema,
          tools.find(tool => tool.name === `agy_${suffix}`)!.inputSchema
        );
      }
      for (const prefix of ['codex', 'agy']) {
        const result = await client.callTool({
          name: `${prefix}_agent`,
          arguments: { cwd: f.home, prompt: 'fake' },
        });
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result.content), /disabled|not found|unavailable|CODEX_PATH/i);
      }
      for (const [option, value] of [
        ['transport', 'app-server'],
        ['effort', 'ultra'],
      ]) {
        const unsupported = await client.callTool({
          name: 'agy_agent',
          arguments: { cwd: f.home, prompt: 'fake', [option]: value },
        });
        assert.match(
          JSON.stringify(unsupported.content),
          new RegExp(`agy does not support ${option}: ${value}`)
        );
      }
    } finally {
      await client.close();
      await transport.close();
      f.cleanup();
    }
  }
});

for (const read of [false, true])
  test(`two servers reconcile persisted terminal events through ${read ? 'get' : 'poll'} and settle result waits`, async () => {
    const f = fixture();
    const ownerStore = new JobStore(f.home),
      observerStore = new JobStore(f.home);
    const job = meta(f.home, { id: 'shared-task-job', state: 'running', connector: 'agy' });
    ownerStore.create(job, 'fake');
    const make = async (store: JobStore) => {
      const manager = {
        connector: { id: 'agy' },
        store,
        async initialize() {},
        onTransition: store.onWrite.bind(store),
        async result(id: string) {
          return { jobId: id, state: store.get(id).state };
        },
      } as unknown as JobManager;
      const registry: UnifiedTool[] = [];
      registerJobTools(registry, 'agy', manager);
      const server = new Server(
        { name: 'test', version: '1' },
        { capabilities: { tools: {}, tasks: taskCapabilities } }
      );
      const tasks = registerMcpTasks(
        server,
        ['agy'],
        { agy: manager },
        { capabilities: {}, pollMs: read ? 60000 : 10 },
        async (name, args) => registry.find(tool => tool.name === name)!.execute(args),
        registry
      );
      server.setRequestHandler(CallToolRequestSchema, request =>
        tasks.call(request.params.name, request.params.arguments)
      );
      const client = new Client({ name: 'test', version: '1' });
      const notices: any[] = [];
      client.setNotificationHandler(
        (await import('./client-schemas.js')).clientTaskNotification,
        notice => {
          notices.push(notice);
        }
      );
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(b), client.connect(a)]);
      return { client, tasks, server, notices };
    };
    const owner = await make(ownerStore),
      observer = await make(observerStore);
    const params = {
      taskId: job.id,
      _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL },
    };
    const getSchema = (await import('./client-schemas.js')).clientTaskGet;
    const resultSchema = (await import('@modelcontextprotocol/sdk/types.js')).CallToolResultSchema;
    try {
      await owner.tasks.call('agent_follow', { jobId: job.id }, params._meta);
      assert.equal(
        (await observer.client.request({ method: 'tasks/get', params }, getSchema)).status,
        'working'
      );
      const pending = observer.client.request({ method: 'tasks/result', params }, resultSchema);
      // Only the owner sees the transient question; the observer's job heartbeat never sees it.
      ownerStore.write({
        ...job,
        awaitingInput: { qid: 'transient', question: 'Choose?', askedAt: Date.now() },
      });
      await until(() => owner.notices.some(notice => notice.params.status === 'completed'));
      ownerStore.write(job);
      if (read)
        assert.equal(
          (await observer.client.request({ method: 'tasks/get', params }, getSchema)).status,
          'completed'
        );
      const result = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error('persisted task wait did not settle')),
            2000
          );
          timer.unref();
        }),
      ]);
      assert.equal(JSON.parse((result.content[0] as any).text).event, 'question');
      await until(() => observer.notices.some(notice => notice.params.status === 'completed'));
      const terminal = await observer.client.request({ method: 'tasks/get', params }, getSchema);
      assert.equal(terminal.status, 'completed');
      if (terminal.status === 'completed') assert.deepEqual(terminal.result, result);
    } finally {
      owner.tasks.close();
      observer.tasks.close();
      await Promise.all([
        owner.client.close(),
        observer.client.close(),
        owner.server.close(),
        observer.server.close(),
      ]);
      f.cleanup();
    }
  });

test('selftest runs both connector prefixes without a CLI', async () => {
  const f = fixture();
  try {
    for (const prefix of ['codex', 'agy']) {
      const result = await runSelftest(new TrafficLog(prefix, f.home), prefix);
      assert.equal(result.pass, true, JSON.stringify(result.steps));
    }
  } finally {
    f.cleanup();
  }
});
