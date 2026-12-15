import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fixture, meta } from './test-helpers.js';
import { JobStore, failureReason } from './store.js';
import { bridgeSampler, publishAnswer } from './bridge.js';
import { expireQuestion, expiredQuestion } from './question-expiry.js';
import { readAnswerFile } from './question-claim.js';
import { decideQuestion, decisionPath } from './question-decision.js';

for (const winner of ['answer', 'expiry'] as const)
  test(`${winner} wins atomically when answer and expiry publication interleave`, t => {
    const f = fixture();
    const qid = 'decision-race';
    const question = { id: qid, question: 'Choose?', askedAt: Date.now() };
    fs.writeFileSync(join(f.home, 'question.json'), JSON.stringify(question));
    const link = fs.linkSync;
    let interleaved = false;
    t.mock.method(fs, 'linkSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (to === decisionPath(f.home, qid) && !interleaved) {
        interleaved = true;
        if (winner === 'answer') publishAnswer(f.home, qid, 'B');
        else assert.equal(expireQuestion(f.home, qid), true);
      }
      return link(from, to);
    });
    syncBuiltinESMExports();
    try {
      if (winner === 'answer') {
        assert.equal(expireQuestion(f.home, qid), false);
        assert.equal(readAnswerFile(join(f.home, `answer-${qid}.json`)), 'B');
        assert.equal(expiredQuestion(f.home), undefined);
        publishAnswer(f.home, qid, 'B');
        assert.throws(() => publishAnswer(f.home, qid, 'C'), /different answer/);
      } else {
        assert.throws(() => publishAnswer(f.home, qid, 'B'), /Question expired/);
        assert.equal(readAnswerFile(join(f.home, `answer-${qid}.json`)), undefined);
        assert.equal(expiredQuestion(f.home)?.qid, qid);
      }
      assert.equal(interleaved, true);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      f.cleanup();
    }
  });

test('committed decisions survive a crash before compatibility mailboxes are published', () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const job = meta(f.home, {
    state: 'running',
    awaitingInput: { qid: 'answer', question: 'Choose?', askedAt: Date.now() },
  });
  store.create(job, 'p');
  const dir = store.dir(job.id);
  try {
    fs.writeFileSync(
      join(dir, 'question.json'),
      JSON.stringify({ id: 'answer', question: 'Choose?', askedAt: Date.now() })
    );
    decideQuestion(dir, 'answer', { kind: 'answer', answer: 'B', answeredAt: Date.now() });
    assert.equal(fs.existsSync(join(dir, 'answer-answer.json')), false);
    assert.equal(readAnswerFile(join(dir, 'answer-answer.json')), 'B');
    assert.equal(expireQuestion(dir, 'answer'), false);
    bridgeSampler(store, job)();
    assert.equal(job.awaitingInput, undefined);
    const expired = {
      kind: 'expired' as const,
      id: 'expired',
      question: 'Need input?',
      askedAt: Date.now(),
      expiredAt: Date.now(),
    };
    decideQuestion(dir, 'expired', expired);
    fs.unlinkSync(join(dir, 'question.json'));
    assert.equal(expiredQuestion(dir)?.qid, 'expired');
    bridgeSampler(store, job, true)();
    assert.equal(job.reason, 'question_expired');
    assert.equal(failureReason({ ...job, state: 'paused' }), undefined);
  } finally {
    f.cleanup();
  }
});

test('an answer from the legacy mailbox remains first writer', () => {
  const f = fixture();
  try {
    fs.writeFileSync(join(f.home, 'answer-q.json'), JSON.stringify({ answer: 'original' }));
    assert.throws(() => publishAnswer(f.home, 'q', 'different'), /different answer/);
    assert.equal(readAnswerFile(join(f.home, 'answer-q.json')), 'original');
    publishAnswer(f.home, 'q', 'original');
    assert.equal(readAnswerFile(join(f.home, 'answer-q.json')), 'original');
  } finally {
    f.cleanup();
  }
});

test('compatibility mailbox failures cannot undo an already committed answer or expiry', t => {
  const f = fixture();
  const write = fs.writeFileSync;
  const link = fs.linkSync;
  t.mock.method(fs, 'writeFileSync', (path: fs.PathOrFileDescriptor, ...args: any[]) => {
    if (String(path).includes('question-expired.json.'))
      throw Object.assign(new Error('busy marker'), { code: 'EACCES' });
    return (write as any)(path, ...args);
  });
  t.mock.method(fs, 'linkSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith('answer-q.json'))
      throw Object.assign(new Error('busy answer'), { code: 'EACCES' });
    return link(from, to);
  });
  syncBuiltinESMExports();
  try {
    publishAnswer(f.home, 'q', 'B');
    assert.equal(readAnswerFile(join(f.home, 'answer-q.json')), 'B');
    fs.writeFileSync(
      join(f.home, 'question.json'),
      JSON.stringify({ id: 'expired', question: 'Choose?', askedAt: Date.now() })
    );
    assert.equal(expireQuestion(f.home, 'expired'), true);
    assert.equal(fs.existsSync(join(f.home, 'question-expired.json')), false);
    assert.equal(expiredQuestion(f.home)?.qid, 'expired');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    f.cleanup();
  }
});

for (const observed of [false, true])
  test(`live sampler recovers an unlinked expiry with observed=${observed}`, () => {
    const f = fixture();
    const store = new JobStore(f.home);
    const job = meta(f.home, { state: 'running' });
    store.create(job, 'p');
    const dir = store.dir(job.id);
    const sample = bridgeSampler(store, job);
    try {
      sample();
      const question = { id: 'missed-marker', question: 'Choose?', askedAt: Date.now() };
      fs.writeFileSync(join(dir, 'question.json'), JSON.stringify(question));
      if (observed) sample();
      decideQuestion(dir, question.id, { ...question, kind: 'expired', expiredAt: Date.now() });
      fs.unlinkSync(join(dir, 'question.json'));
      assert.equal(sample(), true);
      assert.equal(job.reason, 'question_expired');
      assert.equal(job.awaitingInput?.qid, question.id);
      assert.equal(sample(), false);
    } finally {
      f.cleanup();
    }
  });

test('an unseen expiry recovery retries after a transient lock without another directory write', t => {
  const f = fixture();
  const store = new JobStore(f.home);
  const job = meta(f.home, { state: 'running' });
  store.create(job, 'p');
  const dir = store.dir(job.id),
    qid = 'locked-expiry';
  const sample = bridgeSampler(store, job);
  try {
    sample();
    decideQuestion(dir, qid, {
      id: qid,
      question: 'Choose?',
      askedAt: Date.now(),
      kind: 'expired',
      expiredAt: Date.now(),
    });
    const read = fs.readFileSync;
    let busy = true;
    t.mock.method(fs, 'readFileSync', (file: any, ...args: any[]) => {
      if (String(file) === decisionPath(dir, qid) && busy) {
        busy = false;
        throw Object.assign(new Error('scanner lock'), { code: 'EBUSY' });
      }
      return (read as any)(file, ...args);
    });
    syncBuiltinESMExports();
    assert.throws(sample, /scanner lock/);
    assert.equal(sample(), true);
    assert.equal(job.reason, 'question_expired');
    assert.equal(job.awaitingInput?.qid, qid);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    f.cleanup();
  }
});
