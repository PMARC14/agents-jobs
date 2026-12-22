import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { fixture, meta } from './test-helpers.js';
import {
  IDLE_PEEK_TTL_MS,
  JobStore,
  PEEK_TTL_MS,
  REASONING_COMPACT_BYTES,
  REASONING_MAX_BYTES,
  ReasoningWriter,
  SETTLED_TTL_MS,
  atomicWrite,
  hasNonWhitespace,
} from './store.js';
import { currentOwner, isAlive } from './proc.js';
import { lockTestHooks, withLock } from './lock.js';
import { readConfig } from './config.js';

test('config defaults, file settings and environment overrides are isolated', () => {
  const f = fixture();
  try {
    const defaults = readConfig({ AGENTS_JOBS_HOME: f.home });
    assert.equal(defaults.maxJobs, 8);
    assert.equal(defaults.wakeHold, true);
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({ maxJobs: 3, wakeHold: false, connectors: { agy: { enabled: false } } })
    );
    assert.equal(readConfig({ AGENTS_JOBS_HOME: f.home }).maxJobs, 3);
    const overridden = readConfig({ AGENTS_JOBS_HOME: f.home, AGENTS_JOBS_MAX: '2' });
    assert.equal(overridden.maxJobs, 2);
    assert.equal(overridden.wakeHold, false);
    assert.equal(overridden.connectors.agy.enabled, false);
    assert.deepEqual(defaults.connectors, {});
    assert.throws(() => readConfig({ AGENTS_JOBS_HOME: f.home, AGENTS_JOBS_MAX: '0' }));
  } finally {
    f.cleanup();
  }
});

test('agy conversation deletion is off by default and opt-in by config or environment', () => {
  const f = fixture();
  try {
    const home = { AGENTS_JOBS_HOME: f.home };
    assert.equal(readConfig(home).connectors.agy?.deleteConversations, undefined);
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({ connectors: { agy: { deleteConversations: true } } })
    );
    assert.equal(readConfig(home).connectors.agy.deleteConversations, true);
    assert.equal(
      readConfig({ ...home, AGENTS_JOBS_AGY_DELETE_CONVERSATIONS: '0' }).connectors.agy
        .deleteConversations,
      false
    );
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({ connectors: { agy: { deleteConversations: false } } })
    );
    assert.equal(readConfig(home).connectors.agy.deleteConversations, false);
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({ connectors: { agy: { deleteConversations: 'false' } } })
    );
    assert.throws(() => readConfig(home), /must be a boolean/);
    writeFileSync(join(f.home, 'config.json'), '{}');
    assert.equal(
      readConfig({ ...home, AGENTS_JOBS_AGY_DELETE_CONVERSATIONS: '1' }).connectors.agy
        .deleteConversations,
      true
    );
    assert.throws(
      () => readConfig({ ...home, AGENTS_JOBS_AGY_DELETE_CONVERSATIONS: 'maybe' }),
      /DELETE_CONVERSATIONS/
    );
  } finally {
    f.cleanup();
  }
});

test('store publishes complete JSON atomically to a concurrent reader, without temp files', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const owner = { pid: process.pid, startTime: 'atomic-store-test' };
  const job = meta(f.home, { owner });
  store.create(job, 'full prompt');
  const worker = new Worker(
    `
    const {workerData, parentPort} = require('node:worker_threads');
    const fs = require('node:fs');
    parentPort.postMessage('ready');
    try {
      for (let i=0; i<3000; i++) JSON.parse(fs.readFileSync(workerData, 'utf8'));
      parentPort.postMessage('done');
    } catch (error) { throw error; }
  `,
    { eval: true, workerData: join(store.dir(job.id), 'meta.json') }
  );
  const finished = new Promise<void>((resolveResult, reject) => {
    worker.on('error', reject);
    worker.on('exit', code => (code ? reject(new Error(`reader exit ${code}`)) : resolveResult()));
  });
  void finished.catch(() => {});
  try {
    await new Promise(resolveReady => worker.once('message', resolveReady));
    for (let i = 0; i < 100; i++)
      store.save({ ...job, error: 'x'.repeat(30000), exitCode: i }, owner);
    await finished;
    assert.equal(store.get(job.id).exitCode, 99);
    assert.equal(store.read(job.id, 'prompt'), 'full prompt');
    assert.equal(readdirSync(store.dir(job.id)).filter(name => name.endsWith('.tmp')).length, 0);
    assert.throws(() => store.save(job, { ...owner, startTime: 'reused-pid' }), /owner/);
    assert.throws(() => store.dir('../escape'), /Invalid/);
  } finally {
    await worker.terminate();
    await finished.catch(() => {});
    f.cleanup();
  }
});

