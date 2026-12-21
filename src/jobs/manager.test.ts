import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';
import { JobManager } from './manager.js';
type ControlAck = { status: 'applied' | 'expired' | 'mismatch' | 'error' };
import { JobStore } from './store.js';
import type { JobMeta } from './connector.js';
import { currentOwner, isAlive, runCommand } from './proc.js';
import { createWorktree } from './worktree.js';
import { tryAcquireMutex, withLock } from './lock.js';
import { AgyConnector } from '../connectors/agy/agy.js';

async function passQuotaReset(manager: JobManager, jobs: { jobId: string }[]) {
  return withLock(manager.store.home, () => {
    const now = Date.now();
    manager.store.writePauses(
      manager.store.pauses().map(pause => ({ ...pause, resetAt: now - 1 }))
    );
    for (const job of jobs)
      manager.store.write({ ...manager.store.get(job.jobId), resetAt: now - 1 });
    return now;
  });
}

function fakeAgyConnector(script: string, resetAt: number) {
  const fake = fakeConnector(script, 'agy');
  const agy = new AgyConnector();
  return {
    ...fake,
    normalizeOptions: agy.normalizeOptions.bind(agy),
    quotaPauseScope: agy.quotaPauseScope.bind(agy),
    parse(line: string, stream: 'stdout' | 'stderr') {
      const event = fake.parse(line, stream);
      if (!event?.usageLimit) return event;
      const quota = agy.parse('Individual quota reached. Resets in 43h.', 'stderr')!;
      assert.equal(quota.usageLimit?.model, undefined);
      return { ...quota, usageLimit: { ...quota.usageLimit, resetAt } };
    },
  };
}

test('two managers own their jobs exclusively and share the machine limit across connectors', async () => {
  const f = fixture();
  const a = new JobManager(fakeConnector(f.script), f.config);
  const b = new JobManager(fakeConnector(f.script, 'agy'), f.config);
  const observer = new JobManager(fakeConnector(f.script), f.config);
  try {
    await Promise.all([a.initialize(), b.initialize(), observer.initialize()]);
    const log = join(f.home, 'runs');
    const one = await a.start({
      prompt: JSON.stringify({ log, waitMs: 1400 }),
      cwd: f.home,
      mode: 'write',
    });
    await until(() => a.store.get(one.jobId).state === 'running', 'first running');
    const two = await b.start({ prompt: JSON.stringify({ log, waitMs: 500 }), cwd: f.home });
    const three = await a.start({ prompt: JSON.stringify({ log, waitMs: 500 }), cwd: f.home });
    assert.equal(two.state, 'queued');
    assert.equal((await observer.result(one.jobId)).state, 'running');
    let peak = 0;
    await until(() => {
      const jobs = a.store.list();
      const slots = jobs.filter(job => job.reserved || job.state === 'running').length;
      peak = Math.max(peak, slots);
      assert.ok(slots <= 1, 'global limit is never exceeded');
      return [one, two, three].every(job => a.store.get(job.jobId).state === 'completed');
    }, 'three completions');
    assert.equal(peak, 1);
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
      'start',
      'end',
      'start',
      'end',
      'start',
      'end',
    ]);
    assert.equal((await a.result(one.jobId)).sessionId, 'fake-session');
  } finally {
    await Promise.all([a.dispose(), b.dispose(), observer.dispose()]);
    f.cleanup();
  }
});

