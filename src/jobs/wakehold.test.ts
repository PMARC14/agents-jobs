import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  resetSharedWakeHoldsForTest,
  sharedWakeHold,
  sharedWakeHoldCountForTest,
  unixWakeHoldCommand,
  WAKE_HOLD_STOP_DELAY_MS,
  WakeHold,
} from './wakehold.js';
import { fakeConnector, fixture, until } from './test-helpers.js';
import { JobManager } from './manager.js';
import { isAlive, processStartTime } from './proc.js';

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: EventEmitter & { end(): void };
    stderr: EventEmitter;
    kill(): boolean;
  };
  let stdinEnded = false;
  let killed = false;
  child.stdin = Object.assign(new EventEmitter(), {
    end: () => {
      stdinEnded = true;
    },
  });
  child.stderr = new EventEmitter();
  child.kill = () => {
    killed = true;
    return true;
  };
  return { child: child as unknown as ChildProcess, state: () => ({ stdinEnded, killed }) };
}

test('macOS wake hold runs caffeinate bound to the server pid', () => {
  assert.deepEqual(unixWakeHoldCommand('darwin', 4321, '/usr/bin/node'), {
    exe: 'caffeinate',
    args: ['-i', '-w', '4321'],
    stop: 'kill',
  });
});

test('linux wake hold uses systemd-inhibit around a stdin-held node process', () => {
  const command = unixWakeHoldCommand('linux', 1, '/usr/bin/node');
  assert.equal(command.exe, 'systemd-inhibit');
  assert.equal(command.stop, 'stdin');
  assert.ok(command.args.includes('--what=sleep:idle'));
  assert.ok(command.args.includes('/usr/bin/node'));
});

test('WakeHold spawns the platform command and stops caffeinate by killing it', async () => {
  const calls: Array<{ exe: string; args: string[] }> = [];
  const fake = fakeChild();
  const hold = new WakeHold(
    '/unused',
    { warn() {} },
    {
      platform: 'darwin',
      pid: 99,
      spawn: (exe, args) => {
        calls.push({ exe, args });
        return fake.child;
      },
    }
  );
  await hold.start();
  assert.deepEqual(calls, [{ exe: 'caffeinate', args: ['-i', '-w', '99'] }]);
  hold.stop();
  assert.deepEqual(fake.state(), { stdinEnded: true, killed: true });
});

test('WakeHold stops systemd-inhibit by closing stdin without a kill', async () => {
  const fake = fakeChild();
  const hold = new WakeHold(
    '/unused',
    { warn() {} },
    { platform: 'linux', pid: 1, spawn: () => fake.child }
  );
  await hold.start();
  hold.stop();
  assert.deepEqual(fake.state(), { stdinEnded: true, killed: false });
});

test('WakeHold logs a warning when the inhibitor cannot start', async () => {
  const fake = fakeChild();
  const warnings: string[] = [];
  const hold = new WakeHold(
    '/unused',
    { warn: message => warnings.push(String(message)) },
    { platform: 'linux', spawn: () => fake.child }
  );
  await hold.start();
  fake.child.emit('error', new Error('spawn systemd-inhibit ENOENT'));
  assert.deepEqual(warnings, ['Wake hold unavailable']);
  hold.dispose();
});

test('sharedWakeHold shares one hold per home across managers with refcounting and 30 s delayed stop', async t => {
  const f = fixture();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const spawned: Array<ReturnType<typeof fakeChild>> = [];
  const deps = {
    platform: 'linux' as const,
    pid: 1,
    spawn: () => {
      const fChild = fakeChild();
      spawned.push(fChild);
      return fChild.child;
    },
  };
  try {
    assert.equal(WAKE_HOLD_STOP_DELAY_MS, 30_000);
    const holdA = sharedWakeHold(f.home, { warn() {} }, deps);
    const holdB = sharedWakeHold(f.home, { warn() {} }, deps);

    await holdA.start();
    assert.equal(spawned.length, 1, 'first manager starts the hold');
    await holdB.start();
    await holdB.start(); // duplicate start from same manager is idempotent
    assert.equal(spawned.length, 1, 'second manager shares the running hold');

    holdA.stop();
    t.mock.timers.tick(WAKE_HOLD_STOP_DELAY_MS * 2);
    assert.equal(spawned[0].state().stdinEnded, false, 'hold stays alive while holdB still holds');

    holdB.stop();
    t.mock.timers.tick(WAKE_HOLD_STOP_DELAY_MS - 1);
    assert.equal(spawned[0].state().stdinEnded, false, 'stop is delayed for back-to-back jobs');

    // Back-to-back job starts before delay expires: cancels stop and reuses existing child.
    await holdA.start();
    assert.equal(spawned.length, 1, 'reuses the running hold without respawning');
    t.mock.timers.tick(WAKE_HOLD_STOP_DELAY_MS * 2);
    assert.equal(spawned[0].state().stdinEnded, false, 'cancelled delay does not stop active hold');

    holdA.stop();
    t.mock.timers.tick(WAKE_HOLD_STOP_DELAY_MS - 1);
    assert.equal(spawned[0].state().stdinEnded, false);
    t.mock.timers.tick(1);
    assert.equal(spawned[0].state().stdinEnded, true, 'hold stops after 30 s idle delay');

    holdA.dispose();
    holdB.dispose();
    assert.equal(sharedWakeHoldCountForTest(), 0, 'disposing last lease removes shared entry');
  } finally {
    t.mock.timers.reset();
    resetSharedWakeHoldsForTest();
    f.cleanup();
  }
});

