import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { ChildProcess, SpawnOptions } from 'child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { executeCommandDetailed } from './commandExecutor.js';
import { resolveExecutable } from './processSpawner.js';
import { readStdinPlan, READ_FINAL_TURN } from '../connectors/agy/agyCommandBuilder.js';
import { spawnStats } from '../jobs/spawn-stats.js';

const FIXTURE = process.execPath;

function fakeSpawn(
  t: { after: (fn: () => void) => void },
  callback: (child: ChildProcess, options: SpawnOptions) => void
) {
  mock.method(childProcess, 'spawn', (_command: string, _args: string[], options: SpawnOptions) => {
    const child = new EventEmitter() as ChildProcess;
    Object.assign(child, {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: () => true,
    });
    setImmediate(() => callback(child, options as SpawnOptions));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test('spawns hidden with no shell and ignores stdin without input', async t => {
  fakeSpawn(t, (child, options) => {
    assert.equal(options.windowsHide, true);
    assert.equal(options.shell, false);
    assert.equal(options.env, process.env);
    assert.equal((options.stdio as string[])[0], 'ignore');
    child.stdout?.emit('data', Buffer.from('hello\n'));
    child.emit('close', 0, null);
  });
  const result = await executeCommandDetailed(FIXTURE, []);
  assert.equal(result.ok, true);
  assert.equal(result.stdout, 'hello');
});

test('writes stdin once, closes it, and preserves patch whitespace on request', async t => {
  fakeSpawn(t, (child, options) => {
    assert.equal((options.stdio as string[])[0], 'pipe');
    assert.equal((child.stdin as PassThrough).read().toString(), 'prompt\n');
    assert.equal(child.stdin?.writableEnded, true);
    child.stdout?.emit('data', Buffer.from(' patch\n'));
    child.emit('close', 0, null);
  });
  const result = await executeCommandDetailed(FIXTURE, [], {
    stdin: 'prompt\n',
    trimOutput: false,
  });
  assert.equal(result.stdout, ' patch\n');
});

test('missing binaries become results rather than uncaught child errors', async t => {
  fakeSpawn(t, child =>
    child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }))
  );
  const result = await executeCommandDetailed('missing-binary', [], {
    stdin: 'prompt\n',
  });
  assert.equal(result.ok, false);
  assert.match(result.stderr, /not found/);
});

test('stdin EPIPE is handled even when the child exits successfully', async t => {
  fakeSpawn(t, child => {
    child.stdin?.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    child.emit('close', 0, null);
  });
  const result = await executeCommandDetailed(FIXTURE, [], {
    stdin: 'prompt\n',
  });
  assert.equal(result.ok, true);
  assert.equal(result.stderr, '');
});

test('synchronous spawn errors are handled', async t => {
  mock.method(childProcess, 'spawn', () => {
    throw new Error('invalid cwd');
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  const result = await executeCommandDetailed(FIXTURE, []);
  assert.equal(result.ok, false);
  assert.match(result.stderr, /invalid cwd/);
});

test('npm .cmd shims resolve directly to node and a script', () => {
  const temp = mkdtempSync(join(tmpdir(), 'agy-shim-'));
  try {
    const script = join(temp, 'entry.js');
    const shim = join(temp, 'fixture.cmd');
    writeFileSync(script, '');
    writeFileSync(shim, '@ECHO off\r\n"%dp0%/node.exe" "%dp0%/entry.js" %*\r\n');
    const resolved = resolveExecutable(shim, ['{"permissions":{"allow":["command(*)"]}}']);
    assert.equal(resolved.command, process.execPath);
    assert.equal(resolved.args.length, 2);
    assert.equal(resolved.args[1], '{"permissions":{"allow":["command(*)"]}}');
    writeFileSync(shim, '@echo unknown shim\n');
    assert.throws(() => resolveExecutable(shim, []), /Cannot resolve npm shim/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('read mode with no result times out and closes stdin before killing', async t => {
  let input: PassThrough | undefined;
  fakeSpawn(t, child => {
    input = child.stdin as PassThrough;
    assert.equal(input.writableEnded, false);
    Object.assign(child, {
      kill: () => {
        assert.equal(input!.writableEnded, true);
        child.emit('close', null, 'SIGTERM');
        return true;
      },
    });
  });
  const result = await executeCommandDetailed(FIXTURE, [], {
    stdin: 'first\n',
    stdinPlan: readStdinPlan,
    timeoutMs: 30,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.ok, false);
  assert.equal(input!.writableEnded, true);
});

test('read recovery safely ignores a synchronous EPIPE', async t => {
  fakeSpawn(t, child => {
    const input = child.stdin as PassThrough;
    input.read();
    input.write = () => {
      throw Object.assign(new Error('closed'), { code: 'EPIPE' });
    };
    child.stdout!.emit('data', Buffer.from('{"event":"result","result":{"response":""}}\n'));
    assert.equal(input.writableEnded, false);
    child.stdout!.emit('data', Buffer.from('{"event":"result","result":{"response":"final"}}\n'));
    assert.equal(input.writableEnded, true);
    child.emit('close', 0, null);
  });
  const result = await executeCommandDetailed(FIXTURE, [], {
    stdin: 'first\n',
    stdinPlan: readStdinPlan,
  });
  assert.equal(result.ok, true);
});

test('a retried read process gets a fresh first-result decision', async t => {
  let attempts = 0;
  fakeSpawn(t, child => {
    attempts++;
    const input = child.stdin as PassThrough;
    input.read();
    assert.equal(input.writableEnded, false);
    child.stdout!.emit('data', Buffer.from('{"event":"result","result":{"response":""}}\n'));
    assert.equal(JSON.parse(input.read().toString()).message.content, READ_FINAL_TURN);
    assert.equal(input.writableEnded, false);
    child.stdout!.emit('data', Buffer.from('{"event":"result","result":{"response":"recovered"}}\n'));
    assert.equal(input.writableEnded, true);
    child.emit('close', attempts === 1 ? 75 : 0, null);
  });
  const result = await executeCommandDetailed(FIXTURE, [], {
    stdin: 'first\n',
    stdinPlan: readStdinPlan,
    retry: { attempts: 2, backoffMs: 1, retryOn: ['transient'] },
  });
  assert.equal(attempts, 2);
  assert.equal(result.ok, true);
});

test('a fake agy that writes AGY_ERROR to stderr and waits on stdin finishes promptly', async t => {
  let stdinClosed = false;
  fakeSpawn(t, child => {
    const input = child.stdin as PassThrough;
    input.read();
    input.on('finish', () => {
      stdinClosed = true;
      child.emit('close', 1, null);
    });
    child.stderr!.emit(
      'data',
      Buffer.from(
        'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED: quota reached","status":"RESOURCE_EXHAUSTED"}\n'
      )
    );
  });
  const result = await executeCommandDetailed(FIXTURE, [], {
    stdin: 'first\n',
    stdinPlan: readStdinPlan,
    timeoutMs: 50,
  });
  assert.equal(stdinClosed, true);
  assert.equal(result.timedOut, false);
});

test('all agy spawns use the no-console launcher on Windows (spawnStats.viaLauncher)', async () => {
  if (process.platform !== 'win32') return;
  const before = spawnStats.viaLauncher;
  const result = await executeCommandDetailed(process.execPath, ['--version']);
  assert.equal(result.ok, true);
  assert.ok(
    spawnStats.viaLauncher > before,
    'executeCommandDetailed must spawn via launcher on Windows'
  );
});
