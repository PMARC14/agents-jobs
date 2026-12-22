import { test } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { JobManager } from './manager.js';
import { currentOwner, processTreeAlive, KILL_TIMEOUT_MS, closeGrace } from './proc.js';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';
import { fakeChild, flush } from './review-fakes.js';
import type { JobEvent } from './connector.js';

async function setup(t: any, verify = false, treeAlive?: typeof processTreeAlive) {
  const f = fixture();
  const connector = fakeConnector(f.script);
  let emit!: (event: JobEvent) => void;
  connector.build = () => ({
    exe: process.execPath,
    args: [],
    stdin: '',
    stdinPlan: context => {
      emit = context.emit;
      return () => undefined;
    },
  });
  const manager = new JobManager(connector, f.config, undefined, {
    verifyShell: async () => process.execPath,
    processTreeAlive: treeAlive,
    sleep: async () => {},
  });
  await manager.initialize();
  t.mock.method(manager['scheduler'], 'tick', async () => {});
  const owner = await currentOwner();
  const children = [fakeChild(424250), fakeChild(424251)];
  let spawned = 0;
  const alive = new Set(children.map(c => c.pid));
  const previous = process.env.AGENTS_JOBS_NO_JOBOBJECT;
  process.env.AGENTS_JOBS_NO_JOBOBJECT = '1';
  const realKill = process.kill.bind(process);
  t.mock.method(process, 'kill', (pid: number, signal: any) => {
    // POSIX probes the group with a negative PID; Windows probes the process.
    const workerPid = Math.abs(pid);
    if (!children.some(c => c.pid === workerPid)) return realKill(pid, signal);
    if (!alive.has(workerPid)) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    return true;
  });
  // Every process here is an EventEmitter. Inspection is answered in memory as well.
  t.mock.method(cp, 'spawn', (exe: string, args: string[]) => {
    if (exe === process.execPath) {
      const child = children[spawned++];
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }
    const child = fakeChild();
    queueMicrotask(() => {
      const rows = children
        .filter(item => alive.has(item.pid))
        .map(item => ({ ProcessId: item.pid, ParentProcessId: 0, Start: '1234' }));
      child.stdout.emit(
        'data',
        Buffer.from(args.join(' ').includes('Get-Process -Id') ? '1234' : JSON.stringify(rows))
      );
      child.close();
    });
    return child;
  });
  const job = meta(f.home, {
    owner,
    managerId: (manager as any).id,
    reserved: true,
    timeoutMin: 120,
    mode: verify ? 'trusted' : 'read',
    verifyCommand: verify ? 'fake verify' : undefined,
    stallTimeoutMin: 1,
    onStall: 'kill',
  });
  manager.store.create(job, 'fake');
  (manager as any).supervisor.launchReservedLocked(job);
  await flush();
  const active = (manager as any).supervisor.active.get(job.id);
  return {
    ...f,
    manager,
    children,
    job,
    active,
    alive,
    emit: (event: JobEvent) => emit(event),
    async cleanup() {
      children.forEach(child => {
        alive.delete(child.pid);
        child.close();
      });
      await active.finished;
      await manager.dispose();
      if (previous === undefined) delete process.env.AGENTS_JOBS_NO_JOBOBJECT;
      else process.env.AGENTS_JOBS_NO_JOBOBJECT = previous;
      f.cleanup();
    },
  };
}

test(
  'approval waiting and response restart the stall clock',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = await setup(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    try {
      f.emit({
        pendingApproval: { id: 'fake', kind: 'command', summary: 'fake', requestedAt: now },
      });
      now += 11 * 60000;
      f.active.sample();
      now += 11 * 60000;
      f.active.sample();
      assert.equal(f.job.stalled, undefined);
      // The response may arrive a long time after the last pump sample.
      now += 2 * 60000;
      f.emit({ pendingApproval: null });
      f.active.sample();
      assert.equal(f.job.stalled, undefined);
      now += 59000;
      f.active.sample();
      assert.equal(f.job.stalled, undefined);
      f.job.onStall = 'report';
      now += 1001;
      f.active.sample();
      assert.equal(f.job.stalled, true, 'the detector resumes after a full new timeout');
    } finally {
      await f.cleanup();
    }
  }
);

