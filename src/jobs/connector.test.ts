import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ClaudeConnector } from '../connectors/claude/claude.js';
import { CodexConnector } from '../connectors/codex/codex.js';
import { AgyConnector } from '../connectors/agy/agy.js';
import { createUsagePoolLookup } from '../connectors/index.js';
import { buildHealthStatus } from '../server/health.js';
import { registerMcpTasks, taskCapabilities } from '../server/mcp-tasks.js';
import { createUsageTool } from '../server/usage.js';
import { JobManager } from './manager.js';
import { fakeConnector, fixture, meta } from './test-helpers.js';
import { registerJobTools, type JobTool } from './tools.js';
import { progressMessage } from './watch.js';
import type { Connector } from './connector.js';

test('a registered connector supplies launch and task labels, health, quota and activity', async t => {
  const f = fixture();
  const connector: Connector = {
    ...fakeConnector(f.script, 'fake'),
    label: 'Example Worker',
    loginHint: 'Run example sign-in.',
    usagePools: {
      'shared-budget': {
        cache: 'example-budget',
        window: (parsed, key) => parsed['shared-budget']?.[key],
      },
    },
    activity(event) {
      const data = event as { type?: unknown; details?: { activity?: unknown } } | null;
      if (data?.type === 'example' && typeof data.details?.activity === 'string')
        return data.details.activity;
    },
    async detect() {
      return { available: false, state: 'needs_login' as const };
    },
    parse(line: string, stream: string) {
      if (stream !== 'stdout') return null;
      const event = JSON.parse(line);
      return event.type === 'example' ? { final: event.details.activity } : null;
    },
  };
  const entry = {
    id: connector.id,
    prefix: 'example',
    connector,
    unsupported: {},
    usage: async () => ({}),
  };
  const pools = createUsagePoolLookup([entry]);
  const manager = new JobManager(connector, f.config, undefined, { usagePools: pools });
  const tools: JobTool[] = [];
  const server = new Server(
    { name: 'connector-test', version: '1' },
    { capabilities: { tools: {}, tasks: taskCapabilities } }
  );
  const home = process.env.AGENTS_JOBS_HOME;
  process.env.AGENTS_JOBS_HOME = f.home;
  try {
    registerJobTools(tools, entry.prefix, manager);
    const health = await buildHealthStatus([entry], f.config);
    t.mock.method(connector, 'detect', async () => ({ available: true }));
    writeFileSync(
      f.script,
      'console.log(JSON.stringify({ type: "example", details: { activity: "connector value" } }));'
    );
    const pool = { models: ['example-model'], windows: ['5h'] };
    writeFileSync(
      join(f.home, 'models.json'),
      JSON.stringify({ pools: { 'fake-fallback': pool, 'shared-budget': pool } })
    );
    mkdirSync(join(f.home, 'cache'), { recursive: true });
    writeFileSync(
      join(f.home, 'cache', 'example-budget-usage.json'),
      JSON.stringify({
        takenAt: Date.now(),
        parsed: {
          'shared-budget': {
            fiveHour: { usedPercent: 34, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
          },
        },
      })
    );

    const launch = tools.find(tool => tool.name === 'example_agent')!;
    assert.equal(launch.title, 'Example Worker agent');
    assert.match(launch.description, /Example Worker/);
    assert.equal((health.connectors.fake as { nextStep: string }).nextStep, connector.loginHint);
    const tasks = registerMcpTasks(
      server,
      [entry.prefix],
      { [entry.prefix]: manager },
      { capabilities: {} },
      (name, args) => tools.find(tool => tool.name === name)!.execute(args),
      tools
    );
    t.after(() => tasks.close());
    const ack = await tasks.call(
      launch.name,
      { prompt: 'example', cwd: f.home, model: 'example-model' },
      {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '2' },
      }
    );
    const taskMeta = ack._meta!['com.anthropic/agent-task'];
    assert.equal(taskMeta.kind, 'example-agent');
    assert.match(taskMeta.modelImmediateResponse!, /^Example Worker agent/);
    assert.equal(ack.advisory?.windows[0].observed.usedPercent, 34);
    const usage = JSON.parse((await createUsageTool(entry, pools, f.config).execute({})) as string);
    assert.deepEqual(
      usage.scheduling.windows.map((window: any) => [window.pool, window.observed.usedPercent]),
      [
        ['fake-fallback', undefined],
        ['shared-budget', 34],
      ]
    );
    const jobId = ack.task.taskId;
    await manager.watch(jobId, 20);
    const status = tools.find(tool => tool.name === 'agent_status')!;
    assert.equal(JSON.parse(await status.execute({ jobId })).lastActivity, 'connector value');
    const progress: string[] = [];
    await tools
      .find(tool => tool.name === 'agent_follow')!
      .execute({ jobId }, message => progress.push(message));
    assert.match(progress.at(-1)!, /\| connector value$/);
  } finally {
    await server.close();
    await manager.dispose();
    f.cleanup();
    if (home === undefined) delete process.env.AGENTS_JOBS_HOME;
    else process.env.AGENTS_JOBS_HOME = home;
  }
});

