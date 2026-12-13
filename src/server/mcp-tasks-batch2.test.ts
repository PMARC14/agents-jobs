import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { fixture, fakeConnector, meta, until } from '../jobs/test-helpers.js';
import { JobManager } from '../jobs/manager.js';
import { MODERN_PROTOCOL, registerMcpTasks, taskCapabilities } from './mcp-tasks.js';

const MODERN_META = { 'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL };

async function harness() {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  await manager.initialize();
  manager.store.create(meta(f.home, { id: 'observed', state: 'running', owner: (manager as any).owner }), 'fake');
  const answers: Record<string, unknown>[] = [];
  const schema = z.object({ jobId: z.string().optional(), answer: z.string().optional() }).passthrough();
  const registry: any[] = ['codex_agent', 'agent_answer', 'agent_follow'].map(name => ({ name, zodSchema: schema }));
  const startTool = (async (name: string, args: any) => JSON.stringify(
    name === 'codex_agent' ? { jobId: 'observed', ...(args.reused ? { reused: true } : {}) } : { responded: false, expired: true }
  )) as any;
  const notifications: any[] = [];
  const instances: Array<{ close(): void }> = [];
  const instance = () => {
    const server = new Server({ name: 'tasks-batch2', version: '1' }, { capabilities: { tools: {}, tasks: taskCapabilities } });
    (server as any).notification = async (notification: unknown) => { notifications.push(notification); };
    const tasks = registerMcpTasks(server, ['codex'], { codex: manager }, { capabilities: {}, pollMs: 20 }, startTool, registry);
    instances.push(tasks);
    const handle = (method: string, params: Record<string, unknown>) =>
      (server as any)._requestHandlers.get(method)({ method, params }, { signal: new AbortController().signal });
    return { tasks, handle };
  };
  const finish = () => manager.store.write({ ...manager.store.get('observed'), state: 'completed', finishedAt: Date.now() });
  return {
    f, manager, instance, finish, answers, notifications,
    cleanup: async () => { for (const item of instances) item.close(); await manager.dispose(); f.cleanup(); },
  };
}

test('cancelling an observation task never stops the worker; cancelling a launch task does', async () => {
  const h = await harness();
  try {
    const cancelled: string[] = [];
    (h.manager as any).cancel = async (id: string) => { cancelled.push(id); h.finish(); };
    const { tasks, handle } = h.instance();
    const late = await tasks.call('agent_answer', { jobId: 'observed', answer: 'late' });
    const taskId = late.task.taskId;
    assert.equal((await handle('tasks/cancel', { taskId })).status, 'cancelled');
    assert.deepEqual(cancelled, []);
    assert.equal(h.manager.store.get('observed').state, 'running');

    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    assert.equal((await handle('tasks/cancel', { taskId: launch.task.taskId })).status, 'cancelled');
    assert.deepEqual(cancelled, ['observed']);

    // An idempotency replay returns the original worker; its task may only stop its own watch.
    cancelled.length = 0;
    const replay = await tasks.call('codex_agent', { prompt: 'work', reused: true });
    assert.equal((await handle('tasks/cancel', { taskId: replay.task.taskId })).status, 'cancelled');
    assert.deepEqual(cancelled, []);
  } finally { await h.cleanup(); }
});

test('a persistent task-write failure is logged and retried on a later read instead of crashing', async () => {
  const h = await harness();
  const unhandled: unknown[] = [];
  const onRejection = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onRejection);
  try {
    const { tasks, handle } = h.instance();
    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    const taskId = launch.task.taskId;
    const file = join(h.f.home, 'tasks', `${taskId}.json`);
    unlinkSync(file);
    mkdirSync(file); // every write and read of the record now fails
    h.finish();
    await until(() => h.notifications.length > 0, 'the watcher finishes');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    assert.equal(tasks.cachedTasks(), 1, 'the unwritten result stays in memory');
    rmSync(file, { recursive: true });
    const status = await handle('tasks/get', { taskId });
    assert.notEqual(status.status, 'working');
    assert.equal(existsSync(file), true, 'the later read wrote it');
    assert.equal(tasks.cachedTasks(), 0);
  } finally { process.off('unhandledRejection', onRejection); await h.cleanup(); }
});

test('concurrent reconnect reads share one record and both receive the completed result', async () => {
  const h = await harness();
  try {
    const first = h.instance();
    const launch = await first.tasks.call('codex_agent', { prompt: 'work' });
    const taskId = launch.task.taskId;
    first.tasks.close();
    const { handle } = h.instance();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const initialize = h.manager.initialize.bind(h.manager);
    h.manager.initialize = async () => { await gate; return initialize(); };
    const one = handle('tasks/result', { taskId });
    const two = handle('tasks/result', { taskId });
    release();
    // Let both requests attach to the shared watch before the event arrives.
    for (let turn = 0; turn < 20; turn++) await new Promise<void>(resolve => setImmediate(resolve));
    h.finish();
    const [a, b] = await Promise.all([one, two]);
    assert.equal(a.isError, false);
    assert.deepEqual(b, a);
  } finally { await h.cleanup(); }
});

test('reconnect notifications follow the observing client dialect, not the creating one', async () => {
  const h = await harness();
  try {
    const first = h.instance();
    const launch = await first.tasks.call('codex_agent', { prompt: 'work' }); // legacy client
    const taskId = launch.task.taskId;
    first.tasks.close();
    const { handle } = h.instance();
    assert.equal((await handle('tasks/get', { taskId, _meta: MODERN_META })).status, 'working');
    h.notifications.length = 0;
    h.finish();
    await until(() => h.notifications.some(n => n.params.status === 'completed'), 'the completion notice');
    const done = h.notifications.find(n => n.params.status === 'completed').params;
    assert.ok('ttlMs' in done && !('ttl' in done), 'modern timing fields');
    assert.ok(done.result, 'modern projection carries the result');
  } finally { await h.cleanup(); }
});

test('terminal task records are not retained in memory', async () => {
  const h = await harness();
  try {
    const { tasks, handle } = h.instance();
    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    assert.equal(tasks.cachedTasks(), 1, 'the active observation is cached');
    h.finish();
    await until(() => h.notifications.length > 0, 'the watcher finishes');
    await until(() => tasks.cachedTasks() === 0, 'the finished record is dropped');
    assert.equal((await handle('tasks/get', { taskId: launch.task.taskId })).status, 'completed');
    assert.equal((await handle('tasks/list', {})).tasks.length, 1);
    assert.equal(tasks.cachedTasks(), 0, 'reading a terminal task does not cache it');
  } finally { await h.cleanup(); }
});
