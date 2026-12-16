import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { z } from 'zod';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { fixture, fakeConnector, meta, until } from '../jobs/test-helpers.js';
import { JobManager } from '../jobs/manager.js';
import { atomicWrite } from '../jobs/store.js';
import { trafficLog } from './traffic-log.js';
import { MODERN_PROTOCOL, registerMcpTasks, taskCapabilities } from './mcp-tasks.js';

const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL,
  'io.modelcontextprotocol/clientCapabilities': {
    extensions: { 'io.modelcontextprotocol/tasks': {} },
  },
};

async function harness() {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  await manager.initialize();
  manager.store.create(
    meta(f.home, { id: 'observed', state: 'running', owner: (manager as any).owner }),
    'fake'
  );
  const answers: Record<string, unknown>[] = [];
  const schema = z
    .object({ jobId: z.string().optional(), answer: z.string().optional() })
    .passthrough();
  const registry: any[] = ['codex_agent', 'agent_answer', 'agent_follow'].map(name => ({
    name,
    zodSchema: schema,
  }));
  const startTool = (async (name: string, args: any) =>
    JSON.stringify(
      name === 'codex_agent'
        ? { jobId: 'observed', ...(args.reused ? { reused: true } : {}) }
        : { responded: false, expired: true }
    )) as any;
  const notifications: any[] = [];
  const instances: Array<{ close(): void }> = [];
  const instance = (writeFile?: (file: string, data: string) => void) => {
    const server = new Server(
      { name: 'tasks-batch2', version: '1' },
      { capabilities: { tools: {}, tasks: taskCapabilities } }
    );
    (server as any).notification = async (notification: unknown) => {
      notifications.push(notification);
    };
    const tasks = registerMcpTasks(
      server,
      ['codex'],
      { codex: manager },
      { capabilities: {}, pollMs: 20 },
      startTool,
      registry,
      writeFile
    );
    instances.push(tasks);
    const handle = (
      method: string,
      params: Record<string, unknown>,
      signal: AbortSignal = new AbortController().signal
    ) => (server as any)._requestHandlers.get(method)({ method, params }, { signal });
    return { tasks, handle };
  };
  /** A writer that throws while the predicate says so. */
  const attempt = (failing: () => boolean) => (file: string, data: string) => {
    if (failing()) throw new Error('disk full');
    atomicWrite(file, data);
  };
  const finish = () =>
    manager.store.write({
      ...manager.store.get('observed'),
      state: 'completed',
      finishedAt: Date.now(),
    });
  return {
    f,
    manager,
    instance,
    finish,
    attempt,
    answers,
    notifications,
    cleanup: async () => {
      for (const item of instances) item.close();
      await manager.dispose();
      f.cleanup();
    },
  };
}

test('cancelling an observation task never stops the worker; cancelling a launch task does', async () => {
  const h = await harness();
  try {
    const cancelled: string[] = [];
    (h.manager as any).cancel = async (id: string) => {
      cancelled.push(id);
      h.finish();
    };
    const { tasks, handle } = h.instance();
    const late = await tasks.call('agent_answer', { jobId: 'observed', answer: 'late' });
    const taskId = late.task.taskId;
    assert.equal((await handle('tasks/cancel', { taskId })).status, 'cancelled');
    assert.deepEqual(cancelled, []);
    assert.equal(h.manager.store.get('observed').state, 'running');

    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    assert.equal(
      (await handle('tasks/cancel', { taskId: launch.task.taskId })).status,
      'cancelled'
    );
    assert.deepEqual(cancelled, ['observed']);

    // An idempotency replay returns the original worker; its task may only stop its own watch.
    cancelled.length = 0;
    const replay = await tasks.call('codex_agent', { prompt: 'work', reused: true });
    assert.equal(
      (await handle('tasks/cancel', { taskId: replay.task.taskId })).status,
      'cancelled'
    );
    assert.deepEqual(cancelled, []);
    assert.notEqual(
      replay.task.taskId,
      'observed',
      'a replay never takes the original job id as its task id'
    );
    assert.equal(launch.task.taskId, 'observed', 'a fresh launch still uses the job id');
  } finally {
    await h.cleanup();
  }
});