test('sharedWakeHold releases immediately on dispose once no other manager holds', async t => {
  const f = fixture();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const spawned: Array<ReturnType<typeof fakeChild>> = [];
  const deps = {
    platform: 'linux' as const,
    pid: 1,
    spawn: () => {
      const fChild = fakeChild();
      spawned.push(fChild);
      return fChild.child;
    },
  };
  try {
    // 1. Disposing during the 30 s stop delay releases immediately.
    const hold = sharedWakeHold(f.home, { warn() {} }, deps);
    await hold.start();
    hold.stop();
    assert.equal(spawned[0].state().stdinEnded, false, 'delayed before dispose');
    hold.dispose();
    assert.equal(spawned[0].state().stdinEnded, true, 'dispose cancels delay and releases at once');
    assert.equal(sharedWakeHoldCountForTest(), 0);

    // 2. When two managers hold, disposing one keeps the other active until it disposes too.
    const holdA = sharedWakeHold(f.home, { warn() {} }, deps);
    const holdB = sharedWakeHold(f.home, { warn() {} }, deps);
    await holdA.start();
    await holdB.start();
    assert.equal(spawned.length, 2);
    holdA.dispose();
    assert.equal(spawned[1].state().stdinEnded, false, 'other manager still holds');
    holdB.dispose();
    assert.equal(spawned[1].state().stdinEnded, true, 'last holder dispose releases at once');
    assert.equal(sharedWakeHoldCountForTest(), 0);
  } finally {
    t.mock.timers.reset();
    resetSharedWakeHoldsForTest();
    f.cleanup();
  }
});

test('JobManager instances sharing one home share a single WakeHold and release it on dispose', async () => {
  const f = fixture();
  f.config.wakeHold = true;
  const spawned: Array<ReturnType<typeof fakeChild>> = [];
  // Seed the shared registry for f.home with a fake spawner before creating the managers.
  const seed = sharedWakeHold(
    f.home,
    { warn() {} },
    {
      platform: 'linux',
      pid: 1,
      spawn: () => {
        const fake = fakeChild();
        spawned.push(fake);
        return fake.child;
      },
    }
  );
  const managerA = new JobManager(fakeConnector(f.script, 'codex'), f.config);
  const managerB = new JobManager(fakeConnector(f.script, 'agy'), f.config);
  seed.dispose();
  try {
    const a = await managerA.start({ cwd: f.home, prompt: JSON.stringify({ holdMs: 200 }) });
    const b = await managerB.start({ cwd: f.home, prompt: JSON.stringify({ holdMs: 200 }) });
    await until(
      () =>
        managerA.store.get(a.jobId).state === 'completed' &&
        managerB.store.get(b.jobId).state === 'completed',
      'both jobs complete'
    );
    assert.equal(spawned.length, 1, 'both managers shared one wake hold');
    assert.equal(spawned[0].state().stdinEnded, false, 'hold stays alive during 30 s stop delay');
    await managerA.dispose();
    await managerB.dispose();
    assert.equal(spawned[0].state().stdinEnded, true, 'dispose releases the shared hold at once');
    assert.equal(sharedWakeHoldCountForTest(), 0);
  } finally {
    await managerA.dispose();
    await managerB.dispose();
    resetSharedWakeHoldsForTest();
    f.cleanup();
  }
});

test('a delayed-stop WakeHold neither blocks process exit nor outlives the server process', async () => {
  const f = fixture();
  const pidFile = join(f.home, 'hold.pid');
  const script = `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { sharedWakeHold } from ${JSON.stringify(new URL('./wakehold.js', import.meta.url).href)};
    const hold = sharedWakeHold(${JSON.stringify(f.home)}, { warn() {} }, {
      platform: 'linux',
      pid: process.pid,
      spawn: () => {
        const child = spawn(
          process.execPath,
          ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000);'],
          { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true }
        );
        writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
        return child;
      },
    });
    await hold.start();
    hold.stop(); // arms 30 s stop delay; process should still exit at once and end the child
  `;
  const started = Date.now();
  const outer = nodeSpawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: 'ignore',
    windowsHide: true,
  });
  let holdPid: number | undefined;
  let holdStart: string | undefined;
  try {
    const code = await new Promise<number | null>(resolve => outer.once('close', resolve));
    assert.equal(code, 0, 'outer process exited cleanly');
    assert.ok(Date.now() - started < 10_000, 'delayed wake hold did not block process exit');
    assert.equal(existsSync(pidFile), true, 'wake hold child spawned');
    holdPid = Number(readFileSync(pidFile, 'utf8').trim());
    holdStart = await processStartTime(holdPid);
    if (holdStart) {
      await until(
        async () => !(await isAlive({ pid: holdPid!, startTime: holdStart! })),
        'wake hold child terminated on server exit',
        5000
      );
    }
  } finally {
    if (outer.exitCode === null) outer.kill();
    if (holdPid && holdStart && (await isAlive({ pid: holdPid, startTime: holdStart }))) {
      try {
        process.kill(holdPid, 'SIGKILL');
      } catch {
        /* Already gone. */
      }
    }
    f.cleanup();
  }
});