test('status and progress summarize captured Claude stream-json events', async () => {
  const f = fixture();
  const manager = new JobManager(new ClaudeConnector(), f.config);
  const job = meta(f.home, { connector: 'claude', state: 'completed' });
  try {
    manager.store.create(job, 'example');
    const stdout = manager.store.path(job.id, 'stdout');
    // Trimmed from the smoke captures ending in "ok" and "blue".
    const init = '{"type":"system","subtype":"init"}';
    const rate = '{"type":"rate_limit_event"}';
    const toolResult = '{"type":"user","message":{"content":[{"type":"tool_result"}]}}';
    const cases = [
      [init, ''],
      ['{"type":"system","subtype":"thinking_tokens"}', 'thinking'],
      ['{"type":"assistant","message":{"content":[{"type":"thinking"}]}}', 'thinking'],
      [
        '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"ToolSearch"}]}}',
        'tool: ToolSearch',
      ],
      ['{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}', 'ok'],
      ['{"type":"result","subtype":"success","result":"blue"}', 'blue'],
    ];
    for (const [line, expected] of cases) {
      writeFileSync(stdout, [line, rate, init, toolResult].join('\n') + '\n');
      assert.equal(
        ((await manager.status(job.id)) as { lastActivity: string }).lastActivity,
        expected
      );
      assert.ok(progressMessage(manager, job).endsWith(`| ${expected || 'completed'}`));
    }
    // Empty text and an empty result are skipped, so the earlier reply or a later tool block shows.
    const reply = '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}';
    const lines = (...items: string[]) => items.map(item => item + '\n').join('');
    writeFileSync(stdout, lines(reply, '{"type":"result","subtype":"success","result":""}'));
    assert.equal(((await manager.status(job.id)) as { lastActivity: string }).lastActivity, 'ok');
    writeFileSync(
      stdout,
      lines(
        '{"type":"assistant","message":{"content":[{"type":"text","text":""},{"type":"tool_use","name":"Read"}]}}'
      )
    );
    assert.equal(
      ((await manager.status(job.id)) as { lastActivity: string }).lastActivity,
      'tool: Read'
    );
    // A preceding reply stays visible behind one large tool result.
    writeFileSync(
      stdout,
      lines(
        reply,
        JSON.stringify({
          type: 'user',
          message: { content: [{ type: 'tool_result', content: 'x'.repeat(70 * 1024) }] },
        })
      )
    );
    assert.equal(((await manager.status(job.id)) as { lastActivity: string }).lastActivity, 'ok');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('status and progress use only string fields in generic event summaries', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  const job = meta(f.home, { state: 'completed' });
  try {
    manager.store.create(job, 'example');
    const stdout = manager.store.path(job.id, 'stdout');
    const cases = [
      ['{"item":{"type":"reasoning","text":"hidden"}}', 'reasoning'],
      ['{"item":{"text":[],"summary":"item summary"},"summary":"outer"}', 'item summary'],
      ['{"summary":"summary","message":"message"}', 'summary'],
      ['{"message":"message","type":"event"}', 'message'],
      ['{"message":{},"type":"event"}', 'event'],
      ['{"message":{}}', ''],
      ['null', ''],
      ['plain output', 'plain output'],
      ['truncated reasoning"}}', ''],
    ];
    for (const [line, expected] of cases) {
      writeFileSync(stdout, line + '\n');
      assert.equal(
        ((await manager.status(job.id)) as { lastActivity: string }).lastActivity,
        expected
      );
      assert.ok(progressMessage(manager, job).endsWith(`| ${expected || 'completed'}`));
    }
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('experimental capabilities on another connector leave the agy hook unused', async () => {
  const f = fixture();
  const base = fakeConnector(f.script, 'experimental');
  const manager = new JobManager(
    {
      ...base,
      capabilities: { ...base.capabilities, approvals: 'experimental' },
      parse(line, stream) {
        const event = base.parse(line, stream);
        return event?.sessionId
          ? { toolStep: { conversationId: 'test', stepIdx: 1, state: 'DONE' } }
          : event;
      },
    },
    f.config
  );
  try {
    const job = await manager.start({
      prompt: '{"waitMs":1000}',
      cwd: f.home,
      approvals: 'on-request',
    });
    assert.equal((await manager.watch(job.jobId, 20)).state, 'completed');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('legacy records use the stored connector for Codex and agy activity on status and watch', async () => {
  const f = fixture();
  const codex = new CodexConnector();
  const agy = new AgyConnector();
  const manager = new JobManager(codex, f.config, undefined, {
    connectorFor: id => (id === agy.id ? agy : undefined),
  });
  try {
    for (const connector of [codex, agy]) {
      const job = meta(f.home, { id: connector.id, connector: connector.id, state: 'completed' });
      manager.store.create(job, 'legacy');
      manager.store.write({ ...job, seq: undefined });
    }
    const cases = [
      [
        codex,
        '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"pong"}}',
        'pong',
      ],
      [
        codex,
        '{"method":"item/completed","params":{"item":{"type":"agentMessage","text":"app answer"}}}',
        'app answer',
      ],
      [
        codex,
        '{"method":"item/completed","params":{"item":{"type":"reasoning","summary":["private reasoning"],"content":[]}}}',
        'reasoning',
      ],
      [
        agy,
        '{"event":"step_update","step_update":{"step_type":"tool","tool_name":"read_file","state":"ACTIVE"}}',
        'tool: read_file',
      ],
      [
        agy,
        '{"event":"result","result":{"status":"SUCCESS","response":"The bug in add has been fixed"}}',
        'The bug in add has been fixed',
      ],
    ] as const;
    for (const [connector, line, expected] of cases) {
      const job = manager.store.get(connector.id);
      writeFileSync(manager.store.path(job.id, 'stdout'), line + '\n{"type":"clipped at eof');
      assert.equal(
        ((await manager.status(job.id)) as { lastActivity: string }).lastActivity,
        expected
      );
      assert.ok(progressMessage(manager, job).endsWith(`| ${expected}`));
    }
    const job = manager.store.get(codex.id);
    writeFileSync(
      manager.store.path(job.id, 'stdout'),
      '{"type":"item.completed","item":{"text":"' +
        'x'.repeat(300000) +
        '"}}\n{"method":"turn/completed","params":{}}\n'
    );
    assert.equal(((await manager.status(job.id)) as { lastActivity: string }).lastActivity, '');
    manager.store.write({ ...job, progressNote: 'bridge note' });
    assert.equal(
      ((await manager.status(job.id)) as { lastActivity: string }).lastActivity,
      'bridge note'
    );
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});
