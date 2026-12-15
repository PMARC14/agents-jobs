import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { PassThrough, Writable } from 'node:stream';
import { join } from 'node:path';
import { toJSONSchema } from 'zod';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { fixture, fakeConnector, meta, until } from '../jobs/test-helpers.js';
import { JobManager } from '../jobs/manager.js';
import { readConfig } from '../jobs/config.js';
import { registerJobTools, type JobTool } from '../jobs/tools.js';
import { toolRegistry } from './registry.js';
import { executeJobWatch } from './job-watch-progress.js';
import {
  TaskStdioTransport,
  MODERN_PROTOCOL,
  TASK_EXTENSION,
  taskCapabilities,
} from './mcp-tasks.js';
import { TrafficLog } from './traffic-log.js';
import type { ToolArguments } from './types.js';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Most cases here start a first job that must finish, so they opt into blocking; omitting wait is non-blocking.
async function setup(defaultWait: boolean | null = true) {
  const f = fixture();
  if (defaultWait !== null) f.config.defaultWait = defaultWait;
  f.config.maxJobs = 4;
  const manager = new JobManager(fakeConnector(f.script), f.config);
  await manager.initialize();
  registerJobTools(toolRegistry, 'test', manager);
  const gate = join(f.home, 'gate');
  const call = (name: string, args: Record<string, unknown>) =>
    executeJobWatch(name, args as ToolArguments, {
      signal: new AbortController().signal,
      manager,
      managerForJob: () => manager,
      notify: async () => {},
    }).then(result => JSON.parse(String(result)));
  const prompt = (extra: object = {}) => JSON.stringify({ gate, waitMs: 10, ...extra });
  return {
    ...f,
    manager,
    gate,
    call,
    prompt,
    open: () => writeFileSync(gate, '1'),
    async cleanup() {
      if (!existsSync(gate)) writeFileSync(gate, '1');
      await manager.dispose();
      toolRegistry.splice(0);
      f.cleanup();
    },
  };
}

const settled = async (promise: Promise<unknown>, ms: number) =>
  Promise.race([promise.then(() => true), delay(ms).then(() => false)]);

test('wait:false on a launch returns a jobId and non-final state before the job stops', async () => {
  const s = await setup();
  try {
    const result = await s.call('test_agent', { cwd: s.home, prompt: s.prompt(), wait: false });
    assert.ok(result.jobId);
    assert.ok(['queued', 'running'].includes(result.state), result.state);
    assert.equal(result.wait, undefined);
    assert.ok(['queued', 'running'].includes(s.manager.store.get(result.jobId).state));
    s.open();
    await until(() => s.manager.store.get(result.jobId).state === 'completed');
  } finally {
    await s.cleanup();
  }
});

test("omitted wait keeps today's behavior: the launch waits for the stop", async () => {
  const s = await setup();
  try {
    const pending = s.call('test_agent', { cwd: s.home, prompt: s.prompt() });
    assert.equal(await settled(pending, 400), false);
    s.open();
    const result = await pending;
    assert.equal(result.state, 'completed');
    assert.equal(result.event, 'stopped');
  } finally {
    await s.cleanup();
  }
});

test('config defaultWait:false makes an omitted wait non-blocking; explicit wait:true still waits', async () => {
  const s = await setup(false);
  try {
    const quick = await s.call('test_agent', { cwd: s.home, prompt: s.prompt() });
    assert.ok(quick.jobId);
    assert.ok(['queued', 'running'].includes(quick.state));
    const forced = s.call('test_agent', { cwd: s.home, prompt: s.prompt(), wait: true });
    assert.equal(await settled(forced, 400), false);
    s.open();
    assert.equal((await forced).state, 'completed');
  } finally {
    await s.cleanup();
  }
});

test('readConfig: AGENTS_JOBS_WAIT wins over config.json defaultWait; unset by default (non-blocking)', async () => {
  const f = fixture();
  try {
    const home = { AGENTS_JOBS_HOME: f.home };
    assert.equal(readConfig(home).defaultWait, undefined);
    writeFileSync(join(f.home, 'config.json'), JSON.stringify({ defaultWait: false }));
    assert.equal(readConfig(home).defaultWait, false);
    assert.equal(readConfig({ ...home, AGENTS_JOBS_WAIT: '1' }).defaultWait, true);
    assert.equal(readConfig({ ...home, AGENTS_JOBS_WAIT: 'true' }).defaultWait, true);
    writeFileSync(join(f.home, 'config.json'), JSON.stringify({}));
    assert.equal(readConfig({ ...home, AGENTS_JOBS_WAIT: '0' }).defaultWait, false);
    assert.equal(readConfig({ ...home, AGENTS_JOBS_WAIT: 'false' }).defaultWait, false);
    assert.throws(() => readConfig({ ...home, AGENTS_JOBS_WAIT: 'maybe' }), /AGENTS_JOBS_WAIT/);
    writeFileSync(join(f.home, 'config.json'), JSON.stringify({ defaultWait: 'no' }));
    assert.throws(() => readConfig(home), /defaultWait/);
  } finally {
    f.cleanup();
  }
});