test(
  'turn-end cleanup of a question and an approval together never advances the event sequence with the obsolete question',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = await setup(t);
    try {
      const dir = f.manager.store.dir(f.job.id);
      fs.writeFileSync(
        `${dir}/question.json`,
        JSON.stringify({ id: 'q1', question: 'q?', askedAt: Date.now() })
      );
      f.emit({
        pendingApproval: { id: 'a1', kind: 'command', summary: 'run it', requestedAt: Date.now() },
      });
      f.active.sample();
      const both = f.manager.store.get(f.job.id);
      assert.equal(both.awaitingInput?.qid, 'q1');
      assert.equal(both.pendingApproval?.id, 'a1');
      // The turn ends: the connector removes the question mailbox, then clears the approval.
      fs.unlinkSync(`${dir}/question.json`);
      f.emit({ pendingApproval: null });
      const after = f.manager.store.get(f.job.id);
      assert.equal(
        after.awaitingInput,
        undefined,
        'the stale question is cleared in the same save'
      );
      assert.equal(after.pendingApproval, undefined);
      assert.equal(after.seq, both.seq, 'no event for a watcher to wake on');
    } finally {
      await f.cleanup();
    }
  }
);

test(
  'noise-only worker output flags a stall and only meaningful output clears it',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = await setup(t);
    Object.assign(f.manager.connector, {
      isNoise: (line: string) => JSON.parse(line).method === 'skills/changed',
    });
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    f.job.onStall = 'report';
    try {
      for (let i = 0; i < 4; i++) {
        now += 20000;
        f.children[0].stdout.emit('data', '{"method":"skills/changed"}\n');
        f.active.sample();
      }
      assert.equal(f.job.stalled, true);
      f.children[0].stdout.emit('data', '{"method":"skills/changed"}\n');
      f.active.sample();
      assert.equal(f.job.stalled, true, 'noise must not clear a reported stall');
      f.children[0].stdout.emit('data', '{"method":"item/agentMessage/delta"}\n');
      f.active.sample();
      assert.equal(f.job.stalled, false);
    } finally {
      await f.cleanup();
    }
  }
);

