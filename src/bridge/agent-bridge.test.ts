import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { fixture, until } from '../jobs/test-helpers.js';
import { createBridge } from './agent-bridge.js';
import { buildAppServer } from '../connectors/codex/codexAppServer.js';
import type { JobSpec } from '../jobs/connector.js';
import { claimQuestion, releaseQuestion } from '../jobs/question-claim.js';

async function peer(home: string, id: string) {
  const server = createBridge(home, id);
  const client = new Client({ name: 'fake', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test('a question without timeoutSec waits for its answer and advertises the omission guidance', async () => {
  const f = fixture();
  const dir = join(f.home, 'jobs', 'no-deadline');
  mkdirSync(dir, { recursive: true });
  const p = await peer(f.home, 'no-deadline');
  try {
    const tools = await p.client.listTools();
    assert.match(
      tools.tools.find(t => t.name === 'ask_orchestrator')!.description!,
      /Omit timeoutSec/
    );
    const ask = p.client.callTool({
      name: 'ask_orchestrator',
      arguments: { question: 'Wait for a decision?' },
    });
    await until(() => existsSync(join(dir, 'question.json')));
    const question = JSON.parse(readFileSync(join(dir, 'question.json'), 'utf8'));
    assert.equal(existsSync(join(dir, 'question-expired.json')), false);
    writeFileSync(
      join(dir, `answer-${question.id}.json`),
      JSON.stringify({ answer: 'Proceed with B' })
    );
    const reply: any = await ask;
    assert.equal(reply.content[0].text, 'Proceed with B');
    assert.equal(existsSync(join(dir, 'question-expired.json')), false);
  } finally {
    await p.close();
    f.cleanup();
  }
});

test('bridge retries a busy mailbox unlink and replaces stale mailbox on next ask', async () => {
  const f = fixture();
  const dir = join(f.home, 'jobs', 'mailbox');
  mkdirSync(dir, { recursive: true });
  const p = await peer(f.home, 'mailbox');
  const original = fs.unlinkSync;
  let failures = 0;
  try {
    fs.unlinkSync = ((path: fs.PathLike) => {
      if (String(path) === join(dir, 'question.json') && !failures++)
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return original(path);
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    await p.client.callTool({
      name: 'ask_orchestrator',
      arguments: { question: 'first', timeoutSec: 0.1 },
    });
    await until(() => !existsSync(join(dir, 'question.json')), 'retry unlink', 1500);
    assert.ok(failures >= 2);
    writeFileSync(
      join(dir, 'question.json'),
      JSON.stringify({ id: 'stale', question: 'old', askedAt: 1 })
    );
    const ask = p.client.callTool({
      name: 'ask_orchestrator',
      arguments: { question: 'second', timeoutSec: 0.2 },
    });
    await until(
      () => JSON.parse(readFileSync(join(dir, 'question.json'), 'utf8')).id !== 'stale',
      'replace stale',
      1500
    );
    await ask;
  } finally {
    fs.unlinkSync = original;
    syncBuiltinESMExports();
    await p.close();
    f.cleanup();
  }
});

test('native and bridge question claims exclude another asker before mailbox publication', async () => {
  const f = fixture();
  const dir = join(f.home, 'jobs', 'claims');
  mkdirSync(dir, { recursive: true });
  const p = await peer(f.home, 'claims');
  const writes: any[] = [];
  const job = {
    finalPath: join(dir, 'final.txt'),
    cwd: f.home,
    mode: 'write',
    prompt: 'fake',
  } as JobSpec;
  const handler = buildAppServer(job, 'fake', { config: {}, prompt: 'fake' } as any).stdinPlan({
    apply(a) {
      if (a.write) writes.push(JSON.parse(a.write));
    },
    emit() {},
  });
  try {
    assert.equal(
      claimQuestion(dir, { owner: 'native', id: 'first', ts: Date.now(), timeoutMs: 10000 }),
      true
    );
    await assert.rejects(
      p.client.callTool({
        name: 'ask_orchestrator',
        arguments: { question: 'bridge', timeoutSec: 0.1 },
      }),
      /already awaiting/i
    );
    handler(
      JSON.stringify({
        id: 'native-second',
        method: 'item/tool/requestUserInput',
        params: { questions: [{ id: 'a', question: 'native' }] },
      }),
      'stdout'
    );
    assert.match(
      writes.find(m => m.id === 'native-second')?.error?.message ?? '',
      /already awaiting/i
    );
    assert.equal(existsSync(join(dir, 'question.json')), false);
  } finally {
    handler.dispose?.();
    releaseQuestion(dir, 'first');
    await p.close();
    f.cleanup();
  }
});

test('live native and bridge questions exclude each other and expired claims can be replaced', async () => {
  const f = fixture();
  const dir = join(f.home, 'jobs', 'both');
  mkdirSync(dir, { recursive: true });
  const p = await peer(f.home, 'both');
  const writes: any[] = [];
  const job = {
    finalPath: join(dir, 'final.txt'),
    cwd: f.home,
    mode: 'write',
    prompt: 'fake',
  } as JobSpec;
  const handler = buildAppServer(job, 'fake', { config: {}, prompt: 'fake' } as any).stdinPlan({
    apply(a) {
      if (a.write) writes.push(JSON.parse(a.write));
    },
    emit() {},
  });
  const native = (id: string) =>
    handler(
      JSON.stringify({
        id,
        method: 'item/tool/requestUserInput',
        params: { questions: [{ id: 'a', question: 'native' }] },
      }),
      'stdout'
    );
  try {
    writeFileSync(
      join(dir, 'question.lock'),
      JSON.stringify({ owner: 'old', id: 'old', ts: 1, timeoutMs: 1 })
    );
    native('first');
    assert.notEqual(JSON.parse(readFileSync(join(dir, 'question.lock'), 'utf8')).id, 'old');
    await assert.rejects(
      p.client.callTool({
        name: 'ask_orchestrator',
        arguments: { question: 'bridge', timeoutSec: 1 },
      }),
      /already awaiting/i
    );
    handler(
      JSON.stringify({ method: 'serverRequest/resolved', params: { requestId: 'first' } }),
      'stdout'
    );
    // Dispose clears a native request even when the fake server has no initialized thread.
    handler.dispose?.();
    const ask = p.client.callTool({
      name: 'ask_orchestrator',
      arguments: { question: 'bridge', timeoutSec: 3600 },
    });
    await until(() => existsSync(join(dir, 'question.json')), 'bridge question', 1500);
    const second = buildAppServer(job, 'fake', { config: {}, prompt: 'fake' } as any).stdinPlan({
      apply(a) {
        if (a.write) writes.push(JSON.parse(a.write));
      },
      emit() {},
    });
    try {
      second(
        JSON.stringify({
          id: 'second',
          method: 'item/tool/requestUserInput',
          params: { questions: [{ id: 'a', question: 'native' }] },
        }),
        'stdout'
      );
      assert.match(writes.find(m => m.id === 'second')?.error?.message ?? '', /already awaiting/i);
    } finally {
      second.dispose?.();
    }
    const qid = JSON.parse(readFileSync(join(dir, 'question.json'), 'utf8')).id;
    writeFileSync(join(dir, `answer-${qid}.json`), JSON.stringify({ answer: 'release claim' }));
    const reply: any = await ask;
    assert.equal(reply.content[0].type === 'text' && reply.content[0].text, 'release claim');
    assert.equal(existsSync(join(dir, 'question.lock')), false);
  } finally {
    handler.dispose?.();
    await p.close();
    f.cleanup();
  }
});

test('a managed expired call cannot return when metadata settles before its worker is killed', async () => {
  const f = fixture();
  const dir = join(f.home, 'jobs', 'managed-expiry');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ state: 'running' }));
  const p = await peer(f.home, 'managed-expiry');
  let returned = false;
  const ask = p.client.callTool({
    name: 'ask_orchestrator',
    arguments: { question: 'Choose?', timeoutSec: 0.1 },
  });
  void ask.then(
    () => {
      returned = true;
    },
    () => {}
  );
  try {
    await until(() => existsSync(join(dir, 'question-expired.json')));
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ state: 'paused' }));
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(returned, false, 'settled metadata is not proof that the worker is dead');
  } finally {
    await p.close();
    await ask.catch(() => {});
    f.cleanup();
  }
});

