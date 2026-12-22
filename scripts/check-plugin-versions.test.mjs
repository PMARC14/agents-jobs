import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(repoRoot, 'scripts', 'check-plugin-versions.mjs');

function makeFixtureRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-versions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (rel, content) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };
  const commit = msg => { git('add', '-A'); git('commit', '-m', msg); };

  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  write('mods/quota-band/.claude-plugin/plugin.json', JSON.stringify({ name: 'quota-band', version: '0.1.0' }, null, 2) + '\n');
  write('mods/quota-band/hooks/register.tsx', "export const VERSION = '0.1.0'\nexport const x = 1\n");
  write('mods/quota-band/hooks/register.test.ts', '// test\n');
  write('mods/quota-band/README.md', '# quota-band\n');
  write('plugins/toasts/.claude-plugin/plugin.json', JSON.stringify({ name: 'toasts', version: '0.1.0' }, null, 2) + '\n');
  write('plugins/toasts/hooks/hooks.json', '{}\n');
  commit('base');
  const baseSha = git('rev-parse', 'HEAD').trim();
  git('checkout', '-b', 'feature');

  const run = (extraArgs = ['--base', baseSha]) => spawnSync(process.execPath, [script, '--repo', dir, ...extraArgs], { encoding: 'utf8' });
  return { dir, write, commit, baseSha, run };
}

test('passes when only README and test files change', t => {
  const f = makeFixtureRepo(t);
  f.write('mods/quota-band/README.md', '# updated\n');
  f.write('mods/quota-band/hooks/register.test.ts', '// updated test\n');
  f.commit('docs and tests');
  const res = f.run();
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /ok: 2 plugin\(s\)/);
});

test('fails when plugin code changes without a version bump', t => {
  const f = makeFixtureRepo(t);
  f.write('plugins/toasts/hooks/hooks.json', '{"changed":true}\n');
  f.commit('change toasts');
  const res = f.run();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /plugins\/toasts: changed .* without bumping version from 0\.1\.0/);
});

test('fails when plugin version is downgraded', t => {
  const f = makeFixtureRepo(t);
  f.write('plugins/toasts/.claude-plugin/plugin.json', JSON.stringify({ name: 'toasts', version: '0.0.9' }, null, 2) + '\n');
  f.write('plugins/toasts/hooks/hooks.json', '{"changed":true}\n');
  f.commit('downgrade toasts');
  const res = f.run();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /version 0\.0\.9 is not greater than base version 0\.1\.0/);
});

test('fails when register.tsx VERSION differs from plugin.json', t => {
  const f = makeFixtureRepo(t);
  f.write('mods/quota-band/.claude-plugin/plugin.json', JSON.stringify({ name: 'quota-band', version: '0.2.0' }, null, 2) + '\n');
  f.write('mods/quota-band/hooks/register.tsx', "export const VERSION = '0.1.0'\nexport const x = 2\n");
  f.commit('bump manifest only');
  const res = f.run();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /VERSION \(0\.1\.0\) differs from plugin\.json \(0\.2\.0\)/);
});

test('passes when plugin code, plugin.json, and register.tsx VERSION all bump together', t => {
  const f = makeFixtureRepo(t);
  f.write('mods/quota-band/.claude-plugin/plugin.json', JSON.stringify({ name: 'quota-band', version: '0.2.0' }, null, 2) + '\n');
  f.write('mods/quota-band/hooks/register.tsx', "export const VERSION = '0.2.0'\nexport const x = 2\n");
  f.commit('bump quota-band');
  const res = f.run();
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /ok: 2 plugin\(s\)/);
});
