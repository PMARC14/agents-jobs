import { KILL_TIMEOUT_MS } from './proc.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import spawn from 'cross-spawn';
import fs from 'node:fs';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fixture } from './test-helpers.js';
import { fakeChild, flush } from './review-fakes.js';
import { killTree, ownerAlive, startProcess, runCommand, systemBinary } from './proc.js';
import { jobWrapper, PROBE_EXIT_CODE, resetJobWrapperCache } from './jobobject.js';

function setup(t: any, starts: (string | undefined)[], keepPipesOpen = false, orphan = false) {
  const f = fixture();
  const child = fakeChild();
  let alive = true;
  let lookups = 0;
  let treeKills = 0;
  let snapshots = 0;
  const noJob = process.env.AGENTS_JOBS_NO_JOBOBJECT;
  process.env.AGENTS_JOBS_NO_JOBOBJECT = '1';
  const realKill = process.kill.bind(process);
  t.mock.method(process, 'kill', (pid: number, signal: any) => {
    if (pid !== child.pid) return realKill(pid, signal);
    if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    return true;
  });
  t.mock.method(cp, 'spawn', (exe: string, args: string[]) => {
    if (exe === process.execPath || (orphan && args[0] === 'probe')) {
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }
    const command = fakeChild(424243);
    queueMicrotask(() => {
      if (/taskkill/i.test(exe)) {
        treeKills++;
        assert.deepEqual(args, ['/PID', String(orphan ? 424244 : child.pid), '/T', '/F']);
        alive = false;
        if (!keepPipesOpen) child.close();
      } else if (args.join(' ').includes('Get-Process -Id')) {
        const value = starts[Math.min(lookups++, starts.length - 1)];
        if (value) command.stdout.emit('data', Buffer.from(value));
        command.close(value ? 0 : 1);
        return;
      } else {
        snapshots++;
        const rows =
          orphan && !treeKills
            ? [{ ProcessId: 424244, ParentProcessId: child.pid, Start: '1235' }]
            : [];
        command.stdout.emit('data', Buffer.from(JSON.stringify(rows)));
      }
      command.close();
    });
    return command;
  });
  const options = {
    exe: process.execPath,
    args: [],
    cwd: f.home,
    stdout: join(f.home, 'out'),
    stderr: join(f.home, 'err'),
    async onSpawn() {},
    onSnapshot() {},
    onLine() {},
  };
  return {
    ...f,
    child,
    options,
    get lookups() {
      return lookups;
    },
    get treeKills() {
      return treeKills;
    },
    get snapshots() {
      return snapshots;
    },
    close() {
      alive = false;
      child.close();
    },
    cleanup() {
      if (noJob === undefined) delete process.env.AGENTS_JOBS_NO_JOBOBJECT;
      else process.env.AGENTS_JOBS_NO_JOBOBJECT = noJob;
      f.cleanup();
    },
  };
}

test(
  'unknown child start time retries once and cancellation uses handle plus taskkill',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = setup(t, [undefined]);
    let identity: any;
    const proc = startProcess({
      ...f.options,
      async onSpawn(owner) {
        identity = owner;
      },
    });
    try {
      await flush();
      assert.equal(f.lookups, 2);
      assert.equal(identity.startTime, '');
      assert.equal(await ownerAlive(identity), true);
      const result = await proc.stop();
      assert.equal(f.treeKills, 1);
      assert.ok(f.child.killCalls.length > 0);
      assert.equal(result.killFailed, undefined);
    } finally {
      f.close();
      await proc.done;
      f.cleanup();
    }
  }
);

test(
  'transient start-time failure recovers on its one retry',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = setup(t, [undefined, '1234']);
    let identity: any;
    const proc = startProcess({
      ...f.options,
      async onSpawn(owner) {
        identity = owner;
      },
    });
    try {
      await flush();
      assert.equal(identity.startTime, '1234');
      assert.equal(f.lookups, 2);
    } finally {
      f.close();
      await proc.done;
      f.cleanup();
    }
  }
);

test(
  'termination shares its descendant snapshot with killTree',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = setup(t, ['1234']);
    const proc = startProcess(f.options);
    try {
      await flush();
      const before = f.snapshots;
      await proc.stop();
      assert.equal(f.snapshots - before, 2, 'one pre-kill snapshot and one survivor check');
    } finally {
      f.close();
      await proc.done;
      f.cleanup();
    }
  }
);

test(
  'empty-start owner stays alive even when inspection returns a known start time',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = setup(t, ['1234']);
    try {
      assert.equal(await ownerAlive({ pid: f.child.pid!, startTime: '' }), true);
    } finally {
      f.cleanup();
    }
  }
);

