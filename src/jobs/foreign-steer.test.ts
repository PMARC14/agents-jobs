import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeConnector, fixture, meta, until } from './test-helpers.js';
import { JobManager } from './manager.js';
import { currentOwner } from './proc.js';
import type { Connector } from './connector.js';
import type { StdinHandler } from './stdin.js';

/**
 * A next-turn steerable worker: its first stdin line is `{gate}` (it exits once the gate file exists)
 * and every steer line comes back as the final message. A resumed job's prompt is echoed and ends it.
 */
function steerable(f: ReturnType<typeof fixture>): Connector {
  writeFileSync(
    f.script,
    `
    const fs = require('node:fs');
    let gate;
    const say = event => console.log(JSON.stringify(event));
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      if (gate === undefined) {
        say({ type: 'thread.started', thread_id: 'fake' });
        try { gate = JSON.parse(line).gate; } catch { say({ type: 'item.completed', item: { text: line } }); process.exit(0); }
        return;
      }
      say({ type: 'item.completed', item: { text: line } });
    });
    const tick = () => (gate && fs.existsSync(gate) ? process.exit(0) : setTimeout(tick, 20));
    tick();
  `
  );
  const connector = {
    ...fakeConnector(f.script, 'other'),
    capabilities: { steering: 'next-turn', approvals: 'none', resume: true } as const,
  };
  const build = connector.build;
  connector.build = job => ({
    ...build(job),
    stdin: job.prompt.split('\n')[0] + '\n',
    stdinPlan: () => {
      const handler: StdinHandler = () => undefined;
      handler.onSteer = message => ({ write: message + '\n', delivered: 'queued' });
      return handler;
    },
  });
  return connector;
}

function barrier() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => (open = resolve));
  return { open, opened };
}

/** Holds the owner's `steer` until released; `entered()` waits until the owner took the request. */
function holdSteer(owner: JobManager) {
  const release = barrier();
  let taken = false;
  const real = owner.steer.bind(owner);
  (owner as any).steer = async (jobId: string, message: string, fromForeign?: boolean) => {
    taken = true;
    await release.opened;
    return real(jobId, message, fromForeign);
  };
  return {
    taken: () => taken,
    entered: () => until(() => taken, 'the owner took the request'),
    release: release.open,
  };
}

async function setup(callerDeps: ConstructorParameters<typeof JobManager>[3] = {}) {
  const f = fixture();
  const connector = steerable(f);
  const owner = new JobManager(connector, f.config);
  const other = new JobManager(connector, f.config, undefined, callerDeps);
  await owner.initialize();
  await other.initialize();
  const gate = join(f.home, 'gate');
  const { jobId } = await owner.start({ prompt: JSON.stringify({ gate }), cwd: f.home });
  await until(() => owner.store.get(jobId).state === 'running');
  const control = join(owner.store.dir(jobId), 'control');
  const steerLog = () => {
    try {
      return readFileSync(join(owner.store.dir(jobId), 'steer.log'), 'utf8')
        .trim()
        .split('\n');
    } catch {
      return [];
    }
  };
  return {
    f,
    owner,
    other,
    jobId,
    control,
    steerLog,
    finish: () => writeFileSync(gate, ''),
    files: () => (existsSync(control) ? readdirSync(control) : []),
    async dispose() {
      writeFileSync(gate, '');
      await owner.dispose();
      await other.dispose();
      f.cleanup();
    },
  };
}

test('foreign steer: the owner delivers it once and its ack outlives settlement until collected', async () => {
  const caller = barrier();
  let held = false;
  const s = await setup({
    sleep: async ms => {
      if (held) await caller.opened;
      await new Promise(resolve => setTimeout(resolve, ms));
    },
  });
  try {
    held = true;
    const sent = s.other.message(s.jobId, 'use tabs');
    await until(() => s.files().some(name => name.endsWith('.ack.json')), 'the owner acked');
    s.finish();
    await until(() => s.owner.store.get(s.jobId).state === 'completed', 'the job settled');
    assert.equal(
      s.files().filter(name => name.endsWith('.ack.json')).length,
      1,
      'settlement kept the uncollected ack'
    );
    held = false;
    caller.open();
    assert.deepEqual(await sent, {
      jobId: s.jobId,
      delivered: 'queued',
      message: 'Message queued for the next turn.',
    });
    assert.deepEqual(s.files(), [], 'the caller collected its ack');
    assert.equal(s.steerLog().length, 1);
    assert.equal(s.owner.store.get(s.jobId).steers, 1);
    assert.equal((await s.owner.watch(s.jobId, 20)).final, 'use tabs', 'the worker got it');
    assert.equal(s.owner.store.list().length, 1, 'no follow-up job');
  } finally {
    await s.dispose();
  }
});

