import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, fakeConnector, meta } from './test-helpers.js';
import { JobManager } from './manager.js';
import { registerJobTools, type JobTool } from './tools.js';
import { answeredInput, nextJobEvent } from './watch.js';
import { startupUsageIntervals } from './config.js';

test('stopping a question-expired paused job clears the stale question so agent_message can resume it', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    manager.store.create(
      meta(f.home, {
        id: 'expired-stop',
        state: 'paused',
        reason: 'question_expired',
        sessionId: 'session',
        owner: (manager as any).owner,
        managerId: (manager as any).id,
        awaitingInput: { qid: 'q1', question: 'Which?', askedAt: Date.now() },
      }),
      'fake'
    );
    await manager.cancel('expired-stop');
    const stopped = manager.store.get('expired-stop');
    assert.equal(stopped.state, 'killed');
    assert.equal(stopped.awaitingInput, undefined);
    const resumed = await manager.message('expired-stop', 'carry on');
    assert.equal(resumed.delivered, 'resumed');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a decline or cancel naming an older question id never answers the newer question', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    manager.store.create(
      meta(f.home, {
        id: 'newer-question',
        state: 'running',
        owner: (manager as any).owner,
        managerId: (manager as any).id,
        awaitingInput: { qid: 'new', question: 'q?', askedAt: Date.now() },
      }),
      'fake'
    );
    const dir = manager.store.dir('newer-question');
    writeFileSync(
      join(dir, 'question.json'),
      JSON.stringify({ id: 'new', question: 'q?', askedAt: Date.now() })
    );
    // Through the agent_answer tool, as a client reaches it.
    const tools: JobTool[] = [];
    registerJobTools(tools, 'codex', manager);
    const answer = tools.find(tool => tool.name === 'agent_answer')!;
    for (const decision of ['decline', 'cancel'] as const)
      await assert.rejects(
        answer.execute({ jobId: 'newer-question', decision, qid: 'old' }),
        /does not match the pending question/
      );
    assert.deepEqual(
      readdirSync(dir).filter(name => name.startsWith('answer')),
      []
    );
    assert.equal(manager.store.get('newer-question').awaitingInput?.qid, 'new');
    assert.equal(
      JSON.parse(
        (await answer.execute({
          jobId: 'newer-question',
          decision: 'decline',
          qid: 'new',
        })) as string
      ).qid,
      'new'
    );
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a pending question is answerable while an approval is also pending, and only the answered input is excluded', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const awaitingInput = { qid: 'q1', question: 'q?', askedAt: Date.now() };
    const pendingApproval = {
      id: 'a1',
      kind: 'command',
      summary: 'run it',
      requestedAt: Date.now(),
    };
    manager.store.create(
      meta(f.home, {
        id: 'both',
        state: 'running',
        owner: (manager as any).owner,
        managerId: (manager as any).id,
        awaitingInput,
        pendingApproval,
      }),
      'fake'
    );
    writeFileSync(
      join(manager.store.dir('both'), 'question.json'),
      JSON.stringify({ id: 'q1', question: 'q?', askedAt: awaitingInput.askedAt })
    );
    const previous = manager.store.get('both');
    assert.equal((await manager.watch('both', 5, { untilNextEvent: {} })).event, 'question'); // claims the event
    const response = await manager.respond('both', { answer: 'yes', qid: 'q1' });
    assert.deepEqual(response, { responded: true, qid: 'q1' });
    const answered = answeredInput('agent_answer', { answer: 'yes' }, response, previous);
    assert.deepEqual(answered, { qid: 'q1' });
    // The owner's sampler clears the answered question; the approval is then delivered to the next watch.
    manager.store.save(
      { ...manager.store.get('both'), awaitingInput: undefined },
      (manager as any).owner
    );
    assert.equal((await manager.watch('both', 5, { untilNextEvent: answered })).event, 'approval');
    // An expired or refused answer answered nothing.
    assert.deepEqual(
      answeredInput(
        'agent_answer',
        { answer: 'late' },
        { responded: false, expired: true },
        previous
      ),
      {}
    );
    assert.equal(
      nextJobEvent(
        previous,
        answeredInput(
          'agent_answer',
          { answer: 'late' },
          { responded: false, expired: true },
          previous
        )
      ),
      'question'
    );
    // A decision answers the approval only.
    assert.deepEqual(answeredInput('agent_answer', {}, { responded: true }, previous), {
      qid: undefined,
      approvalId: 'a1',
    });
    assert.equal(nextJobEvent(previous, { approvalId: 'a1' }), 'question');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('answering one of two pending inputs leaves the other deliverable to the next watch', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const owner = (manager as any).owner;
    const awaitingInput = { qid: 'q1', question: 'q?', askedAt: Date.now() };
    const pendingApproval = {
      id: 'a1',
      kind: 'command',
      summary: 'run it',
      requestedAt: Date.now(),
    };
    manager.store.create(
      meta(f.home, {
        id: 'two-inputs',
        state: 'running',
        owner,
        managerId: (manager as any).id,
        awaitingInput,
        pendingApproval,
      }),
      'fake'
    );
    writeFileSync(
      join(manager.store.dir('two-inputs'), 'question.json'),
      JSON.stringify({ id: 'q1', question: 'q?', askedAt: awaitingInput.askedAt })
    );
    const first = await manager.watch('two-inputs', 5, { untilNextEvent: {} });
    assert.equal(first.event, 'question');
    // The owner's sampler clears the answered question; the approval is still pending.
    manager.store.save({ ...manager.store.get('two-inputs'), awaitingInput: undefined }, owner);
    const second = await manager.watch('two-inputs', 5, { untilNextEvent: { qid: 'q1' } });
    assert.equal(second.event, 'approval');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('an idempotency replay is marked as reuse', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const first = await manager.start({ prompt: 'hello', cwd: f.home, idempotencyKey: 'same' });
    const again = await manager.start({ prompt: 'other', cwd: f.home, idempotencyKey: 'same' });
    assert.equal(again.jobId, first.jobId);
    assert.equal((first as any).reused, undefined);
    assert.equal((again as any).reused, true);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

for (const [name, outcome, reason] of [
  [
    'a cancel that lands while the worker stops for question expiry',
    { kind: 'cancel' as const, code: null },
    'cancelled',
  ],
  [
    'a kill failure while the worker stops for question expiry',
    { kind: 'exit' as const, code: null, killFailed: 'still running' },
    'kill-failed',
  ],
] as const) {
  test(`${name} leaves no stale question behind`, async () => {
    const f = fixture();
    const manager = new JobManager(fakeConnector(f.script), f.config);
    try {
      await manager.initialize();
      const job = meta(f.home, {
        id: 'settling',
        state: 'running',
        reason: 'question_expired',
        sessionId: 'session',
        owner: (manager as any).owner,
        managerId: (manager as any).id,
        awaitingInput: { qid: 'q1', question: 'Which?', askedAt: Date.now() },
      });
      manager.store.create(job, 'fake');
      (manager as any).supervisor.active.set('settling', {
        cancelled: outcome.kind === 'cancel',
        process: {},
        finished: Promise.resolve(),
        job,
      });
      await (manager as any).supervisor.settle(job, outcome, {});
      (manager as any).supervisor.active.delete('settling');
      const settled = manager.store.get('settling');
      assert.equal(settled.reason, reason);
      assert.equal(settled.awaitingInput, undefined);
      // Resuming may succeed or fail for its own reasons, but never because a stale question demands an answer.
      const outcomeOfMessage = await manager.message('settling', 'carry on').then(
        result => result.delivered,
        error => String((error as Error).message)
      );
      assert.doesNotMatch(outcomeOfMessage, /needs input/);
      if (reason === 'cancelled') assert.equal(outcomeOfMessage, 'resumed');
    } finally {
      await manager.dispose();
      f.cleanup();
    }
  });
}

test('usage intervals are fixed at startup, not reread on every probe', () => {
  const key = 'AGENTS_JOBS_USAGE_INTERVAL_MIN';
  const previous = process.env[key];
  const snapshot = startupUsageIntervals();
  try {
    process.env[key] = String(snapshot.intervalMs / 60_000 + 7);
    assert.deepEqual(startupUsageIntervals(), snapshot);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});
