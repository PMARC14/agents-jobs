import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './test-helpers.js';
import { JobInputClosedError, startProcess } from './proc.js';
import type { SteerResult } from './stdin.js';

/** Starts a worker that idles on stdin; its steer handler resolves only when the test says so. */
function held(result: SteerResult) {
  const f = fixture();
  writeFileSync(f.script, `process.stdin.resume(); setInterval(() => {}, 1000);`);
  let entered!: () => void;
  const taken = new Promise<void>(resolve => (entered = resolve));
  let release!: () => void;
  const released = new Promise<void>(resolve => (release = resolve));
  const proc = startProcess({
    exe: process.execPath,
    args: [f.script],
    stdin: '',
    stdinPlan: () =>
      Object.assign(() => undefined, {
        async onSteer() {
          entered();
          await released;
          return result;
        },
      }),
    cwd: f.home,
    stdout: join(f.home, 'stdout'),
    stderr: join(f.home, 'stderr'),
    onSpawn: async () => {},
    onSnapshot() {},
    onLine() {},
  });
  return { f, proc, taken, release };
}

test('a steer the handler delivered (an RPC that succeeded) stays delivered when the job stops meanwhile', async () => {
  const { f, proc, taken, release } = held({ delivered: 'mid-turn' });
  try {
    const steering = proc.steer!('use tabs');
    await taken;
    const stopping = proc.stop();
    release();
    assert.deepEqual(await steering, { delivered: 'mid-turn' });
    await stopping;
  } finally {
    await proc.done;
    f.cleanup();
  }
});

test('a steer that still has to write reports closed input when the job stopped meanwhile', async () => {
  const { f, proc, taken, release } = held({ write: 'use tabs\n', delivered: 'queued' });
  try {
    const steering = proc.steer!('use tabs');
    await taken;
    const stopping = proc.stop();
    release();
    await assert.rejects(steering, (error: Error) => error instanceof JobInputClosedError);
    await stopping;
  } finally {
    await proc.done;
    f.cleanup();
  }
});