test('foreign steer: a timeout reports delivery unknown and never resends; the late ack stays', async () => {
  let held: ReturnType<typeof holdSteer> | undefined;
  // The request keeps its real 15-second expiry, so a slow owner tick still takes it. Only the caller's
  // clock jumps past its deadline, and only once the owner took the request.
  const realNow = Date.now;
  let shift = 0;
  const s = await setup({
    sleep: async ms => {
      if (held) {
        await held.entered();
        shift = 60_000;
      }
      await new Promise(resolve => setTimeout(resolve, ms));
    },
  });
  try {
    held = holdSteer(s.owner);
    Date.now = () => realNow() + shift;
    try {
      await assert.rejects(s.other.message(s.jobId, 'use tabs'), /Delivery unknown/);
    } finally {
      Date.now = realNow;
    }
    assert.ok(held.taken());
    assert.equal(s.owner.store.list().length, 1, 'no follow-up job');
    held.release();
    await until(() => s.files().some(name => name.endsWith('.ack.json')), 'the late ack');
    const ack = JSON.parse(
      readFileSync(join(s.control, s.files().find(name => name.endsWith('.ack.json'))!), 'utf8')
    );
    assert.equal(ack.status, 'applied');
    assert.ok(ack.expiresAt > Date.now(), 'the ack is retained past the caller deadline');
    assert.equal(s.steerLog().length, 1, 'delivered exactly once');
    assert.equal(s.owner.store.list().length, 1);
  } finally {
    await s.dispose();
  }
});

test('foreign steer: a request the owner took as the job ended resumes as one follow-up', async () => {
  let polls = 0;
  const s = await setup({
    sleep: ms => {
      polls++;
      return new Promise(resolve => setTimeout(resolve, ms));
    },
  });
  try {
    const held = holdSteer(s.owner);
    const sent = s.other.message(s.jobId, 'use tabs');
    await held.entered();
    s.finish();
    await until(() => s.owner.store.get(s.jobId).state === 'completed', 'the job settled');
    const seen = polls;
    await until(() => polls >= seen + 2, 'the caller saw the ended job without an ack');
    held.release();
    const result = await sent;
    assert.equal(result.delivered, 'resume-after-stop');
    assert.ok('resumedJobId' in result && result.resumedJobId);
    assert.equal((await s.other.watch(result.resumedJobId!, 20)).final, 'use tabs');
    assert.equal(s.owner.store.list().length, 2, 'exactly one follow-up');
    assert.deepEqual(s.steerLog(), [], 'the original job never got it');
  } finally {
    await s.dispose();
  }
});

test('foreign steer: settlement answers a request the owner never took, so it resumes', async () => {
  const s = await setup();
  try {
    (s.owner as any).supervisor.applyControl = () => {};
    const sent = s.other.message(s.jobId, 'use tabs');
    await until(() => s.files().some(name => !name.endsWith('.ack.json')), 'the request');
    s.finish();
    const result = await sent;
    assert.equal(result.delivered, 'resume-after-stop');
    assert.equal((await s.other.watch((result as any).resumedJobId, 20)).final, 'use tabs');
    assert.equal(s.owner.store.list().length, 2, 'exactly one follow-up');
    assert.deepEqual(s.steerLog(), []);
  } finally {
    await s.dispose();
  }
});