test('orphan recorder owns lost jobs and can retry cleanup', async () => {
  const f = fixture();
  let fail = true;
  let kills = 0;
  const manager = new JobManager(fakeConnector(f.script), f.config, undefined, {
    async killTree() {
      kills++;
      if (fail) throw new Error('fake kill failure');
    },
  });
  try {
    manager.store.create(
      meta(f.home, {
        id: 'orphan',
        state: 'running',
        reserved: true,
        owner: { ...(await currentOwner()), startTime: 'dead owner' },
        process: { pid: 424252, startTime: 'fake' },
      }),
      'fake'
    );
    await manager.initialize();
    const lost = manager.store.get('orphan');
    assert.equal(lost.state, 'lost');
    assert.equal(manager.isOwn(lost), true);
    manager.store.write(lost);
    fail = false;
    await manager.cancel('orphan');
    assert.equal(manager.store.get('orphan').reserved, false);
    assert.equal(kills, 2);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('pump retains a kill-failed reservation until its POSIX group disappears', async () => {
  const f = fixture();
  let groupAlive = true;
  let probes = 0;
  const manager = new JobManager(fakeConnector(f.script), f.config, undefined, {
    processTreeAlive: (root, recorded) =>
      processTreeAlive(root, recorded, {
        platform: 'linux',
        ownerAlive: async () => false,
        startTime: async () => undefined,
        kill(pid, signal) {
          assert.equal(pid, -424254);
          assert.equal(signal, 0);
          probes++;
          if (!groupAlive) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        },
      }),
  });
  try {
    await manager.initialize();
    const job = meta(f.home, {
      state: 'failed',
      reason: 'kill-failed',
      reserved: true,
      owner: await currentOwner(),
      managerId: (manager as any).id,
      process: { pid: 424254, startTime: '42' },
    });
    manager.store.create(job, 'p');
    await (manager as any).scheduler.tick();
    assert.equal(manager.store.get(job.id).reserved, true);
    groupAlive = false;
    await (manager as any).scheduler.tick();
    assert.equal(manager.store.get(job.id).reserved, false);
    assert.ok(probes >= 2);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('onClosed retains a kill-failed reservation while its POSIX group lives', async t => {
  let groupAlive = true;
  let probes = 0;
  const f = await setup(t, false, (root, recorded) =>
    processTreeAlive(root, recorded, {
      platform: 'linux',
      ownerAlive: async () => false,
      startTime: async () => undefined,
      kill(pid, signal) {
        assert.equal(pid, -424250);
        assert.equal(signal, 0);
        probes++;
        if (!groupAlive) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      },
    })
  );
  try {
    const timers: { fire(): void; ms: number }[] = [];
    const origSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (fire: () => void, ms: number) => {
      if (ms === KILL_TIMEOUT_MS) {
        timers.push({ fire, ms });
        return { unref() {} } as any;
      }
      return origSetTimeout(fire, ms);
    });
    const stopping = f.active.process.stop();
    await flush();
    timers.find(timer => timer.ms === KILL_TIMEOUT_MS)!.fire();
    await stopping;
    await f.active.finished;
    await until(() => probes > 0, 'cleanup checks the process group');
    const probesBeforeClose = probes;
    f.alive.delete(f.children[0].pid);
    f.children[0].close();
    await until(() => probes > probesBeforeClose, 'late close checks the process group again');
    assert.equal(f.manager.store.get(f.job.id).reserved, true);
    groupAlive = false;
    await (f.manager as any).scheduler.promote();
    assert.equal(f.manager.store.get(f.job.id).reserved, false);
  } finally {
    await f.cleanup();
  }
});

test('#8: late onClosed after cancel() retry never reverts meta.json back to kill-failed', async t => {
  let treeAlive = true;
  const f = await setup(t, false, async () => treeAlive);
  try {
    const timers: { fire(): void; ms: number }[] = [];
    const origSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (fire: () => void, ms: number) => {
      if (ms === KILL_TIMEOUT_MS) {
        timers.push({ fire, ms });
        return { unref() {} } as any;
      }
      return origSetTimeout(fire, ms);
    });
    const stopping = f.active.process.stop();
    await flush();
    timers.find(timer => timer.ms === KILL_TIMEOUT_MS)!.fire();
    await stopping;
    await f.active.finished;
    const failed = f.manager.store.get(f.job.id);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.reason, 'kill-failed');
    assert.equal(failed.reserved, true);

    // Retry cancel succeeds and persists state: 'killed', reason: 'cancelled', reserved: false.
    (f.manager as any).supervisor.kill = async () => {
      treeAlive = false;
    };
    await f.manager.cancel(f.job.id);
    const cancelled = f.manager.store.get(f.job.id);
    assert.equal(cancelled.state, 'killed');
    assert.equal(cancelled.reason, 'cancelled');
    assert.equal(cancelled.reserved, false);

    // Late stdio close fires onClosed() with the stale closure job (which had reserved: true, state: 'failed').
    const get = t.mock.method(f.manager.store, 'get');
    f.alive.delete(f.children[0].pid);
    f.children[0].close();
    await until(() => get.mock.callCount() > 0, 'late close reads the settled record');

    const afterClose = f.manager.store.get(f.job.id);
    assert.equal(afterClose.state, 'killed', 'late onClosed must not revert state to failed');
    assert.equal(
      afterClose.reason,
      'cancelled',
      'late onClosed must not revert reason to kill-failed'
    );
    assert.equal(afterClose.reserved, false);
  } finally {
    await f.cleanup();
  }
});

for (const timerFirst of [false, true])
  test(
    `onClosed waits for settlement before releasing a kill-failed worker slot (deadline=${timerFirst})`,
    { skip: process.platform !== 'win32' },
    async t => {
      const f = await setup(t);
      try {
        // Complete done with killFailed before invoking onClosed in the same event turn,
        // matching proc.complete(): promise handlers have not executed yet.
        const timers: { fire(): void; ms: number }[] = [];
        t.mock.method(globalThis, 'setTimeout', (fire: () => void, ms: number) => {
          timers.push({ fire, ms });
          return { unref() {} } as any;
        });
        const stopping = f.active.process.stop();
        await flush();
        // Block the final page read so closing races with settle's reserved=true write.
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
          release = resolve;
        });
        const page = f.manager.store.page.bind(f.manager.store);
        t.mock.method(f.manager.store, 'page', async (...args: Parameters<typeof page>) => {
          await gate;
          return page(...args);
        });
        f.emit({ final: 'fake final' });
        if (timerFirst) {
          timers.find(timer => timer.ms === KILL_TIMEOUT_MS)!.fire();
          await stopping;
        }
        f.alive.delete(f.children[0].pid);
        f.children[0].close();
        await flush();
        release();
        await f.active.finished;
        await flush();
        assert.equal(f.manager.store.get(f.job.id).reserved, false);
        assert.equal((f.manager as any).supervisor.active.has(f.job.id), false);
      } finally {
        await f.cleanup();
      }
    }
  );

test(
  'verification close releases its kill-failed slot after settlement',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = await setup(t, true);
    try {
      f.alive.delete(f.children[0].pid);
      f.children[0].close();
      await flush();
      assert.equal(f.job.process?.pid, f.children[1].pid);
      const timers: { fire(): void; ms: number }[] = [];
      t.mock.method(globalThis, 'setTimeout', (fire: () => void, ms: number) => {
        timers.push({ fire, ms });
        return { unref() {} } as any;
      });
      // Emulate a successful bounded-output replacement even while the fake child owns
      // the verify descriptor; this case isolates the missing verify onClosed callback.
      const rename = fs.renameSync;
      t.mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
        if (String(target) === f.manager.store.path(f.job.id, 'verify')) {
          fs.rmSync(source);
          return;
        }
        rename(source, target);
      });
      syncBuiltinESMExports();
      const stopping = (f.manager as any).supervisor.active.get(f.job.id).process.stop('timeout');
      await flush();
      timers.find(timer => timer.ms === KILL_TIMEOUT_MS)!.fire();
      await stopping;
      await f.active.finished;
      assert.equal(f.manager.store.get(f.job.id).reserved, true);
      f.alive.delete(f.children[1].pid);
      f.children[1].close();
      await flush();
      assert.equal(f.manager.store.get(f.job.id).reserved, false);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await f.cleanup();
    }
  }
);