test('cancel waits for exit, is idempotent, and timeout wins over a successful exit', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const job = await manager.start({ prompt: JSON.stringify({ waitMs: 10000 }), cwd: f.home });
    await until(() => manager.store.get(job.jobId).state === 'running');
    const identity = manager.store.get(job.jobId).process!;
    await manager.cancel(job.jobId);
    assert.equal((await manager.result(job.jobId)).state, 'killed');
    assert.equal(await isAlive(identity), false);
    await manager.cancel(job.jobId);
    assert.equal((await manager.result(job.jobId)).reason, 'cancelled');
    const timed = await manager.start({
      prompt: JSON.stringify({ waitMs: 10000 }),
      cwd: f.home,
      timeoutMin: 0.003,
    });
    await until(() => manager.store.get(timed.jobId).state === 'failed', 'timeout cleanup', 45000);
    const result = await manager.result(timed.jobId);
    assert.equal(result.state, 'failed');
    assert.equal(result.reason, 'timeout');
    assert.equal(await isAlive(manager.store.get(timed.jobId).process!), false);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('missing executable and invalid cwd fail asynchronously and free the reserved slot', async () => {
  const f = fixture();
  const connector = fakeConnector(f.script);
  const original = connector.build;
  connector.build = job =>
    job.label === 'missing'
      ? { exe: join(f.home, 'missing.exe'), args: [], stdin: job.prompt }
      : original(job);
  const manager = new JobManager(connector, f.config);
  try {
    const bad = await manager.start({ prompt: 'p', cwd: f.home, label: 'missing' });
    const cwd = await manager.start({ prompt: 'p', cwd: join(f.home, 'absent') });
    const good = await manager.start({ prompt: 'p', cwd: f.home });
    for (const job of [bad, cwd]) {
      const result = await manager.result(job.jobId, 10);
      assert.equal(result.state, 'failed');
      assert.equal(result.reason, 'spawn_error');
      assert.equal(manager.store.get(job.jobId).startedAt, undefined);
      assert.equal(manager.store.get(job.jobId).reserved, false);
    }
    assert.equal((await manager.result(good.jobId, 10)).state, 'completed');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('startup marks dead running and queued owners lost, preserves live owners and prunes', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const owner = await currentOwner();
  const dead = { ...owner, startTime: 'reused-pid' };
  for (const state of ['queued', 'running'] as const)
    store.create(meta(f.home, { id: state, state, owner: dead }), 'original');
  store.create(meta(f.home, { id: 'live', owner }), 'original');
  store.create(
    meta(f.home, { id: 'expired', state: 'completed', finishedAt: Date.now() - 8 * 86400000 }),
    'p'
  );
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    assert.equal(store.get('queued').state, 'lost');
    assert.equal(store.get('running').state, 'lost');
    assert.equal(store.get('live').state, 'queued');
    assert.equal((await manager.list()).length, 3);
    const requeued = await manager.requeue('queued');
    assert.equal(store.read(requeued.jobId, 'prompt'), 'original');
    assert.equal((await manager.result(requeued.jobId, 10)).state, 'completed');
    assert.equal(store.get('queued').state, 'lost');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('usage limits pause the connector queue and automatically retry after reset', async () => {
  const f = fixture();
  const resetAt = Date.now() + 60000;
  const manager = new JobManager(fakeConnector(f.script, 'codex', resetAt), f.config);
  try {
    const one = await manager.start({
      prompt: JSON.stringify({ limit: true, once: join(f.home, 'limited') }),
      cwd: f.home,
      model: 'gpt-6-sol',
    });
    const two = await manager.start({ prompt: 'second job', cwd: f.home, model: 'gpt-6-astra' });
    await until(() => manager.store.get(one.jobId).state === 'paused', 'usage pause');
    assert.equal(manager.store.get(one.jobId).resetAt, resetAt);
    await until(() => manager.store.get(two.jobId).state === 'paused', 'queued pause');
    assert.equal(manager.store.pauses()[0].model, undefined);
    assert.equal(manager.store.pauses()[0].scope, undefined);
    // Pass the reset only after both pauses were observed; process startup can exceed a short reset under load.
    await withLock(f.home, () => {
      manager.store.writePauses(
        manager.store.pauses().map(pause => ({ ...pause, resetAt: Date.now() - 1 }))
      );
      for (const job of [one, two])
        manager.store.write({ ...manager.store.get(job.jobId), resetAt: Date.now() - 1 });
    });
    await until(
      () => [one, two].every(job => manager.store.get(job.jobId).state === 'completed'),
      'reset retries'
    );
    assert.equal((await manager.result(two.jobId)).final, 'second job');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

for (const [model, peer, scope] of [['claude-opus-5-5-high', 'claude-sonnet-5-5-high', '3p']]) {
  test(`a model-less agy ${scope} limit pauses its group while Helium launches`, async () => {
    const f = fixture();
    const resetAt = Date.now() + 60000;
    const manager = new JobManager(fakeAgyConnector(f.script, resetAt), f.config);
    try {
      const source = await manager.start({ cwd: f.home, model, prompt: '{"limit":true}' });
      const blocked = await manager.start({ cwd: f.home, model: peer, prompt: 'blocked' });
      const helium = await manager.start({
        cwd: f.home,
        model: 'gemini-helium-high',
        prompt: 'helium',
      });
      const other = await manager.start({
        cwd: f.home,
        model: 'gemini-4-carbon-high',
        prompt: 'other group',
      });
      const gpt = await manager.start({ cwd: f.home, model: 'gpt-oss-120b-medium', prompt: 'gpt' });
      await until(() => manager.store.get(source.jobId).state === 'paused');
      await until(() => manager.store.get(blocked.jobId).state === 'paused');
      assert.equal((await manager.result(helium.jobId, 10)).state, 'completed');
      assert.equal((await manager.result(other.jobId, 10)).state, 'completed');
      await until(
        () => manager.store.get(gpt.jobId).state === (scope === '3p' ? 'paused' : 'completed')
      );
      assert.equal(manager.store.get(blocked.jobId).resetAt, resetAt);
      assert.equal(manager.store.get(source.jobId).pauseModel, model);
      assert.deepEqual(
        manager.store.pauses().map(p => p.scope),
        [scope],
        'unrelated successes retain the pause'
      );
    } finally {
      await manager.dispose();
      f.cleanup();
    }
  });
}

test('agy group pauses expire at resetAt and both source and peer retry', async () => {
  const f = fixture();
  const resetAt = Date.now() + 60000;
  const manager = new JobManager(fakeAgyConnector(f.script, resetAt), f.config);
  try {
    const source = await manager.start({
      cwd: f.home,
      model: 'gemini-4-carbon-high',
      prompt: JSON.stringify({ limit: true, once: join(f.home, 'limited') }),
    });
    const peer = await manager.start({ cwd: f.home, model: 'gemini-4-carbon-low', prompt: 'peer' });
    await until(() => manager.store.get(peer.jobId).state === 'paused');
    assert.ok(Date.now() < resetAt);
    assert.equal(manager.store.get(peer.jobId).startedAt, undefined);
    const passedAt = await passQuotaReset(manager, [source, peer]);
    await until(() => [source, peer].every(j => manager.store.get(j.jobId).state === 'completed'));
    assert.ok(manager.store.get(peer.jobId).startedAt! >= passedAt);
    assert.deepEqual(manager.store.pauses(), []);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('legacy model-less agy pauses block every group until reset', async () => {
  const f = fixture();
  const resetAt = Date.now() + 60000;
  const manager = new JobManager(fakeAgyConnector(f.script, resetAt), f.config);
  manager.store.writePauses([{ connector: 'agy', resetAt, since: Date.now() }]);
  try {
    const jobs: { jobId: string }[] = [];
    for (const model of ['gemini-4-carbon-high', 'gemini-helium-high', 'claude-opus-5-5-high'])
      jobs.push(await manager.start({ cwd: f.home, model, prompt: model }));
    await until(() => jobs.every(j => manager.store.get(j.jobId).state === 'paused'));
    for (const job of jobs) assert.equal(manager.store.get(job.jobId).startedAt, undefined);
    const passedAt = await passQuotaReset(manager, jobs);
    await until(() => jobs.every(j => manager.store.get(j.jobId).state === 'completed'));
    for (const job of jobs) assert.ok(manager.store.get(job.jobId).startedAt! >= passedAt);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a successful agy retry lifts its shared group pause and preserves other groups', async () => {
  const f = fixture();
  const manager = new JobManager(fakeAgyConnector(f.script, Date.now() + 60000), f.config);
  const since = Date.now() - 1000;
  manager.store.writePauses(['gem', '3p'].map(scope => ({ connector: 'agy', scope, since })));
  manager.store.create(
    meta(f.home, {
      id: 'opus',
      connector: 'agy',
      model: 'claude-opus-5-5-high',
      state: 'paused',
      reason: 'usage_limit',
    }),
    'retry'
  );
  try {
    const retried = await manager.requeue('opus', 'claude-sonnet-5-5-high');
    assert.equal((await manager.result(retried.jobId, 10)).state, 'completed');
    assert.deepEqual(
      manager.store.pauses().map(p => p.scope),
      ['gem']
    );
    const gpt = await manager.start({ cwd: f.home, model: 'gpt-oss-120b-medium', prompt: 'ok' });
    assert.equal((await manager.result(gpt.jobId, 10)).state, 'completed');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('hourly idle retention waits for the machine lock before pruning', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    manager.store.create(
      meta(f.home, { id: 'old', state: 'failed', finishedAt: Date.now() - 8 * 86400000 }),
      'old'
    );
    const scheduler = manager['scheduler'];
    let pending: Promise<void> | undefined;
    await withLock(f.home, async () => {
      scheduler['lastPrune'] = 0;
      pending = scheduler.tick();
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(existsSync(manager.store.dir('old')), 'another job mutation still holds the lock');
    });
    await pending;
    assert.equal(existsSync(manager.store.dir('old')), false);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('saved pauses survive restart and can be handed to the sibling connector unowned', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  store.create(
    meta(f.home, {
      id: 'paused',
      owner: { pid: process.pid, startTime: 'old-owner' },
      state: 'paused',
      reason: 'usage_limit',
    }),
    'saved full prompt'
  );
  // Without a saved pause the queue resumes the job itself, racing the requeue on slow machines.
  store.writePauses([{ connector: 'codex', since: Date.now(), resetAt: Date.now() + 3_600_000 }]);
  const a = new JobManager(fakeConnector(f.script), f.config);
  const b = new JobManager(fakeConnector(f.script, 'agy'), f.config);
  try {
    await a.initialize();
    assert.equal(store.get('paused').state, 'paused');
    const queued = await a.requeue('paused', 'another-model', 'agy');
    assert.equal(store.get(queued.jobId).owner, undefined);
    await b.initialize();
    const result = await b.result(queued.jobId, 10);
    assert.equal(result.state, 'completed');
    // A different connector gets a hand-off summary ahead of the saved prompt.
    assert.match(
      result.final,
      /^## Hand-off from job paused \(codex\)[\s\S]*## Task\nsaved full prompt$/
    );
    assert.equal(store.get(queued.jobId).connector, 'agy');
  } finally {
    await Promise.all([a.dispose(), b.dispose()]);
    f.cleanup();
  }
});

test('result prefers -o output, caps text, and read pages recover the remainder', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const text = 'x'.repeat(25000) + 'tail';
    const job = await manager.start({
      prompt: JSON.stringify({ final: text, file: true }),
      cwd: f.home,
    });
    const result = await manager.result(job.jobId, 10);
    assert.equal(result.state, 'completed');
    assert.equal(result.final.length, 20000);
    assert.equal(result.truncated, true);
    assert.equal(result.finalPath, manager.store.path(job.jobId, 'final'));
    const rest = await manager.read(job.jobId, 'final', 20000, 20000);
    assert.equal(result.final + rest.text, text);
    assert.equal(rest.total, text.length);
    assert.equal((await manager.read(job.jobId, 'prompt', 0, 50000)).text.length, 20000);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('store failure after spawn kills the worker, keeps a failed record and frees the queue', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  const save = manager.store.save.bind(manager.store);
  let failed = false;
  manager.store.save = (job, owner) => {
    if (job.state === 'running' && !failed) {
      failed = true;
      throw new Error('simulated disk error');
    }
    save(job, owner);
  };
  try {
    const bad = await manager.start({ prompt: JSON.stringify({ waitMs: 10000 }), cwd: f.home });
    const good = await manager.start({ prompt: 'good', cwd: f.home });
    assert.equal((await manager.result(bad.jobId, 10)).state, 'failed');
    assert.equal(manager.store.get(bad.jobId).reserved, false);
    assert.equal((await manager.result(good.jobId, 10)).state, 'completed');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('unavailable or disabled CLI fails start immediately with an install hint', async () => {
  const f = fixture();
  const connector = fakeConnector(f.script);
  connector.detect = async () => ({ available: false, reason: 'Install fake CLI and sign in' });
  const manager = new JobManager(connector, f.config);
  try {
    await assert.rejects(() => manager.start({ prompt: 'p', cwd: f.home }), /Install/);
    assert.equal(manager.store.list().length, 0);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('failed orphan cleanup keeps the slot and cleanup identities until termination is confirmed', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const dead = { ...(await currentOwner()), startTime: 'reused-pid' };
  const root = { pid: 424242, startTime: '1' };
  const child = { pid: 424243, startTime: '2' };
  store.create(
    meta(f.home, {
      id: 'orphan',
      state: 'running',
      reserved: true,
      owner: dead,
      process: root,
      descendants: [child],
    }),
    'p'
  );
  let terminated = false;
  const attempts: unknown[] = [];
  const manager = new JobManager(fakeConnector(f.script), f.config, undefined, {
    async killTree(rootIdentity, children) {
      attempts.push([rootIdentity, children]);
      if (!terminated) throw new Error('kill-failed: processes in the tree are still alive');
    },
  });
  try {
    await manager.initialize();
    const orphan = store.get('orphan');
    assert.equal(orphan.state, 'lost');
    assert.equal(orphan.reserved, true);
    assert.deepEqual(orphan.process, root);
    assert.deepEqual(orphan.descendants, [child]);
    await assert.rejects(() => manager.requeue('orphan'), /still alive/);
    const next = await manager.start({ prompt: 'next', cwd: f.home });
    await (manager as any).scheduler.tick();
    assert.equal(
      store.get(next.jobId).state,
      'queued',
      'the orphan still counts against the limit'
    );
    terminated = true;
    await until(() => store.get('orphan').reserved === false, 'cleanup retried');
    assert.deepEqual(attempts.at(-1), [root, [child]]);
    assert.equal((await manager.result(next.jobId, 10)).state, 'completed');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('requeue revalidates the original under the lock and cannot clobber a job promoted meanwhile', async () => {
  const f = fixture();
  const connector = fakeConnector(f.script, 'codex', Date.now() + 60000);
  const manager = new JobManager(connector, f.config);
  try {
    const one = await manager.start({ prompt: JSON.stringify({ limit: true }), cwd: f.home });
    await until(() => manager.store.get(one.jobId).state === 'paused', 'usage pause');
    const before = manager.store.list().length;
    const detect = connector.detect.bind(connector);
    connector.detect = async () => {
      // Reset-time promotion wins the race while requeue awaits availability.
      connector.detect = detect;
      manager.store.write({ ...manager.store.get(one.jobId), state: 'running', reserved: true });
      return detect();
    };
    await assert.rejects(() => manager.requeue(one.jobId), /Only paused/);
    assert.equal(manager.store.list().length, before, 'no replacement job is created');
    const original = manager.store.get(one.jobId);
    assert.equal(original.state, 'running');
    assert.equal(original.reserved, true);
    assert.notEqual(original.pauseCleared, true);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('handing the only paused job to another connector does not lift the quota pause', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script, 'codex', Date.now() + 60000), f.config);
  try {
    const one = await manager.start({ prompt: JSON.stringify({ limit: true }), cwd: f.home });
    await until(() => manager.store.get(one.jobId).state === 'paused', 'usage pause');
    const handed = await manager.requeue(one.jobId, undefined, 'agy');
    assert.equal(manager.store.get(handed.jobId).connector, 'agy');
    const two = await manager.start({ prompt: 'second', cwd: f.home });
    await until(() => manager.store.get(two.jobId).state === 'paused', 'new job pauses', 8000);
    assert.equal(manager.store.get(two.jobId).reason, 'usage_limit');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a manual requeue on the same connector bypasses the pause, and its success lifts it', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script, 'codex', Date.now() + 60000), f.config);
  try {
    const one = await manager.start({
      prompt: JSON.stringify({ limit: true, once: join(f.home, 'limited') }),
      cwd: f.home,
    });
    await until(() => manager.store.get(one.jobId).state === 'paused', 'usage pause');
    const again = await manager.requeue(one.jobId);
    assert.equal((await manager.result(again.jobId, 10)).state, 'completed');
    await until(() => manager.store.pauses().length === 0, 'pause lifted by the success');
    const next = await manager.start({ prompt: 'after', cwd: f.home });
    assert.equal((await manager.result(next.jobId, 10)).state, 'completed');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('collect refuses to remove a worktree that a requeued replacement still uses', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const root = join(f.home, 'repo');
    mkdirSync(root);
    const git = (...args: string[]) => runCommand('git', args, root);
    await git('init');
    await git('config', 'user.email', 'agents-jobs-test@example.invalid');
    await git('config', 'user.name', 'Agent jobs tests');
    await git('config', 'commit.gpgsign', 'false');
    writeFileSync(join(root, 'tracked.txt'), 'base\n');
    await git('add', '-A');
    await git('commit', '-m', 'base');
    const worktree = await createWorktree(root, 'shared', 'shared-wt', 'codex');
    const mine = {
      owner: await currentOwner(),
      managerId: (manager as unknown as { id: string }).id,
    };
    const store = manager.store;
    store.create(meta(f.home, { id: 'orig', state: 'failed', worktree, ...mine }), 'p');
    store.create(
      meta(f.home, {
        id: 'repl',
        state: 'running',
        reserved: true,
        requeuedFrom: 'orig',
        worktree,
        ...mine,
      }),
      'p'
    );
    await assert.rejects(() => manager.collect('orig', 'worktree'), /still uses this worktree/);
    assert.equal(existsSync(worktree.path), true);
    assert.notEqual(store.get('orig').worktree?.removed, true);
    store.write({ ...store.get('repl'), state: 'completed', reserved: false });
    const result = await manager.collect('orig', 'worktree');
    assert.equal(result.removed, true);
    assert.equal(existsSync(worktree.path), false);
    assert.equal(store.get('repl').worktree?.removed, true, 'every job sharing it is updated');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a final answer after an intermediate error completes the job (agy read mode answers on turn 2)', async () => {
  const f = fixture();
  const base = fakeConnector(f.script);
  // The fake worker writes opts.stderr first, then the final answer on stdout.
  let sawError = false;
  const gate = join(f.home, 'release-answer');
  const connector = {
    ...base,
    parse(line: string, stream: 'stdout' | 'stderr') {
      if (stream === 'stderr' && line.includes('empty turn')) {
        sawError = true;
        return { error: 'agy produced no response' };
      }
      return base.parse(line, stream);
    },
  };
  const manager = new JobManager(connector, f.config);
  try {
    const { jobId } = await manager.start({
      prompt: JSON.stringify({ stderr: 'empty turn\n', final: 'the review', gate }),
      cwd: f.home,
    });
    await until(() => sawError, 'intermediate error', 60000);
    writeFileSync(gate, '');
    await until(() => manager.store.get(jobId).state === 'completed', 'job end', 60000);
    const result = await manager.result(jobId);
    assert.equal(result.state, 'completed');
    assert.equal(result.final, 'the review');
  } finally {
    await manager.dispose?.();
    f.cleanup();
  }
});

test('extending a quota pause preserves event identity and lifting it releases peers', async () => {
  const f = fixture();
  f.config.maxJobs = 0;
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const job = meta(f.home, {
      state: 'paused',
      reason: 'usage_limit',
      resetAt: Date.now() - 1,
      owner: (manager as any).owner,
      managerId: (manager as any).id,
    });
    manager.store.create(job, 'p');
    const seq = manager.store.get(job.id).seq;
    writeFileSync(join(manager.store.dir(job.id), 'collected'), '1');
    const resetAt = Date.now() + 60000;
    manager.store.writePauses([{ connector: 'codex', since: Date.now(), resetAt }]);
    await (manager as any).scheduler.promote();
    assert.equal(manager.store.get(job.id).state, 'paused');
    assert.equal(manager.store.get(job.id).resetAt, resetAt);
    assert.equal(manager.store.get(job.id).seq, seq);
    assert.equal(existsSync(join(manager.store.dir(job.id), 'collected')), true);
    manager.store.writePauses([]);
    await (manager as any).scheduler.promote();
    assert.equal(manager.store.get(job.id).state, 'queued');
    assert.equal(manager.store.get(job.id).resetAt, undefined);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('retention forgets a pruned session only when no remaining record names it', async () => {
  const f = fixture();
  const forgotten: string[] = [];
  const connector = {
    ...fakeConnector(f.script),
    forgetSession: (id: string) => void forgotten.push(id),
  };
  const old = Date.now() - 8 * 86400000;
  const store = new JobStore(f.home);
  store.create(
    meta(f.home, { id: 'gone', state: 'completed', sessionId: 's-gone', finishedAt: old }),
    'p'
  );
  store.create(
    meta(f.home, { id: 'gone-twice', state: 'failed', sessionId: 's-gone', finishedAt: old }),
    'p'
  );
  store.create(
    meta(f.home, { id: 'shared', state: 'completed', sessionId: 's-shared', finishedAt: old }),
    'p'
  );
  store.create(
    meta(f.home, {
      id: 'follow-up',
      state: 'completed',
      sessionId: 's-shared',
      resumeSession: 's-shared',
    }),
    'p'
  );
  store.create(
    meta(f.home, {
      id: 'other-cli',
      state: 'completed',
      connector: 'agy',
      sessionId: 's-agy',
      finishedAt: old,
    }),
    'p'
  );
  store.create(
    meta(f.home, {
      id: 'user-session',
      state: 'completed',
      sessionId: 's-user',
      resumeSession: 's-user',
      finishedAt: old,
    }),
    'p'
  );
  store.create(
    meta(f.home, {
      id: 'job-chain',
      state: 'completed',
      sessionId: 's-chain',
      resumeSession: 's-chain',
      ownSession: true,
      finishedAt: old,
    }),
    'p'
  );
  const manager = new JobManager(connector, {
    ...f.config,
    connectors: { ...f.config.connectors, codex: { deleteConversations: true } },
  });
  try {
    await manager.initialize();
    assert.deepEqual(
      forgotten.sort(),
      ['s-chain', 's-gone'],
      'once per job-started session; never a resumed user session or one a kept job resumes'
    );
    assert.ok(existsSync(manager.store.dir('follow-up')));
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('retention keeps native conversations unless deleteConversations is enabled', async () => {
  const f = fixture();
  const forgotten: string[] = [];
  const connector = {
    ...fakeConnector(f.script),
    forgetSession: (id: string) => void forgotten.push(id),
  };
  const store = new JobStore(f.home);
  store.create(
    meta(f.home, {
      id: 'old',
      state: 'completed',
      sessionId: 's-old',
      ownSession: true,
      finishedAt: Date.now() - 8 * 86400000,
    }),
    'p'
  );
  const manager = new JobManager(connector, f.config);
  try {
    await manager.initialize();
    assert.equal(existsSync(manager.store.dir('old')), false, 'the job record is still pruned');
    assert.deepEqual(forgotten, []);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('agy forgets only its own conversation and brain files for a valid session ID', () => {
  const f = fixture();
  try {
    const dataDir = join(f.home, 'agy-data');
    const id = '0103d00a-34bc-4d51-a48f-145c59ccf7e8';
    const keep = '010970f0-4555-4654-9ca3-c17ac1fca946';
    mkdirSync(join(dataDir, 'conversations'), { recursive: true });
    for (const name of [id, keep]) {
      writeFileSync(join(dataDir, 'conversations', `${name}.db`), 'x');
      mkdirSync(join(dataDir, 'brain', name, 'scratch'), { recursive: true });
    }
    writeFileSync(join(dataDir, 'conversations', `${id}.db-wal`), 'x');
    const agy = new AgyConnector({ dataDir });
    agy.forgetSession('../brain');
    agy.forgetSession('not-a-session');
    assert.ok(existsSync(join(dataDir, 'brain')));
    agy.forgetSession(id);
    assert.equal(existsSync(join(dataDir, 'conversations', `${id}.db`)), false);
    assert.equal(existsSync(join(dataDir, 'conversations', `${id}.db-wal`)), false);
    assert.equal(existsSync(join(dataDir, 'brain', id)), false);
    assert.ok(existsSync(join(dataDir, 'conversations', `${keep}.db`)));
    assert.ok(existsSync(join(dataDir, 'brain', keep)));
  } finally {
    f.cleanup();
  }
});

test('a job that resumes a session no job started does not own it', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    manager.store.create(
      meta(f.home, { id: 'started', state: 'completed', sessionId: 'job-made', ownSession: true }),
      'p'
    );
    const mine = await manager.start({ prompt: 'p', cwd: f.home, resumeSession: 'job-made' });
    const user = await manager.start({ prompt: 'p', cwd: f.home, resumeSession: 'users-own' });
    const fresh = await manager.start({ prompt: 'p', cwd: f.home });
    assert.equal(manager.store.get(mine.jobId).ownSession, true);
    assert.equal(manager.store.get(user.jobId).ownSession, false);
    assert.equal(manager.store.get(fresh.jobId).ownSession, true);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('another server stops a running job through its owner and ends a queued one directly', async () => {
  const f = fixture();
  const owner = new JobManager(fakeConnector(f.script), f.config);
  const other = new JobManager(fakeConnector(f.script), f.config);
  try {
    await owner.initialize();
    await other.initialize();
    const gate = join(f.home, 'gate');
    const running = await owner.start({ prompt: JSON.stringify({ gate }), cwd: f.home });
    await until(() => owner.store.get(running.jobId).state === 'running');
    const queued = await owner.start({ prompt: JSON.stringify({ gate }), cwd: f.home });
    assert.equal(owner.store.get(queued.jobId).state, 'queued', 'one slot: the second job waits');
    const ended = (await other.cancel(queued.jobId)) as { state: string };
    assert.equal(ended.state, 'killed');
    const stopped = (await other.cancel(running.jobId)) as { state: string };
    assert.equal(stopped.state, 'killed');
    assert.equal(owner.store.get(running.jobId).reason, 'cancelled');
    const control = join(owner.store.dir(running.jobId), 'control');
    assert.deepEqual(
      readdirSync(control).filter(name => !name.endsWith('.ack.json')),
      [],
      'the owner consumed the request'
    );
  } finally {
    await owner.dispose();
    await other.dispose();
    f.cleanup();
  }
});

test('another server delivers a mailbox approval decision to the worker', async () => {
  const f = fixture();
  const connector = () => ({ ...fakeConnector(f.script, 'agy'), approvalMailbox: true });
  const owner = new JobManager(connector(), f.config);
  const other = new JobManager(connector(), f.config);
  try {
    await owner.initialize();
    await other.initialize();
    const gate = join(f.home, 'gate');
    const { jobId } = await owner.start({
      prompt: JSON.stringify({ gate }),
      cwd: f.home,
      mode: 'write',
      approvals: 'on-request',
    });
    await until(() => owner.store.get(jobId).state === 'running');
    const dir = owner.store.dir(jobId);
    const mutex = await tryAcquireMutex(join(dir, 'approval.lock'), dir);
    assert.ok(mutex, 'simulated live publisher holds approval.lock');
    try {
      writeFileSync(
        join(dir, 'approval.json'),
        JSON.stringify({
          id: 'a1',
          kind: 'commandExecution',
          summary: 'Bash: ls',
          requestedAt: Date.now(),
          timeoutMs: 60000,
        })
      );
      await until(() => owner.store.get(jobId).pendingApproval?.id === 'a1');
      await assert.rejects(other.respond(jobId, 'accept'), /approvalId is required/);
      await assert.rejects(
        other.respond(jobId, 'accept', 'a0'),
        /does not match the pending approval a1/
      );
      assert.equal(
        existsSync(join(dir, 'answer-approval-a1.json')),
        false,
        'a refused decision writes no answer'
      );
      assert.deepEqual(await other.respond(jobId, 'accept', 'a1'), { responded: true });
      const { readAnswerFile } = await import('./question-claim.js');
      assert.equal(readAnswerFile(join(dir, 'answer-approval-a1.json')), 'accept');
      assert.equal(
        owner.store.get(jobId).pendingApproval,
        undefined,
        'a follow right after the answer cannot see the answered approval again'
      );
    } finally {
      await mutex.release();
    }
    writeFileSync(gate, '');
  } finally {
    await owner.dispose();
    await other.dispose();
    f.cleanup();
  }
});

test('a foreign answer returns only after the owner cleared the question', async () => {
  const f = fixture();
  const other = new JobManager(fakeConnector(f.script), f.config);
  try {
    await other.initialize();
    const jobId = 'foreign-answered',
      qid = 'q-foreign';
    const owner = await currentOwner();
    const running = meta(f.home, {
      id: jobId,
      state: 'running',
      owner,
      managerId: 'someone-else',
      awaitingInput: { qid, question: 'q?', askedAt: Date.now() },
    });
    other.store.create(running, 'fake');
    writeFileSync(
      join(other.store.dir(jobId), 'question.json'),
      JSON.stringify({ id: qid, question: 'q?', askedAt: Date.now() })
    );
    // Stands in for the owning server's sampler, which clears the input about 500 ms after the answer.
    const clear = setTimeout(
      () => other.store.save({ ...running, awaitingInput: undefined }, owner),
      600
    );
    try {
      assert.deepEqual(await other.respond(jobId, { answer: 'yes', qid }), {
        responded: true,
        qid,
      });
    } finally {
      clearTimeout(clear);
    }
    assert.equal(
      other.store.get(jobId).awaitingInput,
      undefined,
      'respond returns after the input is cleared'
    );
  } finally {
    await other.dispose();
    f.cleanup();
  }
});

test('a stale stop request is acked expired, removed and not applied', async () => {
  const f = fixture();
  const owner = new JobManager(fakeConnector(f.script), f.config);
  try {
    await owner.initialize();
    const gate = join(f.home, 'gate');
    const { jobId } = await owner.start({ prompt: JSON.stringify({ gate }), cwd: f.home });
    await until(() => owner.store.get(jobId).state === 'running');
    const control = join(owner.store.dir(jobId), 'control', 'void.json');
    mkdirSync(dirname(control), { recursive: true });
    const target = {
      owner: owner.store.get(jobId).owner,
      managerId: owner.store.get(jobId).managerId,
    };
    writeFileSync(
      control,
      JSON.stringify({
        id: 'void',
        kind: 'stop',
        targetOwner: target,
        requestedAt: Date.now() - 600_000,
        expiresAt: Date.now() - 1000,
      })
    );
    await until(() => !existsSync(control));
    assert.equal(
      JSON.parse(readFileSync(join(dirname(control), 'void.ack.json'), 'utf8')).status,
      'expired'
    );
    assert.equal(owner.store.get(jobId).state, 'running', 'a void request does not stop the job');
    writeFileSync(gate, '');
    await until(() => owner.store.get(jobId).state === 'completed');
  } finally {
    await owner.dispose();
    f.cleanup();
  }
});

/** A running job whose owner is another manager of this process, so every request goes through the control folder. */
async function foreignRunning(
  f: ReturnType<typeof fixture>,
  other: JobManager,
  id: string,
  extra: Partial<JobMeta> = {}
) {
  const owner = await currentOwner();
  other.store.create(
    meta(f.home, { id, state: 'running', owner, managerId: 'someone-else', ...extra }),
    'fake'
  );
  return join(other.store.dir(id), 'control');
}
const approval = { id: 'a1', kind: 'command', summary: 'run it', requestedAt: Date.now() };

/** Stands in for the owning server: answers each request in order with the given statuses. */
function standIn(dir: string, statuses: ControlAck['status'][]) {
  const answered = new Set<string>();
  const poll = setInterval(() => {
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter(
        name => name.endsWith('.json') && !name.endsWith('.ack.json')
      );
    } catch {
      return;
    }
    for (const name of names) {
      const id = name.slice(0, -5);
      if (answered.has(id)) continue;
      const status = statuses[answered.size] ?? 'applied';
      answered.add(id);
      writeFileSync(
        join(dir, `${id}.ack.json`),
        JSON.stringify({
          id,
          status,
          error: status === 'error' ? 'boom' : undefined,
          ackedAt: Date.now(),
        })
      );
      unlinkSync(join(dir, name));
    }
  }, 50);
  return () => clearInterval(poll);
}

test('H5: a foreign stop and two approvals are answered each by its own ack', async () => {
  const f = fixture();
  const owner = new JobManager(fakeConnector(f.script), f.config);
  const other = new JobManager(fakeConnector(f.script), f.config);
  try {
    await owner.initialize();
    await other.initialize();
    const gate = join(f.home, 'gate');
    const { jobId } = await owner.start({ prompt: JSON.stringify({ gate }), cwd: f.home });
    await until(() => owner.store.get(jobId).state === 'running');
    const request = (approvalId: string) =>
      (other as any).supervisor.requestControl(
        jobId,
        { kind: 'approval', approvalId, decision: 'accept' },
        30000,
        'timed out'
      );
    const results = await Promise.allSettled([request('x1'), request('x2'), other.cancel(jobId)]);
    // The approvals are not pending on the owner: each gets its own refusal instead of a clobbered request.
    assert.deepEqual(
      results
        .slice(0, 2)
        .map(result => result.status === 'fulfilled' && (result.value as ControlAck).status),
      ['expired', 'expired']
    );
    assert.equal(results[2].status, 'fulfilled', 'the stop was not lost');
    assert.equal(owner.store.get(jobId).reason, 'cancelled');
    assert.deepEqual(
      readdirSync(join(owner.store.dir(jobId), 'control')),
      [],
      'every request was consumed and every ack collected'
    );
  } finally {
    await owner.dispose();
    await other.dispose();
    f.cleanup();
  }
});

test('H5: an expired approval reports expired through the ack, an applied one responded', async () => {
  const f = fixture();
  const other = new JobManager(fakeConnector(f.script), f.config);
  try {
    await other.initialize();
    const dir = await foreignRunning(f, other, 'foreign-approval', { pendingApproval: approval });
    const stop = standIn(dir, ['expired', 'applied', 'error']);
    try {
      assert.deepEqual(await other.respond('foreign-approval', 'accept', approval.id), {
        responded: false,
        expired: true,
      });
      assert.deepEqual(await other.respond('foreign-approval', 'accept', approval.id), {
        responded: true,
      });
      await assert.rejects(other.respond('foreign-approval', 'accept', approval.id), /boom/);
    } finally {
      stop();
    }
  } finally {
    await other.dispose();
    f.cleanup();
  }
});

test('H5: a stale request is acked expired and not applied; one for another owner is ignored', async () => {
  const f = fixture();
  const owner = new JobManager(fakeConnector(f.script), f.config);
  try {
    await owner.initialize();
    const gate = join(f.home, 'gate');
    const { jobId } = await owner.start({ prompt: JSON.stringify({ gate }), cwd: f.home });
    await until(() => owner.store.get(jobId).state === 'running');
    const dir = join(owner.store.dir(jobId), 'control');
    mkdirSync(dir, { recursive: true });
    const stored = owner.store.get(jobId);
    const mine = { owner: stored.owner, managerId: stored.managerId };
    const stop = { kind: 'stop', requestedAt: Date.now(), expiresAt: Date.now() + 60000 };
    writeFileSync(
      join(dir, 'foreign.json'),
      JSON.stringify({
        id: 'foreign',
        ...stop,
        targetOwner: { ...mine, managerId: 'someone-else' },
      })
    );
    writeFileSync(
      join(dir, 'stale.json'),
      JSON.stringify({ id: 'stale', ...stop, expiresAt: Date.now() - 1, targetOwner: mine })
    );
    await until(() => existsSync(join(dir, 'stale.ack.json')), 'stale request acked');
    assert.equal(JSON.parse(readFileSync(join(dir, 'stale.ack.json'), 'utf8')).status, 'expired');
    assert.equal(existsSync(join(dir, 'stale.json')), false);
    await (owner as any).scheduler.tick();
    assert.equal(existsSync(join(dir, 'foreign.json')), true, 'a request for another owner stays');
    assert.equal(existsSync(join(dir, 'foreign.ack.json')), false);
    assert.equal(owner.store.get(jobId).state, 'running');
    writeFileSync(gate, '');
    await until(() => owner.store.get(jobId).state === 'completed');
  } finally {
    await owner.dispose();
    f.cleanup();
  }
});

test('H5: a caller timeout unlinks only its own request; a dead owner or an ended job fails fast', async () => {
  const f = fixture();
  const other = new JobManager(fakeConnector(f.script), f.config);
  try {
    await other.initialize();
    const call = (id: string, body: object, ms = 30000) =>
      (other as any).supervisor.requestControl(id, body, ms, 'timed out') as Promise<unknown>;
    const dir = await foreignRunning(f, other, 'alive', { pendingApproval: approval });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'neighbour.json'), '{}');
    await assert.rejects(
      call('alive', { kind: 'approval', approvalId: 'a1', decision: 'accept' }, 400),
      /timed out/
    );
    assert.deepEqual(
      readdirSync(dir),
      ['neighbour.json'],
      "only the caller's own file was removed"
    );

    await foreignRunning(f, other, 'dead', {
      owner: { pid: 2147483647, startTime: 'gone' },
      pendingApproval: approval,
    });
    const started = Date.now();
    await assert.rejects(call('dead', { kind: 'stop' }), /stopped before applying/);
    assert.ok(Date.now() - started < 15000, 'failed fast, not at the deadline');

    const ending = setTimeout(
      () => other.store.write({ ...other.store.get('alive'), state: 'completed' }),
      500
    );
    try {
      await assert.rejects(
        call('alive', { kind: 'approval', approvalId: 'a1', decision: 'accept' }),
        /ended/
      );
    } finally {
      clearTimeout(ending);
    }
  } finally {
    await other.dispose();
    f.cleanup();
  }
});

test('Review 2: a late decision naming an expired approval does not answer the question that replaced it', async () => {
  const f = fixture();
  const other = new JobManager(fakeConnector(f.script), f.config);
  try {
    await other.initialize();
    const dir = await foreignRunning(f, other, 'replaced-approval', {
      awaitingInput: { qid: 'q1', question: 'q?', askedAt: Date.now() },
    });
    const jobDir = dirname(dir);
    writeFileSync(
      join(jobDir, 'question.json'),
      JSON.stringify({ id: 'q1', question: 'q?', askedAt: Date.now() })
    );
    for (const decision of ['decline', 'cancel'] as const)
      assert.deepEqual(await other.respond('replaced-approval', decision, 'a1'), {
        responded: false,
        expired: true,
      });
    assert.equal(
      existsSync(join(jobDir, 'answer-q1.json')),
      false,
      'no answer file was written for the question'
    );
    assert.deepEqual(
      readdirSync(jobDir).filter(name => name.startsWith('answer')),
      []
    );
  } finally {
    await other.dispose();
    f.cleanup();
  }
});

test('Review 1: a foreign stop or a shutdown during the baseline keeps the worker from launching', async () => {
  const f = fixture();
  const log = join(f.home, 'worker.log');
  const manager = new JobManager(fakeConnector(f.script), f.config);
  const other = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    await other.initialize();
    manager.store.create(meta(f.home, { id: 'r1-stop' }), JSON.stringify({ log }));
    let stopping: Promise<unknown> | undefined;
    (manager as any).worktrees.recordBaseline = async (job: { id: string }) => {
      // The reserved job is not ours to end directly, so the foreign server leaves a request in control/.
      stopping = other.cancel(job.id);
      stopping.catch(() => {});
      await until(
        () => (manager as any).supervisor.pendingStop(job.id) !== undefined,
        'the stop request was written'
      );
    };
    await (manager as any).scheduler.tick();
    await stopping;
    const stored = manager.store.get('r1-stop');
    assert.equal(stored.state, 'killed');
    assert.equal(stored.reason, 'cancelled');
    assert.equal(stored.reserved, false);
    assert.equal((manager as any).supervisor.active.has('r1-stop'), false);
    assert.deepEqual(readdirSync(join(manager.store.dir('r1-stop'), 'control')), []);

    await other.dispose(); // A live sibling would take the handed-back job.
    manager.store.create(meta(f.home, { id: 'r1-down' }), JSON.stringify({ log }));
    (manager as any).worktrees.recordBaseline = async () => {
      (manager as any).disposed = true;
    };
    await (manager as any).scheduler.tick();
    const down = manager.store.get('r1-down');
    assert.equal(down.state, 'queued');
    assert.equal(down.reserved, false);
    assert.equal(down.owner, undefined);
    assert.equal((manager as any).supervisor.active.has('r1-down'), false);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(existsSync(log), false, 'the worker must never have started');
  } finally {
    await manager.dispose();
    await other.dispose();
    f.cleanup();
  }
});

test('a stop or approval request for a job that paused mid-request returns instead of hanging', async () => {
  const f = fixture();
  const other = new JobManager(fakeConnector(f.script), f.config);
  try {
    await other.initialize();
    await foreignRunning(f, other, 'pausing-stop');
    await foreignRunning(f, other, 'pausing-approval', { pendingApproval: approval });
    const pause = (id: string) =>
      setTimeout(
        () => other.store.write({ ...other.store.get(id), state: 'paused', reason: 'usage_limit' }),
        500
      );
    pause('pausing-stop');
    pause('pausing-approval');
    const started = Date.now();
    const [stop, answer] = await Promise.allSettled([
      other.cancel('pausing-stop'),
      other.respond('pausing-approval', 'accept', approval.id),
    ]);
    assert.equal(stop.status, 'fulfilled');
    assert.equal(other.store.get('pausing-stop').state, 'killed');
    assert.equal(other.store.get('pausing-stop').reason, 'cancelled');
    assert.equal(answer.status, 'rejected');
    assert.match(String((answer as PromiseRejectedResult).reason), /ended/);
    assert.ok(Date.now() - started < 10000, 'did not wait for the request to time out');
    assert.deepEqual(readdirSync(join(other.store.dir('pausing-stop'), 'control')), []);
    assert.deepEqual(readdirSync(join(other.store.dir('pausing-approval'), 'control')), []);
  } finally {
    await other.dispose();
    f.cleanup();
  }
});

test('a request that lingers after its ack is collected is not applied twice', async () => {
  const f = fixture();
  const owner = new JobManager(fakeConnector(f.script), f.config);
  try {
    await owner.initialize();
    const gate = join(f.home, 'gate');
    const { jobId } = await owner.start({ prompt: JSON.stringify({ gate }), cwd: f.home });
    await until(() => owner.store.get(jobId).state === 'running');
    let applied = 0;
    (owner as any).cancel = async () => {
      applied++;
    };
    const stored = owner.store.get(jobId);
    const dir = join(owner.store.dir(jobId), 'control');
    mkdirSync(dir, { recursive: true });
    const request = JSON.stringify({
      id: 'again',
      kind: 'stop',
      targetOwner: { owner: stored.owner, managerId: stored.managerId },
      requestedAt: Date.now(),
      expiresAt: Date.now() + 60000,
    });
    writeFileSync(join(dir, 'again.json'), request);
    await until(() => existsSync(join(dir, 'again.ack.json')), 'first apply acked');
    // The caller collected the ack, but the owner could not remove the request (a scanner held it).
    unlinkSync(join(dir, 'again.ack.json'));
    writeFileSync(join(dir, 'again.json'), request);
    await (owner as any).scheduler.tick();
    assert.equal(applied, 1, 'the same request id was applied once');
    assert.equal(existsSync(join(dir, 'again.ack.json')), false);
    writeFileSync(gate, '');
    await until(() => owner.store.get(jobId).state === 'completed');
  } finally {
    await owner.dispose();
    f.cleanup();
  }
});

test('a stop that ends the job writes no ack, and settlement sweeps expired acks while keeping fresh ones', async () => {
  const f = fixture();
  const owner = new JobManager(fakeConnector(f.script), f.config);
  try {
    await owner.initialize();
    const gate = join(f.home, 'gate');
    const run = async (id: string) => {
      const { jobId } = await owner.start({ prompt: JSON.stringify({ gate }), cwd: f.home });
      await until(() => owner.store.get(jobId).state === 'running');
      const stored = owner.store.get(jobId);
      const dir = join(owner.store.dir(jobId), 'control');
      mkdirSync(dir, { recursive: true });
      const send = (body: object, expiresAt = Date.now() + 60000) =>
        writeFileSync(
          join(dir, `${id}.json`),
          JSON.stringify({
            id,
            ...body,
            targetOwner: { owner: stored.owner, managerId: stored.managerId },
            requestedAt: Date.now(),
            expiresAt,
          })
        );
      return { jobId, dir, send };
    };
    // The caller of this stop is gone, so nobody reads an ack.
    const stopped = await run('s1');
    stopped.send({ kind: 'stop' });
    await until(() => owner.store.get(stopped.jobId).state === 'killed');
    await until(() => !existsSync(join(stopped.dir, 's1.json')));
    assert.deepEqual(readdirSync(stopped.dir), [], 'a stop that ended the job writes no ack');
    // A fresh ack stays across settlement until its caller collects it or its deadline passes; an expired ack is swept.
    const approving = await run('p1');
    approving.send({ kind: 'approval', approvalId: 'nope', decision: 'accept' });
    const stored = owner.store.get(approving.jobId);
    writeFileSync(
      join(approving.dir, 'p2.json'),
      JSON.stringify({
        id: 'p2',
        kind: 'approval',
        approvalId: 'nope',
        decision: 'accept',
        targetOwner: { owner: stored.owner, managerId: stored.managerId },
        requestedAt: Date.now() - 180000,
        expiresAt: Date.now() - 120000,
      })
    );
    await until(
      () =>
        existsSync(join(approving.dir, 'p1.ack.json')) &&
        existsSync(join(approving.dir, 'p2.ack.json')),
      'approval requests acked'
    );
    // The ack outlives the caller's deadline, so one written just before the deadline is still there to read after it.
    const ack = JSON.parse(readFileSync(join(approving.dir, 'p1.ack.json'), 'utf8'));
    assert.ok(
      ack.expiresAt >= Date.now() + 60000,
      'the ack expires a grace period after the request deadline'
    );
    writeFileSync(gate, '');
    await until(() => owner.store.get(approving.jobId).state === 'completed');
    assert.deepEqual(readdirSync(approving.dir), ['p1.ack.json']);
  } finally {
    await owner.dispose();
    f.cleanup();
  }
});

test('foreign approval ack survives fast settlement and terminal-state recheck', async () => {
  const f = fixture();
  const script = join(f.home, 'approval-worker.cjs');
  writeFileSync(
    script,
    `
    console.log(JSON.stringify({ approval: 'a1' }));
    require('node:readline').createInterface({ input: process.stdin }).on('line', () => {
      console.log(JSON.stringify({ final: 'done' }));
      process.exit(0);
    });
  `
  );
  const connector = () => ({
    ...fakeConnector(script),
    capabilities: { steering: 'none' as const, approvals: 'native' as const, resume: true },
    build: () => ({
      exe: process.execPath,
      args: [script],
      stdin: '',
      stdinPlan: (context: any) => {
        const handler: any = (line: string) => {
          const msg = JSON.parse(line);
          if (msg.approval)
            context.emit({
              pendingApproval: {
                id: msg.approval,
                kind: 'commandExecution',
                summary: 'run',
                requestedAt: Date.now(),
              },
            });
          if (msg.final) {
            context.emit({ final: msg.final });
            return { done: true };
          }
        };
        handler.onRespond = (decision: string, approvalId?: string | number) => {
          assert.equal(approvalId, 'a1');
          context.emit({ pendingApproval: null });
          return { write: decision + '\n', close: true };
        };
        return handler;
      },
    }),
  });
  let releasePoll!: () => void;
  let onPoll!: () => void;
  const pollGate = new Promise<void>(resolve => {
    releasePoll = resolve;
  });
  const paused = new Promise<void>(resolve => {
    onPoll = resolve;
  });
  const owner = new JobManager(connector(), f.config);
  const other = new JobManager(connector(), f.config, undefined, {
    sleep: () => {
      onPoll();
      return pollGate;
    },
  });
  const instantOther = new JobManager(connector(), f.config);
  try {
    await owner.initialize();
    await other.initialize();
    await instantOther.initialize();

    // Case 1: owner applies approval, writes ack and settles while the foreign caller is paused between polls.
    const { jobId } = await owner.start({ cwd: f.home, prompt: 'go', approvals: 'on-request' });
    await until(
      () =>
        owner.store.get(jobId).state === 'running' &&
        owner.store.get(jobId).pendingApproval?.id === 'a1'
    );
    const pending = other.respond(jobId, 'accept', 'a1');
    await paused;
    await until(() => owner.store.get(jobId).state === 'completed');
    const controlDir = join(owner.store.dir(jobId), 'control');
    assert.equal(
      readdirSync(controlDir).some(name => name.endsWith('.ack.json')),
      true,
      'fresh ack is preserved across settlement'
    );
    releasePoll();
    assert.deepEqual(await pending, { responded: true });
    assert.deepEqual(readdirSync(controlDir), [], 'caller collected its ack');

    // Case 2: owner writes ack and settles after caller checked acked() and right before store.get() reads terminal state.
    const dir = await foreignRunning(f, instantOther, 'race-after-ack', {
      pendingApproval: approval,
    });
    const get = instantOther.store.get.bind(instantOther.store);
    let raced = false;
    instantOther.store.get = (id: string) => {
      if (id === 'race-after-ack' && !raced && existsSync(dir)) {
        const reqName = readdirSync(dir).find(
          name => name.endsWith('.json') && !name.endsWith('.ack.json')
        );
        if (reqName) {
          raced = true;
          const reqId = reqName.slice(0, -5);
          writeFileSync(
            join(dir, `${reqId}.ack.json`),
            JSON.stringify({
              id: reqId,
              status: 'applied',
              ackedAt: Date.now(),
              expiresAt: Date.now() + 60000,
            })
          );
          instantOther.store.write({
            ...get(id),
            state: 'completed',
            pendingApproval: undefined,
            finishedAt: Date.now(),
          });
        }
      }
      return get(id);
    };
    assert.deepEqual(await instantOther.respond('race-after-ack', 'accept', approval.id), {
      responded: true,
    });
    assert.equal(raced, true);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    releasePoll?.();
    await owner.dispose();
    await other.dispose();
    await instantOther.dispose();
    f.cleanup();
  }
});

test('Review 5: an approval that expired before the owner applied it is acked expired, not mismatch', async () => {
  const f = fixture();
  const owner = new JobManager(fakeConnector(f.script), f.config);
  try {
    await owner.initialize();
    const gate = join(f.home, 'gate');
    const { jobId } = await owner.start({ prompt: JSON.stringify({ gate }), cwd: f.home });
    await until(() => owner.store.get(jobId).state === 'running');
    const stored = owner.store.get(jobId);
    const dir = join(owner.store.dir(jobId), 'control');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'gone.json'),
      JSON.stringify({
        id: 'gone',
        kind: 'approval',
        approvalId: 'a1',
        decision: 'accept',
        targetOwner: { owner: stored.owner, managerId: stored.managerId },
        requestedAt: Date.now(),
        expiresAt: Date.now() + 60000,
      })
    );
    await until(() => existsSync(join(dir, 'gone.ack.json')), 'request acked');
    assert.equal(JSON.parse(readFileSync(join(dir, 'gone.ack.json'), 'utf8')).status, 'expired');
    writeFileSync(gate, '');
    await until(() => owner.store.get(jobId).state === 'completed');
  } finally {
    await owner.dispose();
    f.cleanup();
  }
});

test('a connector that requires a result fails a clean exit without a final event as no_result', async () => {
  const f = fixture();
  const manager = new JobManager(
    { ...fakeConnector(f.script, 'claude'), requiresResult: true },
    f.config
  );
  try {
    const cut = await manager.start({ prompt: JSON.stringify({ file: true }), cwd: f.home });
    const result = await manager.result(cut.jobId, 10);
    assert.equal(result.state, 'failed');
    const meta = manager.store.get(cut.jobId);
    assert.equal(meta.reason, 'no_result');
    assert.equal(meta.failureReason, 'cli_error');
    assert.equal(meta.exitCode, 0);
    assert.equal(meta.sessionId, 'fake-session');
    assert.match(meta.error ?? '', /without a final result/);
    const done = await manager.start({ prompt: JSON.stringify({ final: 'ok' }), cwd: f.home });
    assert.equal((await manager.result(done.jobId, 10)).state, 'completed');
    // No result means no verification either.
    const unverified = await manager.start({
      prompt: JSON.stringify({ file: true }),
      cwd: f.home,
      mode: 'trusted',
      verify: 'exit 1',
    });
    await manager.result(unverified.jobId, 10);
    const checked = manager.store.get(unverified.jobId);
    assert.equal(checked.reason, 'no_result');
    assert.equal(checked.verify, undefined);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});
