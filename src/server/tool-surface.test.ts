import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, CreateTaskResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { fixture, fakeConnector, meta, until } from '../jobs/test-helpers.js';
import { JobManager } from '../jobs/manager.js';
import { JobStore } from '../jobs/store.js';
import { watchJob } from '../jobs/watch.js';
import { registerJobTools, type JobTool } from '../jobs/tools.js';
import { CodexConnector } from '../connectors/codex/codex.js';
import { AgyConnector } from '../connectors/agy/agy.js';
import { connectors, jobManagers, managerForJob, validateOptions } from '../connectors/index.js';
import { MODERN_PROTOCOL, registerMcpTasks, taskCapabilities } from './mcp-tasks.js';
import { buildHealthStatus } from './health.js';

function observer(store: JobStore) {
  return {
    connector: { id: 'codex' },
    store,
    async initialize() {},
    onTransition: store.onWrite.bind(store),
    markCollected() {},
    async result(id: string) {
      const job = store.get(id);
      return { jobId: id, state: job.state, seq: job.seq };
    },
  } as unknown as JobManager;
}

test('two follows deliver each question, approval and stop once with persisted increasing seq', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const manager = observer(store);
  const job = meta(f.home, { state: 'running' });
  store.create(job, 'p');
  let samples = 0;
  const options = {
    untilNextEvent: {},
    heartbeatMs: 10,
    onProgress() {
      samples++;
    },
  };
  try {
    const first = watchJob(manager, job.id, 5, options);
    const second = watchJob(manager, job.id, 5, options);
    await until(() => samples >= 2);
    store.write({
      ...store.get(job.id),
      awaitingInput: { qid: 'q', question: 'Choose?', askedAt: 1 },
    });
    const question = await first;
    assert.equal(question.event, 'question');
    assert.equal(question.seq, 1);
    store.write({ ...store.get(job.id), awaitingInput: undefined });
    assert.equal(store.get(job.id).seq, 1, 'answer/clear is not a new event');
    store.write({
      ...store.get(job.id),
      pendingApproval: { id: 'a', kind: 'command', summary: 'Approve?', requestedAt: 2 },
    });
    const approval = await second;
    assert.equal(approval.event, 'approval');
    assert.equal(approval.seq, 2);
    const finish = watchJob(manager, job.id, 5, {
      ...options,
      untilNextEvent: { approvalId: 'a' },
    });
    store.write({ ...store.get(job.id), pendingApproval: undefined, state: 'completed' });
    const stopped = await finish;
    assert.equal(stopped.event, 'stopped');
    assert.equal(stopped.seq, 3);
    const otherManager = observer(new JobStore(f.home));
    assert.equal((await otherManager.result(job.id)).seq, 3);
    assert.equal(JSON.parse(readFileSync(join(store.dir(job.id), 'meta.json'), 'utf8')).seq, 3);
    const late = await watchJob(otherManager, job.id, 0, options);
    assert.equal(late.alreadyFinal, true);
    assert.equal(late.alreadyDelivered, true);
    assert.equal(late.event, undefined, 'another manager in this process cannot repeat a seq');
  } finally {
    f.cleanup();
  }
});

test('a late follow reports an unobserved final event once, while reads always show seq', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const manager = observer(store);
  const job = meta(f.home, { state: 'completed' });
  store.create(job, 'p');
  try {
    const first = await watchJob(manager, job.id, 0, { untilNextEvent: {} });
    assert.equal(first.event, 'stopped');
    assert.equal(first.seq, 1);
    assert.equal(first.alreadyFinal, true);
    const second = await watchJob(manager, job.id, 0, { untilNextEvent: {} });
    assert.equal(second.event, undefined);
    assert.equal(second.alreadyDelivered, true);
    assert.equal((await manager.result(job.id)).seq, 1);
  } finally {
    f.cleanup();
  }
});

