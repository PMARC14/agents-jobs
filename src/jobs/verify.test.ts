import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { JobManager } from './manager.js';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';

for (const [label, command, passed, timedOut] of [
  ['passing', 'echo verified', true, false],
  ['failing', 'echo failed; exit 7', false, false],
  ['timeout', 'sleep 10', false, true],
] as const) {
  test(`verification ${label} keeps completed state and exposes result`, async () => {
    const f = fixture();
    const manager = new JobManager(fakeConnector(f.script), f.config);
    try {
      const job = await manager.start({
        prompt: 'test',
        cwd: f.home,
        mode: 'trusted',
        verify: command,
        verifyTimeoutMin: timedOut ? 0.003 : 1,
      });
      const result = await manager.watch(job.jobId, 20);
      assert.equal(result.state, 'completed');
      assert.equal(result.verify?.passed, passed);
      assert.equal(result.verify?.timedOut, timedOut);
      if (!timedOut)
        assert.match(
          (await manager.read(job.jobId, 'verify')).text,
          passed ? /verified/ : /failed/
        );
      if (passed) {
        const next = await manager.send(job.jobId, 'follow-up');
        const nextResult = await manager.result(next.jobId, 10);
        assert.equal(nextResult.verify?.command, command);
        assert.equal(manager.store.get(next.jobId).verifyTimeoutMin, 1);
      }
    } finally {
      await manager.dispose();
      f.cleanup();
    }
  });
}

test('only trusted and full jobs accept verification, and nothing is created otherwise', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    for (const mode of [undefined, 'read', 'write'] as const) {
      await assert.rejects(
        manager.start({ prompt: 'test', cwd: f.home, mode, verify: 'echo no' }),
        /unsandboxed.*trusted or full/
      );
    }
    assert.equal((await manager.list()).length, 0);
    const ok = await manager.start({
      prompt: 'test',
      cwd: f.home,
      mode: 'trusted',
      verify: 'echo yes',
    });
    await manager.watch(ok.jobId, 20);
    // A resume that would drop the job into a sandboxed mode must not carry verify with it.
    await assert.rejects(
      manager.send(ok.jobId, 'again', { mode: 'write' }),
      /unsandboxed.*trusted or full/
    );
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('requeue rejects a seeded sandboxed record that still carries verify', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    manager.store.create(
      meta(f.home, { id: 'old', state: 'failed', mode: 'write', verifyCommand: 'echo no' }),
      'p'
    );
    await assert.rejects(manager.requeue('old'), /unsandboxed.*trusted or full/);
    assert.equal((await manager.list()).length, 1);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a queued sandboxed record carrying verify fails instead of running it', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    manager.store.create(
      meta(f.home, {
        id: 'legacy',
        state: 'queued',
        mode: 'write',
        verifyCommand: 'echo ran > ran.txt',
        owner: (manager as any).owner,
        managerId: (manager as any).id,
      }),
      'p'
    );
    await until(
      () => ['failed', 'completed'].includes(manager.store.get('legacy').state),
      'legacy job',
      30000
    );
    const job = manager.store.get('legacy');
    assert.equal(job.state, 'failed');
    assert.match(job.error ?? '', /unsandboxed.*trusted or full/);
    assert.equal(job.verify, undefined);
    assert.equal(existsSync(join(f.home, 'ran.txt')), false);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});