test(
  'interrupt completion checks for leftovers without killing a closed root',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = setup(t, ['1234']);
    const proc = startProcess({
      ...f.options,
      stdin: '',
      stdinPlan: () =>
        Object.assign(() => undefined, {
          onInterrupt() {
            queueMicrotask(() => f.close());
            return {};
          },
        }),
    });
    try {
      await flush();
      const before = f.snapshots;
      await proc.stop();
      await flush();
      assert.equal(f.snapshots, before + 1);
      assert.equal(f.treeKills, 0);
    } finally {
      f.close();
      await proc.done;
      f.cleanup();
    }
  }
);

test(
  'hard-kill deadline starts after the interrupt grace',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = setup(t, ['1234']);
    const proc = startProcess({
      ...f.options,
      stdin: '',
      stdinPlan: () =>
        Object.assign(() => undefined, {
          onInterrupt() {
            return {};
          },
        }),
    });
    const timers: { ms: number; fire(): void }[] = [];
    try {
      await flush();
      t.mock.method(globalThis, 'setTimeout', (fire: () => void, ms: number) => {
        timers.push({ ms, fire });
        return { unref() {} } as any;
      });
      const stopping = proc.stop();
      assert.deepEqual(
        timers.map(timer => timer.ms),
        [3000]
      );
      timers[0].fire();
      await stopping;
      assert.ok(timers.some(timer => timer.ms === KILL_TIMEOUT_MS));
    } finally {
      f.close();
      await proc.done;
      f.cleanup();
    }
  }
);

test(
  'cached wrapper is recompiled after its executable disappears',
  { skip: process.platform !== 'win32' },
  t => {
    const f = fixture();
    const previous = process.env.AGENTS_JOBS_NO_JOBOBJECT;
    const previousHome = process.env.AGENTS_JOBS_HOME;
    const previousDir = process.env.AGENTS_JOBS_JOBWRAP_DIR;
    process.env.AGENTS_JOBS_HOME = f.home;
    delete process.env.AGENTS_JOBS_JOBWRAP_DIR;
    delete process.env.AGENTS_JOBS_NO_JOBOBJECT;
    resetJobWrapperCache();
    let compilations = 0;
    t.mock.method(os, 'homedir', () => f.home);
    syncBuiltinESMExports();
    t.mock.method(spawn, 'sync', (_exe: string, args: string[]) => {
      const out = args.find(arg => arg.startsWith('/out:'));
      // The launcher probe: report the expected exit code.
      if (!out) return { status: PROBE_EXIT_CODE };
      compilations++;
      fs.writeFileSync(out.slice(5), 'fake executable');
      return { status: 0 };
    });
    try {
      const first = jobWrapper()!;
      assert.ok(first.startsWith(f.home));
      fs.rmSync(first);
      const second = jobWrapper();
      assert.ok(second && fs.existsSync(second));
      assert.equal(compilations, 2);
    } finally {
      if (previousHome === undefined) delete process.env.AGENTS_JOBS_HOME;
      else process.env.AGENTS_JOBS_HOME = previousHome;
      if (previousDir === undefined) delete process.env.AGENTS_JOBS_JOBWRAP_DIR;
      else process.env.AGENTS_JOBS_JOBWRAP_DIR = previousDir;
      resetJobWrapperCache();
      if (previous === undefined) delete process.env.AGENTS_JOBS_NO_JOBOBJECT;
      else process.env.AGENTS_JOBS_NO_JOBOBJECT = previous;
      t.mock.restoreAll();
      syncBuiltinESMExports();
      f.cleanup();
    }
  }
);

for (const trigger of ['stop', 'stream-error'])
  test(
    `termination finalizes held output pipes after ${trigger}`,
    { skip: process.platform !== 'win32' },
    async t => {
      const f = setup(t, ['1234'], true);
      let disposed = 0,
        closed = 0;
      const proc = startProcess({
        ...f.options,
        stdin: '',
        stdinPlan: () =>
          Object.assign(() => undefined, {
            dispose() {
              disposed++;
            },
          }),
        onClosed() {
          closed++;
        },
        onLine() {
          if (trigger === 'stream-error') throw new Error('broken parser');
        },
      });
      let timeout: NodeJS.Timeout | undefined;
      try {
        await flush();
        if (trigger === 'stop') void proc.stop();
        else f.child.stdout.emit('data', 'bad\n');
        const result = await Promise.race([
          proc.done,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error('cleanup did not finalize')), 1500);
          }),
        ]);
        assert.equal(result.kind, trigger === 'stop' ? 'cancel' : 'error');
        assert.equal(disposed, 1);
        assert.equal(closed, 1);
        assert.equal(f.child.stdout.destroyed, true);
        assert.equal(f.child.stderr.destroyed, true);
      } finally {
        clearTimeout(timeout);
        f.close();
        await proc.done;
        f.cleanup();
      }
    }
  );