test('launch task plus follow never duplicates a question or final event', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const manager = observer(store);
  const job = meta(f.home, { state: 'running' });
  store.create(job, 'p');
  const handlers = new Map<string, any>();
  const server = {
    setRequestHandler(schema: any, handler: any) {
      handlers.set(schema.shape.method.value, handler);
    },
    async notification() {},
  };
  const registry = [
    { name: 'codex_agent', zodSchema: (await import('zod')).z.object({}) },
    {
      name: 'agent_follow',
      zodSchema: (await import('zod')).z.object({ jobId: (await import('zod')).z.string() }),
    },
  ] as any;
  const tasks = registerMcpTasks(
    server as any,
    'codex',
    manager,
    { capabilities: {} },
    async () =>
      JSON.stringify({
        jobId: job.id,
        warning: 'Experimental approval warning',
        capabilities: { steering: 'none', approvals: 'none', resume: true },
        advisory: { large: 'x'.repeat(10000) },
      }),
    registry
  );
  try {
    const launch = await tasks.call('codex_agent', {});
    const follow = await tasks.call('agent_follow', { jobId: job.id });
    assert.ok(launch.advisory);
    assert.equal(launch.capabilities.steering, 'none');
    assert.equal(launch.warning, 'Experimental approval warning');
    store.write({
      ...store.get(job.id),
      awaitingInput: { qid: 'q', question: 'Choose?', askedAt: 1 },
    });
    const get = (taskId: string) =>
      handlers.get('tasks/get')({
        params: {
          taskId,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL,
            'io.modelcontextprotocol/clientCapabilities': {
              extensions: { 'io.modelcontextprotocol/tasks': {} },
            },
          },
        },
      });
    const question = await get(launch.task.taskId);
    assert.equal(question.status, 'completed');
    const snapshot = JSON.parse(
      question.status === 'completed' ? question.result.content[0].text : '{}'
    );
    assert.equal(snapshot.seq, 1);
    assert.equal(snapshot.event, 'question');
    assert.equal(snapshot.advisory, undefined);
    assert.equal(snapshot.warning, 'Experimental approval warning');
    assert.ok(JSON.stringify(snapshot).length < 2000);
    assert.equal(
      (await get(follow.task.taskId)).status,
      'working',
      'duplicate task read must not block awaiting the next event'
    );
    store.write({ ...store.get(job.id), awaitingInput: undefined, state: 'completed' });
    const final = await get(follow.task.taskId);
    const result = JSON.parse(final.result.content[0].text);
    assert.equal(result.event, 'stopped');
    assert.equal(result.seq, 2);
    assert.equal(result.advisory, undefined);
    assert.equal(JSON.parse((await get(launch.task.taskId)).result.content[0].text).seq, 1);
  } finally {
    tasks.close();
    f.cleanup();
  }
});

test('SDK accepts a task-augmented running steer as a completed task with its acknowledgement', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const job = meta(f.home, { state: 'running' });
  store.create(job, 'p');
  let steers = 0;
  const manager = {
    ...observer(store),
    async message(jobId: string) {
      steers++;
      return { delivered: 'mid-turn', jobId };
    },
  } as unknown as JobManager;
  const registry: JobTool[] = [];
  registerJobTools(registry, 'codex', manager);
  const server = new Server(
    { name: 'steer-test', version: '1' },
    { capabilities: { tools: {}, tasks: taskCapabilities } }
  );
  const tasks = registerMcpTasks(
    server,
    'codex',
    manager,
    { capabilities: {} },
    async (name, args) => registry.find(tool => tool.name === name)!.execute(args),
    registry
  );
  server.setRequestHandler(CallToolRequestSchema, request =>
    tasks.call(request.params.name, request.params.arguments)
  );
  const client = new Client({ name: 'steer-client', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(a), server.connect(b)]);
    const created = await client.request(
      {
        method: 'tools/call',
        params: { name: 'agent_message', arguments: { jobId: job.id, message: 'Steer' }, task: {} },
      },
      CreateTaskResultSchema
    );
    assert.equal(created.task.status, 'completed');
    const result = await client.request(
      { method: 'tasks/result', params: { taskId: created.task.taskId } },
      (await import('@modelcontextprotocol/sdk/types.js')).CallToolResultSchema
    );
    assert.deepEqual(JSON.parse((result.content[0] as any).text), {
      jobId: job.id,
      delivered: 'mid-turn',
    });
    const ordinary = JSON.parse(
      await registry
        .find(tool => tool.name === 'agent_message')!
        .execute({ jobId: job.id, message: 'Again' })
    );
    assert.deepEqual(ordinary, { jobId: job.id, delivered: 'mid-turn' });
    assert.equal(steers, 2);
  } finally {
    tasks.close();
    await client.close();
    await server.close();
    f.cleanup();
  }
});