test('an answer equal to the expiry instruction remains an answer for a managed worker', async () => {
  const { publishAnswer } = await import('../jobs/bridge.js');
  const { QUESTION_EXPIRED_INSTRUCTION } = await import('../jobs/question-expiry.js');
  const f = fixture();
  const dir = join(f.home, 'jobs', 'sentinel-answer');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ state: 'running' }));
  const p = await peer(f.home, 'sentinel-answer');
  try {
    const ask = p.client.callTool(
      { name: 'ask_orchestrator', arguments: { question: 'Choose?', timeoutSec: 0.1 } },
      undefined,
      { timeout: 1500 }
    );
    await until(() => existsSync(join(dir, 'question.json')));
    const qid = JSON.parse(readFileSync(join(dir, 'question.json'), 'utf8')).id;
    publishAnswer(dir, qid, QUESTION_EXPIRED_INSTRUCTION);
    const reply: any = await ask;
    assert.equal(reply.content[0].text, QUESTION_EXPIRED_INSTRUCTION);
    assert.equal(existsSync(join(dir, 'question-expired.json')), false);
  } finally {
    await p.close();
    f.cleanup();
  }
});

test('a temporarily locked winning answer remains deliverable after the deadline', async t => {
  const { publishAnswer } = await import('../jobs/bridge.js');
  const f = fixture();
  const dir = join(f.home, 'jobs', 'locked-answer');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ state: 'running' }));
  const p = await peer(f.home, 'locked-answer');
  try {
    const ask = p.client.callTool(
      { name: 'ask_orchestrator', arguments: { question: 'Choose?', timeoutSec: 0.1 } },
      undefined,
      { timeout: 5000 }
    );
    await until(() => existsSync(join(dir, 'question.json')));
    const qid = JSON.parse(readFileSync(join(dir, 'question.json'), 'utf8')).id;
    publishAnswer(dir, qid, 'B');
    const read = fs.readFileSync;
    const busyUntil = Date.now() + 300;
    t.mock.method(fs, 'readFileSync', (path: any, ...args: any[]) => {
      if (String(path) === join(dir, `question-decision-${qid}.json`) && Date.now() < busyUntil)
        throw Object.assign(new Error('scanner lock'), { code: 'EBUSY' });
      return (read as any)(path, ...args);
    });
    syncBuiltinESMExports();
    const reply: any = await ask;
    assert.equal(reply.content[0].text, 'B');
    assert.equal(existsSync(join(dir, 'question-expired.json')), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await p.close();
    f.cleanup();
  }
});

