import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import spawn from 'cross-spawn';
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
  'agent_answer',
  'agent_stop',
  'agent_list',
  'agent_read',
  'agent_retry',
  'agent_collect',
  'agent_pr_feedback',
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
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      AGENTS_JOBS_HOME: f.home,
      CODEX_CLI_PATH: join(f.home, 'missing-codex'),
      PATH: f.home,
    };
    delete env.AGENT_JOB_ID;
    delete env.AGENTS_JOBS_ALLOW_NESTED;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../index.js', import.meta.url))],
      env,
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
          ...['codex', 'agy', 'claude'].flatMap(prefix =>
            ['agent', 'usage'].map(suffix => `${prefix}_${suffix}`)
          ),
          ...suffixes.filter(suffix => suffix !== 'agent' && suffix !== 'usage'),
          'health',
          'selftest',
          'debug_log',
        ].sort()
      );
      // Codex and Claude usage take no options; agy usage takes only tallies. Launch tools are built per connector.
      const usageProps = (prefix: string) =>
        Object.keys(
          (tools.find(tool => tool.name === `${prefix}_usage`)!.inputSchema as any).properties ?? {}
        );
      assert.deepEqual(usageProps('codex'), []);
      assert.deepEqual(usageProps('claude'), []);
      assert.deepEqual(usageProps('agy'), ['tallies']);
      const launchProps = (prefix: string) =>
        (tools.find(tool => tool.name === `${prefix}_agent`)!.inputSchema as any).properties;
      assert.deepEqual(launchProps('codex').transport.enum, ['exec', 'app-server']);
      assert.deepEqual(launchProps('codex').effort.enum.slice(-1), ['ultra']);
      assert.equal(launchProps('agy').transport, undefined);
      assert.ok(!launchProps('agy').effort.enum.includes('ultra'));
      assert.deepEqual(launchProps('claude').approvals.enum, ['never', 'on-request']);
      assert.ok(!launchProps('claude').effort.enum.includes('ultra'));
      for (const prefix of ['codex', 'agy', 'claude'])
        assert.ok(launchProps(prefix).wait, `${prefix}_agent keeps wait`);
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
        // The per-connector schema already excludes the value; the server-side check stays as a second line.
        assert.equal(unsupported.isError, true);
        assert.match(
          JSON.stringify(unsupported.content),
          new RegExp(`${option}|does not support ${option}: ${value}`)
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
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL,
        'io.modelcontextprotocol/clientCapabilities': {
          extensions: { 'io.modelcontextprotocol/tasks': {} },
        },
      },
    };
    const getSchema = (await import('./client-schemas.js')).clientTaskGet;
    const resultSchema = (await import('@modelcontextprotocol/sdk/types.js')).CallToolResultSchema;
    try {
      await owner.tasks.call('agent_follow', { jobId: job.id }, params._meta);
      assert.equal(
        (await observer.client.request({ method: 'tasks/get', params }, getSchema)).status,
        'working'
      );
      // The blocking read is legacy-only (SEP-2663 removed it).
      const pending = observer.client.request(
        { method: 'tasks/result', params: { taskId: job.id } },
        resultSchema
      );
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

for (const marker of ['AGENT_JOB_ID', 'AGENTS_JOBS_PROBE'] as const)
  test(`dist/index.js advertises zero tools, creates no store files, and exits quietly on EOF when ${marker} is set`, async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'agents-stub-home-'));
    const env: NodeJS.ProcessEnv = { ...process.env, AGENTS_JOBS_HOME: tempHome };
    delete env.AGENTS_JOBS_ALLOW_NESTED;
    delete env.AGENT_JOB_ID;
    delete env.AGENTS_JOBS_PROBE;
    if (marker === 'AGENT_JOB_ID') env.AGENT_JOB_ID = 'worker-job-1';
    else env.AGENTS_JOBS_PROBE = '1';
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('../index.js', import.meta.url))],
      {
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    const hardTimeout = setTimeout(() => {
      if (child.exitCode === null) child.kill();
    }, 10000);
    hardTimeout.unref();
    let out = '';
    let err = '';
    child.stdout!.on('data', chunk => (out += chunk));
    child.stderr!.on('data', chunk => (err += chunk));
    const lines = () => out.split(/\r?\n/).filter(Boolean);
    try {
      child.stdin!.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'test', version: '1' },
          },
        }) + '\n'
      );
      await until(() => lines().length >= 1, 'initialize reply', 5000);
      assert.equal(JSON.parse(lines()[0]).result.serverInfo.name, 'agents');

      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
      await until(() => lines().length >= 2, 'empty tools reply', 5000);
      assert.deepEqual(JSON.parse(lines()[1]).result.tools, []);

      child.stdin!.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'agy_agent', arguments: { cwd: tempHome, prompt: 'nested' } },
        }) + '\n'
      );
      await until(() => lines().length >= 3, 'call rejection reply', 5000);
      assert.ok(JSON.parse(lines()[2]).error);
      assert.match(JSON.parse(lines()[2]).error.message, /disabled inside a worker job/i);

      child.stdin!.end();
      await until(() => child.exitCode !== null, 'stub server exit', 5000);
      assert.equal(child.exitCode, 0);
      assert.match(
        err,
        /^agents: AGENT_JOB_ID or AGENTS_JOBS_PROBE is set, so this server exposes no tools/
      );
      assert.equal(err.trim().split(/\r?\n/).length, 1);
      assert.deepEqual(readdirSync(tempHome), []);
    } finally {
      clearTimeout(hardTimeout);
      if (child.exitCode === null) child.kill();
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

test('dist/index.js exposes orchestrator tools when AGENT_JOB_ID is set with AGENTS_JOBS_ALLOW_NESTED=1', async () => {
  const f = fixture();
  writeFileSync(
    join(f.home, 'config.json'),
    JSON.stringify({
      wakeHold: false,
      connectors: { codex: { enabled: false }, agy: { enabled: false } },
    })
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../index.js', import.meta.url))],
    env: {
      ...(process.env as Record<string, string>),
      AGENT_JOB_ID: 'nested-job-1',
      AGENTS_JOBS_ALLOW_NESTED: '1',
      AGENTS_JOBS_HOME: f.home,
      CODEX_CLI_PATH: join(f.home, 'missing-codex'),
      PATH: f.home,
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'nested-test', version: '1' });
  try {
    await Promise.race([
      (async () => {
        await client.connect(transport);
        const { tools } = await client.listTools();
        const names = tools.map(tool => tool.name);
        assert.ok(names.includes('agy_agent'));
        assert.ok(names.includes('codex_agent'));
        assert.ok(names.includes('health'));
      })(),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('nested server timed out')), 10000);
        timer.unref();
      }),
    ]);
  } finally {
    await client.close();
    await transport.close();
    f.cleanup();
  }
});
