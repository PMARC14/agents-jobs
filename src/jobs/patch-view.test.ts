import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, truncateSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, fakeConnector, meta } from './test-helpers.js';
import { JobManager } from './manager.js';
import { runCommand } from './proc.js';
import { createWorktree, collectWorktree } from './worktree.js';
import {
  filesFromPatch,
  findSection,
  parseNumstat,
  sectionText,
  splitPatch,
  statFromFiles,
  unquoteGitPath,
} from './patch-view.js';

const PLAIN = `diff --git a/src/a.ts b/src/a.ts
index 1..2 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1 +1,2 @@
 one
+two
--- tricky
diff --git a/b c.txt b/b c.txt
new file mode 100644
--- /dev/null
+++ b/b c.txt	
@@ -0,0 +1 @@
+x
diff --git a/old name.txt b/new name.txt
similarity index 90%
rename from old name.txt
rename to new name.txt
--- a/old name.txt	
+++ b/new name.txt	
@@ -1 +1 @@
-a
+b
diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"
--- "a/caf\\303\\251.txt"
+++ "b/caf\\303\\251.txt"
@@ -1 +1 @@
-q
+r
diff --git a/img.bin b/img.bin
new file mode 100644
index 0..1
GIT binary patch
literal 7
Oc\${0000000000

literal 0
Hc$@<O00001

`;

test('splitPatch handles plain, spaces, rename, quoted and binary sections', () => {
  const sections = splitPatch(PLAIN);
  assert.deepEqual(
    sections.map(s => s.path),
    ['src/a.ts', 'b c.txt', 'new name.txt', 'café.txt', 'img.bin']
  );
  assert.equal(sections[0].added, 1);
  assert.equal(sections[0].removed, 1, 'a "--- " line inside a hunk is a removal, not a header');
  assert.equal(sections[2].oldPath, 'old name.txt');
  assert.equal(findSection(sections, 'old name.txt')?.path, 'new name.txt');
  assert.equal(findSection(sections, 'missing.txt'), undefined);
  assert.equal(sections[4].binary, true);
  assert.equal(sectionText(sections[4]), 'Binary file img.bin changed (new size 7 bytes)\n');
  assert.match(sectionText(sections[1]), /^diff --git a\/b c\.txt/);
  assert.equal(findSection(sections, '.\\src\\a.ts')?.path, 'src/a.ts');
  assert.deepEqual(
    filesFromPatch(PLAIN).map(f => [f.path, f.binary]),
    [
      ['src/a.ts', false],
      ['b c.txt', false],
      ['new name.txt', false],
      ['café.txt', false],
      ['img.bin', true],
    ]
  );
  assert.match(statFromFiles(filesFromPatch(PLAIN)), /^1\t1\tsrc\/a\.ts\n/);
});

test('unquoteGitPath decodes escapes and passes plain text through', () => {
  assert.equal(unquoteGitPath('"a\\303\\251\\t\\"q\\\\"'), 'aé\t"q\\');
  assert.equal(unquoteGitPath('plain'), 'plain');
});