test('capabilities follow transport in launch, status, result and unavailable health', async t => {
  const f = fixture();
  const codex = new CodexConnector();
  const agy = new AgyConnector();
  for (const connector of [codex, agy]) {
    t.mock.method(connector, 'detect', async () => ({ available: true }));
    t.mock.method(connector, 'refreshUsage', async () => {});
  }
  t.mock.method(agy, 'validateLaunch', () => {});
  const cases = [
    [codex, 'app-server', { steering: 'mid-turn', approvals: 'native', resume: true }],
    [codex, 'exec', { steering: 'none', approvals: 'none', resume: true }],
    [agy, 'exec', { steering: 'next-turn', approvals: 'experimental', resume: true }],
  ] as const;
  try {
    for (const [connector, transport, capabilities] of cases) {
      const manager = new JobManager(connector, f.config);
      t.mock.method(manager['scheduler'], 'tick', async () => {});
      try {
        const launched = await manager.start({
          prompt: 'p',
          cwd: f.home,
          transport,
          mode: 'write',
          approvals: 'on-request',
        });
        assert.deepEqual(launched.capabilities, capabilities);
        assert.deepEqual(
          ((await manager.status(launched.jobId)) as any).capabilities,
          capabilities
        );
        assert.deepEqual((await manager.result(launched.jobId)).capabilities, capabilities);
        if (connector.id === 'agy')
          assert.match(launched.warning!, /Experimental.*after one tool call.*Codex/);
        t.mock.method(connector, 'detect', async () => {
          throw new Error('unavailable');
        });
        const config = {
          ...f.config,
          connectors: { [connector.id]: { defaultTransport: transport } },
        };
        const health = await buildHealthStatus([{ id: connector.id, connector } as any], config);
        assert.deepEqual(health.connectors[connector.id].capabilities, capabilities);
        t.mock.method(connector, 'detect', async () => ({ available: true }));
      } finally {
        await manager.dispose();
      }
    }
  } finally {
    f.cleanup();
  }
});