test(
  'verification persistence failure retains the slot when cleanup failed',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = await setup(t, true);
    try {
      f.alive.delete(f.children[0].pid);
      f.children[0].close();
      await flush();
      const timers: { fire(): void; ms: number }[] = [];
      t.mock.method(globalThis, 'setTimeout', (fire: () => void, ms: number) => {
        timers.push({ fire, ms });
        return { unref() {} } as any;
      });
      const write = fs.writeFileSync;
      t.mock.method(fs, 'writeFileSync', (path: any, ...args: any[]) => {
        if (
          String(path).startsWith(f.manager.store.path(f.job.id, 'verify') + '.') &&
          String(path).endsWith('.tmp')
        )
          throw new Error('fake verify persistence failure');
        return (write as any)(path, ...args);
      });
      syncBuiltinESMExports();
      const stopping = (f.manager as any).supervisor.active.get(f.job.id).process.stop();
      await flush();
      timers.find(timer => timer.ms === KILL_TIMEOUT_MS)!.fire();
      await stopping;
      await f.active.finished;
      assert.equal(f.manager.store.get(f.job.id).reason, 'store_error');
      assert.equal(f.manager.store.get(f.job.id).reserved, true);
      assert.equal((f.manager as any).supervisor.active.has(f.job.id), true);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await f.cleanup();
    }
  }
);

test(
  'a clean exit whose process cleanup failed does not start verification or drop the worker identity',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = await setup(t, true);
    try {
      const timers: { fire(): void; ms: number }[] = [];
      t.mock.method(globalThis, 'setTimeout', (fire: () => void, ms: number) => {
        timers.push({ fire, ms });
        return { unref() {} } as any;
      });
      f.children[0].exitCode = 0;
      f.children[0].emit('exit', 0, null); // stdio stays open: a descendant holds it
      await flush();
      timers.find(timer => timer.ms === closeGrace.ms)!.fire();
      await flush();
      timers.find(timer => timer.ms === KILL_TIMEOUT_MS)!.fire();
      await f.active.finished;
      const stored = f.manager.store.get(f.job.id);
      assert.equal(stored.reason, 'kill-failed');
      assert.equal(stored.reserved, true);
      assert.equal(stored.process?.pid, f.children[0].pid, 'the unconfirmed worker stays recorded');
      assert.equal(stored.verify, undefined);
    } finally {
      await f.cleanup();
    }
  }
);

test(
  'a transient mailbox error in the final sample keeps an unconfirmed worker reserved',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = await setup(t);
    try {
      const timers: { fire(): void; ms: number }[] = [];
      t.mock.method(globalThis, 'setTimeout', (fire: () => void, ms: number) => {
        timers.push({ fire, ms });
        return { unref() {} } as any;
      });
      const jobDir = f.manager.store.dir(f.job.id);
      const stat = fs.statSync;
      t.mock.method(fs, 'statSync', (path: any, ...args: any[]) => {
        if (String(path) === jobDir) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return (stat as any)(path, ...args);
      });
      syncBuiltinESMExports();
      f.children[0].exitCode = 0;
      f.children[0].emit('exit', 0, null);
      await flush();
      timers.find(timer => timer.ms === closeGrace.ms)!.fire();
      await flush();
      timers.find(timer => timer.ms === KILL_TIMEOUT_MS)!.fire();
      await f.active.finished;
      const stored = f.manager.store.get(f.job.id);
      assert.equal(stored.reason, 'kill-failed');
      assert.equal(stored.reserved, true);
      assert.equal((f.manager as any).supervisor.active.has(f.job.id), true);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await f.cleanup();
    }
  }
);

