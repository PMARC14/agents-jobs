import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toJSONSchema } from 'zod';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { JobError } from './errors.js';
import { JobManager } from './manager.js';
import {
  MAX_OWNED_PATHS,
  findPathOverlaps,
  holdsOwnedPaths,
  normalizeOwnedPath,
  normalizeOwnedPaths,
  pathsOverlap,
  resolveGitCommonDir,
} from './owned-paths.js';
import { readPrRecord, type GhRunner } from './pr.js';
import { loadPresets, presetSchema } from './presets.js';
import { fakeConnector, fixture, meta, until } from './test-helpers.js';
import { registerJobTools, type JobTool } from './tools.js';
import { toMcpError, toolErrorResult } from '../server/errors.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeRepo(parent: string, name = 'repo'): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  return dir;
}

function fakeGh(): GhRunner {
  return async args => {
    const endpoint = args[args.length - 1] ?? '';
    if (endpoint.endsWith('/pulls/7'))
      return JSON.stringify({
        user: { login: 'alice' },
        state: 'open',
        merged: false,
        head: { sha: 'sha1' },
        number: 7,
      });
    if (endpoint.includes('/reviews'))
      return JSON.stringify([
        {
          id: 10,
          user: { login: 'bob' },
          author_association: 'MEMBER',
          state: 'CHANGES_REQUESTED',
          body: 'Please fix this.',
          submitted_at: '2026-12-20T01:00:00Z',
        },
      ]);
    if (endpoint.includes('/comments')) return JSON.stringify([]);
    if (endpoint.includes('/check-runs')) return JSON.stringify({ check_runs: [] });
    return JSON.stringify([]);
  };
}

test('normalizeOwnedPath normalizes separators and rejects absolute paths, .., empty strings and globs', () => {
  assert.equal(normalizeOwnedPath('.'), '.');
  assert.equal(normalizeOwnedPath('./'), '.');
  assert.equal(normalizeOwnedPath('.\\'), '.');
  assert.equal(normalizeOwnedPath('./.'), '.');
  assert.equal(normalizeOwnedPath('src\\jobs\\tools.ts'), 'src/jobs/tools.ts');
  assert.equal(normalizeOwnedPath('./src//jobs/'), 'src/jobs');
  assert.equal(normalizeOwnedPath('src/./a/b/'), 'src/a/b');
  assert.equal(normalizeOwnedPath('a..b.ts'), 'a..b.ts');
  assert.equal(normalizeOwnedPath('docs/my file.md'), 'docs/my file.md');

  for (const bad of ['', '   ', '\t'])
    assert.throws(
      () => normalizeOwnedPath(bad),
      (error: unknown) =>
        error instanceof JobError &&
        error.reason === 'invalid_arguments' &&
        /empty/i.test(error.message)
    );

  for (const bad of [
    '/etc/passwd',
    '/src/a',
    '\\src\\a',
    '\\\\server\\share\\file',
    'C:\\repo\\src',
    'C:/repo/src',
    'd:src',
  ])
    assert.throws(
      () => normalizeOwnedPath(bad),
      (error: unknown) =>
        error instanceof JobError &&
        error.reason === 'invalid_arguments' &&
        /absolute/i.test(error.message)
    );

  for (const bad of ['..', '../other', 'src/../../other', 'src/../other', './..', 'a\\..\\b'])
    assert.throws(
      () => normalizeOwnedPath(bad),
      (error: unknown) =>
        error instanceof JobError &&
        error.reason === 'invalid_arguments' &&
        /\.\./.test(error.message)
    );

  for (const bad of ['src/*.ts', 'src/**/*.ts', 'src/?.ts'])
    assert.throws(
      () => normalizeOwnedPath(bad),
      (error: unknown) =>
        error instanceof JobError &&
        error.reason === 'invalid_arguments' &&
        /glob/i.test(error.message)
    );

  assert.throws(
    () => normalizeOwnedPath('src/a\0b'),
    (error: unknown) => error instanceof JobError && error.reason === 'invalid_arguments'
  );
});

