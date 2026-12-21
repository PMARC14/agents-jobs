import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, fakeConnector, meta } from './test-helpers.js';
import { JobManager } from './manager.js';
import { JobStore } from './store.js';
import { currentOwner, runCommand } from './proc.js';
import { CodexConnector } from '../connectors/codex/codex.js';
import { AgyConnector } from '../connectors/agy/agy.js';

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

// Worker that optionally writes into the main checkout (opts.escape) before finishing.
function escapeWorker(script: string) {
  writeFileSync(
    script,
    `
const fs = require('node:fs');
let input = '';
process.stdin.on('data', c => input += c);
process.stdin.on('end', () => {
  const opts = JSON.parse(input.slice(0, input.lastIndexOf('}') + 1));
  console.log(JSON.stringify({type:'thread.started', thread_id:'fake-session'}));
  if (opts.escape) fs.writeFileSync(opts.escape, 'escaped');
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'done'}}));
});
`
  );
}

test('a settled job writes exit.json once, after its final text', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const { jobId } = await manager.start({
      prompt: JSON.stringify({ final: 'all done' }),
      cwd: f.home,
    });
    const result = await manager.result(jobId, 10);
    assert.equal(result.state, 'completed');
    const path = join(manager.store.dir(jobId), 'exit.json');
    const sentinel = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(Object.keys(sentinel).sort(), [
      'code',
      'finishedAt',
      'outcome',
      'signal',
      'state',
    ]);
    assert.equal(sentinel.state, 'completed');
    assert.equal(sentinel.outcome, 'exit');
    assert.equal(sentinel.code, 0);
    assert.equal(manager.store.get(jobId).finishedAt, sentinel.finishedAt);
    assert.equal(result.finishedAt, sentinel.finishedAt);
    assert.equal(readFileSync(manager.store.path(jobId, 'final'), 'utf8').trim(), 'all done');
    // Never rewritten.
    manager.store.writeExit(jobId, { ...sentinel, state: 'failed', finishedAt: 1 });
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), sentinel);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a dead owner with an exit sentinel is settled from it; without one it is lost', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const dead = { ...(await currentOwner()), startTime: 'reused-pid' };
  const finishedAt = Date.now() - 5000;
  store.create(
    meta(f.home, { id: 'sealed', state: 'running', owner: dead, startedAt: finishedAt - 1000 }),
    'p'
  );
  writeFileSync(store.path('sealed', 'final'), 'the real answer');
  store.writeExit('sealed', {
    outcome: 'exit',
    code: 0,
    signal: null,
    finishedAt,
    state: 'completed',
  });
  store.create(meta(f.home, { id: 'bare', state: 'running', owner: dead }), 'p');
  writeFileSync(store.path('bare', 'final'), 'unsealed text');
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const sealed = store.get('sealed');
    assert.equal(sealed.state, 'completed');
    assert.equal(sealed.finishedAt, finishedAt);
    assert.equal(sealed.exitCode, 0);
    assert.equal(sealed.failureReason, undefined);
    assert.equal((await manager.result('sealed')).final, 'the real answer');
    assert.equal(store.get('bare').state, 'lost');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('recovery restores verify, error and worktreeEscape from the sentinel, so verify_failed stays failed', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const dead = { ...(await currentOwner()), startTime: 'reused-pid' };
  store.create(
    meta(f.home, { id: 'verified', state: 'running', owner: dead, startedAt: Date.now() - 5000 }),
    'p'
  );
  const verify = {
    command: 'npm test',
    exitCode: 1,
    passed: false,
    durationSec: 2,
    timedOut: false,
  };
  const worktreeEscape = { changed: ['oops.txt'], headMoved: false };
  store.writeExit('verified', {
    outcome: 'exit',
    code: 0,
    signal: null,
    finishedAt: Date.now() - 1000,
    state: 'completed',
    verify,
    error: 'tests failed',
    worktreeEscape,
  });
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const job = store.get('verified');
    assert.equal(job.state, 'completed');
    assert.deepEqual(job.verify, verify);
    assert.equal(job.error, 'tests failed');
    assert.deepEqual(job.worktreeEscape, worktreeEscape);
    assert.equal(job.failureReason, 'verify_failed');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('settled jobs seal verify, error and worktreeEscape into exit.json', async () => {
  const f = fixture();
  escapeWorker(f.script);
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const { root } = await repo(f.home);
    const job = await manager.start({
      prompt: JSON.stringify({ escape: join(root, 'oops.txt') }),
      cwd: root,
      worktree: true,
      mode: 'trusted',
      verify: 'exit 1',
    });
    await manager.result(job.jobId, 10);
    const sealed = manager.store.readExit(job.jobId)!;
    assert.equal(sealed.verify?.passed, false);
    assert.deepEqual(sealed.worktreeEscape, { changed: ['oops.txt'], headMoved: false });
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('worktree baseline carries takenAt (taken before the worker starts) and the escape warning is not attributed to the worker', async () => {
  const f = fixture();
  escapeWorker(f.script);
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const { root } = await repo(f.home);
    const job = await manager.start({
      prompt: JSON.stringify({ escape: join(root, 'oops.txt') }),
      cwd: root,
      worktree: true,
    });
    const result = await manager.result(job.jobId, 10);
    const baseline = JSON.parse(
      readFileSync(join(manager.store.dir(job.jobId), 'main-baseline.json'), 'utf8')
    );
    assert.ok(Number.isFinite(baseline.takenAt));
    assert.ok(baseline.takenAt <= manager.store.get(job.jobId).startedAt!);
    assert.match(
      result.warning!,
      /^Main checkout changed during this worktree job \(may be unrelated\): oops\.txt\.$/
    );
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('status and result report finishedAt from the sentinel when metadata disagrees', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const { jobId } = await manager.start({ prompt: '{}', cwd: f.home });
    await manager.result(jobId, 10);
    const sentinel = manager.store.readExit(jobId)!;
    manager.store.write({ ...manager.store.get(jobId), finishedAt: sentinel.finishedAt + 99999 });
    assert.equal((await manager.result(jobId)).finishedAt, sentinel.finishedAt);
    assert.equal(
      ((await manager.status(jobId)) as { finishedAt: number }).finishedAt,
      sentinel.finishedAt
    );
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('worktree escape: clean runs carry no field; writes into the main checkout are flagged', async () => {
  const f = fixture();
  escapeWorker(f.script);
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const { root } = await repo(f.home);
    const clean = await manager.start({ prompt: '{}', cwd: root, worktree: true });
    const cleanResult = await manager.result(clean.jobId, 10);
    assert.equal(cleanResult.state, 'completed');
    assert.equal(
      'worktreeEscape' in manager.store.get(clean.jobId) &&
        manager.store.get(clean.jobId).worktreeEscape !== undefined,
      false
    );
    assert.equal(cleanResult.warning, undefined);

    const bad = await manager.start({
      prompt: JSON.stringify({ escape: join(root, 'oops.txt') }),
      cwd: root,
      worktree: true,
    });
    const result = await manager.result(bad.jobId, 10);
    assert.equal(result.state, 'completed');
    assert.deepEqual(result.worktreeEscape, { changed: ['oops.txt'], headMoved: false });
    assert.match(result.warning!, /oops\.txt/);
    assert.deepEqual(manager.store.get(bad.jobId).worktreeEscape, {
      changed: ['oops.txt'],
      headMoved: false,
    });
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('worktree escape ignores files already dirty at start', async () => {
  const f = fixture();
  escapeWorker(f.script);
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const { root } = await repo(f.home);
    writeFileSync(join(root, 'tracked.txt'), 'dirty before\n');
    writeFileSync(join(root, 'untracked.txt'), 'dirty before\n');
    const job = await manager.start({ prompt: '{}', cwd: root, worktree: true });
    const result = await manager.result(job.jobId, 10);
    assert.equal(result.worktreeEscape, undefined);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test("a collect window removes its own changes from a concurrent job's escape report", async () => {
  const f = fixture();
  escapeWorker(f.script);
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const { root } = await repo(f.home);
    const job = await manager.start({
      prompt: JSON.stringify({ escape: join(root, 'from-collect.txt') }),
      cwd: root,
      worktree: true,
    });
    await manager.result(job.jobId, 10);
    const escaped = manager.store.get(job.jobId).worktreeEscape;
    assert.deepEqual(escaped?.changed, ['from-collect.txt']);
    // Same change recorded as a collect window: a second identical run reports nothing.
    writeFileSync(
      join(f.home, 'collect-windows.json'),
      JSON.stringify([
        {
          start: Date.now() - 1000,
          end: Date.now() + 60000,
          root: manager.store.get(job.jobId).worktree!.root,
          changed: ['from-collect2.txt'],
          headMoved: false,
        },
      ])
    );
    const second = await manager.start({
      prompt: JSON.stringify({ escape: join(root, 'from-collect2.txt') }),
      cwd: root,
      worktree: true,
    });
    await manager.result(second.jobId, 10);
    assert.equal(manager.store.get(second.jobId).worktreeEscape, undefined);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('results carry a native resume line for both connectors, and none without a session', async () => {
  const f = fixture();
  try {
    for (const [id, connector, command] of [
      ['codex', new CodexConnector(), 'codex resume sess-1'],
      ['agy', new AgyConnector(), 'agy --conversation sess-1'],
    ] as const) {
      const manager = new JobManager(
        { ...fakeConnector(f.script, id), resumeCommand: s => connector.resumeCommand(s) },
        f.config
      );
      try {
        await manager.initialize();
        manager.store.create(
          meta(f.home, {
            id: `${id}-with`,
            connector: id,
            state: 'completed',
            sessionId: 'sess-1',
            cwd: join(f.home, 'wt'),
          }),
          'p'
        );
        manager.store.create(
          meta(f.home, { id: `${id}-without`, connector: id, state: 'completed' }),
          'p'
        );
        const result = await manager.result(`${id}-with`);
        assert.deepEqual(result.resume, { command, sessionId: 'sess-1', cwd: join(f.home, 'wt') });
        assert.equal((await manager.result(`${id}-without`)).resume, undefined);
      } finally {
        await manager.dispose();
      }
    }
  } finally {
    f.cleanup();
  }
});

test('a job cancelled during its baseline is not launched', async () => {
  const f = fixture();
  const log = join(f.home, 'worker.log');
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    manager.store.create(meta(f.home, { id: 'h1-cancelled' }), JSON.stringify({ log }));
    // The cancel lands while the baseline git work runs, after the slot was reserved and saved.
    (manager as any).worktrees.recordBaseline = async (job: { id: string }) => {
      await manager.cancel(job.id);
    };
    await (manager as any).scheduler.tick();
    const stored = manager.store.get('h1-cancelled');
    assert.equal(stored.state, 'killed');
    assert.equal(stored.reason, 'cancelled');
    assert.equal(stored.reserved, false);
    assert.equal((manager as any).supervisor.active.has('h1-cancelled'), false);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(existsSync(log), false, 'the worker must never have started');
    assert.equal(manager.store.get('h1-cancelled').state, 'killed');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

// Worker that reports the prompt it received as its final text.
function echoWorker(script: string) {
  writeFileSync(
    script,
    `
const fs = require('node:fs');
let input = '';
process.stdin.on('data', c => input += c);
process.stdin.on('end', () => {
  console.log(JSON.stringify({type:'thread.started', thread_id:'fake-session'}));
  fs.writeFileSync(process.argv[2], input);
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:input}}));
});
`
  );
}

test('commits: true omits the do-not-commit line, keeps it for follow-ups and collects the commit', async () => {
  const f = fixture();
  echoWorker(f.script);
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const { root } = await repo(f.home);
    const plain = await manager.start({ prompt: 'plain', cwd: root, worktree: true });
    await manager.result(plain.jobId, 10);
    assert.match(manager.store.read(plain.jobId, 'final'), /Do not commit changes/);
    const job = await manager.start({
      prompt: 'brief',
      cwd: root,
      worktree: true,
      commits: true,
      mode: 'write',
    });
    await manager.result(job.jobId, 10);
    assert.doesNotMatch(manager.store.read(job.jobId, 'final'), /Do not commit changes/);
    assert.equal(manager.store.get(job.jobId).commits, true);
    const follow = await manager.send(job.jobId, 'more');
    await manager.result(follow.jobId, 10);
    assert.equal(manager.store.get(follow.jobId).commits, true);
    assert.doesNotMatch(manager.store.read(follow.jobId, 'final'), /Do not commit changes/);
    // A commit made in the worktree is part of the collected patch.
    const wt = manager.store.get(job.jobId).worktree!;
    writeFileSync(join(wt.path, 'committed.txt'), 'x\n');
    await runCommand('git', ['add', '-A'], wt.path);
    await runCommand(
      'git',
      [
        '-c',
        'user.email=t@example.invalid',
        '-c',
        'user.name=t',
        '-c',
        'core.hooksPath=' + join(f.home, 'no-hooks'),
        'commit',
        '-m',
        'work',
      ],
      wt.path
    );
    const collected = await manager.collect(follow.jobId, 'none');
    assert.match(readFileSync(collected.patchPath, 'utf8'), /committed\.txt/);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});