test('approve maps a permission prompt to the mailbox and returns the orchestrator decision', async () => {
  const f = fixture();
  const dir = join(f.home, 'jobs', 'approving');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'meta.json'),
    JSON.stringify({ id: 'approving', state: 'running', approvalTimeoutMin: 5 })
  );
  const { approvalFor } = await import('./agent-bridge.js');
  const { answerApproval } = await import('../jobs/approvals.js');
  assert.deepEqual(approvalFor('Bash', { command: 'npm test' }), {
    kind: 'commandExecution',
    summary: 'Bash: npm test',
  });
  assert.deepEqual(approvalFor('Write', { file_path: 'a.txt' }), {
    kind: 'fileChange',
    summary: 'Write: a.txt',
  });
  assert.equal(approvalFor('WebFetch', { url: 'https://x' }).kind, 'permissions');
  const plain = await peer(f.home, 'approving');
  try {
    assert.ok(
      !(await plain.client.listTools()).tools.some(t => t.name === 'approve'),
      'approve only with approvals on'
    );
  } finally {
    await plain.close();
  }
  const server = createBridge(f.home, 'approving', { approvals: true });
  const client = new Client({ name: 'fake', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  try {
    assert.ok((await client.listTools()).tools.some(t => t.name === 'approve'));
    let previous = '';
    for (const [decision, behavior] of [
      ['accept', 'allow'],
      ['decline', 'deny'],
    ] as const) {
      const call = client.callTool({
        name: 'approve',
        arguments: { tool_name: 'Bash', input: { command: 'ls' } },
      });
      let id = '';
      // Each call publishes a new approval; wait for this one, not the last round's.
      await until(() => {
        if (!existsSync(join(dir, 'approval.json'))) return false;
        const approval = JSON.parse(readFileSync(join(dir, 'approval.json'), 'utf8'));
        if (approval.summary !== 'Bash: ls' || approval.id === previous) return false;
        id = approval.id;
        return true;
      });
      previous = id;
      answerApproval(dir, id, decision);
      const reply: any = await call;
      const parsed = JSON.parse(reply.content[0].text);
      assert.equal(parsed.behavior, behavior);
      if (behavior === 'allow') assert.deepEqual(parsed.updatedInput, { command: 'ls' });
      else assert.match(parsed.message, /Orchestrator decision: decline/);
    }
    // A prompt Claude cancels is withdrawn, so the job stops reporting it and later prompts are not blocked.
    const controller = new AbortController();
    const cancelled = client
      .callTool(
        { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'rm x' } } },
        undefined,
        { signal: controller.signal }
      )
      .catch(() => 'aborted');
    await until(
      () =>
        existsSync(join(dir, 'approval.json')) &&
        JSON.parse(readFileSync(join(dir, 'approval.json'), 'utf8')).summary === 'Bash: rm x'
    );
    controller.abort();
    assert.equal(await cancelled, 'aborted');
    await until(() => !existsSync(join(dir, 'approval.json')));
    const next = client.callTool({
      name: 'approve',
      arguments: { tool_name: 'Bash', input: { command: 'pwd' } },
    });
    let nextId = '';
    await until(() => {
      if (!existsSync(join(dir, 'approval.json'))) return false;
      const approval = JSON.parse(readFileSync(join(dir, 'approval.json'), 'utf8'));
      nextId = approval.summary === 'Bash: pwd' ? approval.id : '';
      return !!nextId;
    });
    answerApproval(dir, nextId, 'accept');
    assert.equal(JSON.parse(((await next) as any).content[0].text).behavior, 'allow');
  } finally {
    await client.close();
    await server.close();
    f.cleanup();
  }
});

