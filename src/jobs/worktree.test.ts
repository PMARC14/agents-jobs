import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import cp, { type SpawnOptions } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';
import { withLock } from './lock.js';
import { JobManager } from './manager.js';
import { processStartTime, runCommand, runCommandBuffer } from './proc.js';
import { fakeChild } from './review-fakes.js';
import { createWorktree, collectWorktree, discardWorktree, sanitizeLabel } from './worktree.js';

test('worktree labels are safe, bounded and never empty', () => {
  assert.equal(sanitizeLabel('../../Feature / Hello_WORLD!'), 'feature-hello-world');
  assert.equal(sanitizeLabel('!@#$'), 'job');
  assert.equal(sanitizeLabel('A'.repeat(100)).length, 40);
  assert.match(sanitizeLabel('CON & $(echo) \\ foo'), /^[a-z0-9-]+$/);
});

async function repo(home: string) {
  const root = join(home, 'repo');
  mkdirSync(root);
  const git = (...args: string[]) => runCommand('git', args, root);
  await git('init');
  await git('config', 'user.email', 'agents-jobs-test@example.invalid');
  await git('config', 'user.name', 'Agent jobs tests');
  await git('config', 'core.autocrlf', 'false');
  await git('config', 'core.hooksPath', join(home, 'no-hooks'));
  await git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(root, 'tracked.txt'), 'base\n');
  await git('add', '-A');
  await git('commit', '-m', 'base');
  return { root, git };
}

