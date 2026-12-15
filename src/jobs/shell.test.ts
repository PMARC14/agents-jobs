import { test } from 'node:test';
import assert from 'node:assert/strict';
import { delimiter, join } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createPosixShellResolver, onPath } from './shell.js';

test('verify shell is bash when it is on PATH and sh otherwise', () => {
  assert.equal(createPosixShellResolver(name => name === 'bash')(), 'bash');
  assert.equal(createPosixShellResolver(() => false)(), 'sh');
});

test('the shell lookup runs once and is cached', () => {
  const asked: string[] = [];
  const resolve = createPosixShellResolver(name => {
    asked.push(name);
    return false;
  });
  assert.equal(resolve(), 'sh');
  assert.equal(resolve(), 'sh');
  assert.deepEqual(asked, ['bash']);
});

test(
  'onPath finds an executable file in a PATH directory',
  { skip: process.platform === 'win32' },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'shell-'));
    try {
      mkdirSync(join(dir, 'bin'));
      writeFileSync(join(dir, 'bin', 'fakebash'), '#!/bin/sh\n');
      chmodSync(join(dir, 'bin', 'fakebash'), 0o755);
      assert.equal(onPath('fakebash', `/nonexistent${delimiter}${join(dir, 'bin')}`), true);
      assert.equal(onPath('missing', join(dir, 'bin')), false);
      assert.equal(onPath('fakebash', ''), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
