import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import spawn from 'cross-spawn';

function project() {
  const root = mkdtempSync(join(tmpdir(), 'build-swap-'));
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'src'));
  copyFileSync(resolve('scripts/build.mjs'), join(root, 'scripts', 'build.mjs'));
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        outDir: 'dist',
        rootDir: 'src',
        module: 'nodenext',
        target: 'es2022',
        skipLibCheck: true,
        types: [],
      },
      include: ['src'],
    })
  );
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'junction');
  const build = () =>
    spawn.sync(process.execPath, [join(root, 'scripts', 'build.mjs')], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000,
    });
  return { root, build, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('build swaps dist atomically, replaces a stale dist.old and leaves only dist', () => {
  const p = project();
  try {
    assert.equal(p.build().status, 0);
    mkdirSync(join(p.root, 'dist.old'));
    writeFileSync(join(p.root, 'dist.old', 'stale.txt'), 'stale');
    writeFileSync(join(p.root, 'src', 'a.ts'), 'export const a = 2;\n');
    const result = p.build();
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(readFileSync(join(p.root, 'dist', 'a.js'), 'utf8'), /a = 2/);
    assert.equal(existsSync(join(p.root, 'dist.old')), false);
    assert.equal(existsSync(join(p.root, 'dist.tmp')), false);
  } finally {
    p.cleanup();
  }
});

test('a failed compile keeps the previous dist', () => {
  const p = project();
  try {
    assert.equal(p.build().status, 0);
    writeFileSync(join(p.root, 'src', 'a.ts'), 'export const a: string = 3;\n');
    assert.notEqual(p.build().status, 0);
    assert.match(readFileSync(join(p.root, 'dist', 'a.js'), 'utf8'), /a = 1/);
    assert.equal(existsSync(join(p.root, 'dist.tmp')), false);
  } finally {
    p.cleanup();
  }
});
