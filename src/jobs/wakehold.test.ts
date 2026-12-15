import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { unixWakeHoldCommand, WakeHold } from './wakehold.js';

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
});
