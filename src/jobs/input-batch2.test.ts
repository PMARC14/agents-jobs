import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, fakeConnector, meta } from './test-helpers.js';
import { JobManager } from './manager.js';
import { currentOwner } from './proc.js';

test('stopping a question-expired paused job clears the stale question so agent_message can resume it', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    manager.store.create(meta(f.home, { id: 'expired-stop', state: 'paused', reason: 'question_expired', sessionId: 'session', owner: (manager as any).owner,
      awaitingInput: { qid: 'q1', question: 'Which?', askedAt: Date.now() } }), 'fake');
    await manager.cancel('expired-stop');
    const stopped = manager.store.get('expired-stop');
    assert.equal(stopped.state, 'killed');
    assert.equal(stopped.awaitingInput, undefined);
    await assert.doesNotReject(async () => {
      try { await manager.message('expired-stop', 'carry on'); }
      catch (error) { assert.doesNotMatch(String((error as Error).message), /needs input/); }
    });
  } finally { await manager.dispose(); f.cleanup(); }
});

test('a decline or cancel naming an older question id never answers the newer question', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    manager.store.create(meta(f.home, { id: 'newer-question', state: 'running', owner: (manager as any).owner,
      awaitingInput: { qid: 'new', question: 'q?', askedAt: Date.now() } }), 'fake');
    const dir = manager.store.dir('newer-question');
    writeFileSync(join(dir, 'question.json'), JSON.stringify({ id: 'new', question: 'q?', askedAt: Date.now() }));
    for (const decision of ['decline', 'cancel'] as const)
      await assert.rejects(manager.respond('newer-question', decision, undefined, 'old'), /does not match the pending question/);
    assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('answer')), []);
    assert.equal(manager.store.get('newer-question').awaitingInput?.qid, 'new');
    assert.equal((await manager.respond('newer-question', 'decline', undefined, 'new')).qid, 'new');
  } finally { await manager.dispose(); f.cleanup(); }
});
