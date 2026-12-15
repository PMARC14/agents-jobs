import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildAppServer, parseAppServer } from '../connectors/codex/codexAppServer.js';
import { JobManager } from './manager.js';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';
import { expireQuestion, expiredQuestion } from './question-expiry.js';

test('native Codex expiry interrupts with the request outstanding and resumes on a late answer', async () => {
  const f = fixture();
  const log = join(f.home, 'wire.log');
  writeFileSync(
    f.script,
    `
const fs = require('node:fs');
const send = m => console.log(JSON.stringify(m));
let resumed = false;
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  fs.appendFileSync(process.argv[2], JSON.stringify(m) + '\\n');
  if (m.method === 'initialize') send({id:m.id,result:{}});
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    resumed = m.method === 'thread/resume';
    send({id:m.id,result:{thread:{id:'retained-session'}}});
  }
  if (m.method === 'turn/start') {
    send({id:m.id,result:{turn:{id:'turn'}}});
    send({method:'turn/started',params:{threadId:'retained-session',turn:{id:'turn'}}});
    if (resumed) {
      send({method:'item/completed',params:{item:{type:'agentMessage',text:m.params.input[0].text}}});
      send({method:'turn/completed',params:{threadId:'retained-session',turn:{id:'turn',status:'completed'}}});
    } else send({id:'question',method:'item/tool/requestUserInput',params:{questions:[{id:'choice',question:'Choose a destination?'}]}});
  }
  if (m.method === 'turn/interrupt') {
    send({id:m.id,result:{}});
    send({method:'turn/completed',params:{threadId:'retained-session',turn:{id:'turn',status:'interrupted'}}});
  }
  if (m.id === 'question' && m.result) fs.appendFileSync(process.argv[2], 'unexpected continuation\\n');
});
`
  );
  const connector = fakeConnector(f.script);
  connector.parse = parseAppServer;
  connector.build = job => ({
    ...buildAppServer(job, process.execPath, { config: {}, prompt: job.prompt } as any, {
      questionTimeoutMs: 200,
      questionPollMs: 50,
    }),
    args: [f.script, log],
  });
  const manager = new JobManager(connector, f.config);
  try {
    const { jobId } = await manager.start({
      cwd: f.home,
      prompt: 'Ask a question',
      transport: 'app-server',
    });
    await until(() => manager.store.get(jobId).state === 'paused', 'native expiry pauses');
    const paused = await manager.watch(jobId, 0, { untilNextEvent: {} });
    assert.equal(paused.event, 'paused');
    assert.equal(paused.reason, 'question_expired');
    assert.match(paused.awaitingInput!.question, /Choose a destination/);
    const wire = readFileSync(log, 'utf8');
    assert.match(wire, /turn\/interrupt/);
    assert.doesNotMatch(wire, /unexpected continuation/);
    const response = await manager.respond(jobId, {
      qid: paused.awaitingInput!.qid,
      answer: 'Destination B',
    });
    assert.ok(response.resumedJobId);
    const next = await manager.watch(response.resumedJobId!, 10, { untilNextEvent: {} });
    assert.equal(next.event, 'stopped');
    assert.equal(next.sessionId, 'retained-session');
    assert.match(next.final, /Choose a destination/);
    assert.match(next.final, /Destination B/);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a replacement manager pauses an expired orphan instead of preserving or retrying it', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const job = meta(f.home, {
      id: 'expired-orphan',
      state: 'running',
      sessionId: 'session',
      owner: { pid: 2147483647, startTime: 'dead' },
    });
    manager.store.create(job, 'original');
    writeFileSync(
      join(manager.store.dir(job.id), 'question.json'),
      JSON.stringify({ id: 'qid', question: 'Need a decision?', askedAt: Date.now() })
    );
    assert.equal(expireQuestion(manager.store.dir(job.id), 'qid'), true);
    await manager.initialize();
    const paused = manager.store.get(job.id);
    assert.equal(paused.state, 'paused');
    assert.equal(paused.reason, 'question_expired');
    assert.equal(paused.awaitingInput!.qid, 'qid');
    assert.equal(paused.sessionId, 'session');
    assert.equal(expiredQuestion(manager.store.dir(job.id))!.question, 'Need a decision?');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});