test('prune removes only finished records older than seven days', () => {
  const f = fixture();
  try {
    const store = new JobStore(f.home);
    const old = Date.now() - 8 * 86400000;
    store.create(meta(f.home, { id: 'old', state: 'completed', finishedAt: old }), 'p');
    store.create(meta(f.home, { id: 'running', state: 'running', updatedAt: old }), 'p');
    store.create(meta(f.home, { id: 'paused', state: 'paused', updatedAt: old }), 'p');
    store.create(meta(f.home, { id: 'new', state: 'failed' }), 'p');
    store.prune();
    assert.equal(existsSync(store.dir('old')), false);
    assert.equal(store.list().length, 3);
  } finally {
    f.cleanup();
  }
});

test('prune honours a configured retention period', () => {
  const f = fixture();
  try {
    const store = new JobStore(f.home);
    const tenDays = Date.now() - 10 * 86400000;
    store.create(meta(f.home, { id: 'ten', state: 'completed', finishedAt: tenDays }), 'p');
    store.prune(Date.now(), 30);
    assert.equal(existsSync(store.dir('ten')), true);
    store.prune(Date.now(), 7);
    assert.equal(existsSync(store.dir('ten')), false);
  } finally {
    f.cleanup();
  }
});

test('prune removes every task for a pruned job and keeps tasks for retained jobs', () => {
  const f = fixture();
  try {
    const store = new JobStore(f.home);
    const old = Date.now() - 8 * 86400000;
    store.create(meta(f.home, { id: 'old', state: 'completed', finishedAt: old }), 'p');
    store.create(meta(f.home, { id: 'keep', state: 'completed' }), 'p');
    store.create(
      meta(f.home, { id: 'reserved', state: 'failed', reserved: true, finishedAt: old }),
      'p'
    );
    const dir = join(f.home, 'tasks');
    mkdirSync(dir);
    for (const [taskId, jobId] of [
      ['old-launch', 'old'],
      ['old-follow', 'old'],
      ['keep-task', 'keep'],
      ['reserved-task', 'reserved'],
    ]) {
      writeFileSync(join(dir, `${taskId}.json`), JSON.stringify({ taskId, jobId }));
      writeFileSync(
        join(dir, `${taskId}.terminal`),
        JSON.stringify({ taskId, jobId, status: 'completed' })
      );
    }
    store.prune();
    assert.deepEqual(readdirSync(dir).sort(), [
      'keep-task.json',
      'keep-task.terminal',
      'reserved-task.json',
      'reserved-task.terminal',
    ]);
    assert.equal(existsSync(store.dir('reserved')), true);
  } finally {
    f.cleanup();
  }
});

test('prune removes stale terminal-marker staging files and keeps fresh ones', () => {
  const f = fixture();
  try {
    const store = new JobStore(f.home);
    const dir = join(f.home, 'tasks');
    mkdirSync(dir);
    const stale = 'task-1.0b0f6f48-6b3c-4c1b-9f58-0a1b2c3d4e5f.tmp';
    const fresh = 'task-2.1c1f6f48-6b3c-4c1b-9f58-0a1b2c3d4e5f.tmp';
    writeFileSync(join(dir, stale), '{}');
    writeFileSync(join(dir, fresh), '{}');
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(join(dir, stale), old, old);
    store.prune();
    assert.deepEqual(readdirSync(dir), [fresh]);
  } finally {
    f.cleanup();
  }
});

test('paged reads preserve UTF-8 across stream chunks and bound returned characters', async () => {
  const f = fixture();
  try {
    const store = new JobStore(f.home);
    const job = meta(f.home);
    store.create(job, 'prompt');
    const text = 'x'.repeat(65530) + 'こんにちは 🌍\n' + 'y'.repeat(22000);
    atomicWrite(store.path(job.id, 'final'), text);
    const page = await store.page(job.id, 'final', 65528, 20000);
    assert.equal(page.text, text.slice(65528, 85528));
    assert.equal(page.total, text.length);
    assert.equal(page.text.length, 20000);
    assert.equal((await store.page(job.id, 'final', text.length + 1, 20000)).text, '');
  } finally {
    f.cleanup();
  }
});