test('reconnected same-connector server collects terminal jobs but refuses foreign or active jobs', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const { root } = await repo(f.home);
    const worktree = await createWorktree(root, 'reconnect', 'reconnect', 'codex', f.home);
    const job = meta(f.home, {
      id: 'old-server',
      state: 'completed',
      worktree,
      owner: { pid: 2147483647, startTime: 'old' },
      managerId: 'previous-server',
    });
    manager.store.create(job, 'first');
    writeFileSync(join(worktree.path, 'tracked.txt'), 'collected after reconnect\n');
    const result = await manager.collect(job.id);
    assert.match(result.patch, /collected after reconnect/);
    manager.store.write({ ...manager.store.get(job.id), connector: 'agy' });
    await assert.rejects(manager.collect(job.id), /connector|owning server/);
    manager.store.write({ ...manager.store.get(job.id), connector: 'codex', state: 'running' });
    await assert.rejects(manager.collect(job.id), /stop before collecting/);
    manager.store.write({ ...manager.store.get(job.id), state: 'completed', reserved: true });
    await assert.rejects(manager.collect(job.id), /stop before collecting/);
    manager.store.write({ ...manager.store.get(job.id), reserved: false });
    await manager.collect(job.id, 'worktree+branch');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('create and collect preserve new files, binary files and worker commits before removal', async () => {
  const f = fixture();
  try {
    const { root, git } = await repo(f.home);
    writeFileSync(join(root, 'dirty.txt'), 'not part of worktree');
    const worktree = await createWorktree(root, 'Feature / New Thing', 'test-id', 'codex');
    assert.match(worktree.warning!, /uncommitted/);
    assert.equal(existsSync(join(worktree.path, 'dirty.txt')), false);
    assert.ok(existsSync(worktree.gitDir));
    writeFileSync(join(worktree.path, 'tracked.txt'), 'worker committed this\n');
    await runCommand('git', ['add', '-A'], worktree.path);
    await runCommand('git', ['commit', '-m', 'worker commit'], worktree.path);
    writeFileSync(join(worktree.path, 'new.txt'), 'untracked new content\n');
    const binary = Buffer.from([0, 255, 0, 128, 40, 50, 60]);
    writeFileSync(join(worktree.path, 'new.bin'), binary);
    const patchPath = join(f.home, 'patch.diff');
    const result = await collectWorktree(worktree, patchPath, 'worktree+branch');
    const patch = readFileSync(patchPath, 'utf8');
    assert.match(patch, /untracked new content/);
    assert.match(patch, /worker committed this/);
    assert.match(patch, /GIT binary patch/);
    assert.match(result.stat, /new.bin/);
    assert.equal(result.removalError, undefined);
    assert.equal(result.removed, true);
    assert.equal(existsSync(worktree.path), false);
    assert.equal((await git('branch', '--list', worktree.branch)).trim(), '');
    await git('apply', '--binary', patchPath);
    assert.deepEqual(readFileSync(join(root, 'new.bin')), binary);
    assert.equal(readFileSync(join(root, 'new.txt'), 'utf8'), 'untracked new content\n');
  } finally {
    f.cleanup();
  }
});

test('worktree creation falls back inside the git dir when the sibling directory cannot be created', async () => {
  const f = fixture();
  try {
    const { root } = await repo(f.home);
    writeFileSync(`${root}.worktrees`, 'blocks mkdir');
    const worktree = await createWorktree(root, undefined, 'fallback-id', 'codex');
    assert.ok(worktree.path.includes('agents-jobs-worktrees'));
    const result = await collectWorktree(worktree, join(f.home, 'patch.diff'), 'worktree+branch');
    assert.equal(result.removalError, undefined);
  } finally {
    f.cleanup();
  }
});

test('a failed patch save leaves the worktree intact', async () => {
  const f = fixture();
  try {
    const { root } = await repo(f.home);
    const worktree = await createWorktree(root, 'safe', 'save-failure', 'codex');
    writeFileSync(join(worktree.path, 'new.txt'), 'keep this');
    await assert.rejects(() =>
      collectWorktree(worktree, join(f.home, 'absent', 'patch.diff'), 'worktree+branch')
    );
    assert.equal(existsSync(worktree.path), true);
    await collectWorktree(worktree, join(f.home, 'patch.diff'), 'worktree+branch');
  } finally {
    f.cleanup();
  }
});

test('collection reports branch removal failure while preserving the saved patch', async () => {
  const f = fixture();
  try {
    const { root } = await repo(f.home);
    const worktree = await createWorktree(root, 'remove-error', 'remove-failure', 'codex');
    writeFileSync(join(worktree.path, 'new.txt'), 'saved before removal');
    worktree.branch = 'branch-that-does-not-exist';
    const patchPath = join(f.home, 'patch.diff');
    const result = await collectWorktree(worktree, patchPath, 'worktree+branch');
    assert.match(result.removalError!, /branch-that-does-not-exist/);
    assert.match(readFileSync(patchPath, 'utf8'), /saved before removal/);
  } finally {
    f.cleanup();
  }
});

test('saved patch keeps trailing whitespace and multi-byte text byte for byte', async () => {
  const f = fixture();
  try {
    const { root } = await repo(f.home);
    const worktree = await createWorktree(root, 'bytes', 'byte-exact', 'codex');
    writeFileSync(join(worktree.path, 'zz.txt'), 'café €\nvalue   \n');
    const patchPath = join(f.home, 'patch.diff');
    await collectWorktree(worktree, patchPath, 'none');
    const saved = readFileSync(patchPath);
    assert.ok(saved.toString('utf8').endsWith('+value   \n'));
    const raw = await runCommandBuffer(
      'git',
      ['diff', '--binary', '--cached', worktree.baseSha],
      worktree.path
    );
    assert.deepEqual(saved, raw);
    await runCommand('git', ['apply', '--check', patchPath], root);
  } finally {
    f.cleanup();
  }
});

test('worktree operations disable hooks and configured filters while preserving the patch', async () => {
  const f = fixture();
  try {
    const { root, git } = await repo(f.home);
    const hooks = join(f.home, 'hooks');
    mkdirSync(hooks);
    const hookMarker = join(f.home, 'hook-marker');
    const filterMarker = join(f.home, 'filter-marker');
    // Relative marker paths avoid shell quoting and platform-specific path syntax.
    writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\necho hook > ../../hook-marker\n', {
      mode: 0o755,
    });
    await git('config', 'core.hooksPath', hooks);
    writeFileSync(join(root, '.gitattributes'), 'tracked.txt filter=evil\n');
    await git('add', '.gitattributes');
    await git('commit', '-m', 'attributes');
    await git('config', 'filter.evil.smudge', 'echo smudge > ../../filter-marker; cat');
    await git('config', 'filter.evil.clean', 'echo clean > ../../filter-marker; cat');
    await git('config', 'filter.evil.required', 'true');
    const worktree = await createWorktree(root, 'guard', 'guard-id', 'codex', f.home);
    assert.equal(existsSync(hookMarker), false);
    assert.equal(existsSync(filterMarker), false);
    writeFileSync(join(worktree.path, 'tracked.txt'), 'safe change\n');
    const result = await collectWorktree(
      worktree,
      join(f.home, 'guard.patch'),
      'worktree+branch',
      f.home
    );
    assert.match(result.patch, /\+safe change/);
    assert.equal(existsSync(hookMarker), false);
    assert.equal(existsSync(filterMarker), false);
  } finally {
    f.cleanup();
  }
});