test('agent_message (resume) and agent_retry honor wait:false and return the new job immediately', async () => {
  const s = await setup();
  try {
    s.open();
    const first = await s.call('test_agent', { cwd: s.home, prompt: s.prompt() });
    assert.equal(first.state, 'completed');
    // Resume the finished session with the gate closed so the new job keeps running.
    const { rmSync } = await import('node:fs');
    rmSync(s.gate);
    const resumed = await s.call('agent_message', {
      jobId: first.jobId,
      message: s.prompt(),
      wait: false,
    });
    assert.notEqual(resumed.jobId, first.jobId);
    assert.ok(['queued', 'running'].includes(resumed.state));
    s.open();
    await until(() => s.manager.store.get(resumed.jobId).state === 'completed');
    // A failed job is requeued without waiting.
    rmSync(s.gate);
    const failed = meta(s.home, { id: 'failed-job', state: 'failed', cwd: s.home });
    s.manager.store.create(failed, s.prompt());
    const retried = await s.call('agent_retry', { jobId: failed.id, wait: false });
    assert.notEqual(retried.jobId, failed.id);
    assert.ok(['queued', 'running'].includes(retried.state));
  } finally {
    await s.cleanup();
  }
});

test('agent_message resumes honor wait:false; steering acknowledgements are unchanged', async () => {
  const s = await setup();
  try {
    s.open();
    const first = await s.call('test_agent', { cwd: s.home, prompt: s.prompt() });
    const { rmSync } = await import('node:fs');
    rmSync(s.gate);
    const resumed = await s.call('agent_message', {
      jobId: first.jobId,
      message: s.prompt(),
      wait: false,
    });
    assert.equal(resumed.delivered, 'resumed');
    assert.notEqual(resumed.jobId, first.jobId);
    assert.ok(['queued', 'running'].includes(resumed.state));
  } finally {
    await s.cleanup();
  }
});

test('agent_answer honors wait:false: no watch, jobId and state returned', async () => {
  const s = await setup();
  try {
    const job = meta(s.home, { id: 'answer-job', state: 'running' });
    s.manager.store.create(job, 'p');
    (s.manager as any).respond = async () => ({ responded: true, qid: 'q1' });
    let watched = false;
    const watch = s.manager.watch.bind(s.manager);
    (s.manager as any).watch = (...args: any[]) => {
      watched = true;
      return (watch as any)(...args);
    };
    const result = await s.call('agent_answer', { jobId: job.id, answer: 'B', wait: false });
    assert.equal(watched, false);
    assert.equal(result.jobId, job.id);
    assert.equal(result.state, 'running');
    assert.equal(result.responded, true);
  } finally {
    await s.cleanup();
  }
});

test('wait is accepted by every launch and advancing schema, described for non-Tasks clients, and never reaches the manager', async () => {
  const s = await setup();
  try {
    const tools = toolRegistry as unknown as JobTool[];
    for (const name of ['test_agent', 'agent_retry', 'agent_answer', 'agent_message']) {
      const tool = tools.find(candidate => candidate.name === name)!;
      const schema: any = toJSONSchema(tool.zodSchema as any, { io: 'input' });
      assert.equal(schema.properties.wait.type, 'boolean', name);
      assert.match(schema.properties.wait.description, /agent_status/, name);
      assert.ok(!(schema.required ?? []).includes('wait'), name);
      assert.match(tool.description, /wait: ?true/, name);
    }
    const follow = tools.find(candidate => candidate.name === 'agent_follow')!;
    assert.equal(
      (toJSONSchema(follow.zodSchema as any, { io: 'input' }) as any).properties.wait,
      undefined
    );
    const started: any[] = [];
    const start = s.manager.start.bind(s.manager);
    (s.manager as any).start = (options: any, ...rest: any[]) => {
      started.push(options);
      return (start as any)(options, ...rest);
    };
    await s.call('test_agent', { cwd: s.home, prompt: s.prompt(), wait: false });
    assert.equal(started.length, 1);
    assert.equal('wait' in started[0], false);
  } finally {
    await s.cleanup();
  }
});

test('a Tasks-capable client always gets a task, even when it passes wait:false', async () => {
  const seen: unknown[] = [];
  const input = new PassThrough();
  const replies = new Map<number, (value: any) => void>();
  const output = new Writable({
    write(chunk, _encoding, done) {
      for (const line of String(chunk).trim().split('\n')) {
        const message = JSON.parse(line);
        replies.get(message.id)?.(message);
      }
      done();
    },
  });
  const server = new Server(
    { name: 'wait-test', version: '1' },
    { capabilities: { tools: {}, tasks: taskCapabilities } }
  );
  server.setRequestHandler(CallToolRequestSchema, async request => {
    seen.push(request.params.task);
    return { content: [{ type: 'text' as const, text: 'ok' }] };
  });
  const f = fixture();
  await server.connect(
    new TaskStdioTransport('test', new TrafficLog('test', f.home), input, output)
  );
  let id = 0;
  const rpc = (args: Record<string, unknown>) =>
    new Promise<any>(resolve => {
      const next = ++id;
      replies.set(next, resolve);
      input.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: next,
          method: 'tools/call',
          params: {
            name: 'test_agent',
            arguments: args,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL,
              'io.modelcontextprotocol/clientCapabilities': {
                extensions: { [TASK_EXTENSION]: {} },
              },
            },
          },
        }) + '\n'
      );
    });
  try {
    await rpc({ cwd: '.', prompt: 'x' });
    await rpc({ cwd: '.', prompt: 'x', wait: false });
    await rpc({ cwd: '.', prompt: 'x', wait: true });
    assert.deepEqual(seen, [{}, {}, {}]);
  } finally {
    await server.close();
    input.destroy();
    output.destroy();
    f.cleanup();
  }
});

test('with no config, an omitted wait returns at once for clients without Tasks', async () => {
  const s = await setup(null);
  try {
    const launched = await s.call('test_agent', { cwd: s.home, prompt: s.prompt() });
    assert.ok(launched.jobId);
    assert.ok(
      ['queued', 'running'].includes(launched.state),
      `returned before the job stopped: ${launched.state}`
    );
  } finally {
    await s.cleanup();
  }
});
