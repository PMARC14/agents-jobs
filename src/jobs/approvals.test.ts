import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fixture, meta } from './test-helpers.js';
import { readApproval, requestApproval, sampleApproval } from './approvals.js';

test('requestApproval retries transient removal failures on abort', async t => {
  const f = fixture();
  const dir = join(f.home, 'jobs', 'h8-retry');
  mkdirSync(dir, { recursive: true });
  const mailbox = join(dir, 'approval.json');
  const origRm = fs.rmSync;
  let attempts = 0;
  let resolveEntered!: () => void;
  const entered = new Promise<void>(resolve => {
    resolveEntered = resolve;
  });
  let releaseWait!: () => void;
  const waitGate = new Promise<void>(resolve => {
    releaseWait = resolve;
  });
  try {
    const controller = new AbortController();
    t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
      if (String(path) === mailbox && attempts++ < 2)
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return origRm(path, options);
    });
    syncBuiltinESMExports();
    const pending = requestApproval(
      dir,
      { kind: 'commandExecution', summary: 'Bash: ls' },
      60_000,
      () => true,
      async () => {
        resolveEntered();
        await waitGate;
      },
      controller.signal
    );
    await entered;
    assert.ok(readApproval(dir), 'approval was published');
    controller.abort();
    releaseWait();
    assert.deepEqual(await pending, { allow: false, reason: 'Permission prompt cancelled' });
    assert.equal(attempts, 3, 'retried transient EBUSY removal errors');
    assert.equal(existsSync(mailbox), false, 'approval.json removed on retry');
  } finally {
    releaseWait?.();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    f.cleanup();
  }
});

test('sampleApproval clears a dead mailbox after its publisher released the mutex without recording timeout', async t => {
  const f = fixture();
  const dir = join(f.home, 'jobs', 'h8-sampler');
  mkdirSync(dir, { recursive: true });
  const mailbox = join(dir, 'approval.json');
  const origRm = fs.rmSync;
  let resolveEntered!: () => void;
  const entered = new Promise<void>(resolve => {
    resolveEntered = resolve;
  });
  let releaseWait!: () => void;
  const waitGate = new Promise<void>(resolve => {
    releaseWait = resolve;
  });
  try {
    const controller = new AbortController();
    t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
      if (String(path) === mailbox) throw Object.assign(new Error('locked'), { code: 'EPERM' });
      return origRm(path, options);
    });
    syncBuiltinESMExports();
    const job = meta(f.home, { id: 'h8-sampler', connector: 'claude', state: 'running' });
    const pending = requestApproval(
      dir,
      { kind: 'permissions', summary: 'WebFetch: https://example.com' },
      5000, // Generous: the live-prompt check below must not race the deadline under load.
      () => true,
      async () => {
        resolveEntered();
        await waitGate;
      },
      controller.signal
    );
    await entered;
    // While the publisher holds approval.lock, the sampler reports the live prompt.
    assert.equal(sampleApproval(dir, job), true);
    assert.ok(job.pendingApproval, 'live prompt is reported while publisher holds mutex');

    // Abort while rmSync fails permanently; publisher exits and releases approval.lock.
    controller.abort();
    releaseWait();
    assert.deepEqual(await pending, { allow: false, reason: 'Permission prompt cancelled' });
    assert.equal(existsSync(mailbox), true, 'mailbox lingered after unrecoverable removal failure');

    // Even after the original timeout window passes, the sampler sees the released mutex and
    // clears the dead prompt instead of keeping it pending or recording approval_timeout.
    t.mock.restoreAll();
    syncBuiltinESMExports();
    const published = readApproval(dir)!;
    writeFileSync(
      mailbox,
      JSON.stringify({ ...published, requestedAt: Date.now() - 10_000, timeoutMs: 50 })
    );
    assert.equal(sampleApproval(dir, job), true);
    assert.equal(job.pendingApproval, undefined);
    assert.equal(job.approvalReason, undefined);
    assert.equal(job.reason, undefined);
    assert.equal(existsSync(mailbox), false, 'sampler cleared stale approval.json');
  } finally {
    releaseWait?.();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    f.cleanup();
  }
});

test('sampleApproval still records approval_timeout when a publisher wrote timedOut: true and exited', async () => {
  const f = fixture();
  const dir = join(f.home, 'jobs', 'h8-timeout');
  mkdirSync(dir, { recursive: true });
  let now = 1_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const job = meta(f.home, { id: 'h8-timeout', connector: 'claude', state: 'running' });
    const pending = requestApproval(
      dir,
      { kind: 'commandExecution', summary: 'Bash: sleep' },
      100,
      () => true,
      async () => {
        now += 200;
      }
    );
    const outcome = await pending;
    assert.deepEqual(outcome, { allow: false, reason: 'Approval timed out' });
    assert.equal(readApproval(dir)?.timedOut, true);
    assert.equal(sampleApproval(dir, job), true);
    assert.equal(job.pendingApproval, undefined);
    assert.equal(job.approvalReason, 'approval_timeout');
    assert.equal(job.reason, 'approval_timeout');
  } finally {
    Date.now = realNow;
    f.cleanup();
  }
});

test('sampleApproval does not revive a withdrawn approval when removal failed and the next sample runs in the same tick', async t => {
  const f = fixture();
  const dir = join(f.home, 'jobs', 'withdrawn-sampler');
  mkdirSync(dir, { recursive: true });
  const mailbox = join(dir, 'approval.json');
  const origRm = fs.rmSync;
  try {
    writeFileSync(
      mailbox,
      JSON.stringify({
        id: 'dead-1',
        kind: 'permissions',
        summary: 'x',
        requestedAt: Date.now(),
        timeoutMs: 600_000,
        timedOut: false,
      })
    );
    t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
      if (String(path) === mailbox) throw Object.assign(new Error('locked'), { code: 'EPERM' });
      return origRm(path, options);
    });
    syncBuiltinESMExports();
    const job = meta(f.home, { id: 'withdrawn-sampler', connector: 'claude', state: 'running' });
    // No publisher holds approval.lock: the first sample withdraws the prompt but cannot delete the file.
    sampleApproval(dir, job);
    assert.equal(job.pendingApproval, undefined);
    assert.equal(existsSync(mailbox), true);
    // The sampler's own probe of approval.lock is still closing; it must not make the dead publisher look alive.
    sampleApproval(dir, job);
    assert.equal(job.pendingApproval, undefined, 'a withdrawn approval stays withdrawn');
    t.mock.restoreAll();
    syncBuiltinESMExports();
    sampleApproval(dir, job);
    assert.equal(existsSync(mailbox), false, 'a later sample finishes the removal');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    f.cleanup();
  }
});

test('requestApproval polls quickly at first and slows down while nobody answers', async t => {
  const f = fixture();
  const dir = join(f.home, 'jobs', 'approval-backoff');
  mkdirSync(dir, { recursive: true });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const waits: number[] = [];
  try {
    const result = await requestApproval(
      dir,
      { kind: 'commandExecution', summary: 'Bash: ls' },
      60_000,
      () => true,
      async ms => {
        waits.push(ms);
        t.mock.timers.tick(ms);
      }
    );
    assert.deepEqual(result, { allow: false, reason: 'Approval timed out' });
    // 10 s at 100 ms, then 50 s at 500 ms; polling at 100 ms throughout would take 600 reads.
    assert.deepEqual(waits, [...Array(100).fill(100), ...Array(100).fill(500)]);
  } finally {
    f.cleanup();
  }
});