test('a collect marker reserves its worktree; markers of exited servers are reaped', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const { root } = await repo(f.home);
    const worktree = await createWorktree(root, 'marked', 'marked', 'codex', f.home);
    manager.store.create(
      meta(f.home, { id: 'done', state: 'failed', worktree, owner: (manager as any).owner }),
      'first'
    );
    const mark = (manager as any).worktrees.collectMark(worktree.path) as string;
    mkdirSync(join(f.home, 'collecting'), { recursive: true });
    // A live collect elsewhere: requeue, a second collect and promotion all treat the worktree as busy.
    const elsewhere = { pid: process.ppid, startTime: (await processStartTime(process.ppid))! };
    writeFileSync(
      mark,
      JSON.stringify({ path: worktree.path, jobId: 'done', owner: elsewhere, ts: Date.now() })
    );
    await assert.rejects(manager.requeue('done'), /being collected/);
    await assert.rejects(manager.collect('done'), /already being collected/);
    manager.store.create(meta(f.home, { id: 'waiting', state: 'queued', worktree }), 'second');
    await until(async () => {
      await (manager as any).scheduler.tick();
      return !!manager.store.get('waiting').owner;
    }, 'scheduler claims the queued job');
    assert.equal(
      manager.store.get('waiting').state,
      'queued',
      'promotion skips a worktree being collected'
    );
    await manager.cancel('waiting');
    // This server's own marker with no collect running (a failed unlink) is reaped.
    writeFileSync(
      mark,
      JSON.stringify({
        path: worktree.path,
        jobId: 'done',
        owner: (manager as any).owner,
        ts: Date.now(),
      })
    );
    assert.equal(
      (await withLock(f.home, () => (manager as any).worktrees.liveCollectsLocked(true))).size,
      0
    );
    assert.equal(existsSync(mark), false);
    // A marker left by a server that exited mid-collect does not block the next collect.
    writeFileSync(
      mark,
      JSON.stringify({
        path: worktree.path,
        jobId: 'done',
        owner: { pid: 2147483647, startTime: 'gone' },
        ts: Date.now(),
      })
    );
    writeFileSync(join(worktree.path, 'tracked.txt'), 'collected past a dead marker\n');
    const result = await manager.collect('done');
    assert.match(result.patch, /collected past a dead marker/);
    assert.equal(existsSync(mark), false, 'collect removes its marker');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

function pauseCollectionGit(t: TestContext, path: string) {
  const spawn = cp.spawn;
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let started = false;
  t.mock.method(cp, 'spawn', (exe: string, args: string[], options: SpawnOptions) => {
    if (!started && options.cwd === path && args.includes('--get-regexp')) {
      started = true;
      const child = fakeChild();
      void gate.then(() => child.close(1)); // No configured filters in the fixture.
      return child;
    }
    return spawn(exe, args, options);
  });
  return { started: () => started, release };
}

test('collect releases the lock for Git and preserves a concurrent metadata update when publishing removal', async t => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const { root } = await repo(f.home);
    const worktree = await createWorktree(root, 'slow', 'slow', 'codex', f.home);
    manager.store.create(meta(f.home, { id: 'slow', state: 'completed', worktree }), 'first');
    writeFileSync(join(worktree.path, 'tracked.txt'), 'slow collect\n');
    const git = pauseCollectionGit(t, worktree.path);
    const collecting = manager.collect('slow', 'worktree+branch');
    const mark = (manager as any).worktrees.collectMark(worktree.path) as string;
    try {
      await until(git.started, 'collect entered Git');
      assert.equal(existsSync(mark), true, 'collect claimed the worktree before running Git');
      await withLock(
        f.home,
        () =>
          manager.store.write({ ...manager.store.get('slow'), label: 'updated during collect' }),
        5000
      );
    } finally {
      git.release();
      await collecting.catch(() => undefined);
    }
    assert.match((await collecting).patch, /slow collect/);
    const stored = manager.store.get('slow');
    assert.equal(stored.worktree?.removed, true);
    assert.equal(stored.label, 'updated during collect');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a sibling manager in the same process does not reap a live collect marker', async t => {
  const f = fixture();
  const collector = new JobManager(fakeConnector(f.script), f.config);
  const sibling = new JobManager(fakeConnector(f.script, 'agy'), f.config);
  try {
    await collector.initialize();
    await sibling.initialize();
    const { root } = await repo(f.home);
    const worktree = await createWorktree(root, 'shared', 'shared', 'codex', f.home);
    collector.store.create(meta(f.home, { id: 'shared', state: 'completed', worktree }), 'first');
    writeFileSync(join(worktree.path, 'tracked.txt'), 'shared collect\n');
    const git = pauseCollectionGit(t, worktree.path);
    const collecting = collector.collect('shared');
    const mark = (collector as any).worktrees.collectMark(worktree.path) as string;
    try {
      await until(git.started, 'collect entered Git');
      // The sibling reaps while the collect is still inside its Git calls.
      await withLock(f.home, async () => {
        const live = await (sibling as any).worktrees.liveCollectsLocked(true);
        assert.deepEqual([...live], [worktree.path]);
        assert.equal(existsSync(mark), true, 'the live claim survives a sibling reap');
      });
    } finally {
      git.release();
      await collecting.catch(() => undefined);
    }
    assert.match((await collecting).patch, /shared collect/);
    assert.equal(existsSync(mark), false, 'the claimant removes its own marker');
  } finally {
    await collector.dispose();
    await sibling.dispose();
    f.cleanup();
  }
});