test('a failed background task write is logged, keeps the completed payload, and never crashes or fails the task', async t => {
  const h = await harness();
  const unhandled: unknown[] = [];
  const onRejection = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onRejection);
  try {
    const logged: unknown[][] = [];
    t.mock.method(trafficLog, 'error', (...args: unknown[]) => {
      logged.push(args);
    });
    let failing = false;
    const { tasks, handle } = h.instance(h.attempt(() => failing));
    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    const taskId = launch.task.taskId;
    failing = true; // only writes fail from here on
    h.finish();
    await until(
      () => h.notifications.some(n => n.params.status === 'completed'),
      'the completion notice'
    );
    assert.deepEqual(unhandled, []);
    assert.ok(
      logged.some(args => args[0] === 'tasks/save'),
      'the failure is logged'
    );
    assert.equal(tasks.cachedTasks(), 1, 'the unwritten result stays in memory');
    const payload = await handle('tasks/result', { taskId });
    assert.equal(payload.isError, false);
    failing = false;
    assert.equal((await handle('tasks/get', { taskId })).status, 'completed');
    assert.equal(
      JSON.parse(readFileSync(join(h.f.home, 'tasks', `${taskId}.json`), 'utf8')).status,
      'completed',
      'a later read wrote it'
    );
  } finally {
    process.off('unhandledRejection', onRejection);
    await h.cleanup();
  }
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
    await until(
      () => h.notifications.some(n => n.params.status === 'completed'),
      'the completion notice'
    );
    // Another server cancelled the same task meanwhile.
    writeFileSync(
      file,
      JSON.stringify({
        ...JSON.parse(readFileSync(file, 'utf8')),
        status: 'cancelled',
        result: undefined,
      })
    );
    failing = false;
    assert.equal((await handle('tasks/get', { taskId })).status, 'cancelled');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, 'cancelled');
    assert.equal(tasks.cachedTasks(), 0);
  } finally {
    await h.cleanup();
  }
});

test('a failed reconciliation read writes nothing and keeps the result in memory', async t => {
  const h = await harness();
  try {
    t.mock.method(trafficLog, 'error', () => {});
    const written: any[] = [];
    let recording = false;
    const { tasks, handle } = h.instance((file, data) => {
      if (recording) written.push(JSON.parse(data));
      else atomicWrite(file, data);
    });
    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    const taskId = launch.task.taskId;
    const file = join(h.f.home, 'tasks', `${taskId}.json`);
    const original = readFileSync(file, 'utf8');
    rmSync(file);
    mkdirSync(file); // reading the record now fails
    recording = true;
    h.finish();
    await until(
      () => h.notifications.some(n => n.params.status === 'completed'),
      'the completion notice'
    );
    assert.deepEqual(written, [], 'no blind overwrite');
    assert.equal(
      h.notifications.some(n => n.params.status === 'failed'),
      false
    );
    assert.equal(tasks.cachedTasks(), 1);
    assert.equal((await handle('tasks/result', { taskId })).isError, false, 'served from memory');
    rmSync(file, { recursive: true });
    writeFileSync(file, original);
  } finally {
    await h.cleanup();
  }
});