test('management results stay bounded with a long event log; details and patch text are opt-in', async t => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  const registry: JobTool[] = [];
  registerJobTools(registry, 'codex', manager);
  t.mock.method(manager['scheduler'], 'tick', async () => {});
  try {
    await manager.initialize();
    const job = meta(f.home, {
      sessionId: 'native-session',
      id: 'long-log',
      state: 'completed',
      owner: (manager as any).owner,
      managerId: (manager as any).id,
    });
    manager.store.create(job, 'p');
    const log = (JSON.stringify({ item: { text: 'x'.repeat(500) } }) + '\n').repeat(2000);
    writeFileSync(manager.store.path(job.id, 'stdout'), log);
    writeFileSync(manager.store.path(job.id, 'stderr'), log);
    writeFileSync(manager.store.path(job.id, 'final'), 'done');
    const call = (name: string, args: object = {}) =>
      registry.find(tool => tool.name === name)!.execute({ jobId: job.id, ...args });
    for (const [name, cap] of [
      ['agent_status', 2000],
      ['agent_list', 2000],
      ['agent_stop', 2000],
      ['agent_result', 2000],
      ['agent_follow', 2000],
    ] as const) {
      const result = await call(name);
      assert.ok(result.length < cap, `${name}: ${result.length} characters`);
      assert.ok(!result.includes('advisory'));
    }
    const status = JSON.parse(await call('agent_status'));
    assert.ok(status.lastActivity.length <= 200);
    assert.equal(status.events, undefined);
    assert.ok(JSON.parse(await call('agent_status', { verbose: true })).events.length > 2000);
    t.mock.method(manager, 'collect', async () => ({
      stat: '1 file changed',
      patch: 'x'.repeat(20000),
      patchPath: 'patch.diff',
      truncated: true,
      removed: false,
      removalError: undefined,
    }));
    assert.ok((await call('agent_collect')).length < 2000);
    assert.equal(JSON.parse(await call('agent_collect')).patch, undefined);
    assert.equal(
      JSON.parse(await call('agent_collect', { includePatch: true })).patch.length,
      20000
    );
    t.mock.method(manager, 'prFeedback', async () => ({
      state: 'resumed' as const,
      url: 'https://github.com/acme/widgets/pull/7',
      jobId: 'resumed-1',
      followUpOf: job.id,
      rounds: 1,
      maxRounds: 3,
      reviews: 1,
      comments: 2,
      checks: [{ name: 'build', url: 'https://ci/1', conclusion: 'failure' }],
      dropped: 0,
    }));
    assert.ok(
      (await call('agent_pr_feedback', { pr: 'https://github.com/acme/widgets/pull/7' })).length <
        2000
    );
    for (const name of ['agent_message', 'agent_answer'] as const) {
      const result = await call(name, { message: 'Continue', answer: 'yes' });
      assert.ok(result.length < 2000, `${name}: ${result.length} characters`);
    }
    manager.store.write({ ...manager.store.get(job.id), state: 'failed' });
    assert.ok((await call('agent_retry')).length < 2000);
    const page = await call('agent_read', { name: 'stdout' });
    assert.ok(page.length < 25000);
    assert.equal(JSON.parse(page).text.length, 20000);
    assert.ok(JSON.stringify(await manager.status()).length < 2000);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a third connector adds only launch/usage; shared management routes and retry validates the target', async t => {
  const f = fixture();
  const entry = {
    id: 'third',
    prefix: 'third',
    connector: fakeConnector(f.script, 'third'),
    unsupported: {},
    async usage() {
      return {};
    },
  };
  const third = new JobManager(entry.connector, f.config);
  const first = new JobManager(fakeConnector(f.script), f.config);
  t.mock.method(first['scheduler'], 'tick', async () => {});
  t.mock.method(third['scheduler'], 'tick', async () => {});
  const originalCodex = jobManagers.codex;
  jobManagers.codex = first;
  jobManagers.third = third;
  connectors.push(entry);
  const registry: JobTool[] = [];
  try {
    const options = {
      managerForJob,
      validateRetry(source: JobManager, args: any) {
        const job = source.store.get(args.jobId);
        const target = connectors.find(entry => entry.id === (args.connector ?? job.connector))!;
        validateOptions(target, {
          ...job,
          transport: target.id === job.connector ? job.transport : undefined,
        });
      },
    };
    registerJobTools(registry, 'codex', first, options);
    const before = registry.length;
    registerJobTools(registry, 'third', third, options);
    // Usage is the other per-connector tool; production uses the same factory.
    const { createUsageTool } = await import('./usage.js');
    registry.push(createUsageTool(entry) as unknown as JobTool);
    assert.equal(registry.length - before, 2);
    const launched = await third.start({ cwd: f.home, prompt: 'third' });
    const status = registry.find(tool => tool.name === 'agent_status')!;
    assert.equal(JSON.parse(await status.execute({ jobId: launched.jobId })).connector, 'third');
    await assert.rejects(status.execute({ jobId: 'unknown' }), /Unknown jobId: unknown/);
    const job = meta(f.home, { id: 'unsupported-retry', state: 'failed', effort: 'ultra' });
    first.store.create(job, 'p');
    await assert.rejects(
      registry
        .find(tool => tool.name === 'agent_retry')!
        .execute({ jobId: job.id, connector: 'agy' }),
      /agy does not support effort: ultra/
    );
    assert.equal(
      JSON.parse(await status.execute({})).some((job: any) => job.connector === 'third'),
      true
    );
    assert.equal(
      JSON.parse(await registry.find(tool => tool.name === 'agent_list')!.execute({})).some(
        (job: any) => job.connector === 'third'
      ),
      true
    );
    const retired = meta(f.home, {
      id: 'retired-job',
      connector: 'constructor',
      state: 'completed',
    });
    first.store.create(retired, 'old job');
    assert.ok(
      JSON.parse(await registry.find(tool => tool.name === 'agent_list')!.execute({})).some(
        (job: any) => job.jobId === retired.id && job.connector === retired.connector
      )
    );
    await assert.rejects(status.execute({ jobId: retired.id }), { reason: 'unknown_connector' });
  } finally {
    jobManagers.codex = originalCodex;
    delete jobManagers.third;
    connectors.pop();
    await third.dispose();
    await first.dispose();
    f.cleanup();
  }
});