test('bridge releases its question mutex when question.lock is unreadable during cleanup', async t => {
  const f = fixture();
  const dir = join(f.home, 'jobs', 'h7-bridge');
  mkdirSync(dir, { recursive: true });
  const p = await peer(f.home, 'h7-bridge');
  const lockPath = join(dir, 'question.lock');
  const origRead = fs.readFileSync;
  let blockLock = true;
  try {
    const ask1 = p.client.callTool({ name: 'ask_orchestrator', arguments: { question: 'first?' } });
    await until(() => existsSync(join(dir, 'question.json')));
    const qid1 = JSON.parse(readFileSync(join(dir, 'question.json'), 'utf8')).id;
    t.mock.method(fs, 'readFileSync', (path: any, ...args: any[]) => {
      if (blockLock && String(path) === lockPath)
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return (origRead as any)(path, ...args);
    });
    syncBuiltinESMExports();
    writeFileSync(join(dir, `answer-${qid1}.json`), JSON.stringify({ answer: 'A' }));
    const reply1: any = await ask1;
    assert.equal(reply1.content[0].text, 'A');

    blockLock = false;
    const ask2 = p.client.callTool({
      name: 'ask_orchestrator',
      arguments: { question: 'second?' },
    });
    await until(
      () =>
        existsSync(join(dir, 'question.json')) &&
        JSON.parse(readFileSync(join(dir, 'question.json'), 'utf8')).id !== qid1
    );
    const qid2 = JSON.parse(readFileSync(join(dir, 'question.json'), 'utf8')).id;
    writeFileSync(join(dir, `answer-${qid2}.json`), JSON.stringify({ answer: 'B' }));
    const reply2: any = await ask2;
    assert.equal(reply2.content[0].text, 'B');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await p.close();
    f.cleanup();
  }
});