test('normalizeOwnedPaths enforces max 50 entries and deduplicates normalized paths', () => {
  assert.equal(normalizeOwnedPaths([]), undefined);
  assert.deepEqual(normalizeOwnedPaths(['src/a/', 'src\\a', './src/a'], false), ['src/a']);
  assert.deepEqual(normalizeOwnedPaths(['Src/A', 'src/a'], true), ['Src/A']);
  assert.deepEqual(normalizeOwnedPaths(['app/[id]/{x}.tsx']), ['app/[id]/{x}.tsx']);
  assert.deepEqual(normalizeOwnedPaths(['Src/A', 'src/a'], false), ['Src/A', 'src/a']);

  const fifty = Array.from({ length: MAX_OWNED_PATHS }, (_, i) => `src/f${i}.ts`);
  assert.equal(normalizeOwnedPaths(fifty)!.length, MAX_OWNED_PATHS);
  assert.throws(
    () => normalizeOwnedPaths([...fifty, 'src/extra.ts']),
    (error: unknown) =>
      error instanceof JobError && error.reason === 'invalid_arguments' && /50/.test(error.message)
  );
});

test('overlap rules cover equal, prefix, segment boundary, case sensitivity and whole-repo dot', () => {
  assert.equal(pathsOverlap('src/a', 'src/a', false), true);
  assert.equal(pathsOverlap('src/a', 'src/a/b.ts', false), true);
  assert.equal(pathsOverlap('src/a/b.ts', 'src/a', false), true);
  assert.equal(pathsOverlap('src/a', 'src/ab', false), false);
  assert.equal(pathsOverlap('src/a', 'src/ab/c.ts', false), false);
  assert.equal(pathsOverlap('src', 'src2', false), false);
  assert.equal(pathsOverlap('src/a', 'src/b', false), false);

  assert.equal(pathsOverlap('.', 'src/a.ts', false), true);
  assert.equal(pathsOverlap('src/a.ts', '.', false), true);
  assert.equal(pathsOverlap('.', '.', false), true);

  assert.equal(pathsOverlap('SRC/A', 'src/a/b.ts', true), true);
  assert.equal(pathsOverlap('SRC/A', 'src/a', true), true);
  assert.equal(pathsOverlap('SRC/A', 'src/a/b.ts', false), false);
  assert.equal(pathsOverlap('SRC/A', 'src/a', false), false);

  assert.deepEqual(findPathOverlaps(['src/a/x.ts', 'docs'], ['src/a', 'src/ab'], false), [
    { requested: 'src/a/x.ts', existing: 'src/a' },
  ]);
});

test('tool schema documents ownedPaths as coordination only, presets reject it, and path_busy maps to -32603', async () => {
  const f = fixture();
  const base = mkdtempSync(join(tmpdir(), 'aj-repo-'));
  const repo = makeRepo(base);
  const { presets, issues } = loadPresets({
    implement: { mode: 'trusted', timeoutMin: 30 },
    badPaths: { mode: 'read', ownedPaths: ['src/a'] },
  });
  assert.deepEqual(Object.keys(presets), ['implement']);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /preset badPaths:.*ownedPaths/);
  assert.equal(presetSchema.safeParse({ ownedPaths: ['src/a'] }).success, false);

  const manager = new JobManager(fakeConnector(f.script, 'codex'), {
    ...f.config,
    presets,
    presetIssues: issues,
  });
  (manager as any).scheduler.tick = async () => {};
  try {
    const tools: JobTool[] = [];
    registerJobTools(tools, 'codex', manager);
    const launch = tools.find(tool => tool.name === 'codex_agent')!;
    assert.match(launch.description, /ownedPaths.*not a sandbox/i);
    const schema = toJSONSchema(launch.zodSchema, { io: 'input' }) as any;
    assert.equal(schema.properties.ownedPaths.type, 'array');
    assert.equal(schema.properties.ownedPaths.maxItems, MAX_OWNED_PATHS);
    assert.match(schema.properties.ownedPaths.description, /not a sandbox/i);

    const err = new JobError('path_busy', 'Owned paths overlap live job x');
    const toolErr = (toolErrorResult('codex_agent', err).structuredContent as any).error;
    assert.equal(toolErr.code, -32603);
    assert.equal(toolErr.reason, 'path_busy');
    const mcpErr = toMcpError(err);
    assert.ok(mcpErr instanceof McpError);
    assert.equal(mcpErr.code, -32603);
    assert.deepEqual(mcpErr.data, { reason: 'path_busy' });

    // Preset launch with explicit ownedPaths works; overlap returns path_busy without preset prefix.
    const first = JSON.parse(
      await launch.execute(
        launch.prepareArgs!({
          cwd: repo,
          prompt: 'first',
          preset: 'implement',
          label: 'job-one',
          ownedPaths: ['src/jobs'],
        })
      )
    );
    await assert.rejects(
      launch.execute(
        launch.prepareArgs!({
          cwd: repo,
          prompt: 'second',
          preset: 'implement',
          ownedPaths: ['src/jobs/tools.ts'],
        })
      ),
      (error: unknown) =>
        error instanceof JobError &&
        error.reason === 'path_busy' &&
        !error.message.startsWith('preset ') &&
        error.message.includes(first.jobId) &&
        error.message.includes('job-one') &&
        error.message.includes('src/jobs/tools.ts') &&
        error.message.includes('src/jobs')
    );
  } finally {
    await manager.dispose();
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    f.cleanup();
  }
});

