import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { JobManager } from './manager.js';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';

test('a resume that pauses at once on a saved quota pause does not block the next resume or retry', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    f.config.maxJobs = 1;
    manager.store.create(
      meta(f.home, { id: 'slot', state: 'running', owner: { pid: process.pid, startTime: 'x' } }),
      'p'
    );
    const path = join(f.home, 'worktree');
    mkdirSync(path);
    const worktree = { path, root: f.home, gitDir: path, branch: 'fake', baseSha: 'fake' };
    manager.store.create(
      meta(f.home, { id: 'a', state: 'failed', sessionId: 'session', cwd: path, worktree }),
      'p'
    );
    manager.store.writePauses([
      { connector: 'codex', since: Date.now(), resetAt: Date.now() + 3_600_000 },
    ]);

    const first = await manager.message('a', 'one');
    await until(() => manager.store.get(first.jobId).state === 'paused', 'first resume pauses');
    const second = await manager.message('a', 'two');
    assert.notEqual(second.jobId, first.jobId);
    const old = manager.store.get(first.jobId);
    assert.equal(old.state, 'killed');
    assert.equal(old.supersededBy, second.jobId);
    assert.equal(manager.store.read(second.jobId, 'prompt'), 'one\n\ntwo');
    await until(() => manager.store.get(second.jobId).state === 'paused', 'second resume pauses');
    // Messaging the paused follow-up itself, and retrying the original, also work.
    const third = await manager.message(second.jobId, 'three');
    assert.equal(manager.store.get(second.jobId).supersededBy, third.jobId);
    await until(() => manager.store.get(third.jobId).state === 'paused', 'third resume pauses');
    const retry = await manager.requeue('a');
    assert.equal(manager.store.get(third.jobId).supersededBy, retry.jobId);

    // A running continuation still blocks another one in the worktree.
    manager.store.create(
      meta(f.home, {
        id: 'live',
        state: 'running',
        owner: { pid: process.pid, startTime: 'x' },
        worktree,
      }),
      'p'
    );
    await assert.rejects(manager.message('a', 'four'), /already continues in this worktree/);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('only an unstarted continuation of the same session is replaced; others keep blocking or pausing', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const path = join(f.home, 'worktree');
    mkdirSync(path);
    const worktree = { path, root: f.home, gitDir: path, branch: 'fake', baseSha: 'fake' };
    manager.store.create(
      meta(f.home, { id: 'a', state: 'failed', sessionId: 'session', cwd: path, worktree }),
      'p'
    );
    // Started, then paused mid-turn: its work must not be dropped.
    manager.store.create(
      meta(f.home, {
        id: 'started',
        state: 'paused',
        reason: 'usage_limit',
        sessionId: 'later',
        resumeSession: 'session',
        cwd: path,
        worktree,
      }),
      'p'
    );
    await assert.rejects(manager.message('a', 'x'), /already continues in this worktree/);
    manager.store.write({ ...manager.store.get('started'), state: 'failed', reason: undefined });
    // A retry paused on another connector's quota.
    manager.store.create(
      meta(f.home, {
        id: 'foreign',
        connector: 'agy',
        state: 'paused',
        reason: 'usage_limit',
        resumeSession: 'session',
        cwd: path,
        worktree,
      }),
      'p'
    );
    await assert.rejects(manager.message('a', 'x'), /already continues in this worktree/);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('messaging twice replaces a pending quota-paused follow-up without a worktree', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    manager.store.create(meta(f.home, { id: 'a', state: 'failed', sessionId: 'session' }), 'p');
    manager.store.writePauses([
      { connector: 'codex', since: Date.now(), resetAt: Date.now() + 3_600_000 },
    ]);
    const first = await manager.message('a', 'one');
    await until(() => manager.store.get(first.jobId).state === 'paused', 'first resume pauses');
    const second = await manager.message('a', 'two');
    assert.equal(manager.store.get(first.jobId).supersededBy, second.jobId);
    assert.equal(manager.store.read(second.jobId, 'prompt'), 'one\n\ntwo');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});
