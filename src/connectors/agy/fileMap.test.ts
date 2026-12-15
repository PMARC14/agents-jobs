import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { fileMapSection, isPrivateRoot, listFiles } from './fileMap.js';
import { AgyCommandBuilder } from './agyCommandBuilder.js';

function tree(): string {
  const root = mkdtempSync(join(tmpdir(), 'agy-filemap-'));
  for (const file of [
    'README.md',
    'src/a.ts',
    'src/lib/b.ts',
    'docs/guide.md',
    'node_modules/x/index.js',
    '.git/HEAD',
    'dist/index.js',
  ]) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), '');
  }
  return root;
}

test('listFiles lists files breadth-first, sorted, skipping VCS, dependency and build folders', () => {
  const root = tree();
  try {
    assert.deepEqual(listFiles(root), {
      files: ['README.md', 'docs/guide.md', 'src/a.ts', 'src/lib/b.ts'],
      truncated: false,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('listFiles caps entries and depth and reports truncation', () => {
  const root = tree();
  try {
    assert.deepEqual(listFiles(root, { maxEntries: 2 }), {
      files: ['README.md', 'docs/guide.md'],
      truncated: true,
    });
    assert.deepEqual(listFiles(root, { maxDepth: 1 }), {
      files: ['README.md', 'docs/guide.md', 'src/a.ts'],
      truncated: true,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('listFiles does not follow symlinked or junctioned folders', () => {
  const root = tree();
  const outside = mkdtempSync(join(tmpdir(), 'agy-filemap-outside-'));
  try {
    writeFileSync(join(outside, 'secret.txt'), '');
    symlinkSync(outside, join(root, 'linked'), 'junction');
    assert.ok(!listFiles(root).files.some(f => f.startsWith('linked')));
  } finally {
    rmSync(join(root, 'linked'), { force: true, recursive: false });
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('fileMapSection never lists the home folder or a filesystem root', () => {
  assert.equal(isPrivateRoot(homedir()), true);
  assert.equal(isPrivateRoot(parse(process.cwd()).root), true);
  assert.equal(isPrivateRoot(join(homedir(), 'Git', 'some-repo')), false);
  assert.equal(fileMapSection(homedir()), '');
});

test('read-mode first turn carries the file map before the prompt; other modes and resumes do not', () => {
  const root = tree();
  const builder = new AgyCommandBuilder();
  const turn = (options: Parameters<AgyCommandBuilder['buildSync']>[1]) =>
    JSON.parse(builder.buildSync('THE PROMPT', options).stdin.trimEnd().split('\n')[0]).message
      .content as string;
  try {
    const read = turn({ mode: 'read', workingDir: root });
    assert.match(read, /^This is a read-only task/);
    assert.match(read, /no directory-listing tool/);
    assert.ok(read.indexOf('src/lib/b.ts') < read.indexOf('THE PROMPT'));
    assert.ok(read.endsWith('THE PROMPT'));
    assert.ok(!read.includes('node_modules'));
    assert.ok(!turn({ mode: 'write', workingDir: root }).includes('src/a.ts'));
    assert.ok(
      !turn({ mode: 'read', workingDir: root, conversationId: 'abc' }).includes('src/a.ts')
    );
    assert.ok(!turn({ mode: 'read' }).includes('Files under the working folder'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