test('foreign steer: a dead owner or a timeout reports delivery by claim; an unclaimed request on an ended job is closed', async () => {
  const f = fixture();
  const other = new JobManager(steerable(f), f.config);
  // Keep the dead owner's job running: recovery would end it, and an unclaimed steer would then resume.
  (other as any).supervisor.recoverOrphanLocked = async () => {};
  try {
    await other.initialize();
    other.store.create(
      meta(f.home, {
        id: 'dead',
        connector: 'other',
        state: 'running',
        owner: { pid: 2147483647, startTime: 'gone' },
        managerId: 'someone-else',
      }),
      'x'
    );
    const started = Date.now();
    await assert.rejects(other.message('dead', 'use tabs'), /stopped before applying/);
    assert.ok(Date.now() - started < 10000, 'failed fast, not at the deadline');
    assert.equal(other.store.list().length, 1, 'no follow-up job');

    // The owner claimed the request (renamed it) and died before acking: delivery is unknown.
    const control = join(other.store.dir('dead'), 'control');
    const claimed = other.message('dead', 'use tabs');
    await until(() => existsSync(control) && readdirSync(control).some(n => n.endsWith('.json')));
    const name = readdirSync(control).find(n => n.endsWith('.json'))!;
    renameSync(join(control, name), join(control, name.replace(/\.json$/, '.taken')));
    await assert.rejects(claimed, /Delivery unknown: the owning server stopped after taking/);
    assert.equal(other.store.list().length, 1, 'no follow-up job');

    // A live owner that never takes it: on timeout the request is withdrawn, provably undelivered.
    other.store.create(
      meta(f.home, {
        id: 'busy',
        connector: 'other',
        state: 'running',
        owner: await currentOwner(),
        managerId: 'someone-else',
      }),
      'x'
    );
    await assert.rejects(
      (other as any).supervisor.requestControl(
        'busy',
        { kind: 'steer', message: 'm' },
        400,
        'timed out'
      ),
      /not delivered and can be sent again/
    );

    other.store.create(
      meta(f.home, {
        id: 'ended',
        connector: 'other',
        state: 'completed',
        owner: await currentOwner(),
        managerId: 'someone-else',
      }),
      'x'
    );
    await new Promise(resolve => setTimeout(resolve, 5));
    await assert.rejects(
      (other as any).supervisor.requestControl(
        'ended',
        { kind: 'steer', message: 'm' },
        30000,
        'timed out'
      ),
      (error: Error) => error.name === 'JobInputClosedError'
    );
    assert.deepEqual(readdirSync(join(other.store.dir('ended'), 'control')), []);
  } finally {
    await other.dispose();
    f.cleanup();
  }
});

test('foreign steer: the owner never turns a steer into an answer to a question its caller did not see', async () => {
  const s = await setup();
  try {
    const job = s.owner.store.get(s.jobId);
    s.owner.store.write({
      ...job,
      awaitingInput: { qid: 'q1', question: 'which?', askedAt: Date.now() },
    });
    await assert.rejects(
      s.owner.steer(s.jobId, 'use tabs', true),
      /Job needs input; the message was not delivered/
    );
    assert.deepEqual(
      readdirSync(s.owner.store.dir(s.jobId)).filter(name => name.startsWith('answer')),
      []
    );
    assert.deepEqual(s.steerLog(), []);
  } finally {
    await s.dispose();
  }
});

test('foreign steer: a claimed steer the owner delivered as the job ended is reported delivered, not resent', async () => {
  let polls = 0;
  const s = await setup({
    sleep: ms => {
      polls++;
      return new Promise(resolve => setTimeout(resolve, ms));
    },
  });
  try {
    const release = barrier();
    let taken = false;
    // Stands in for a worker that accepted the message (a Codex turn/steer RPC) just before it exited.
    (s.owner as any).steer = async () => {
      taken = true;
      await release.opened;
      return { delivered: 'mid-turn' };
    };
    const sent = s.other.message(s.jobId, 'use tabs');
    await until(() => taken, 'the owner claimed the request');
    s.finish();
    await until(() => s.owner.store.get(s.jobId).state === 'completed', 'the job settled');
    const seen = polls;
    await until(() => polls >= seen + 2, 'the caller saw the ended job without an ack');
    release.open();
    assert.deepEqual(await sent, { jobId: s.jobId, delivered: 'mid-turn' });
    assert.equal(s.owner.store.list().length, 1, 'no follow-up job');
  } finally {
    await s.dispose();
  }
});

test('foreign steer: a question that appears after the caller checked input goes to the owner, which refuses', async () => {
  const s = await setup();
  try {
    // Keep the owner's sampler from rewriting the record while the question stands in it.
    const active = (s.owner as any).supervisor.active.get(s.jobId);
    active.sample = undefined;
    // agent_message checked input before this write; steer() rereads the record and finds the question.
    s.owner.store.write({
      ...s.owner.store.get(s.jobId),
      awaitingInput: { qid: 'q1', question: 'which?', askedAt: Date.now() },
    });
    await assert.rejects(
      s.other.steer(s.jobId, 'use tabs'),
      /owning server could not apply the request: Job needs input; the message was not delivered; use agent_answer \(qid q1\)/
    );
    assert.deepEqual(
      readdirSync(s.owner.store.dir(s.jobId)).filter(name => name.startsWith('answer')),
      [],
      'the caller did not answer the question locally'
    );
    assert.deepEqual(s.files(), [], 'the request was routed, taken and its ack collected');
    assert.deepEqual(s.steerLog(), []);
  } finally {
    await s.dispose();
  }
});