test('simultaneous task follows return acknowledgements when only one claims the pending question', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const manager = observer(store);
  const job = meta(f.home, {
    id: 'parallel-follows',
    state: 'running',
    awaitingInput: { qid: 'question', question: 'Choose?', askedAt: Date.now() },
  });
  store.create(job, 'p');
  const handlers = new Map<string, any>();
  const server = {
    setRequestHandler(schema: any, handler: any) {
      handlers.set(schema.shape.method.value, handler);
    },
    async notification() {},
  };
  const { z } = await import('zod');
  const registry = [{ name: 'agent_follow', zodSchema: z.object({ jobId: z.string() }) }] as any;
  const tasks = registerMcpTasks(
    server as any,
    'codex',
    manager,
    { capabilities: {} },
    async () => '{}',
    registry
  );
  let deadline: NodeJS.Timeout | undefined;
  try {
    const results = await Promise.race([
      Promise.all([
        tasks.call('agent_follow', { jobId: job.id }),
        tasks.call('agent_follow', { jobId: job.id }),
      ]),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(new Error('task acknowledgement waited for a new event')),
          1000
        );
      }),
    ]);
    assert.deepEqual(results.map(result => result.task.status).sort(), ['completed', 'working']);
    const pending = results.find(result => result.task.status === 'working')!;
    // A task read must immediately sample a job written through another store instance.
    const foreign = new JobStore(f.home);
    foreign.write({ ...foreign.get(job.id), awaitingInput: undefined, state: 'completed' });
    const completed = await handlers.get('tasks/get')({ params: { taskId: pending.task.taskId } });
    assert.equal(completed.status, 'completed');
  } finally {
    clearTimeout(deadline);
    tasks.close();
    await new Promise(resolve => setImmediate(resolve));
    f.cleanup();
  }
});

test('a launch tool exposes configured presets in its schema and prepares arguments before parsing', async () => {
  const f = fixture();
  try {
    const { loadPresets } = await import('../jobs/presets.js');
    const { toJSONSchema } = await import('zod');
    const manager = new JobManager(fakeConnector(f.script), {
      ...f.config,
      ...loadPresets({ explore: { mode: 'read' }, implement: { mode: 'trusted' } }),
    });
    const registry: JobTool[] = [];
    registerJobTools(registry, 'codex', manager);
    const agent = registry.find(tool => tool.name === 'codex_agent')!;
    const schema = toJSONSchema(agent.zodSchema, { io: 'input' }) as any;
    assert.deepEqual(schema.properties.preset.enum, ['explore', 'implement']);
    assert.equal((agent as any).checkArgs, undefined);
    assert.equal(
      (agent.prepareArgs!({ cwd: f.home, prompt: 'p', preset: 'implement' }) as any).mode,
      'trusted'
    );
    for (const tool of registry.filter(tool => tool !== agent))
      assert.equal(tool.prepareArgs, undefined, tool.name);
  } finally {
    f.cleanup();
  }
});