test('non-git directory fails only when ownedPaths is given; verbose status exposes ownedPaths and old records work', async () => {
  const f = fixture();
  const base = mkdtempSync(join(tmpdir(), 'aj-repo-'));
  const repo = makeRepo(base);
  const nonGit = join(base, 'not-a-repo');
  mkdirSync(nonGit, { recursive: true });
  const manager = new JobManager(fakeConnector(f.script, 'codex'), f.config);
  (manager as any).scheduler.tick = async () => {};
  try {
    await assert.rejects(
      manager.start({ cwd: nonGit, prompt: 'x', ownedPaths: ['src/a'] }),
      (error: unknown) =>
        error instanceof JobError &&
        error.reason === 'invalid_arguments' &&
        /git repository/i.test(error.message)
    );
    // Without ownedPaths, non-git directory works as before.
    const plain = await manager.start({ cwd: nonGit, prompt: 'x' });
    assert.equal(plain.state, 'queued');

    // Old job record without ownedPaths continues working cleanly.
    manager.store.create(meta(f.home, { id: 'legacy-job', state: 'running', cwd: repo }), 'old');
    const legacyVerbose = (await manager.status('legacy-job', true)) as Record<string, unknown>;
    assert.equal(legacyVerbose.ownedPaths, undefined);

    // Live job without ownedPaths never blocks one with ownedPaths, and vice versa.
    const withPaths = await manager.start({
      cwd: repo,
      prompt: 'scoped',
      ownedPaths: ['src\\jobs\\', './docs/agents-jobs.md'],
    });
    const withoutPaths = await manager.start({ cwd: repo, prompt: 'unscoped' });
    assert.equal(withoutPaths.state, 'queued');

    const compact = (await manager.status(withPaths.jobId, false)) as Record<string, unknown>;
    assert.equal(compact.ownedPaths, undefined);
    const verbose = (await manager.status(withPaths.jobId, true)) as Record<string, unknown>;
    assert.deepEqual(verbose.ownedPaths, ['src/jobs', 'docs/agents-jobs.md']);
  } finally {
    await manager.dispose();
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    f.cleanup();
  }
});

test('cross-connector, two worktrees of one repo, and a different repo enforce repo-scoped path ownership', async () => {
  const f = fixture();
  const base = mkdtempSync(join(tmpdir(), 'aj-repo-'));
  const repoA = makeRepo(base, 'repo-a');
  const wtA = join(base, 'repo-a-wt');
  git(repoA, 'worktree', 'add', '-b', 'wt-branch', wtA);
  const repoB = makeRepo(base, 'repo-b');

  const codex = new JobManager(fakeConnector(f.script, 'codex'), f.config);
  const claude = new JobManager(fakeConnector(f.script, 'claude'), f.config);
  (codex as any).scheduler.tick = async () => {};
  (claude as any).scheduler.tick = async () => {};
  try {
    assert.equal(await resolveGitCommonDir(repoA, f.home), await resolveGitCommonDir(wtA, f.home));
    assert.notEqual(
      await resolveGitCommonDir(repoA, f.home),
      await resolveGitCommonDir(repoB, f.home)
    );

    const first = await codex.start({
      cwd: repoA,
      prompt: 'edit a',
      label: 'alpha',
      ownedPaths: ['src/a'],
    });

    // Different connector in a second worktree of the same repo is blocked on overlapping path.
    await assert.rejects(
      claude.start({
        cwd: wtA,
        prompt: 'edit a child',
        ownedPaths: ['src/a/sub.ts'],
      }),
      (error: unknown) =>
        error instanceof JobError &&
        error.reason === 'path_busy' &&
        error.message.includes(first.jobId) &&
        error.message.includes('alpha') &&
        error.message.includes('src/a')
    );

    // Refused worktree: true launch leaves no worktree behind.
    const wtRoot = `${repoA}.worktrees`;
    await assert.rejects(
      claude.start({
        cwd: repoA,
        prompt: 'edit whole repo',
        worktree: true,
        ownedPaths: ['.'],
      }),
      (error: unknown) => error instanceof JobError && error.reason === 'path_busy'
    );
    assert.equal(existsSync(wtRoot) ? readdirSync(wtRoot).length : 0, 0);

    // Segment boundary (src/ab vs src/a) is allowed on another connector in the same repo.
    const sibling = await claude.start({
      cwd: wtA,
      prompt: 'edit ab',
      ownedPaths: ['src/ab'],
    });
    assert.equal(sibling.state, 'queued');

    // Same path in a different repo is allowed.
    const otherRepo = await claude.start({
      cwd: repoB,
      prompt: 'edit repoB src/a',
      ownedPaths: ['src/a'],
    });
    assert.equal(otherRepo.state, 'queued');
  } finally {
    await codex.dispose();
    await claude.dispose();
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    f.cleanup();
  }
});