test('exclusive lock serializes contenders and reclaims a dead or reused PID', async () => {
  const f = fixture();
  lockTestHooks.fileLock = true;
  try {
    const owner = await currentOwner();
    assert.equal(await isAlive(owner), true);
    assert.equal(await isAlive({ ...owner, startTime: 'wrong-start-time' }), false);
    writeFileSync(
      join(f.home, 'lock'),
      JSON.stringify({ ...owner, startTime: 'wrong-start-time' })
    );
    let running = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 5 }, () =>
        withLock(f.home, async () => {
          peak = Math.max(peak, ++running);
          await new Promise(resolveResult => setTimeout(resolveResult, 20));
          running--;
        })
      )
    );
    assert.equal(peak, 1);
    assert.equal(existsSync(join(f.home, 'lock')), false);
  } finally {
    lockTestHooks.fileLock = undefined;
    f.cleanup();
  }
});

test('peek rereads unfinished jobs each scan and finished ones only after a write or the settled TTL', () => {
  const f = fixture();
  try {
    const store = new JobStore(f.home);
    const put = (id: string, extra: Record<string, unknown>) => {
      mkdirSync(store.dir(id), { recursive: true });
      writeFileSync(
        join(store.dir(id), 'meta.json'),
        JSON.stringify(meta(f.home, { id, ...extra }))
      );
    };
    store.create(meta(f.home, { id: 'done', state: 'completed' }), 'prompt');
    store.create(meta(f.home, { id: 'held', state: 'failed', reserved: true }), 'prompt');
    store.create(meta(f.home, { id: 'live', state: 'running' }), 'prompt');
    const label = (at: number, id: string) => store.peek(at).find(job => job.id === id)?.label;
    const start = Date.now();
    store.peek(start);
    // Another server changes every record.
    put('done', { state: 'completed', label: 'new' });
    put('held', { state: 'failed', reserved: true, label: 'new' });
    put('live', { state: 'running', label: 'new' });
    const next = start + PEEK_TTL_MS;
    assert.equal(label(next, 'live'), 'new');
    assert.equal(label(next, 'held'), 'new', 'a reserved job is not settled');
    assert.notEqual(label(next, 'done'), 'new', 'a finished job is reused');
    assert.equal(store.list().find(job => job.id === 'done')?.label, 'new', 'list always reads');
    assert.equal(label(start + SETTLED_TTL_MS + PEEK_TTL_MS, 'done'), 'new');
    put('live', { state: 'completed', label: 'finished' });
    rmSync(store.dir('done'), { recursive: true });
    const later = start + SETTLED_TTL_MS + 3 * PEEK_TTL_MS;
    assert.equal(label(later, 'live'), 'finished');
    assert.equal(label(later, 'done'), undefined, 'a pruned job disappears');
    store.write({ ...store.get('live'), label: 'own write' });
    assert.equal(label(later + 1, 'live'), 'own write', 'own writes show at once');
  } finally {
    f.cleanup();
  }
});

test('explicit failure reasons outrank auth text and auth fallback matches whole words', async () => {
  const { failureReason } = await import('./store.js');
  const cases = {
    usage_limit: 'quota_exhausted',
    timeout: 'timeout',
    cancelled: 'cancelled',
    stalled: 'stalled',
    limit_reached: 'limit_reached',
    'kill-failed': 'kill_failed',
    owner_gone: 'lost',
    superseded: 'superseded',
  };
  for (const [reason, expected] of Object.entries(cases))
    assert.equal(
      failureReason(
        meta('unused', {
          state: 'failed',
          reason,
          error: 'API key usage limit; logging author designing',
        })
      ),
      expected
    );
  assert.equal(failureReason(meta('unused', { state: 'lost', error: 'auth error' })), 'lost');
  for (const error of ['logging', 'author', 'designing', 'assigning'])
    assert.equal(failureReason(meta('unused', { state: 'failed', error })), 'cli_error');
  for (const error of [
    'Please sign in',
    'login failed',
    'authentication failed',
    'unauthorized',
    'API key missing',
    'auth failed',
  ])
    assert.equal(failureReason(meta('unused', { state: 'failed', error })), 'auth');
});