test('a terminal result never overwrites a cancellation saved before the write, on completion or on watch failure', async t => {
  const h = await harness();
  try {
    t.mock.method(trafficLog, 'error', () => {});
    // Completion: the other server's cancellation is on disk when the watch finishes.
    const { tasks, handle } = h.instance();
    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    const file = join(h.f.home, 'tasks', `${launch.task.taskId}.json`);
    writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'cancelled' })
    );
    h.finish();
    await until(
      () => h.notifications.some(n => n.params.status === 'cancelled'),
      'the cancellation is adopted'
    );
    assert.equal(
      h.notifications.some(n => n.params.status === 'completed'),
      false,
      'no completed status is published'
    );
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, 'cancelled');
    assert.equal((await handle('tasks/get', { taskId: launch.task.taskId })).status, 'cancelled');

    // Failure: the watch rejects while the disk says cancelled; a concurrent get must not see failed.
    const real = h.manager.initialize.bind(h.manager);
    let calls = 0;
    let open!: () => void;
    const gate = new Promise<void>(resolve => {
      open = resolve;
    });
    t.mock.method(h.manager, 'initialize', async () => {
      if (++calls === 2) {
        await gate;
        throw new Error('watch broke');
      }
      return real();
    });
    const before = new Set(readdirSync(join(h.f.home, 'tasks')));
    const second = tasks.call('codex_agent', { prompt: 'again' });
    await until(
      () => readdirSync(join(h.f.home, 'tasks')).some(name => !before.has(name)),
      'the second task file'
    );
    const name = readdirSync(join(h.f.home, 'tasks')).find(entry => !before.has(entry))!;
    const failing = join(h.f.home, 'tasks', name);
    writeFileSync(
      failing,
      JSON.stringify({ ...JSON.parse(readFileSync(failing, 'utf8')), status: 'cancelled' })
    );
    open();
    await second;
    assert.equal((await handle('tasks/get', { taskId: name.slice(0, -5) })).status, 'cancelled');
    assert.equal(
      h.notifications.some(n => n.params.status === 'failed'),
      false
    );
    assert.equal(JSON.parse(readFileSync(failing, 'utf8')).status, 'cancelled');
    assert.equal(existsSync(failing), true);
  } finally {
    await h.cleanup();
  }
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
    await until(
      () => h.notifications.some(n => n.params.status === 'completed'),
      'the completion notice'
    );
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, 'working');
    failing = false;
    tasks.close();
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, 'completed');
  } finally {
    await h.cleanup();
  }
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
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const initialize = h.manager.initialize.bind(h.manager);
    h.manager.initialize = async () => {
      await gate;
      return initialize();
    };
    // A result request registers its abort listener exactly when it starts waiting on the shared watch.
    let waiting = 0;
    let bothWaiting!: () => void;
    const attached = new Promise<void>(resolve => {
      bothWaiting = resolve;
    });
    const waitingSignal = () => {
      const controller = new AbortController();
      const add = controller.signal.addEventListener.bind(controller.signal);
      controller.signal.addEventListener = ((...args: Parameters<typeof add>) => {
        if (++waiting === 2) bothWaiting();
        return add(...args);
      }) as typeof add;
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
  } finally {
    await h.cleanup();
  }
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
    await until(
      () => h.notifications.some(n => n.params.status === 'completed'),
      'the completion notice'
    );
    const done = h.notifications.find(n => n.params.status === 'completed').params;
    assert.ok('ttlMs' in done && !('ttl' in done), 'modern timing fields');
    assert.ok(done.result, 'modern projection carries the result');
  } finally {
    await h.cleanup();
  }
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
  } finally {
    await h.cleanup();
  }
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
    await until(
      () => h.notifications.some(n => n.params.status === 'completed'),
      'the completion notice'
    );
    const done = h.notifications.find(n => n.params.status === 'completed').params;
    assert.ok('ttl' in done && !('ttlMs' in done) && !('result' in done), 'legacy status only');
  } finally {
    await h.cleanup();
  }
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
  } finally {
    await h.cleanup();
  }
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
    assert.equal(
      (await inst.handle('tasks/cancel', { taskId: late.task.taskId })).status,
      'cancelled'
    );
    assert.equal(registeredAtWrite, 1);
    assert.equal(tasks.activeWatches(), 0);
  } finally {
    await h.cleanup();
  }
});

