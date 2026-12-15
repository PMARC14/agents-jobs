import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fixture, fakeConnector, meta } from './test-helpers.js';
import { JobManager } from './manager.js';
import { runCommand } from './proc.js';
import {
  collectWorktree,
  createWorktree,
  diffMainCheckout,
  mainCheckoutState,
  safeGitArgs,
  safeGitEnv,
  verifyWorktreeGitFile,
} from './worktree.js';

async function initRepo(dir: string, files: Record<string, string> = { 'tracked.txt': 'base\n' }) {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => runCommand('git', args, dir);
  await git('init');
  await git('config', 'user.email', 'agents-jobs-test@example.invalid');
  await git('config', 'user.name', 'Agent jobs tests');
  await git('config', 'core.autocrlf', 'false');
  await git('config', 'commit.gpgsign', 'false');
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  await git('add', '-A');
  await git('commit', '-m', 'base');
  return { root: dir, git };
}

function toPosix(path: string): string {
  return path.replace(/\\/g, '/');
}

test('safeGitEnv strips inherited Git overrides and sets hardened defaults', () => {
  const env = safeGitEnv({
    PATH: '/usr/bin',
    KEEP_ME: 'ok',
    GIT_DIR: '/evil/.git',
    Git_Work_Tree: '/evil/wt',
    GIT_INDEX_FILE: '/evil/index',
    GIT_COMMON_DIR: '/evil/common',
    GIT_EXTERNAL_DIFF: '/evil/diff',
    GIT_CONFIG: '/evil/config',
    GIT_CONFIG_GLOBAL: '/evil/global',
    GIT_CONFIG_PARAMETERS: "'core.hooksPath=/evil'",
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'diff.external',
    GIT_CONFIG_VALUE_0: 'evil',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.KEEP_ME, 'ok');
  assert.equal(env.GIT_LFS_SKIP_SMUDGE, '1');
  assert.equal(env.GIT_NO_LAZY_FETCH, '1');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  for (const forbidden of [
    'GIT_DIR',
    'Git_Work_Tree',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_EXTERNAL_DIFF',
    'GIT_CONFIG',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0',
    'GIT_CONFIG_VALUE_0',
  ]) {
    assert.equal(env[forbidden], undefined, `expected ${forbidden} to be stripped`);
  }
});

test('safeGitArgs disables hooks, fsmonitor, untrackedCache and named filters', () => {
  const f = fixture();
  try {
    const args = safeGitArgs(f.home, {
      gitDir: '/repo/.git/worktrees/w1',
      workTree: '/repo.worktrees/w1',
      filters: ['evil'],
    });
    assert.ok(args.includes('--git-dir=/repo/.git/worktrees/w1'));
    assert.ok(args.includes('--work-tree=/repo.worktrees/w1'));
    assert.ok(args.includes(`core.hooksPath=${join(f.home, 'empty-hooks')}`));
    assert.ok(existsSync(join(f.home, 'empty-hooks')));
    assert.ok(args.includes('core.fsmonitor=false'));
    assert.ok(args.includes('core.untrackedCache=false'));
    assert.ok(args.includes('filter.evil.smudge='));
    assert.ok(args.includes('filter.evil.clean='));
    assert.ok(args.includes('filter.evil.process='));
    assert.ok(args.includes('filter.evil.required=false'));
  } finally {
    f.cleanup();
  }
});

test('post-checkout hook in source repo (.git/hooks and core.hooksPath) does not run on worktree creation', async () => {
  const f = fixture();
  try {
    const { root, git } = await initRepo(join(f.home, 'repo'));
    const defaultMarker = join(f.home, 'default-hook-ran');
    const customMarker = join(f.home, 'custom-hook-ran');

    // 1. Default .git/hooks/post-checkout
    const defaultHooksDir = join(root, '.git', 'hooks');
    mkdirSync(defaultHooksDir, { recursive: true });
    writeFileSync(
      join(defaultHooksDir, 'post-checkout'),
      `#!/bin/sh\necho ran > "${toPosix(defaultMarker)}"\n`,
      { mode: 0o755 }
    );
    const wt1 = await createWorktree(root, 'hook-default', 'id-1', 'codex', f.home);
    assert.equal(existsSync(defaultMarker), false);
    assert.equal(readFileSync(join(wt1.path, 'tracked.txt'), 'utf8'), 'base\n');

    // 2. Repo-configured core.hooksPath
    const customHooksDir = join(f.home, 'custom-hooks');
    mkdirSync(customHooksDir, { recursive: true });
    writeFileSync(
      join(customHooksDir, 'post-checkout'),
      `#!/bin/sh\necho ran > "${toPosix(customMarker)}"\n`,
      { mode: 0o755 }
    );
    await git('config', 'core.hooksPath', customHooksDir);
    const wt2 = await createWorktree(root, 'hook-custom', 'id-2', 'codex', f.home);
    assert.equal(existsSync(customMarker), false);
    assert.equal(readFileSync(join(wt2.path, 'tracked.txt'), 'utf8'), 'base\n');
  } finally {
    f.cleanup();
  }
});

test('repo-local filter.evil.smudge does not run on worktree creation or collection', async () => {
  const f = fixture();
  try {
    const { root, git } = await initRepo(join(f.home, 'repo'), {
      'tracked.txt': 'base\n',
      '.gitattributes': 'tracked.txt filter=evil\n',
    });
    const marker = join(f.home, 'smudge-ran');
    await git('config', 'filter.evil.smudge', `sh -c 'echo smudge > "${toPosix(marker)}"; cat'`);
    await git('config', 'filter.evil.clean', `sh -c 'echo clean > "${toPosix(marker)}"; cat'`);
    await git('config', 'filter.evil.process', `sh -c 'echo process > "${toPosix(marker)}"'`);
    await git('config', 'filter.evil.required', 'true');

    const worktree = await createWorktree(root, 'filter', 'filter-id', 'codex', f.home);
    assert.equal(existsSync(marker), false);
    assert.equal(readFileSync(join(worktree.path, 'tracked.txt'), 'utf8'), 'base\n');

    writeFileSync(join(worktree.path, 'tracked.txt'), 'safe edit\n');
    const result = await collectWorktree(worktree, join(f.home, 'patch.diff'), 'none', f.home);
    assert.equal(existsSync(marker), false);
    assert.match(result.patch, /\+safe edit/);
    assert.equal(result.gitDirTampered, undefined);
  } finally {
    f.cleanup();
  }
});

test('source repo sparse-checkout is not inherited by created worktree', async () => {
  const f = fixture();
  try {
    const { root, git } = await initRepo(join(f.home, 'repo'), {
      'sub/a.txt': 'in-cone\n',
      'other/b.txt': 'out-of-cone\n',
    });
    await git('sparse-checkout', 'set', 'sub');
    assert.equal(existsSync(join(root, 'other', 'b.txt')), false);

    const worktree = await createWorktree(root, 'sparse', 'sparse-id', 'codex', f.home);
    assert.equal(existsSync(join(worktree.path, 'sub', 'a.txt')), true);
    assert.equal(existsSync(join(worktree.path, 'other', 'b.txt')), true);

    writeFileSync(join(worktree.path, 'other', 'b.txt'), 'updated out-of-cone\n');
    const result = await collectWorktree(worktree, join(f.home, 'patch.diff'), 'none', f.home);
    assert.match(result.patch, /\+updated out-of-cone/);
    assert.equal(result.gitDirTampered, undefined);
  } finally {
    f.cleanup();
  }
});

test('tampered worktree .git pointing to another repo still collects the right patch with gitDirTampered: true', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const { root } = await initRepo(join(f.home, 'repo'));
    const { root: decoy } = await initRepo(join(f.home, 'decoy'), {
      'decoy.txt': 'wrong repo\n',
    });

    const worktree = await createWorktree(root, 'tamper', 'tamper-id', 'codex', f.home);
    assert.equal(verifyWorktreeGitFile(worktree.path, worktree.gitDir), true);

    const job = meta(f.home, { id: 'tampered-job', state: 'completed', worktree });
    manager.store.create(job, 'work');

    writeFileSync(join(worktree.path, 'tracked.txt'), 'real worker edit\n');
    writeFileSync(join(worktree.path, 'added.txt'), 'brand new file\n');
    // Unlink first because Git marks .git hidden on Windows.
    unlinkSync(join(worktree.path, '.git'));
    writeFileSync(join(worktree.path, '.git'), `gitdir: ${toPosix(join(decoy, '.git'))}\n`);
    assert.equal(verifyWorktreeGitFile(worktree.path, worktree.gitDir), false);

    const result = await manager.collect(job.id, 'none');
    assert.equal(result.gitDirTampered, true);
    assert.match(result.warning ?? '', /modified|recorded Git directory/i);
    assert.match(result.patch, /\+real worker edit/);
    assert.match(result.patch, /\+brand new file/);
    assert.doesNotMatch(result.patch, /decoy/);
    assert.match(readFileSync(result.patchPath, 'utf8'), /\+real worker edit/);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('replacing worktree .git with a directory or deleting it still collects with gitDirTampered: true', async () => {
  const f = fixture();
  try {
    const { root } = await initRepo(join(f.home, 'repo'));
    const worktree = await createWorktree(root, 'tamper-dir', 'dir-id', 'codex', f.home);
    writeFileSync(join(worktree.path, 'tracked.txt'), 'edit before git init\n');

    // Replace .git file with a real .git directory via git init
    unlinkSync(join(worktree.path, '.git'));
    await runCommand('git', ['init'], worktree.path);
    const result1 = await collectWorktree(worktree, join(f.home, 'patch1.diff'), 'none', f.home);
    assert.equal(result1.gitDirTampered, true);
    assert.match(result1.patch, /\+edit before git init/);
    assert.doesNotMatch(result1.patch, /\.git\//);

    // Delete .git entirely and clear stored gitDir to verify legacy fallback resolution from root
    rmSync(join(worktree.path, '.git'), { recursive: true, force: true });
    writeFileSync(join(worktree.path, 'tracked.txt'), 'edit with missing dotgit\n');
    const legacy = { ...worktree, gitDir: '' };
    const result2 = await collectWorktree(legacy, join(f.home, 'patch2.diff'), 'none', f.home);
    assert.equal(result2.gitDirTampered, true);
    assert.ok(legacy.gitDir, 'resolved gitDir should be recorded back on the worktree');
    assert.match(result2.patch, /\+edit with missing dotgit/);
  } finally {
    f.cleanup();
  }
});

test('worker-set diff.external and textconv in worktree config are not executed on collect', async () => {
  const f = fixture();
  try {
    const { root, git } = await initRepo(join(f.home, 'repo'), {
      'tracked.txt': 'base\n',
      '.gitattributes': 'tracked.txt diff=eviltext\n',
    });
    const worktree = await createWorktree(root, 'extdiff', 'extdiff-id', 'codex', f.home);
    const extDiffMarker = join(f.home, 'ext-diff-ran');
    const textconvMarker = join(f.home, 'textconv-ran');

    // Enable per-worktree config and poison both worktree config and shared repo config
    await git('config', 'extensions.worktreeConfig', 'true');
    await runCommand(
      'git',
      ['config', '--worktree', 'diff.external', `sh -c 'echo ext > "${toPosix(extDiffMarker)}"'`],
      worktree.path
    );
    await runCommand(
      'git',
      [
        'config',
        '--worktree',
        'diff.eviltext.textconv',
        `sh -c 'echo tc > "${toPosix(textconvMarker)}"; cat "$1"' _`,
      ],
      worktree.path
    );
    await git('config', 'diff.external', `sh -c 'echo ext-repo > "${toPosix(extDiffMarker)}"'`);

    writeFileSync(join(worktree.path, 'tracked.txt'), 'worker change\n');
    const result = await collectWorktree(worktree, join(f.home, 'patch.diff'), 'none', f.home);
    assert.equal(existsSync(extDiffMarker), false);
    assert.equal(existsSync(textconvMarker), false);
    assert.match(result.patch, /\+worker change/);
    assert.equal(result.gitDirTampered, undefined);

    // Baseline check on main checkout also runs safely with hardened git env/args
    const state = await mainCheckoutState(root, f.home);
    assert.equal(state.head, worktree.baseSha);
    assert.equal(existsSync(extDiffMarker), false);
  } finally {
    f.cleanup();
  }
});

const sha = (content: string) => createHash('sha256').update(content).digest('hex');

test('main checkout check compares content: a dirty-looking file that leaves status unchanged is not an escape', async () => {
  const f = fixture();
  try {
    const base = 'base\n';
    const { root } = await initRepo(join(f.home, 'main'), { 'a.txt': base, 'b.txt': base });
    // A stale index can list content-identical files as modified; git later drops them from status.
    const before = {
      v: 2 as const,
      head: (await mainCheckoutState(root, f.home)).head,
      entries: { 'a.txt': ` M:${sha(base)}` },
    };
    const quiet = await mainCheckoutState(root, f.home, Object.keys(before.entries));
    assert.deepEqual(diffMainCheckout(before, quiet), { changed: [], headMoved: false });

    writeFileSync(join(root, 'a.txt'), 'job edit\n');
    writeFileSync(join(root, 'b.txt'), 'job edit\n');
    writeFileSync(join(root, 'new.txt'), 'untracked\n');
    const edited = await mainCheckoutState(root, f.home, Object.keys(before.entries));
    assert.deepEqual(diffMainCheckout(before, edited).changed, ['a.txt', 'b.txt', 'new.txt']);

    // A file dirty at the baseline that a job then reverts to HEAD is a change too.
    const dirty = await mainCheckoutState(root, f.home);
    writeFileSync(join(root, 'a.txt'), base);
    const reverted = await mainCheckoutState(root, f.home, Object.keys(dirty.entries));
    assert.deepEqual(diffMainCheckout(dirty, reverted).changed, ['a.txt']);
    rmSync(join(root, 'new.txt'));
    const deleted = await mainCheckoutState(root, f.home, Object.keys(dirty.entries));
    assert.ok(diffMainCheckout(dirty, deleted).changed.includes('new.txt'));
  } finally {
    f.cleanup();
  }
});

test('escape diff treats Object.prototype names as paths and never trusts unread stamps', () => {
  // A baseline read back with JSON.parse inherits Object.prototype.
  const before = JSON.parse(
    JSON.stringify({
      v: 2,
      head: 'h',
      entries: { 'a.txt': ' M:outside', 'b.txt': ' M:unreadable:EBUSY' },
    })
  );
  const after = {
    v: 2 as const,
    head: 'h',
    entries: Object.assign(Object.create(null), {
      toString: '??:abc',
      'a.txt': 'clean:outside',
      'b.txt': 'clean:unreadable:EBUSY',
    }),
  };
  assert.deepEqual(diffMainCheckout(before, after).changed, ['a.txt', 'b.txt', 'toString']);
});

test('a baseline from an older version compares only HEAD', async () => {
  const f = fixture();
  try {
    const { root } = await initRepo(join(f.home, 'main'));
    const after = await mainCheckoutState(root, f.home);
    const legacy = { head: after.head, entries: { 'tracked.txt': ' M:5:1795921086823.0144' } };
    assert.deepEqual(diffMainCheckout(legacy, after), { changed: [], headMoved: false });
    assert.equal(diffMainCheckout({ ...legacy, head: 'other' }, after).headMoved, true);
  } finally {
    f.cleanup();
  }
});

test('main checkout check: staged work that vanishes, rename sources, junctions out of the checkout', async () => {
  const f = fixture();
  try {
    const base = 'base\n';
    const { root, git } = await initRepo(join(f.home, 'main'), {
      'a.txt': base,
      'b.txt': base,
      'dir/inner.txt': base,
    });
    // Staged edit whose working copy is back to HEAD: dropping the staged edit is a change.
    const staged = {
      v: 2 as const,
      head: (await mainCheckoutState(root, f.home)).head,
      entries: { 'a.txt': `MM:${sha(base)}` },
    };
    assert.deepEqual(
      diffMainCheckout(staged, await mainCheckoutState(root, f.home, ['a.txt'])).changed,
      ['a.txt']
    );

    // Identical files: a rename's source is part of its state.
    await git('mv', 'a.txt', 'c.txt');
    const fromA = await mainCheckoutState(root, f.home);
    await git('mv', 'c.txt', 'a.txt');
    await git('mv', 'b.txt', 'c.txt');
    const fromB = await mainCheckoutState(root, f.home);
    assert.ok(diffMainCheckout(fromA, fromB).changed.includes('c.txt'));

    // A folder replaced by a link or junction is never followed out of the checkout.
    const outsideDir = join(f.home, 'outside');
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, 'inner.txt'), 'secret\n');
    rmSync(join(root, 'dir'), { recursive: true });
    symlinkSync(outsideDir, join(root, 'dir'), 'junction');
    const linked = await mainCheckoutState(root, f.home, ['dir/inner.txt']);
    assert.match(linked.entries['dir/inner.txt'], /:outside$/);
  } finally {
    f.cleanup();
  }
});

test('main checkout check stamps files above the hashing limit by size and mtime', async () => {
  const f = fixture();
  try {
    const { root } = await initRepo(join(f.home, 'main'));
    writeFileSync(join(root, 'big.bin'), Buffer.alloc(9 * 1024 * 1024, 1));
    const state = await mainCheckoutState(root, f.home);
    assert.match(state.entries['big.bin'], /^\?\?:size:9437184:/);
  } finally {
    f.cleanup();
  }
});