test('queued, running, paused-resumable and reserved jobs hold paths; finished and pauseCleared jobs free them', async () => {
  const f = fixture();
  const base = mkdtempSync(join(tmpdir(), 'aj-repo-'));
  const repo = makeRepo(base);
  const manager = new JobManager(fakeConnector(f.script, 'codex'), f.config);
  (manager as any).scheduler.tick = async () => {};
  try {
    const first = await manager.start({
      cwd: repo,
      prompt: 'hold',
      label: 'holder',
      ownedPaths: ['src/x'],
    });

    // Holds while queued, running, paused (usage_limit / question_expired), or terminal-but-reserved.
    const holdingStates: Array<Partial<ReturnType<typeof manager.store.get>>> = [
      { state: 'queued', reserved: false, pauseCleared: undefined },
      { state: 'running', reserved: true, pauseCleared: undefined },
      { state: 'paused', reason: 'usage_limit', reserved: false, pauseCleared: false },
      { state: 'paused', reason: 'question_expired', reserved: false, pauseCleared: undefined },
      { state: 'killed', reason: 'kill-failed', reserved: true, pauseCleared: undefined },
    ];
    for (const patch of holdingStates) {
      manager.store.write({ ...manager.store.get(first.jobId), ...patch });
      assert.equal(holdsOwnedPaths(manager.store.get(first.jobId)), true);
      await assert.rejects(
        manager.start({ cwd: repo, prompt: 'contender', ownedPaths: ['src/x'] }),
        (error: unknown) => error instanceof JobError && error.reason === 'path_busy'
      );
    }

    // Frees when paused with pauseCleared: true, or terminal without reservation.
    const freeStates: Array<Partial<ReturnType<typeof manager.store.get>>> = [
      { state: 'paused', reason: 'usage_limit', reserved: false, pauseCleared: true },
      { state: 'completed', reason: undefined, reserved: false, finishedAt: Date.now() },
      { state: 'failed', reason: 'cli_error', reserved: false, finishedAt: Date.now() },
      { state: 'killed', reason: 'cancelled', reserved: false, finishedAt: Date.now() },
      { state: 'lost', reason: 'owner_gone', reserved: false, finishedAt: Date.now() },
    ];
    for (const patch of freeStates) {
      manager.store.write({ ...manager.store.get(first.jobId), ...patch });
      assert.equal(holdsOwnedPaths(manager.store.get(first.jobId)), false);
      const ok = await manager.start({ cwd: repo, prompt: 'contender', ownedPaths: ['src/x'] });
      manager.store.write({
        ...manager.store.get(ok.jobId),
        state: 'completed',
        reserved: false,
        finishedAt: Date.now(),
      });
    }
  } finally {
    await manager.dispose();
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    f.cleanup();
  }
});

