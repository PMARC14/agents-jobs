import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, writeFileSync, utimesSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fixture } from './test-helpers.js';
import {
  claimQuestion,
  claimQuestionAsync,
  releaseQuestion,
  releaseQuestionAsync,
} from './question-claim.js';

test('an unexpired question claim left by a dead bridge is immediately reclaimable', () => {
  const f = fixture();
  const claim = { owner: 'dead-bridge', id: 'old', ts: Date.now(), timeoutMs: 3600000 };
  try {
    writeFileSync(join(f.home, 'question.lock'), JSON.stringify(claim));
    assert.equal(claimQuestion(f.home, { ...claim, owner: 'new-bridge', id: 'new' }), true);
    assert.equal(claimQuestion(f.home, { ...claim, id: 'third' }), false);
  } finally {
    releaseQuestion(f.home, 'new');
    f.cleanup();
  }
});

test('malformed question claims expire after thirty minutes, while fresh claims remain exclusive', () => {
  const f = fixture();
  const path = join(f.home, 'question.lock');
  try {
    const claim = { owner: 'bridge', id: 'replacement', ts: Date.now(), timeoutMs: 3600000 };
    assert.equal(claimQuestion(f.home, { ...claim, id: 'first' }), true);
    writeFileSync(path, '{partial');
    assert.equal(claimQuestion(f.home, claim), false);
    const old = new Date(Date.now() - 31 * 60 * 1000);
    utimesSync(path, old, old);
    assert.equal(claimQuestion(f.home, claim), true);
    assert.equal(claimQuestion(f.home, { ...claim, id: 'other' }), false);
    releaseQuestion(f.home, claim.id);
    assert.equal(claimQuestion(f.home, { ...claim, id: 'other' }), true);
  } finally {
    releaseQuestion(f.home, 'other');
    f.cleanup();
  }
});

test('releaseQuestionAsync and releaseQuestion release local mutex on unreadable claim and retry transient removal errors', async t => {
  const f = fixture();
  const lockPath = join(f.home, 'question.lock');
  const origRead = fs.readFileSync;
  const origUnlink = fs.unlinkSync;
  try {
    // 1. Unreadable question.lock (persistent EBUSY) still frees the locally held async handle.
    assert.equal(
      await claimQuestionAsync(f.home, {
        owner: 'bridge',
        id: 'q1',
        ts: Date.now(),
        timeoutMs: 3600000,
      }),
      true
    );
    t.mock.method(fs, 'readFileSync', (path: any, ...args: any[]) => {
      if (String(path) === lockPath) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return (origRead as any)(path, ...args);
    });
    syncBuiltinESMExports();
    assert.equal(await releaseQuestionAsync(f.home, 'q1', async () => {}), true);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal(
      await claimQuestionAsync(f.home, {
        owner: 'bridge',
        id: 'q2',
        ts: Date.now(),
        timeoutMs: 3600000,
      }),
      true
    );

    // 2. Transient EBUSY/EPERM/EACCES during unlink are retried and clean up question.lock.
    for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
      const id = `retry-${code}`;
      await releaseQuestionAsync(f.home, 'q2', async () => {});
      assert.equal(
        await claimQuestionAsync(f.home, {
          owner: 'bridge',
          id,
          ts: Date.now(),
          timeoutMs: 3600000,
        }),
        true
      );
      let fails = 0;
      t.mock.method(fs, 'unlinkSync', (path: any) => {
        if (String(path) === lockPath && fails++ < 2)
          throw Object.assign(new Error(code), { code });
        return origUnlink(path);
      });
      syncBuiltinESMExports();
      assert.equal(await releaseQuestionAsync(f.home, id, async () => {}), true);
      assert.equal(fails, 3);
      assert.equal(existsSync(lockPath), false);
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }

    // 3. Synchronous releaseQuestion also releases the local mutex when question.lock is unreadable and retries transient errors.
    assert.equal(
      claimQuestion(f.home, { owner: 'native', id: 'sync-1', ts: Date.now(), timeoutMs: 3600000 }),
      true
    );
    let readFails = 0;
    t.mock.method(fs, 'readFileSync', (path: any, ...args: any[]) => {
      if (String(path) === lockPath && readFails++ < 2)
        throw Object.assign(new Error('eperm'), { code: 'EPERM' });
      return (origRead as any)(path, ...args);
    });
    syncBuiltinESMExports();
    assert.equal(
      releaseQuestion(f.home, 'sync-1', () => {}),
      true
    );
    assert.equal(readFails, 3);
    assert.equal(existsSync(lockPath), false);

    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal(
      claimQuestion(f.home, { owner: 'native', id: 'sync-2', ts: Date.now(), timeoutMs: 3600000 }),
      true
    );
    t.mock.method(fs, 'readFileSync', (path: any, ...args: any[]) => {
      if (String(path) === lockPath) throw Object.assign(new Error('eacces'), { code: 'EACCES' });
      return (origRead as any)(path, ...args);
    });
    syncBuiltinESMExports();
    assert.equal(
      releaseQuestion(f.home, 'sync-2', () => {}),
      true
    );
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal(
      claimQuestion(f.home, { owner: 'native', id: 'sync-3', ts: Date.now(), timeoutMs: 3600000 }),
      true
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    releaseQuestion(f.home, 'q2', () => {});
    releaseQuestion(f.home, 'sync-3', () => {});
    f.cleanup();
  }
});
