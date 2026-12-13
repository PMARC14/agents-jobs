import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { fixture, fakeConnector, meta, until } from '../jobs/test-helpers.js';
import { JobManager } from '../jobs/manager.js';
import { atomicWrite } from '../jobs/store.js';
import { trafficLog } from './traffic-log.js';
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
  const instance = (writeFile?: (file: string, data: string) => void) => {
    const server = new Server({ name: 'tasks-batch2', version: '1' }, { capabilities: { tools: {}, tasks: taskCapabilities } });
    (server as any).notification = async (notification: unknown) => { notifications.push(notification); };
    const tasks = registerMcpTasks(server, ['codex'], { codex: manager }, { capabilities: {}, pollMs: 20 }, startTool, registry, writeFile);
    instances.push(tasks);
    const handle = (method: string, params: Record<string, unknown>, signal: AbortSignal = new AbortController().signal) =>
      (server as any)._requestHandlers.get(method)({ method, params }, { signal });
    return { tasks, handle };
  };
  /** A writer that throws while the predicate says so. */
  const attempt = (failing: () => boolean) => (file: string, data: string) => {
    if (failing()) throw new Error('disk full');
    atomicWrite(file, data);
  };
  const finish = () => manager.store.write({ ...manager.store.get('observed'), state: 'completed', finishedAt: Date.now() });
  return {
    f, manager, instance, finish, attempt, answers, notifications,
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
    assert.notEqual(replay.task.taskId, 'observed', 'a replay never takes the original job id as its task id');
    assert.equal(launch.task.taskId, 'observed', 'a fresh launch still uses the job id');
  } finally { await h.cleanup(); }
});

test('a failed background task write is logged, keeps the completed payload, and never crashes or fails the task', async t => {
  const h = await harness();
  const unhandled: unknown[] = [];
  const onRejection = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onRejection);
  try {
    const logged: unknown[][] = [];
    t.mock.method(trafficLog, 'error', (...args: unknown[]) => { logged.push(args); });
    let failing = false;
    const { tasks, handle } = h.instance(h.attempt(() => failing));
    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    const taskId = launch.task.taskId;
    failing = true; // only writes fail from here on
    h.finish();
    await until(() => h.notifications.some(n => n.params.status === 'completed'), 'the completion notice');
    assert.deepEqual(unhandled, []);
    assert.ok(logged.some(args => args[0] === 'tasks/save'), 'the failure is logged');
    assert.equal(tasks.cachedTasks(), 1, 'the unwritten result stays in memory');
    const payload = await handle('tasks/result', { taskId });
    assert.equal(payload.isError, false);
    failing = false;
    assert.equal((await handle('tasks/get', { taskId })).status, 'completed');
    assert.equal(JSON.parse(readFileSync(join(h.f.home, 'tasks', `${taskId}.json`), 'utf8')).status, 'completed', 'a later read wrote it');
  } finally { process.off('unhandledRejection', onRejection); await h.cleanup(); }
});

test('an unwritten result never overwrites a terminal record another server saved', async t => {
  const h = await harness();
  try {
    t.mock.method(trafficLog, 'error', () => {});
    let failing = false;
    const { tasks, handle } = h.instance(h.attempt(() => failing));
    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    const taskId = launch.task.taskId;
    const file = join(h.f.home, 'tasks', `${taskId}.json`);
    failing = true;
    h.finish();
    await until(() => h.notifications.some(n => n.params.status === 'completed'), 'the completion notice');
    // Another server cancelled the same task meanwhile.
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'cancelled', result: undefined }));
    failing = false;
    assert.equal((await handle('tasks/get', { taskId })).status, 'cancelled');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, 'cancelled');
    assert.equal(tasks.cachedTasks(), 0);
  } finally { await h.cleanup(); }
});

test('a failed reconciliation read writes nothing and keeps the result in memory', async t => {
  const h = await harness();
  try {
    t.mock.method(trafficLog, 'error', () => {});
    const written: any[] = [];
    let recording = false;
    const { tasks, handle } = h.instance((file, data) => { if (recording) written.push(JSON.parse(data)); else atomicWrite(file, data); });
    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    const taskId = launch.task.taskId;
    const file = join(h.f.home, 'tasks', `${taskId}.json`);
    const original = readFileSync(file, 'utf8');
    rmSync(file);
    mkdirSync(file); // reading the record now fails
    recording = true;
    h.finish();
    await until(() => h.notifications.some(n => n.params.status === 'completed'), 'the completion notice');
    assert.deepEqual(written, [], 'no blind overwrite');
    assert.equal(h.notifications.some(n => n.params.status === 'failed'), false);
    assert.equal(tasks.cachedTasks(), 1);
    assert.equal((await handle('tasks/result', { taskId })).isError, false, 'served from memory');
    rmSync(file, { recursive: true });
    writeFileSync(file, original);
  } finally { await h.cleanup(); }
});