test('collectWorktree and discardWorktree remove worktrees with node_modules junctions without touching targets', async () => {
  const f = fixture();
  const target = join(f.home, 'shared-deps');
  mkdirSync(target);
  writeFileSync(join(target, 'keep.txt'), 'untouched');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    const { root } = await repo(f.home);
    const worktree = await createWorktree(
      root,
      'junction-collect',
      'junction-collect',
      'codex',
      f.home
    );
    symlinkSync(target, join(worktree.path, 'node_modules'), linkType);
    mkdirSync(join(worktree.path, 'sub'));
    symlinkSync(target, join(worktree.path, 'sub', 'node_modules'), linkType);

    const result = await collectWorktree(
      worktree,
      join(f.home, 'junction.patch'),
      'worktree+branch',
      f.home
    );
    assert.equal(result.removalError, undefined);
    assert.equal(result.removed, true);
    assert.equal(existsSync(worktree.path), false);
    assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'untouched');

    // Simulate a leftover folder after raw `git worktree remove` unregistered the worktree.
    const leftover = await createWorktree(
      root,
      'junction-leftover',
      'junction-leftover',
      'codex',
      f.home
    );
    symlinkSync(target, join(leftover.path, 'node_modules'), linkType);
    await runCommand('git', ['worktree', 'remove', '--force', leftover.path], root);
    if (process.platform === 'win32')
      assert.equal(existsSync(join(leftover.path, 'node_modules')), true);
    await discardWorktree(leftover, f.home);
    assert.equal(existsSync(leftover.path), false);
    assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'untouched');
  } finally {
    f.cleanup();
  }
});
