import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runCommandSync } from './proc.js';
import { fixture } from './test-helpers.js';

test('test runner forwards signals, waits for close, cleans up and preserves status', async () => {
  const { supervise } = await import(new URL('../../scripts/test-run.mjs', import.meta.url).href);
  for (const [code, signal, status] of [
    [0, null, 0],
    [9, null, 9],
    [null, 'SIGTERM', 143],
    [null, 'UNKNOWN', 1],
    [0, 'UNKNOWN', 1],
    [null, null, 1],
  ]) {
    const events: string[] = [];
    const child = Object.assign(new EventEmitter(), { kill: (s: string) => events.push(s) });
    const host = Object.assign(new EventEmitter(), {
      exitCode: undefined as number | undefined,
      platform: 'linux',
      pid: 10,
      kill: (pid: number, s: string) => events.push(`${pid} ${s}`),
    });
    supervise(child, host, () => events.push('cleanup'));
    host.emit('SIGINT', 'SIGINT');
    child.emit('exit', code, signal);
    assert.deepEqual(events, ['SIGINT']);
    child.emit('close', code, signal);
    assert.deepEqual(events, [
      'SIGINT',
      'cleanup',
      ...(signal === 'SIGTERM' ? ['10 SIGTERM'] : []),
    ]);
    assert.equal(host.exitCode, status);
    assert.equal(host.listenerCount('SIGINT'), 0);
  }
});

test('runner spawn failure sets exit 1 even without close and cleans up once', async t => {
  const { supervise } = await import(new URL('../../scripts/test-run.mjs', import.meta.url).href);
  const child = new EventEmitter();
  const host = Object.assign(new EventEmitter(), { exitCode: 0 });
  const clean = t.mock.fn();
  t.mock.method(console, 'error', () => {});
  supervise(child, host, clean);
  child.emit('error', new Error('spawn failed'));
  assert.equal(host.exitCode, 1);
  assert.equal(host.listenerCount('SIGINT'), 0);
  child.emit('close', 0);
  assert.equal(host.exitCode, 1);
  assert.equal(clean.mock.callCount(), 1);
});

test('an empty run variable creates and cleans up an owned run folder', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.home, 'scripts'));
    copyFileSync(
      new URL('../../scripts/test-env.mjs', import.meta.url),
      join(f.home, 'scripts/test-env.mjs')
    );
    const tempRoot = join(f.home, 't');
    mkdirSync(tempRoot);
    const run = runCommandSync(
      process.execPath,
      ['--import', './scripts/test-env.mjs', '-e', 'console.log(process.env.AGENTS_JOBS_TEST_RUN)'],
      {
        cwd: f.home,
        env: {
          ...process.env,
          TEMP: tempRoot,
          TMP: tempRoot,
          TMPDIR: tempRoot,
          AGENTS_JOBS_TEST_RUN: '',
          AGENTS_JOBS_KEEP_TEST_TMP: '0',
          AGENTS_JOBS_NO_JOBOBJECT: '1',
        },
      }
    )?.trim();
    assert.ok(run?.startsWith(join(tempRoot, 'aj-')));
    assert.ok(!existsSync(join(f.home, '.test-tmp')));
    assert.ok(!existsSync(run!));
  } finally {
    f.cleanup();
  }
});