test('list survives a job that disappears, is briefly locked, or is corrupt mid-scan', () => {
  const f = fixture();
  try {
    const store = new JobStore(f.home);
    for (const id of ['gone', 'busy', 'corrupt', 'fine']) store.create(meta(f.home, { id }), 'p');
    const get = store.get.bind(store);
    let busy = 0;
    store.get = (id: string) => {
      if (id === 'gone') throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      if (id === 'corrupt') throw new SyntaxError('Unexpected end of JSON input');
      if (id === 'busy' && busy++ === 0) throw Object.assign(new Error('busy'), { code: 'EPERM' });
      return get(id);
    };
    // A record that stays locked may be a running job, so the scan fails instead of hiding it.
    const locked = new JobStore(f.home);
    locked.get = () => {
      throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    };
    assert.throws(() => locked.list(), /locked/);
    assert.deepEqual(
      store
        .list()
        .map(job => job.id)
        .sort(),
      ['busy', 'fine']
    );
  } finally {
    f.cleanup();
  }
});

test('peek shares one idle scan per home and in-process writes clear it', () => {
  const f = fixture();
  const a = new JobStore(f.home);
  const b = new JobStore(f.home);
  assert.deepEqual(a.peek(), []);
  // A foreign write (raw file, as another server's) waits for the TTL; this process's writes do not.
  const foreign = meta(f.home, { id: 'foreign', state: 'queued' });
  mkdirSync(a.dir('foreign'), { recursive: true });
  writeFileSync(join(a.dir('foreign'), 'meta.json'), JSON.stringify(foreign));
  assert.deepEqual(b.peek(), [], 'shared with the other store on this home');
  assert.deepEqual(b.peek(Date.now() + PEEK_TTL_MS), [], 'an idle home is scanned less often');
  const later = Date.now() + IDLE_PEEK_TTL_MS;
  assert.equal(b.peek(later).length, 1, 'refreshed after the TTL');
  writeFileSync(
    join(a.dir('foreign'), 'meta.json'),
    JSON.stringify({ ...foreign, state: 'running' })
  );
  assert.equal(
    b.peek(later + PEEK_TTL_MS)[0].state,
    'running',
    'unfinished jobs keep the short TTL'
  );
  b.create(meta(f.home, { id: 'own', state: 'queued' }), 'prompt');
  assert.equal(a.peek(later + PEEK_TTL_MS + 1).length, 2, 'create clears the shared scan');
  const seen: string[] = [];
  const stop = a.onWrite(job => seen.push(job.id));
  b.write({ ...b.get('own'), state: 'running' });
  stop();
  assert.deepEqual(seen, ['own'], 'a write through one store reaches listeners on another');
});

test('a case-variant job id is unknown even where the filesystem is case-insensitive', () => {
  const f = fixture();
  try {
    const store = new JobStore(f.home);
    store.create(
      meta(f.home, { id: 'abcdef12-0000-4000-8000-000000000001', state: 'running' }),
      'p'
    );
    assert.throws(() => store.get('ABCDEF12-0000-4000-8000-000000000001'), {
      reason: 'unknown_job',
    });
    assert.equal(store.get('abcdef12-0000-4000-8000-000000000001').state, 'running');
  } finally {
    f.cleanup();
  }
});