test('two servers racing settle() synchronize via an atomic terminal marker and adopt the winner', async t => {
  t.mock.method(trafficLog, 'error', () => {});
  const f = fixture();
  const managerA = new JobManager(fakeConnector(f.script), f.config);
  const managerB = new JobManager(fakeConnector(f.script), f.config);
  await managerA.initialize();
  await managerB.initialize();
  const instances: Array<{ close(): void }> = [];
  const makeServer = (manager: JobManager, writeFile?: (file: string, data: string) => void) => {
    const notifications: any[] = [];
    const server = new Server(
      { name: 'race-tasks', version: '1' },
      { capabilities: { tools: {}, tasks: taskCapabilities } }
    );
    (server as any).notification = async (notification: unknown) => {
      notifications.push(notification);
    };
    const schema = z.object({ jobId: z.string().optional() }).passthrough();
    const registry: any[] = [{ name: 'agent_follow', zodSchema: schema }];
    const tasks = registerMcpTasks(
      server,
      ['codex'],
      { codex: manager },
      { capabilities: {}, pollMs: 60_000 },
      (async () => '{}') as any,
      registry,
      writeFile
    );
    instances.push(tasks);
    const handle = (
      method: string,
      params: Record<string, unknown>,
      signal: AbortSignal = new AbortController().signal
    ) => (server as any)._requestHandlers.get(method)({ method, params }, { signal });
    return { tasks, handle, notifications };
  };

  try {
    // Direction 1: Server B claims .terminal (failed) but cannot write <task>.json; Server A then adopts the
    // marker instead of publishing its own completion.
    managerA.store.create(
      meta(f.home, { id: 'race-1', state: 'running', owner: (managerA as any).owner }),
      'fake'
    );
    let failGetCountdown = 0;
    let failingB = false;
    const writesB: string[] = [];
    const realGetB = managerB.store.get.bind(managerB.store);
    managerB.store.get = (id: string) => {
      if (id === 'race-1' && failGetCountdown > 0 && --failGetCountdown === 0)
        throw new Error('serverB watch error');
      return realGetB(id);
    };
    const serverB = makeServer(managerB, (file, data) => {
      if (failingB) throw new Error('disk full');
      writesB.push(data);
      atomicWrite(file, data);
    });
    const serverA = makeServer(managerA);

    const follow1 = await serverA.tasks.call('agent_follow', { jobId: 'race-1' });
    const taskId1 = follow1.task.taskId;
    await serverB.handle('tasks/get', { taskId: taskId1 });
    failingB = true;
    failGetCountdown = 2; // Call 1 in read(taskId1) succeeds; call 2 in sample() fails the watch.
    await serverB.handle('tasks/get', { taskId: taskId1 });
    await until(
      () => serverB.notifications.some(n => n.params.status === 'failed'),
      'serverB holds unsaved failure'
    );
    assert.equal(serverB.tasks.cachedTasks(), 1);
    failingB = false;
    writesB.length = 0;

    managerA.store.write({
      ...managerA.store.get('race-1'),
      state: 'completed',
      finishedAt: Date.now(),
    });
    // B claimed the marker with 'failed' before its json write failed, and the marker is kept: it is the answer.
    await until(
      () => serverA.notifications.some(n => n.params.status === 'failed'),
      'serverA adopts the marker winner'
    );
    assert.equal(
      serverA.notifications.some(n => n.params.status === 'completed'),
      false
    );
    assert.deepEqual(writesB, [], 'serverB has not retried yet');
    const file1 = join(f.home, 'tasks', `${taskId1}.json`);
    assert.equal(
      JSON.parse(readFileSync(file1, 'utf8')).status,
      'working',
      'the json lags behind the marker'
    );
    assert.equal(
      JSON.parse(readFileSync(join(f.home, 'tasks', `${taskId1}.terminal`), 'utf8')).status,
      'failed'
    );
    assert.equal((await serverA.handle('tasks/get', { taskId: taskId1 })).status, 'failed');
    serverB.tasks.close(); // its final flush retries the json write with the winning record
    assert.equal(writesB.length, 1);
    assert.equal(JSON.parse(readFileSync(file1, 'utf8')).status, 'failed');

    // Direction 2: Server A reads 'working' inside settle(), and before Server A writes, Server B
    // claims .terminal and writes 'failed' — Server A loses .terminal, adopts 'failed', and writes nothing.
    managerA.store.create(
      meta(f.home, { id: 'race-2', state: 'running', owner: (managerA as any).owner }),
      'fake'
    );
    const writesA2: string[] = [];
    const serverA2 = makeServer(managerA, (file, data) => {
      if (JSON.parse(data).status !== 'working') writesA2.push(data);
      atomicWrite(file, data);
    });

    const follow2 = await serverA2.tasks.call('agent_follow', { jobId: 'race-2' });
    const taskId2 = follow2.task.taskId;
    const file2 = join(f.home, 'tasks', `${taskId2}.json`);

    const origRead = fs.readFileSync;
    let interleaveArmed = false;
    let interleaved = false;
    t.mock.method(fs, 'readFileSync', (path: any, ...args: any[]) => {
      const value = (origRead as any)(path, ...args);
      if (interleaveArmed && !interleaved && String(path) === file2) {
        interleaved = true;
        // Server B wins the race right after A read 'working': marker first, then the json.
        const winner = {
          ...JSON.parse(String(value)),
          status: 'failed',
          error: 'boom',
          statusMessage: 'race-2: boom',
          updatedAt: Date.now(),
        };
        writeFileSync(join(f.home, 'tasks', `${taskId2}.terminal`), JSON.stringify(winner));
        atomicWrite(file2, JSON.stringify(winner));
      }
      return value;
    });
    syncBuiltinESMExports();
    managerA.store.write({
      ...managerA.store.get('race-2'),
      state: 'completed',
      finishedAt: Date.now(),
    });
    // onProgress ran synchronously inside store.write; the next read of file2 is inside settle().
    interleaveArmed = true;
    await until(
      () => serverA2.notifications.some(n => n.params.status !== 'working'),
      'serverA2 settles'
    );
    assert.equal(interleaved, true);
    assert.deepEqual(writesA2, [], 'serverA2 lost .terminal and never overwrote the winner');
    assert.equal(JSON.parse(origRead(file2, 'utf8')).status, 'failed');
    assert.equal(
      serverA2.notifications.some(n => n.params.status === 'failed'),
      true
    );
    assert.equal(
      serverA2.notifications.some(n => n.params.status === 'completed'),
      false
    );
    assert.equal((await serverA2.handle('tasks/get', { taskId: taskId2 })).status, 'failed');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    for (const item of instances) item.close();
    await managerA.dispose();
    await managerB.dispose();
    f.cleanup();
  }
});

