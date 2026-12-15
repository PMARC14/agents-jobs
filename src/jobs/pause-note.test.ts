import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';
import { JobManager } from './manager.js';
import { JobStore, pauseNote } from './store.js';
import { progressMessage } from './watch.js';

test('a job paused by a usage limit says until when and how to override', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const resetAt = Date.now() + 3_600_000;
  store.create(meta(f.home, { id: 'queued', state: 'queued' }), '{}');
  store.writePauses([{ connector: 'codex', since: Date.now(), resetAt }]);
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    await until(
      () => store.get('queued').state === 'paused',
      'queued job pauses behind the saved pause'
    );
    const note = pauseNote(store.get('queued'))!;
    assert.match(
      note,
      /Paused by a usage limit until .*re-checked every 5 minutes; agent_retry starts it now\./
    );
    assert.ok(note.includes(new Date(resetAt).toLocaleString()));
    assert.equal(((await manager.status('queued')) as any).pauseNote, note);
    assert.equal((await manager.result('queued')).pauseNote, note);
    assert.ok(progressMessage(manager, store.get('queued')).includes('Paused by a usage limit'));
    assert.equal(pauseNote({ state: 'paused', reason: 'question_expired' }), undefined);
    assert.equal(pauseNote({ state: 'running' }), undefined);
    // A collected pause never retries, so it promises no re-check.
    assert.equal(pauseNote({ ...store.get('queued'), pauseCleared: true }), undefined);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});
