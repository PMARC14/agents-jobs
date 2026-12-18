import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, relative } from 'node:path';
import cp from 'node:child_process';
import spawn from 'cross-spawn';
import { fakeChild } from './review-fakes.js';
import { fixture } from './test-helpers.js';
import { jobWrapper, jobWrapperHash, jobWrapperIssue, resetJobWrapperCache } from './jobobject.js';
import { runCommand, runCommandSync, safeSpawn, startProcess } from './proc.js';
import { buildHealthStatus } from '../server/health.js';

const windows = { skip: process.platform !== 'win32' };
const error = (code: string) => Object.assign(new Error(code), { code });

function setup(t: TestContext, existing = true) {
  const f = fixture();
  const dir = join(f.home, 'bin');
  const exe = join(dir, `jobwrap-${jobWrapperHash()}.exe`);
  const marker = exe.replace('.exe', '.blocked');
  fs.mkdirSync(dir);
  if (existing) fs.writeFileSync(exe, 'placeholder');
  const saved = { ...process.env };
  delete process.env.AGENTS_JOBS_NO_JOBOBJECT;
  process.env.AGENTS_JOBS_JOBWRAP_DIR = relative(process.cwd(), dir);
  resetJobWrapperCache();
  t.mock.method(console, 'warn', () => {});
  t.after(() => {
    t.mock.restoreAll();
    resetJobWrapperCache();
    for (const key of ['AGENTS_JOBS_NO_JOBOBJECT', 'AGENTS_JOBS_JOBWRAP_DIR']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    f.cleanup();
  });
  return { ...f, dir, exe, marker };
}

for (const mode of ['throw', 'event'])
  test(
    `launcher refusal via ${mode} runs the worker once with its original input and options`,
    windows,
    async t => {
      const { home, exe, marker } = setup(t);
      const original = cp.spawn;
      const calls: string[] = [];
      const failed = fakeChild();
      Object.assign(failed, { pid: undefined });
      t.mock.method(cp, 'spawn', (file: string, args: string[], opts: any) => {
        if (file === exe || file === process.execPath) calls.push(file);
        if (file !== exe) return original(file, args, opts);
        if (mode === 'throw') throw error('UNKNOWN');
        process.nextTick(() => {
          failed.emit('error', error('EACCES'));
          failed.emit('close', -1);
        });
        return failed;
      });
      const proc = startProcess({
        exe: process.execPath,
        args: [
          '-e',
          'console.error(process.cwd());process.stdout.write(process.env.SENTINEL);process.stdin.pipe(process.stdout);process.exitCode=5',
        ],
        cwd: home,
        env: { ...process.env, SENTINEL: 'env:' },
        stdin: 'input λ',
        stdout: join(home, 'out'),
        stderr: join(home, 'err'),
        async onSpawn(root) {
          assert.ok(root.pid);
        },
        onSnapshot() {},
        onLine() {},
      });
      const outcome = await proc.done;
      assert.equal(outcome.kind, 'exit');
      assert.equal(outcome.code, 5);
      assert.deepEqual(calls, [exe, process.execPath]);
      assert.equal(fs.readFileSync(join(home, 'out'), 'utf8'), 'env:input λ');
      assert.equal(fs.readFileSync(join(home, 'err'), 'utf8').trim(), home);
      assert.equal(failed.stdin.writableEnded, false);
      assert.equal(failed.listenerCount('error'), 0);
      assert.ok(fs.existsSync(marker));
      assert.ok(
        (await buildHealthStatus([])).issues.some(issue => issue.includes('Windows refused'))
      );
    }
  );

test(
  'healthy launcher adds one marker read, no checks, and the same command and options',
  windows,
  async t => {
    const { exe, home, marker } = setup(t);
    const reads = t.mock.method(fs, 'readFileSync');
    const sync = t.mock.method(spawn, 'sync', () => ({ pid: 51, status: 0, stdout: 'ok' }));
    const child = fakeChild();
    const launched = t.mock.method(cp, 'spawn', () => child);
    await buildHealthStatus([]);
    assert.equal(jobWrapperIssue(), undefined);
    assert.equal(reads.mock.calls.filter(c => c.arguments[0] === marker).length, 0);
    const options = { cwd: home, env: { KEY: 'value' }, stdio: 'ignore' as const };
    const args = ['arg one', 'λ'];
    assert.equal(safeSpawn(process.execPath, args, options), child);
    assert.equal(launched.mock.callCount(), 1);
    assert.deepEqual(launched.mock.calls[0].arguments, [
      exe,
      [process.execPath, ...args],
      { ...options, windowsHide: true, shell: false },
    ]);
    assert.equal(runCommandSync(process.execPath, args, { cwd: home }), 'ok');
    assert.equal(sync.mock.callCount(), 1);
    assert.deepEqual(sync.mock.calls[0].arguments.slice(0, 2), [exe, [process.execPath, ...args]]);
    assert.equal(reads.mock.calls.filter(c => c.arguments[0] === marker).length, 1);
  }
);

for (const change of ['expiry', 'replacement'])
  test(`sync refusal survives restart until ${change}`, windows, t => {
    const { exe, marker } = setup(t);
    const now = Date.now();
    let time = now;
    t.mock.method(Date, 'now', () => time);
    const calls: string[] = [];
    t.mock.method(spawn, 'sync', (file: string) => {
      calls.push(file);
      return file === exe
        ? { error: error('EPERM'), pid: 0 }
        : { pid: 42, status: 0, stdout: 'direct' };
    });
    assert.equal(runCommandSync(process.execPath, []), 'direct');
    assert.equal(runCommandSync(process.execPath, []), 'direct');
    resetJobWrapperCache();
    time += 86400000 - 1;
    assert.equal(runCommandSync(process.execPath, []), 'direct');
    assert.deepEqual(calls, [exe, process.execPath, process.execPath, process.execPath]);
    if (change === 'expiry') time++;
    else fs.writeFileSync(exe, 'new image');
    assert.equal(jobWrapper(), exe);
    assert.equal(jobWrapperIssue(), undefined);
    assert.ok(!fs.existsSync(marker));
  });

test('a kill before the launcher error prevents a late retry', windows, t => {
  setup(t);
  const failed = fakeChild();
  Object.assign(failed, { pid: undefined });
  const calls = t.mock.method(cp, 'spawn', () => failed);
  const child = safeSpawn(process.execPath, [], {});
  const listener = t.mock.fn();
  child.once('error', listener);
  child.kill();
  failed.emit('error', error('EACCES'));
  assert.equal(listener.mock.callCount(), 1);
  assert.equal(calls.mock.callCount(), 1);
});

test(
  'ordinary launch failures and target exits do not retry or leave a verdict',
  windows,
  async t => {
    const { exe, marker, home } = setup(t);
    const fail = t.mock.method(cp, 'spawn', (_file: string, args: string[]) => {
      throw error(args.at(-1)?.includes('"') ? 'UNKNOWN' : 'ENAMETOOLONG');
    });
    await assert.rejects(runCommand(process.execPath, ['x'.repeat(33000)]), /ENAMETOOLONG/);
    await assert.rejects(runCommand(process.execPath, ['"'.repeat(17000)]), /UNKNOWN/);
    assert.equal(fail.mock.callCount(), 2);
    fail.mock.restore();
    assert.throws(() => safeSpawn(join(home, 'missing.exe'), [], {}), { code: 'ENOENT' });
    const calls = t.mock.method(cp, 'spawn', (_file: string, args: string[]) => {
      const child = fakeChild();
      if (args.includes('missing')) Object.assign(child, { pid: undefined });
      queueMicrotask(() => {
        if (!child.pid) child.emit('error', error('ENOENT'));
        child.close(127);
      });
      return child;
    });
    await assert.rejects(runCommand(process.execPath, ['missing']), /ENOENT/);
    await assert.rejects(runCommand(process.execPath, []), { exitCode: 127 });
    assert.equal(calls.mock.callCount(), 2);
    const sync = t.mock.method(spawn, 'sync', () => ({ pid: 123, error: error('UNKNOWN') }));
    assert.equal(runCommandSync(process.execPath, []), undefined);
    assert.equal(sync.mock.callCount(), 1);
    assert.equal(jobWrapper(), exe);
    assert.equal(jobWrapperIssue(), undefined);
    assert.ok(!fs.existsSync(marker));
  }
);

test('a failed marker rename keeps the refusal in memory and removes the temp file', windows, t => {
  const { dir, exe, marker } = setup(t);
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    assert.equal(to, marker);
    assert.match(String(from), /\.tmp$/);
    throw error('EPERM');
  });
  t.mock.method(spawn, 'sync', (file: string) =>
    file === exe ? { error: error('UNKNOWN') } : { status: 0, stdout: 'ok' }
  );
  assert.equal(runCommandSync(process.execPath, []), 'ok');
  assert.equal(jobWrapper(), undefined);
  assert.deepEqual(fs.readdirSync(dir), [exe.slice(dir.length + 1)]);
});

for (const competing of [true, false])
  test(
    `compiler publication with ${competing ? 'a competing winner' : 'unsupported hard links'}`,
    windows,
    t => {
      const { exe, dir } = setup(t, false);
      t.mock.method(spawn, 'sync', (_file: string, args: string[]) => {
        fs.writeFileSync(args.find(a => a.startsWith('/out:'))!.slice(5), 'compiled');
        if (competing) fs.writeFileSync(exe, 'winner');
        return { status: 0 };
      });
      if (!competing)
        t.mock.method(fs, 'linkSync', () => {
          throw error('ENOTSUP');
        });
      assert.equal(jobWrapper(), exe);
      assert.equal(fs.readFileSync(exe, 'utf8'), competing ? 'winner' : 'compiled');
      assert.equal(fs.readdirSync(dir).length, 1);
    }
  );