test('a failed task json write keeps the terminal marker and a later read finishes the write', async t => {
  const h = await harness();
  try {
    t.mock.method(trafficLog, 'error', () => {});
    let failing = false;
    const { tasks, handle } = h.instance(h.attempt(() => failing));
    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    const taskId = launch.task.taskId;
    failing = true;
    h.finish();
    await until(
      () => h.notifications.some(n => n.params.status === 'completed'),
      'the completion notice'
    );
    const marker = join(h.f.home, 'tasks', `${taskId}.terminal`);
    assert.equal(existsSync(marker), true, 'the marker survives the failed json write');
    assert.equal(
      JSON.parse(readFileSync(join(h.f.home, 'tasks', `${taskId}.json`), 'utf8')).status,
      'working'
    );
    failing = false;
    assert.equal((await handle('tasks/get', { taskId })).status, 'completed');
    assert.equal(
      JSON.parse(readFileSync(join(h.f.home, 'tasks', `${taskId}.json`), 'utf8')).status,
      'completed',
      'the retry wrote the json'
    );
    assert.equal(existsSync(marker), true);
  } finally {
    await h.cleanup();
  }
});

test('an unreadable terminal marker is logged once and the task json is written instead', async t => {
  const h = await harness();
  try {
    const logged: unknown[][] = [];
    t.mock.method(trafficLog, 'error', (...args: unknown[]) => {
      logged.push(args);
    });
    const { tasks, handle } = h.instance();
    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    const taskId = launch.task.taskId;
    const marker = join(h.f.home, 'tasks', `${taskId}.terminal`);
    writeFileSync(marker, '{ not json');
    // Old enough that it cannot be a winner still writing it.
    const old = new Date(Date.now() - 60_000);
    utimesSync(marker, old, old);
    h.finish();
    await until(
      () => h.notifications.some(n => n.params.status === 'completed'),
      'the completion notice'
    );
    assert.equal(
      JSON.parse(readFileSync(join(h.f.home, 'tasks', `${taskId}.json`), 'utf8')).status,
      'completed'
    );
    assert.equal((await handle('tasks/get', { taskId })).status, 'completed');
    assert.equal(
      logged.filter(args => args[0] === 'tasks/terminal-marker').length,
      1,
      'logged once'
    );
  } finally {
    await h.cleanup();
  }
});