test(
  'cleanup budget finalizes resources even while spawn registration is blocked',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = setup(t, ['1234'], true);
    let releaseSpawn!: () => void;
    let closed = 0,
      disposed = 0;
    const proc = startProcess({
      ...f.options,
      stdin: '',
      onSpawn: () =>
        new Promise<void>(resolve => {
          releaseSpawn = resolve;
        }),
      stdinPlan: () =>
        Object.assign(() => undefined, {
          dispose() {
            disposed++;
          },
        }),
      onClosed() {
        closed++;
      },
    });
    const timers: { ms: number; fire(): void }[] = [];
    try {
      await flush();
      t.mock.method(globalThis, 'setTimeout', (fire: () => void, ms: number) => {
        timers.push({ ms, fire });
        return { unref() {} } as any;
      });
      const stopping = proc.stop();
      timers.find(timer => timer.ms === KILL_TIMEOUT_MS)!.fire();
      assert.equal((await stopping).killFailed, true);
      assert.equal(disposed, 1);
      assert.equal(closed, 1);
      assert.equal(f.child.stdout.destroyed, true);
    } finally {
      releaseSpawn();
      await flush();
      f.close();
      await proc.done;
      f.cleanup();
    }
  }
);

test(
  'a start-time lookup that outlives the cleanup deadline cannot register the finished worker',
  { skip: process.platform !== 'win32' },
  async t => {
    const f = fixture();
    const child = fakeChild();
    const noJob = process.env.AGENTS_JOBS_NO_JOBOBJECT;
    process.env.AGENTS_JOBS_NO_JOBOBJECT = '1';
    const realKill = process.kill.bind(process);
    t.mock.method(process, 'kill', (pid: number, signal: any) =>
      pid === child.pid ? true : realKill(pid, signal)
    );
    let releaseLookup!: () => void;
    t.mock.method(cp, 'spawn', (exe: string, args: string[]) => {
      if (exe === process.execPath) {
        queueMicrotask(() => child.emit('spawn'));
        return child;
      }
      const command = fakeChild(424243);
      if (args.join(' ').includes('Get-Process -Id')) {
        // The identity lookup stays pending until the test releases it.
        releaseLookup = () => {
          command.stdout.emit('data', Buffer.from('1234'));
          command.close(0);
        };
      } else
        queueMicrotask(() => {
          command.stdout.emit('data', Buffer.from('[]'));
          command.close();
        });
      return command;
    });
    let spawns = 0;
    const provisional: { pid: number; startTime: string }[] = [];
    const proc = startProcess({
      exe: process.execPath,
      args: [],
      cwd: f.home,
      stdout: join(f.home, 'out'),
      stderr: join(f.home, 'err'),
      onProvisional(identity) {
        provisional.push(identity);
      },
      async onSpawn() {
        spawns++;
      },
      onSnapshot() {},
      onLine() {},
    });
    const timers: { ms: number; fire(): void }[] = [];
    try {
      await flush();
      t.mock.method(globalThis, 'setTimeout', (fire: () => void, ms: number) => {
        timers.push({ ms, fire });
        return { unref() {} } as any;
      });
      const stopping = proc.stop();
      timers.find(timer => timer.ms === KILL_TIMEOUT_MS)!.fire();
      assert.equal((await stopping).killFailed, true);
      releaseLookup();
      await flush();
      await flush();
      assert.equal(spawns, 0, 'the late identity must not be registered after the outcome');
      assert.deepEqual(
        provisional,
        [{ pid: child.pid, startTime: '' }],
        'the pid was recorded before the lookup'
      );
      assert.equal(
        await ownerAlive(provisional[0]),
        true,
        'an unidentified worker holds its slot while the pid exists'
      );
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      child.close();
      await proc.done;
      f.cleanup();
      if (noJob === undefined) delete process.env.AGENTS_JOBS_NO_JOBOBJECT;
      else process.env.AGENTS_JOBS_NO_JOBOBJECT = noJob;
    }
  }
);

test(
  'killTree keeps an unidentified live Windows root reserved instead of reporting it killed',
  { skip: process.platform !== 'win32' },
  async () => {
    // This test process stands in for a worker whose start time was never recorded: it must not be
    // signalled, and cleanup must not report success while its PID exists.
    await assert.rejects(killTree({ pid: process.pid, startTime: '' }, []), /kill-failed/);
  }
);

for (const mode of ['worker exit', 'helper timeout']) {
  test(
    `direct Windows ${mode} cleans up a surviving descendant`,
    { skip: process.platform !== 'win32' },
    async t => {
      const f = setup(t, ['1234'], true, true);
      try {
        if (mode === 'worker exit') {
          const proc = startProcess(f.options);
          await flush();
          f.close();
          assert.equal((await proc.done).code, 0);
        } else {
          const pending = runCommand(systemBinary('powershell.exe'), ['probe'], f.home, 50);
          await flush();
          f.child.exitCode = 0; // Descendant still has the pipes.
          await assert.rejects(pending, /timed out/);
          assert.ok(f.child.stdout.destroyed);
        }
        assert.equal(f.treeKills, 1);
      } finally {
        f.cleanup();
      }
    }
  );
}