test('follow-ups, expired-question answers, resumes, requeues, hand-offs and PR feedback inherit ownedPaths without self-conflict', async () => {
  const f = fixture();
  const base = mkdtempSync(join(tmpdir(), 'aj-repo-'));
  const repo = makeRepo(base);
  const codex = new JobManager(fakeConnector(f.script, 'codex'), f.config);
  const agy = new JobManager(fakeConnector(f.script, 'agy'), f.config);
  (codex as any).scheduler.tick = async () => {};
  (agy as any).scheduler.tick = async () => {};
  const finish = (id: string, extra: Record<string, unknown> = {}) =>
    codex.store.write({
      ...codex.store.get(id),
      state: 'completed',
      reserved: false,
      finishedAt: Date.now(),
      ...extra,
    });
  try {
    // 1. Follow-up of a paused job supersedes it without self-conflict, inherits ownedPaths.
    const paused = await codex.start({
      cwd: repo,
      prompt: 'initial',
      label: 'orig',
      ownedPaths: ['src/a'],
    });
    codex.store.write({
      ...codex.store.get(paused.jobId),
      state: 'paused',
      reason: 'usage_limit',
      sessionId: 'sess-1',
    });
    const followUp = await codex.send(paused.jobId, 'continue');
    assert.deepEqual(codex.store.get(followUp.jobId).ownedPaths, ['src/a']);
    assert.equal(codex.store.get(paused.jobId).reason, 'superseded');
    finish(followUp.jobId, { sessionId: 'sess-1' });

    // 2. Expired-question pause resumed via agent_message inherits ownedPaths and supersedes self.
    const qPaused = await codex.start({
      cwd: repo,
      prompt: 'ask',
      ownedPaths: ['src/a'],
    });
    codex.store.write({
      ...codex.store.get(qPaused.jobId),
      state: 'paused',
      reason: 'question_expired',
      sessionId: 'sess-q',
      awaitingInput: { qid: 'q1', question: 'Proceed?', askedAt: Date.now() - 1000 },
    });
    const resumedQ = await codex.message(qPaused.jobId, 'yes');
    assert.deepEqual(codex.store.get(resumedQ.jobId).ownedPaths, ['src/a']);
    finish(resumedQ.jobId, { sessionId: 'sess-q' });

    // 3. Follow-up conflicts with a DIFFERENT live job holding overlapping paths.
    const blocker = await agy.start({
      cwd: repo,
      prompt: 'block',
      label: 'other-worker',
      ownedPaths: ['src/a/file.ts'],
    });
    await assert.rejects(
      codex.send(followUp.jobId, 'more work'),
      (error: unknown) =>
        error instanceof JobError &&
        error.reason === 'path_busy' &&
        error.message.includes(blocker.jobId) &&
        error.message.includes('other-worker')
    );

    // 4. Raw resumeSession inherits ownedPaths and conflicts with blocker while live, succeeds once blocker finishes.
    await assert.rejects(
      codex.start({ cwd: repo, prompt: 'resume raw', resumeSession: 'sess-1' }),
      (error: unknown) =>
        error instanceof JobError &&
        error.reason === 'path_busy' &&
        error.message.includes(blocker.jobId)
    );
    finish(blocker.jobId);
    const rawResumed = await codex.start({
      cwd: repo,
      prompt: 'resume raw',
      resumeSession: 'sess-1',
    });
    assert.deepEqual(codex.store.get(rawResumed.jobId).ownedPaths, ['src/a']);
    finish(rawResumed.jobId, { sessionId: 'sess-1' });

    // 5. Requeue of a paused job inherits ownedPaths across connectors without self-conflict, still blocks on another job.
    const toRetry = await codex.start({
      cwd: repo,
      prompt: 'retry me',
      ownedPaths: ['src/b'],
    });
    codex.store.write({
      ...codex.store.get(toRetry.jobId),
      state: 'paused',
      reason: 'usage_limit',
    });
    const retried = await codex.requeue(toRetry.jobId, undefined, 'agy');
    assert.deepEqual(codex.store.get(retried.jobId).ownedPaths, ['src/b']);
    assert.equal(codex.store.get(retried.jobId).connector, 'agy');
    codex.store.write({
      ...codex.store.get(retried.jobId),
      state: 'failed',
      finishedAt: Date.now(),
    });
    const bBlocker = await codex.start({
      cwd: repo,
      prompt: 'block b',
      ownedPaths: ['src/b'],
    });
    await assert.rejects(
      codex.requeue(retried.jobId, undefined, 'codex'),
      (error: unknown) =>
        error instanceof JobError &&
        error.reason === 'path_busy' &&
        error.message.includes(bBlocker.jobId)
    );
    finish(bBlocker.jobId);

    // 6. Handoff from a paused job inherits ownedPaths, supersedes source without self-conflict, still conflicts with another job.
    const handoffSrc = await codex.start({
      cwd: repo,
      prompt: 'handoff source',
      ownedPaths: ['src/c'],
    });
    codex.store.write({
      ...codex.store.get(handoffSrc.jobId),
      state: 'paused',
      reason: 'usage_limit',
    });
    const handed = await agy.start({
      cwd: repo,
      prompt: 'take over',
      handoffFrom: handoffSrc.jobId,
    });
    assert.deepEqual(agy.store.get(handed.jobId).ownedPaths, ['src/c']);
    assert.equal(codex.store.get(handoffSrc.jobId).reason, 'superseded');
    finish(handed.jobId);
    const cBlocker = await codex.start({ cwd: repo, prompt: 'block c', ownedPaths: ['src/c'] });
    await assert.rejects(
      agy.start({ cwd: repo, prompt: 'take over again', handoffFrom: handed.jobId }),
      (error: unknown) =>
        error instanceof JobError &&
        error.reason === 'path_busy' &&
        error.message.includes(cBlocker.jobId)
    );
    finish(cBlocker.jobId);

    // 7. PR feedback resume inherits ownedPaths and refuses with path_busy (without marking PR inFlight) when blocked.
    const prJob = await codex.start({
      cwd: repo,
      prompt: 'pr work',
      ownedPaths: ['src/pr'],
    });
    finish(prJob.jobId, { sessionId: 'sess-pr' });
    const prUrl = 'https://github.com/acme/widgets/pull/7';
    const prBlocker = await agy.start({
      cwd: repo,
      prompt: 'block pr',
      label: 'pr-blocker',
      ownedPaths: ['src/pr/file.ts'],
    });
    await assert.rejects(
      codex.prFeedback({ jobId: prJob.jobId, pr: prUrl, gh: fakeGh() }),
      (error: unknown) =>
        error instanceof JobError &&
        error.reason === 'path_busy' &&
        error.message.includes(prBlocker.jobId) &&
        error.message.includes('pr-blocker')
    );
    assert.equal(readPrRecord(f.home, prUrl)?.inFlight, undefined);
    finish(prBlocker.jobId);
    const prResumed = (await codex.prFeedback({
      jobId: prJob.jobId,
      pr: prUrl,
      gh: fakeGh(),
    })) as any;
    assert.equal(prResumed.state, 'resumed');
    assert.deepEqual(codex.store.get(prResumed.jobId).ownedPaths, ['src/pr']);
  } finally {
    await codex.dispose();
    await agy.dispose();
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    f.cleanup();
  }
});