test('a terminal result never overwrites a cancellation saved before the write, on completion or on watch failure', async t => {
  const h = await harness();
  try {
    t.mock.method(trafficLog, 'error', () => {});
    // Completion: the other server's cancellation is on disk when the watch finishes.
    const { tasks, handle } = h.instance();
    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    const file = join(h.f.home, 'tasks', `${launch.task.taskId}.json`);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'cancelled' }));
    h.finish();
    await until(() => h.notifications.some(n => n.params.status === 'cancelled'), 'the cancellation is adopted');
    assert.equal(h.notifications.some(n => n.params.status === 'completed'), false, 'no completed status is published');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, 'cancelled');
    assert.equal((await handle('tasks/get', { taskId: launch.task.taskId })).status, 'cancelled');

    // Failure: the watch rejects while the disk says cancelled; a concurrent get must not see failed.
    const real = h.manager.initialize.bind(h.manager);
    let calls = 0;
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    t.mock.method(h.manager, 'initialize', async () => {
      if (++calls === 2) { await gate; throw new Error('watch broke'); }
      return real();
    });
    const before = new Set(readdirSync(join(h.f.home, 'tasks')));
    const second = tasks.call('codex_agent', { prompt: 'again' });
    await until(() => readdirSync(join(h.f.home, 'tasks')).some(name => !before.has(name)), 'the second task file');
    const name = readdirSync(join(h.f.home, 'tasks')).find(entry => !before.has(entry))!;
    const failing = join(h.f.home, 'tasks', name);
    writeFileSync(failing, JSON.stringify({ ...JSON.parse(readFileSync(failing, 'utf8')), status: 'cancelled' }));
    open();
    await second;
    assert.equal((await handle('tasks/get', { taskId: name.slice(0, -5) })).status, 'cancelled');
    assert.equal(h.notifications.some(n => n.params.status === 'failed'), false);
    assert.equal(JSON.parse(readFileSync(failing, 'utf8')).status, 'cancelled');
    assert.equal(existsSync(failing), true);
  } finally { await h.cleanup(); }
});

test('closing flushes a result that never reached disk', async t => {
  const h = await harness();
  try {
    t.mock.method(trafficLog, 'error', () => {});
    let failing = false;
    const { tasks } = h.instance(h.attempt(() => failing));
    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    const file = join(h.f.home, 'tasks', `${launch.task.taskId}.json`);
    failing = true;
    h.finish();
    await until(() => h.notifications.some(n => n.params.status === 'completed'), 'the completion notice');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, 'working');
    failing = false;
    tasks.close();
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, 'completed');
  } finally { await h.cleanup(); }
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
    // A result request registers its abort listener exactly when it starts waiting on the shared watch.
    let waiting = 0;
    let bothWaiting!: () => void;
    const attached = new Promise<void>(resolve => { bothWaiting = resolve; });
    const waitingSignal = () => {
      const controller = new AbortController();
      const add = controller.signal.addEventListener.bind(controller.signal);
      controller.signal.addEventListener = ((...args: Parameters<typeof add>) => { if (++waiting === 2) bothWaiting(); return add(...args); }) as typeof add;
      return controller.signal;
    };
    const one = handle('tasks/result', { taskId }, waitingSignal());
    const two = handle('tasks/result', { taskId }, waitingSignal());
    release();
    await attached;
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

test('a completion that is already waiting when a modern client reconnects is notified in its dialect', async () => {
  const h = await harness();
  try {
    const first = h.instance();
    const launch = await first.tasks.call('codex_agent', { prompt: 'work' }); // legacy client
    first.tasks.close();
    h.finish(); // completed before the reconnect
    h.notifications.length = 0;
    const { handle } = h.instance();
    await handle('tasks/get', { taskId: launch.task.taskId, _meta: MODERN_META });
    const done = h.notifications.find(n => n.params.status === 'completed')?.params;
    assert.ok(done, 'the completion was notified during the request');
    assert.ok('ttlMs' in done && !('ttl' in done) && done.result, 'modern projection');
  } finally { await h.cleanup(); }
});

test('a legacy client reconnecting to a modern task gets legacy notifications', async () => {
  const h = await harness();
  try {
    const first = h.instance();
    const launch = await first.tasks.call('codex_agent', { prompt: 'work' }, MODERN_META);
    first.tasks.close();
    const { handle } = h.instance();
    assert.equal((await handle('tasks/get', { taskId: launch.task.taskId })).status, 'working');
    h.notifications.length = 0;
    h.finish();
    await until(() => h.notifications.some(n => n.params.status === 'completed'), 'the completion notice');
    const done = h.notifications.find(n => n.params.status === 'completed').params;
    assert.ok('ttl' in done && !('ttlMs' in done) && !('result' in done), 'legacy status only');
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

test('an observation cancel keeps its watch registered until the cancellation is written', async () => {
  const h = await harness();
  try {
    let tasks: any;
    let registeredAtWrite: number | undefined;
    // While the aborted watch stays registered, a concurrent read reuses it instead of starting a
    // new watch that could claim the next event for a task that is about to be cancelled.
    const writer = (file: string, data: string) => {
      if (data.includes('watch cancelled')) registeredAtWrite = tasks.activeWatches();
      atomicWrite(file, data);
    };
    const inst = h.instance(writer);
    tasks = inst.tasks;
    const late = await tasks.call('agent_answer', { jobId: 'observed', answer: 'late' });
    assert.equal((await inst.handle('tasks/cancel', { taskId: late.task.taskId })).status, 'cancelled');
    assert.equal(registeredAtWrite, 1);
    assert.equal(tasks.activeWatches(), 0);
  } finally {
    await h.cleanup();
  }
});
