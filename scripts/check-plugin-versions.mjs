#!/usr/bin/env node
// Checks plugin versions under mods/<name>/ and plugins/<name>/.
// - Always checks that hooks/register.tsx VERSION matches .claude-plugin/plugin.json.
// - Unless --no-diff is passed, fails if non-exempt files changed relative to --base
//   without a version bump in that plugin's .claude-plugin/plugin.json.
//   Exempt files: README.md and test files (*.test.*, tests/, __tests__/).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  let base = process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'origin/main';
  let repo = process.cwd();
  let noDiff = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base' && argv[i + 1]) base = argv[++i];
    else if (arg === '--repo' && argv[i + 1]) repo = path.resolve(argv[++i]);
    else if (arg === '--no-diff') noDiff = true;
    else {
      console.error(`Usage: check-plugin-versions.mjs [--base <ref>] [--repo <dir>] [--no-diff]`);
      process.exit(2);
    }
  }
  return { base, repo, noDiff };
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function parseSemver(value) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(value ?? '').trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? null };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}

function isExempt(relPath) {
  const norm = relPath.replace(/\\/g, '/');
  if (/(^|\/)README\.md$/i.test(norm)) return true;
  if (/(^|\/)(tests|__tests__)\//.test(norm)) return true;
  if (/\.test\.(ts|tsx|js|jsx|mjs|cjs|sh)$/i.test(norm)) return true;
  return false;
}

function listPlugins(repo) {
  const found = [];
  for (const rootName of ['mods', 'plugins']) {
    const rootDir = path.join(repo, rootName);
    if (!fs.existsSync(rootDir)) continue;
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rel = `${rootName}/${entry.name}`;
      const manifest = path.join(repo, rel, '.claude-plugin', 'plugin.json');
      if (fs.existsSync(manifest)) found.push({ rel, manifest });
    }
  }
  return found.sort((a, b) => a.rel.localeCompare(b.rel));
}

function extractRegisterVersion(source) {
  const m = /^\s*(?:export\s+)?const\s+VERSION\s*=\s*['"]([^'"]+)['"]/m.exec(source);
  return m ? m[1] : null;
}

const { base, repo, noDiff } = parseArgs(process.argv.slice(2));
const problems = [];
const plugins = listPlugins(repo);
const versions = new Map();

for (const { rel, manifest } of plugins) {
  let version;
  try {
    version = readJson(manifest).version;
  } catch (err) {
    problems.push(`${rel}: invalid plugin.json: ${err.message}`);
    continue;
  }
  if (typeof version !== 'string' || !version.trim()) {
    problems.push(`${rel}: missing version in .claude-plugin/plugin.json`);
    continue;
  }
  versions.set(rel, version.trim());

  const registerPath = path.join(repo, rel, 'hooks', 'register.tsx');
  if (fs.existsSync(registerPath)) {
    const codeVersion = extractRegisterVersion(fs.readFileSync(registerPath, 'utf8'));
    if (!codeVersion) {
      problems.push(`${rel}: hooks/register.tsx is missing a VERSION constant matching plugin.json (${version.trim()})`);
    } else if (codeVersion !== version.trim()) {
      problems.push(`${rel}: hooks/register.tsx VERSION (${codeVersion}) differs from plugin.json (${version.trim()})`);
    }
  }
}

if (!noDiff) {
  let mergeBase;
  try {
    mergeBase = git(repo, ['merge-base', base, 'HEAD']);
  } catch (err) {
    console.error(`check-plugin-versions: cannot find merge-base for '${base}' and HEAD: ${err.stderr || err.message}`);
    process.exit(1);
  }
  const diffOut = git(repo, ['diff', '--name-only', `${mergeBase}`, 'HEAD']);
  const changedByPlugin = new Map();
  for (const line of diffOut.split(/\r?\n/)) {
    if (!line) continue;
    const norm = line.replace(/\\/g, '/');
    const m = /^(mods|plugins)\/([^/]+)\/(.+)$/.exec(norm);
    if (!m) continue;
    const pluginRel = `${m[1]}/${m[2]}`;
    const inner = m[3];
    if (isExempt(inner)) continue;
    if (!changedByPlugin.has(pluginRel)) changedByPlugin.set(pluginRel, []);
    changedByPlugin.get(pluginRel).push(inner);
  }

  for (const [pluginRel, files] of changedByPlugin.entries()) {
    if (!versions.has(pluginRel)) continue; // deleted plugin or directory without plugin.json
    const headVersion = versions.get(pluginRel);
    let baseManifestRaw;
    try {
      baseManifestRaw = git(repo, ['show', `${mergeBase}:${pluginRel}/.claude-plugin/plugin.json`]);
    } catch {
      continue; // new plugin added in this branch
    }
    let baseVersion;
    try {
      baseVersion = String(JSON.parse(baseManifestRaw).version ?? '').trim();
    } catch {
      problems.push(`${pluginRel}: base .claude-plugin/plugin.json is invalid JSON`);
      continue;
    }
    if (headVersion === baseVersion) {
      problems.push(`${pluginRel}: changed (${files.join(', ')}) without bumping version from ${baseVersion}`);
      continue;
    }
    const cmp = compareSemver(headVersion, baseVersion);
    if (cmp !== null && cmp <= 0) {
      problems.push(`${pluginRel}: version ${headVersion} is not greater than base version ${baseVersion}`);
    }
  }
}

if (problems.length) {
  for (const p of problems) console.error(p);
  process.exit(1);
}
console.log(`ok: ${plugins.length} plugin(s)`);