test(
  'a late close callback leaves a retry registered under the same id alone',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = await setup(t);
    try {
      const timers: { fire(): void; ms: number }[] = [];
      t.mock.method(globalThis, 'setTimeout', (fire: () => void, ms: number) => {
        timers.push({ fire, ms });
        return { unref() {} } as any;
      });
      const stopping = f.active.process.stop();
      await flush();
      timers.find(timer => timer.ms === KILL_TIMEOUT_MS)!.fire();
      await stopping;
      await f.active.finished;
      assert.equal(f.manager.store.get(f.job.id).reserved, true);
      // A retry has registered itself before the old worker's close callback runs.
      const retry = {
        job: f.job,
        process: f.active.process,
        finished: Promise.resolve(),
        cancelled: false,
      };
      (f.manager as any).supervisor.active.set(f.job.id, retry);
      f.alive.delete(f.children[0].pid);
      f.children[0].close();
      await flush();
      await flush();
      assert.equal(f.manager.store.get(f.job.id).reserved, true);
      assert.equal((f.manager as any).supervisor.active.get(f.job.id), retry);
    } finally {
      await f.cleanup();
    }
  }
);

test(
  'the final mailbox sample is retried after a transient error',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = await setup(t);
    try {
      const jobDir = f.manager.store.dir(f.job.id);
      const stat = fs.statSync;
      let failures = 0;
      let attempts = 0;
      t.mock.method(fs, 'statSync', (path: any, ...args: any[]) => {
        if (String(path) === jobDir && f.manager.store.get(f.job.id).state !== 'queued') {
          attempts++;
          if (failures < 2) {
            failures++;
            throw Object.assign(new Error('busy'), { code: 'EBUSY' });
          }
        }
        return (stat as any)(path, ...args);
      });
      syncBuiltinESMExports();
      const before = attempts;
      f.children[0].close();
      await f.active.finished;
      assert.equal(failures, 2, 'two transient failures were absorbed');
      assert.ok(attempts - before >= 3, 'a third try succeeded');
      assert.equal(f.manager.store.get(f.job.id).state, 'completed');
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await f.cleanup();
    }
  }
);

test(
  'a failed save while marking a job stalled still stops it',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = await setup(t);
    try {
      let stops = 0;
      f.active.process.stop = async () => {
        stops++;
        return { kind: 'cancel', code: null } as any;
      };
      const now = Date.now();
      t.mock.method(Date, 'now', () => now + 5 * 60000);
      t.mock.method(f.manager.store, 'save', () => {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      });
      assert.throws(() => f.active.sample(), /busy/);
      assert.equal(stops, 1);
    } finally {
      t.mock.restoreAll();
      f.children.forEach((child: any) => {
        f.alive.delete(child.pid);
        child.close();
      });
      await f.cleanup();
    }
  }
);

test(
  'a final mailbox sample that keeps failing settles the job as failed, resumable, not completed',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = await setup(t, true);
    try {
      f.emit({ sessionId: 'session-1' });
      f.job.reason = 'question_expired';
      f.job.awaitingInput = { qid: 'q1', question: 'Which?', askedAt: Date.now() };
      const jobDir = f.manager.store.dir(f.job.id);
      const stat = fs.statSync;
      t.mock.method(fs, 'statSync', (path: any, ...args: any[]) => {
        if (String(path) === jobDir) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return (stat as any)(path, ...args);
      });
      syncBuiltinESMExports();
      f.children[0].close();
      await f.active.finished;
      const stored = f.manager.store.get(f.job.id);
      assert.equal(stored.state, 'failed');
      assert.equal(stored.reason, 'sample_error');
      assert.equal(stored.failureReason, 'cli_error');
      assert.equal(stored.sessionId, 'session-1');
      assert.equal(
        stored.awaitingInput,
        undefined,
        'a failed record no longer waits for an answer'
      );
      assert.equal(stored.verify, undefined, 'verification does not run on an unjudged job');
      assert.equal(stored.reserved, false);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await f.cleanup();
    }
  }
);