test('parseNumstat reads counts, binary files and renames from -z output', () => {
  const out = '3\t1\ta.txt\0-\t-\timg.bin\0' + '0\t0\t\0old.txt\0new.txt\0';
  assert.deepEqual(parseNumstat(out), [
    { path: 'a.txt', added: 3, removed: 1, binary: false },
    { path: 'img.bin', added: 0, removed: 0, binary: true },
    { path: 'new.txt', oldPath: 'old.txt', added: 0, removed: 0, binary: false },
  ]);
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
  writeFileSync(join(root, 'moved.txt'), 'line one\nline two\nline three\nline four\n');
  await git('add', '-A');
  await git('commit', '-m', 'base');
  return root;
}

test('collect saves stat and files.json; agent_read pages stat and one file of the patch', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const root = await repo(f.home);
    const worktree = await createWorktree(root, 'viewer', 'viewer', 'codex', f.home);
    const job = meta(f.home, { id: 'viewer-job', state: 'completed', worktree });
    manager.store.create(job, 'prompt');
    writeFileSync(join(worktree.path, 'tracked.txt'), 'base\nchanged\n');
    writeFileSync(join(worktree.path, 'with space.txt'), 'spaced\n');
    writeFileSync(join(worktree.path, 'new.bin'), Buffer.from([0, 255, 0, 128, 40, 50, 60]));
    renameSync(join(worktree.path, 'moved.txt'), join(worktree.path, 'renamed.txt'));
    const result = await manager.collect(job.id);
    const byPath = Object.fromEntries(result.files.map(file => [file.path, file]));
    assert.deepEqual(Object.keys(byPath).sort(), [
      'new.bin',
      'renamed.txt',
      'tracked.txt',
      'with space.txt',
    ]);
    assert.equal(byPath['tracked.txt'].added, 1);
    assert.equal(byPath['new.bin'].binary, true);
    assert.equal(byPath['renamed.txt'].oldPath, 'moved.txt');
    assert.equal(result.fileCount, 4);
    assert.equal(result.filesTruncated, undefined);
    assert.equal(
      JSON.parse(readFileSync(join(f.home, 'jobs', job.id, 'files.json'), 'utf8')).length,
      4
    );

    const stat = await manager.read(job.id, 'stat');
    assert.match(stat.text, /tracked\.txt/);
    assert.match(stat.text, /new\.bin/);
    assert.match(stat.text, /^1\t0\twith space\.txt$/m);
    assert.match(stat.text, /renamed\.txt\t\(renamed from moved\.txt\)/);
    assert.equal(stat.total, stat.text.length);
    const page = await manager.read(job.id, 'stat', 5, 10);
    assert.equal(page.text, stat.text.slice(5, 15));
    assert.equal(page.nextOffset, 15);

    const one = await manager.read(job.id, 'patch', 0, 20000, 'tracked.txt');
    assert.match(one.text, /^diff --git a\/tracked\.txt/);
    assert.match(one.text, /\+changed/);
    assert.doesNotMatch(one.text, /with space/);
    assert.equal((one as { file?: string }).file, 'tracked.txt');
    const second = await manager.read(job.id, 'patch', 20, 15, 'tracked.txt');
    assert.equal(second.text, one.text.slice(20, 35));
    assert.equal(second.total, one.total);
    assert.match((await manager.read(job.id, 'patch', 0, 20000, 'with space.txt')).text, /spaced/);
    assert.match(
      (await manager.read(job.id, 'patch', 0, 20000, 'moved.txt')).text,
      /rename to renamed\.txt/,
      'the old name of a rename finds the section'
    );
    assert.match(
      (await manager.read(job.id, 'patch', 0, 20000, 'new.bin')).text,
      /^Binary file new\.bin changed \(new size 7 bytes\)/
    );
    await assert.rejects(manager.read(job.id, 'patch', 0, 20000, 'nope.txt'), /No changes to nope/);
    await assert.rejects(manager.read(job.id, 'final', 0, 20000, 'tracked.txt'), /only with name/);
    await manager.collect(job.id, 'worktree+branch');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a job collected before stat.txt existed derives stat and files from its patch', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    manager.store.create(meta(f.home, { id: 'old-job', state: 'completed' }), 'prompt');
    writeFileSync(manager.store.path('old-job', 'patch'), PLAIN);
    rmSync(manager.store.path('old-job', 'stat'));
    const stat = await manager.read('old-job', 'stat');
    assert.match(stat.text, /^1\t1\tsrc\/a\.ts/);
    assert.match(stat.text, /-\t-\timg\.bin/);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('collect lists at most 200 files and reports the total', async () => {
  const f = fixture();
  try {
    const root = await repo(f.home);
    const worktree = await createWorktree(root, 'many', 'many', 'codex', f.home);
    for (let i = 0; i < 205; i++) writeFileSync(join(worktree.path, `f${i}.txt`), `${i}\n`);
    const result = await collectWorktree(worktree, join(f.home, 'patch.diff'), 'worktree+branch');
    assert.equal(result.files.length, 200);
    assert.equal(result.fileCount, 205);
    assert.equal(result.filesTruncated, true);
    rmSync(join(f.home, 'patch.diff.removal-attempted'), { force: true });
  } finally {
    f.cleanup();
  }
});

test('collect and the per-file view work under diff.mnemonicPrefix and diff.noprefix', async () => {
  for (const option of ['diff.mnemonicPrefix', 'diff.noprefix']) {
    const f = fixture();
    const manager = new JobManager(fakeConnector(f.script), f.config);
    try {
      await manager.initialize();
      const root = await repo(f.home);
      await runCommand('git', ['config', option, 'true'], root);
      const worktree = await createWorktree(root, 'prefix', 'prefix', 'codex', f.home);
      manager.store.create(meta(f.home, { id: 'prefix-job', state: 'completed', worktree }), 'p');
      writeFileSync(join(worktree.path, 'tracked.txt'), 'base\nchanged\n');
      const result = await manager.collect('prefix-job');
      assert.deepEqual(
        result.files.map(file => file.path),
        ['tracked.txt'],
        option
      );
      const one = await manager.read('prefix-job', 'patch', 0, 20000, 'tracked.txt');
      assert.match(one.text, /\+changed/, option);
      await manager.collect('prefix-job', 'worktree+branch');
    } finally {
      await manager.dispose();
      f.cleanup();
    }
  }
});

test('the per-file view and the stat fallback refuse an oversized patch', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    manager.store.create(meta(f.home, { id: 'big-job', state: 'completed' }), 'prompt');
    truncateSync(manager.store.path('big-job', 'patch'), 65 * 1024 * 1024);
    await assert.rejects(manager.read('big-job', 'patch', 0, 100, 'a.txt'), /too large/);
    await assert.rejects(manager.read('big-job', 'stat'), /too large/);
    assert.equal((await manager.read('big-job', 'patch', 0, 10)).text.length, 10);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('splitPatch reads headers of a CRLF patch and keeps the original text', () => {
  const crlf = PLAIN.replace(/\n/g, '\r\n');
  const sections = splitPatch(crlf);
  assert.deepEqual(
    sections.map(s => s.path),
    ['src/a.ts', 'b c.txt', 'new name.txt', 'café.txt', 'img.bin']
  );
  assert.equal(sections[2].oldPath, 'old name.txt');
  assert.equal(sections[4].binary, true);
  assert.equal(sections[4].bytes, 7);
  assert.equal(findSection(sections, 'old name.txt')?.path, 'new name.txt');
  assert.ok(sections[0].text.includes('\r\n'));
});

test('collect ignores color.ui=always', async () => {
  const f = fixture();
  try {
    const root = await repo(f.home);
    await runCommand('git', ['config', 'color.ui', 'always'], root);
    const worktree = await createWorktree(root, 'color', 'color', 'codex', f.home);
    writeFileSync(join(worktree.path, 'tracked.txt'), 'base\nchanged\n');
    const patchPath = join(f.home, 'patch.diff');
    const result = await collectWorktree(worktree, patchPath, 'worktree+branch');
    assert.deepEqual(
      result.files.map(file => file.path),
      ['tracked.txt']
    );
    assert.doesNotMatch(readFileSync(patchPath, 'utf8'), /\x1b\[/);
  } finally {
    f.cleanup();
  }
});