test('two concurrent launches with overlapping paths: exactly one wins under the scheduler lock', async () => {
  const f = fixture();
  f.config.maxJobs = 4;
  const base = mkdtempSync(join(tmpdir(), 'aj-repo-'));
  const repo = makeRepo(base);
  const gate = join(f.home, 'gate');
  const codex = new JobManager(fakeConnector(f.script, 'codex'), f.config);
  const claude = new JobManager(fakeConnector(f.script, 'claude'), f.config);
  try {
    const prompt = JSON.stringify({ gate, final: 'done' });
    const outcomes = await Promise.allSettled([
      codex.start({ cwd: repo, prompt, label: 'winner-a', ownedPaths: ['src/shared'] }),
      claude.start({ cwd: repo, prompt, label: 'winner-b', ownedPaths: ['src/shared/mod.ts'] }),
    ]);
    const won = outcomes.filter(o => o.status === 'fulfilled');
    const lost = outcomes.filter(o => o.status === 'rejected');
    assert.equal(won.length, 1, `expected exactly 1 winner, got ${won.length}`);
    assert.equal(lost.length, 1, `expected exactly 1 loser, got ${lost.length}`);
    assert.ok(lost[0].reason instanceof JobError);
    assert.equal(lost[0].reason.reason, 'path_busy');
    assert.ok(lost[0].reason.message.includes(won[0].value.jobId));

    // Release the winning worker and confirm it completes, freeing the path.
    writeFileSync(gate, 'go');
    await until(() => codex.store.get(won[0].value.jobId).state === 'completed');
    const after = await claude.start({
      cwd: repo,
      prompt: JSON.stringify({ final: 'after' }),
      ownedPaths: ['src/shared/mod.ts'],
    });
    await until(() => claude.store.get(after.jobId).state === 'completed');
  } finally {
    writeFileSync(gate, 'go');
    await codex.dispose();
    await claude.dispose();
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    f.cleanup();
  }
});