test('ReasoningWriter stays crash-readable across appends and compacts on UTF-8 boundaries', async () => {
  const f = fixture();
  try {
    const path = join(f.home, 'reasoning');
    writeFileSync(path, '');
    const writer = new ReasoningWriter(path);
    // Crash between appends: without close() or settle(), every appended line is already readable.
    writer.append('first line');
    writer.append('second line with é and 🚀');
    assert.equal(readFileSync(path, 'utf8'), 'first line\nsecond line with é and 🚀\n');

    // Stay uncompacted between 256 KiB and 512 KiB.
    writer.append('a'.repeat(300 * 1024));
    assert.ok(statSync(path).size > REASONING_MAX_BYTES);
    assert.ok(statSync(path).size <= REASONING_COMPACT_BYTES);

    // Concurrent reader sees complete, valid UTF-8 across compaction.
    const reader = new Worker(
      `
      const {workerData, parentPort} = require('node:worker_threads');
      const fs = require('node:fs');
      parentPort.postMessage('ready');
      for (let i = 0; i < 500; i++) {
        const text = fs.readFileSync(workerData, 'utf8');
        if (text.includes('\\ufffd')) throw new Error('broken UTF-8 sequence');
      }
      parentPort.postMessage('done');
    `,
      { eval: true, workerData: path }
    );
    const done = new Promise<void>((resolve, reject) => {
      reader.on('error', reject);
      reader.on('exit', code => (code ? reject(new Error(`reader exit ${code}`)) : resolve()));
    });
    void done.catch(() => {});
    try {
      await new Promise(resolveReady => reader.once('message', resolveReady));
      // Straddle multi-byte characters across the 256 KiB cut boundary.
      const multi = 'é中🚀'.repeat(40 * 1024);
      writer.append(multi);
      const afterCompact = readFileSync(path, 'utf8');
      assert.ok(Buffer.byteLength(afterCompact, 'utf8') <= REASONING_MAX_BYTES);
      assert.ok(
        !afterCompact.includes('\ufffd'),
        'no replacement characters after UTF-8 compaction'
      );
      writer.append('tail-end');
      await done;
    } finally {
      await reader.terminate();
      await done.catch(() => {});
    }
    const compacted = readFileSync(path, 'utf8');
    assert.ok(Buffer.byteLength(compacted, 'utf8') <= REASONING_COMPACT_BYTES);
    assert.ok(!compacted.includes('\ufffd'), 'no replacement characters after append');
    assert.ok(compacted.endsWith('tail-end\n'));
    assert.equal(readdirSync(f.home).filter(name => name.endsWith('.tmp')).length, 0);

    // Between 256 KiB and 512 KiB compacts at settle().
    writer.append('b'.repeat(200 * 1024) + '\nfinal-marker');
    assert.ok(statSync(path).size > REASONING_MAX_BYTES);
    writer.settle();
    const settled = readFileSync(path, 'utf8');
    assert.ok(Buffer.byteLength(settled, 'utf8') <= REASONING_MAX_BYTES);
    assert.ok(settled.endsWith('final-marker\n'));
    writer.close();
  } finally {
    f.cleanup();
  }
});

test('hasNonWhitespace matches trim semantics without allocating huge files and save reads meta once', () => {
  const f = fixture();
  try {
    const empty = join(f.home, 'empty.txt');
    const spaces = join(f.home, 'spaces.txt');
    const unicodeSpaces = join(f.home, 'unicode-spaces.txt');
    const lateText = join(f.home, 'late-text.txt');
    writeFileSync(empty, '');
    writeFileSync(spaces, ' \t\r\n'.repeat(2500));
    // Place a 3-byte ideographic space (\u3000) across the 4096-byte chunk boundary.
    writeFileSync(unicodeSpaces, ' '.repeat(4095) + '\u3000\u00a0\ufeff' + ' \n'.repeat(500));
    writeFileSync(lateText, ' '.repeat(6000) + 'answer');
    assert.equal(hasNonWhitespace(empty), false);
    assert.equal(hasNonWhitespace(spaces), false);
    assert.equal(hasNonWhitespace(unicodeSpaces), false);
    assert.equal(hasNonWhitespace(lateText), true);

    const store = new JobStore(f.home);
    const owner = { pid: process.pid, startTime: 'save-once' };
    const job = meta(f.home, { id: 'save-once', owner });
    store.create(job, 'p');
    let gets = 0;
    const origGet = store.get.bind(store);
    store.get = id => {
      gets++;
      return origGet(id);
    };
    store.save({ ...job, label: 'updated' }, owner);
    assert.equal(gets, 1, 'store.save reads meta.json only once');
    store.get = origGet;
    writeFileSync(store.path(job.id, 'stdout'), 'some output');
    writeFileSync(store.path(job.id, 'final'), ' '.repeat(5000));
    store.write({ ...job, state: 'completed' });
    assert.equal(store.get(job.id).partial, true, 'whitespace-only final counts as blank');
    writeFileSync(store.path(job.id, 'final'), ' '.repeat(5000) + 'ok');
    store.write({ ...job, state: 'completed' });
    assert.equal(store.get(job.id).partial, undefined, 'non-blank final clears partial');
  } finally {
    f.cleanup();
  }
});