test('a young unreadable terminal marker is not overwritten until it ages', async t => {
  const h = await harness();
  try {
    t.mock.method(trafficLog, 'error', () => {});
    const { tasks, handle } = h.instance();
    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    const taskId = launch.task.taskId;
    const marker = join(h.f.home, 'tasks', `${taskId}.terminal`);
    const json = join(h.f.home, 'tasks', `${taskId}.json`);
    // A winner on a filesystem without hard links has created the marker but not yet written it.
    writeFileSync(marker, '');
    h.finish();
    await until(() => h.manager.store.get('observed').state === 'completed', 'the job finished');
    // Several 20 ms task polls run; none may overwrite while the marker is young.
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(
      JSON.parse(readFileSync(json, 'utf8')).status,
      'working',
      'a young marker is not overwritten'
    );
    const old = new Date(Date.now() - 60_000);
    utimesSync(marker, old, old);
    // The kept result is retried on the next read.
    await handle('tasks/get', { taskId });
    assert.equal(
      JSON.parse(readFileSync(json, 'utf8')).status,
      'completed',
      'the json is written once the marker ages'
    );
  } finally {
    await h.cleanup();
  }
});

test('a filesystem without hard links still claims the terminal marker exclusively', async t => {
  const h = await harness();
  const origLink = fs.linkSync;
  try {
    t.mock.method(trafficLog, 'error', () => {});
    const { tasks, handle } = h.instance();
    const launch = await tasks.call('codex_agent', { prompt: 'work' });
    const taskId = launch.task.taskId;
    (fs as any).linkSync = () => {
      throw Object.assign(new Error('no links'), { code: 'EPERM' });
    };
    syncBuiltinESMExports();
    h.finish();
    await until(
      () => h.notifications.some(n => n.params.status === 'completed'),
      'the completion notice'
    );
    assert.equal(
      JSON.parse(readFileSync(join(h.f.home, 'tasks', `${taskId}.terminal`), 'utf8')).status,
      'completed'
    );
    assert.equal((await handle('tasks/get', { taskId })).status, 'completed');
  } finally {
    (fs as any).linkSync = origLink;
    syncBuiltinESMExports();
    await h.cleanup();
  }
});

test('com.anthropic/agent-task is emitted only to Claude Code', async () => {
  const h = await harness();
  try {
    const { tasks } = h.instance();
    // A 2026-07-28 request names its client per request; a 2025 one only at initialize.
    const clientMeta = (name?: string) => ({
      'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL,
      ...(name ? { 'io.modelcontextprotocol/clientInfo': { name, version: '1' } } : {}),
    });
    const meta = async (name?: string) =>
      (await tasks.call('codex_agent', { prompt: 'work' }, clientMeta(name)))._meta;
    assert.equal(await meta(), undefined, 'a client that did not identify itself');
    assert.equal(await meta('codex-mcp-client'), undefined);
    assert.equal(await meta('raw-task-test'), undefined);
    const claude = await meta('claude-code');
    assert.equal(claude!['com.anthropic/agent-task'].kind, 'codex-agent');
    const legacy = await tasks.call(
      'codex_agent',
      { prompt: 'work' },
      {
        'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '1' },
      }
    );
    assert.equal(legacy._meta, undefined, 'a 2025 request is the client that initialized');
  } finally {
    await h.cleanup();
  }
});

test('tasks/list reports stored tasks without starting watchers or caching records', async () => {
  const h = await harness();
  try {
    const first = h.instance();
    const launch = await first.tasks.call('codex_agent', { prompt: 'work' });
    assert.equal(first.tasks.activeWatches(), 1, 'the launch observes its job');
    first.tasks.close();
    const { tasks, handle } = h.instance();
    assert.equal(tasks.activeWatches(), 0);
    const listed = (await handle('tasks/list', {})).tasks;
    assert.deepEqual(
      listed.map((task: any) => [task.taskId, task.status]),
      [[launch.task.taskId, 'working']]
    );
    assert.equal(tasks.activeWatches(), 0, 'listing starts no watcher');
    assert.equal(tasks.cachedTasks(), 0, 'listing caches no record');
    h.finish();
    assert.equal((await handle('tasks/get', { taskId: launch.task.taskId })).status, 'completed');
    assert.deepEqual(
      (await handle('tasks/list', {})).tasks.map((task: any) => task.status),
      ['completed']
    );
  } finally {
    await h.cleanup();
  }
});
