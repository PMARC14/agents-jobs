import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';
import { JobManager } from './manager.js';
import { registerJobTools, type JobTool } from './tools.js';
import { runCommand } from './proc.js';
import type { Connector } from './connector.js';

const withResume = (connector: Connector): Connector => ({
  ...connector,
  resumeCommand: id => `${connector.id} resume ${id}`,
});

async function repo(home: string) {
  const dir = join(home, 'repo');
  mkdirSync(dir);
  await runCommand('git', ['init', '-q'], dir);
  writeFileSync(join(dir, 'changed-file.txt'), 'work in progress');
  return dir;
}

function pair(f: ReturnType<typeof fixture>) {
  f.config.maxJobs = 4;
  const codex = new JobManager(withResume(fakeConnector(f.script, 'codex')), f.config);
  const agy = new JobManager(withResume(fakeConnector(f.script, 'agy')), f.config);
  return {
    codex,
    agy,
    managers: { codex, agy } as Record<string, JobManager>,
    dispose: () => Promise.all([codex.dispose(), agy.dispose()]),
  };
}

test('handoffSource reads old claude records as the orchestrator and job ids as jobs', async () => {
  const { handoffSource } = await import('./handoff.js');
  assert.deepEqual(handoffSource('orchestrator'), { kind: 'orchestrator' });
  // Records written before the claude connector existed: 'claude' meant a Claude Code hand-off, never a job id (job ids are UUIDs).
  assert.deepEqual(handoffSource('claude'), { kind: 'orchestrator' });
  const uuid = '3f2c1a9e-5b7d-4c11-9a0e-2d6f8b1c4e77';
  assert.deepEqual(handoffSource(uuid), { kind: 'job', jobId: uuid });
  assert.equal(handoffSource(undefined), undefined);
});

test('status reports an old claude hand-off record as the orchestrator and a failover record as the old job id', async () => {
  const f = fixture();
  const m = pair(f);
  try {
    await m.codex.initialize();
    m.codex.store.create(
      meta(f.home, {
        id: 'old-claude-record',
        connector: 'codex',
        state: 'completed',
        handoffFrom: 'claude',
      }),
      'p'
    );
    m.codex.store.create(
      meta(f.home, {
        id: 'failover-record',
        connector: 'codex',
        state: 'completed',
        handoffFrom: 'job-abc',
      }),
      'p'
    );
    assert.equal(((await m.codex.status('old-claude-record')) as any).handoffFrom, 'orchestrator');
    assert.equal(
      ((await m.codex.status('old-claude-record', true)) as any).handoffFrom,
      'orchestrator'
    );
    assert.equal(((await m.codex.status('failover-record')) as any).handoffFrom, 'job-abc');
    m.codex.store.create(
      meta(f.home, { id: 'plain', connector: 'codex', state: 'completed' }),
      'p'
    );
    assert.equal('handoffFrom' in ((await m.codex.status('plain')) as object), false);
  } finally {
    await m.dispose();
    f.cleanup();
  }
});

test('a cross-connector retry keeps the original task, not a hand-off the old prompt already opened with', async () => {
  const f = fixture();
  const m = pair(f);
  try {
    await Promise.all([m.codex.initialize(), m.agy.initialize()]);
    const cwd = await repo(f.home);
    for (const [id, opening] of [
      ['claude-opened', '## Hand-off from Claude Code\nClaude fixed the lexer.\n\n## Task\n'],
      [
        'failover-opened',
        '## Hand-off from job old-1 (codex)\nAnother agent started this work.\n\n## Task\n',
      ],
    ] as const) {
      m.codex.store.create(
        meta(f.home, { id, connector: 'codex', state: 'failed', cwd, mode: 'write' }),
        `${opening}finish the parser`
      );
      const retried = await m.codex.requeue(id, undefined, 'agy');
      await until(
        () => !['queued', 'running'].includes(m.agy.store.get(retried.jobId).state),
        'retry done'
      );
      const prompt = m.agy.store.read(retried.jobId, 'prompt');
      assert.match(prompt, /^## Hand-off from job /);
      assert.ok(prompt.endsWith('\n## Task\nfinish the parser'), prompt.slice(-80));
      assert.equal(
        prompt.split('## Hand-off from').length,
        2,
        'exactly one hand-off, never nested'
      );
    }
  } finally {
    await m.dispose();
    f.cleanup();
  }
});

for (const [from, to] of [
  ['codex', 'agy'],
  ['agy', 'codex'],
] as const) {
  test(`failover hand-off from ${from} to ${to} via retry and handoffFrom, same connector keeps the native session`, async () => {
    const f = fixture();
    const m = pair(f);
    try {
      await Promise.all([m.codex.initialize(), m.agy.initialize()]);
      const cwd = await repo(f.home);
      const task = `Refactor the parser ${'x'.repeat(3000)}`;
      const old = await m.managers[from].start({
        prompt: JSON.stringify({ limit: true, final: task }),
        cwd,
        mode: 'write',
      });
      await until(() => m.managers[from].store.get(old.jobId).state === 'paused', 'paused');
      const retried = await m.managers[from].requeue(old.jobId, undefined, to);
      await until(
        () => !['queued', 'running'].includes(m.managers[to].store.get(retried.jobId).state),
        'retry done'
      );
      assert.equal(
        m.managers[to].store.get(retried.jobId).state,
        'completed',
        JSON.stringify(m.managers[to].store.get(retried.jobId))
      );
      const job = m.managers[to].store.get(retried.jobId);
      assert.equal(job.handoffFrom, old.jobId);
      const prompt = m.managers[to].store.read(retried.jobId, 'prompt');
      assert.match(prompt, /^## Hand-off from job /);
      assert.ok(prompt.includes('changed-file.txt'), 'files changed from git status');
      assert.ok(
        prompt.includes(`in the old job's directory ${cwd}`),
        'names where the listed files live'
      );
      assert.ok(
        prompt.includes(`${from} session fake-session`) ||
          prompt.includes(`${from} resume fake-session`),
        'resume line'
      );
      assert.match(prompt, /### Original task/);
      assert.match(prompt, /### Remaining/);
      const handoff = prompt.slice(0, prompt.indexOf('\n## Task\n'));
      assert.ok(handoff.length <= 4096, `hand-off is ${handoff.length} bytes`);
      assert.equal(job.resumeSession, undefined, 'a native session belongs to one CLI');

      // The retry superseded the paused source, so a second hand-off from it names the retry instead.
      await assert.rejects(
        () => m.managers[to].start({ prompt: 'again', cwd, handoffFrom: old.jobId }),
        new RegExp(`superseded by ${retried.jobId}`)
      );
      // A new launch with handoffFrom behaves the same on the other connector (its quota pause cleared)...
      m.managers[from].store.writePauses([]);
      const fresh = await m.managers[from].start({
        prompt: 'continue the parser work',
        cwd,
        handoffFrom: retried.jobId,
      });
      assert.match(
        m.managers[from].store.read(fresh.jobId, 'prompt'),
        /^## Hand-off from job [\s\S]*## Task\ncontinue the parser work$/
      );
      await until(
        () => m.managers[from].store.get(fresh.jobId).state === 'completed',
        'fresh completed'
      );
      // ...and on the same connector it resumes the native session without a summary.
      const same = await m.managers[to].start({
        prompt: 'continue',
        cwd,
        handoffFrom: retried.jobId,
      });
      assert.equal(m.managers[to].store.read(same.jobId, 'prompt'), 'continue');
      assert.equal(m.managers[to].store.get(same.jobId).resumeSession, 'fake-session');
      assert.equal(m.managers[to].store.get(same.jobId).handoffFrom, retried.jobId);
    } finally {
      await m.dispose();
      f.cleanup();
    }
  });

  test(`Claude Code hand-off to a ${to} worker and back`, async () => {
    const f = fixture();
    const m = pair(f);
    try {
      const cwd = await repo(f.home);
      const transcript = join(f.home, 'transcript.jsonl');
      writeFileSync(transcript, 'SECRET-TRANSCRIPT-BODY');
      const manager = m.managers[to];
      await assert.rejects(
        () =>
          manager.start({
            prompt: 'go',
            cwd,
            handoff: { summary: 's', transcriptPath: join(f.home, 'missing.jsonl') },
          }),
        /does not exist/
      );
      await assert.rejects(
        () =>
          manager.start({ prompt: 'go', cwd, handoff: { summary: 's', transcriptPath: f.home } }),
        /not a file/
      );
      const job = await manager.start({
        prompt: 'finish the task',
        cwd,
        mode: 'write',
        handoff: { summary: 'Claude fixed the lexer; parser remains.', transcriptPath: transcript },
      });
      await until(() => manager.store.get(job.jobId).state === 'completed', 'worker done');
      const meta = manager.store.get(job.jobId);
      assert.equal(meta.handoffFrom, 'orchestrator');
      const status = (await manager.status(job.jobId)) as { handoffFrom?: string };
      assert.equal(status.handoffFrom, 'orchestrator');
      const prompt = manager.store.read(job.jobId, 'prompt');
      assert.match(
        prompt,
        /^## Hand-off from the orchestrator\nClaude fixed the lexer; parser remains\./
      );
      assert.ok(
        prompt.includes(`Read the transcript at ${transcript} for detail; it is read-only.`)
      );
      assert.ok(prompt.endsWith('## Task\nfinish the task'));
      assert.ok(
        !prompt.includes('SECRET-TRANSCRIPT-BODY'),
        'the transcript is referenced, never copied'
      );

      // Back to Claude through the tool, compact.
      const tools: JobTool[] = [];
      registerJobTools(tools, to, manager);
      const resultTool = tools.find(tool => tool.name === 'agent_result')!;
      const back = JSON.parse(
        await resultTool.execute({
          jobId: job.jobId,
          handoff: true,
          includeReasoning: false,
          waitSec: 0,
        })
      );
      assert.equal(back.state, 'completed');
      assert.ok(back.handoff.length <= 2048);
      assert.match(back.handoff, /State: completed/);
      assert.match(
        back.handoff,
        /Files changed \(git status in [^)]*\):\nrepo|Files changed \(git status in [^)]*\):\n\?\? /
      );
      assert.match(back.handoff, /Open questions:/);
      assert.ok(back.handoff.includes(`Resume: ${to} resume fake-session`));
      assert.equal(back.final, undefined, 'only the compact hand-off is returned');
    } finally {
      await m.dispose();
      f.cleanup();
    }
  });
}

test('handoffFrom rejects reserved sources and supersedes a paused source so it never auto-retries', async () => {
  const f = fixture();
  const m = pair(f);
  try {
    await Promise.all([m.codex.initialize(), m.agy.initialize()]);
    const cwd = await repo(f.home);
    for (const [id, state, reason] of [
      ['reserved-failed', 'failed', 'kill-failed'],
      ['reserved-lost', 'lost', 'owner_gone'],
    ] as const) {
      m.codex.store.create(
        meta(f.home, { id, connector: 'codex', state, reason, reserved: true, cwd }),
        'p'
      );
      await assert.rejects(
        () => m.codex.start({ prompt: 'continue', cwd, handoffFrom: id }),
        /cleaning up|reserved/i
      );
      await assert.rejects(
        () => m.agy.start({ prompt: 'continue', cwd, handoffFrom: id }),
        /cleaning up|reserved/i
      );
    }

    // Same-connector handoffFrom supersedes a quota-paused source immediately.
    const sameSrc = await m.codex.start({
      prompt: JSON.stringify({ limit: true, final: 'should not retry' }),
      cwd,
    });
    await until(() => m.codex.store.get(sameSrc.jobId).state === 'paused', 'sameSrc paused');
    const sameNext = await m.codex.start({
      prompt: JSON.stringify({ final: 'continued' }),
      cwd,
      handoffFrom: sameSrc.jobId,
    });
    const sameSaved = m.codex.store.get(sameSrc.jobId);
    assert.equal(sameSaved.state, 'killed');
    assert.equal(sameSaved.reason, 'superseded');
    assert.equal(sameSaved.supersededBy, sameNext.jobId);
    assert.equal(sameSaved.pauseCleared, true);

    // Clearing the quota pause and pumping must not auto-retry the superseded source.
    m.codex.store.writePauses([]);
    await until(
      () => m.codex.store.get(sameNext.jobId).state === 'completed',
      'sameNext completed'
    );
    await (m.codex as unknown as { pump(): Promise<void> }).pump();
    assert.equal(m.codex.store.get(sameSrc.jobId).state, 'killed');
    assert.equal(m.codex.store.get(sameSrc.jobId).reason, 'superseded');

    // Cross-connector handoffFrom also supersedes a paused source.
    const crossSrc = await m.codex.start({
      prompt: JSON.stringify({ limit: true, final: 'should not retry' }),
      cwd,
    });
    await until(() => m.codex.store.get(crossSrc.jobId).state === 'paused', 'crossSrc paused');
    const crossNext = await m.agy.start({ prompt: 'take over', cwd, handoffFrom: crossSrc.jobId });
    const crossSaved = m.codex.store.get(crossSrc.jobId);
    assert.equal(crossSaved.state, 'killed');
    assert.equal(crossSaved.reason, 'superseded');
    assert.equal(crossSaved.supersededBy, crossNext.jobId);
    assert.equal(crossSaved.pauseCleared, true);

    m.codex.store.writePauses([]);
    await until(
      () => m.agy.store.get(crossNext.jobId).state === 'completed',
      'crossNext completed'
    );
    await (m.codex as unknown as { pump(): Promise<void> }).pump();
    assert.equal(m.codex.store.get(crossSrc.jobId).state, 'killed');
    assert.equal(m.codex.store.get(crossSrc.jobId).reason, 'superseded');
  } finally {
    await m.dispose();
    f.cleanup();
  }
});

test('handoffFrom re-reads and validates the source under the creation lock after hand-off preparation', async () => {
  const f = fixture();
  const m = pair(f);
  try {
    await Promise.all([m.codex.initialize(), m.agy.initialize()]);
    const cwd = await repo(f.home);
    await runCommand(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-q',
        '-m',
        'init',
      ],
      cwd
    );
    const gate = join(f.home, 'gate');
    const once = join(f.home, 'once');
    const src = await m.codex.start({
      prompt: JSON.stringify({ limit: true, once, gate, final: 'resumed original' }),
      cwd,
    });
    await until(() => m.codex.store.get(src.jobId).state === 'paused', 'src paused');

    let enterPrep!: () => void;
    const prepEntered = new Promise<void>(resolve => {
      enterPrep = resolve;
    });
    let releasePrep!: () => void;
    const prepReleased = new Promise<void>(resolve => {
      releasePrep = resolve;
    });
    const origFailover = (
      m.agy as unknown as { failoverText(job: unknown): Promise<string> }
    ).failoverText.bind(m.agy);
    (m.agy as unknown as { failoverText(job: unknown): Promise<string> }).failoverText =
      async job => {
        enterPrep();
        await prepReleased;
        return origFailover(job);
      };

    const handoffPromise = m.agy.start({
      prompt: 'continue',
      cwd,
      worktree: true,
      handoffFrom: src.jobId,
    });
    await prepEntered;
    // While failoverText runs outside the lock, expire the pause and let codex resume src.
    m.codex.store.writePauses([]);
    m.codex.store.write({ ...m.codex.store.get(src.jobId), resetAt: Date.now() - 1000 });
    await (m.codex as unknown as { pump(): Promise<void> }).pump();
    await until(
      () => ['queued', 'running'].includes(m.codex.store.get(src.jobId).state),
      'src resumed during prep'
    );

    releasePrep();
    await assert.rejects(handoffPromise, /stopped, paused or failed|changed state|cleaning up/i);
    assert.deepEqual(
      m.agy.store.list().map(job => job.id),
      [src.jobId]
    );
    assert.equal(existsSync(`${cwd}.worktrees`), false);

    writeFileSync(gate, '1');
    await until(() => m.codex.store.get(src.jobId).state === 'completed', 'src completed');
  } finally {
    await m.dispose();
    f.cleanup();
  }
});

test('handoffFrom refuses a superseded source or one that a live job already continues', async () => {
  const f = fixture();
  const m = pair(f);
  try {
    await Promise.all([m.codex.initialize(), m.agy.initialize()]);
    const cwd = await repo(f.home);
    m.codex.store.create(
      meta(f.home, {
        id: 'replaced',
        connector: 'codex',
        state: 'killed',
        reason: 'superseded',
        supersededBy: 'newer-job',
        cwd,
      }),
      'p'
    );
    for (const manager of [m.codex, m.agy])
      await assert.rejects(
        () => manager.start({ prompt: 'continue', cwd, handoffFrom: 'replaced' }),
        /superseded by newer-job/
      );

    m.codex.store.create(
      meta(f.home, {
        id: 'source',
        connector: 'codex',
        state: 'completed',
        sessionId: 'fake-session',
        cwd,
      }),
      'p'
    );
    const live = meta(f.home, {
      id: 'continuation',
      connector: 'agy',
      state: 'paused',
      reason: 'usage_limit',
      resetAt: Date.now() + 3600_000,
      handoffFrom: 'source',
      cwd,
    });
    m.agy.store.create(live, 'p');
    for (const manager of [m.codex, m.agy])
      await assert.rejects(
        () => manager.start({ prompt: 'continue', cwd, handoffFrom: 'source' }),
        /already continues in continuation/
      );
    assert.deepEqual(
      m.codex.store
        .list()
        .map(job => job.id)
        .sort(),
      ['continuation', 'replaced', 'source']
    );
    // A live follow-up (agent_message) or retry of the source resumes its session too.
    for (const link of ['followUpOf', 'requeuedFrom'] as const) {
      m.codex.store.create(
        meta(f.home, {
          id: `by-${link}`,
          connector: 'codex',
          state: 'paused',
          reason: 'usage_limit',
          resetAt: Date.now() + 3600_000,
          [link]: 'done-source',
          cwd,
        }),
        'p'
      );
    }
    m.codex.store.create(
      meta(f.home, {
        id: 'done-source',
        connector: 'codex',
        state: 'completed',
        sessionId: 'fake-session',
        cwd,
      }),
      'p'
    );
    await assert.rejects(
      () => m.codex.start({ prompt: 'continue', cwd, handoffFrom: 'done-source' }),
      /already continues in by-/
    );
    m.codex.store.write({
      ...m.codex.store.get('by-followUpOf'),
      state: 'killed',
      reason: 'cancelled',
    });
    await assert.rejects(
      () => m.codex.start({ prompt: 'continue', cwd, handoffFrom: 'done-source' }),
      /already continues in by-requeuedFrom/
    );

    // Once that continuation is finished, the source can be handed off again.
    m.agy.store.write({ ...m.agy.store.get('continuation'), state: 'killed', reason: 'cancelled' });
    const again = await m.codex.start({
      prompt: JSON.stringify({ final: 'resumed' }),
      cwd,
      handoffFrom: 'source',
    });
    assert.equal(m.codex.store.get(again.jobId).handoffFrom, 'source');
    await until(() => m.codex.store.get(again.jobId).state === 'completed', 'again completed');
  } finally {
    await m.dispose();
    f.cleanup();
  }
});

test('a handoffFrom source that changes state while its worktree is created leaves no worktree behind', async () => {
  const f = fixture();
  const m = pair(f);
  try {
    await Promise.all([m.codex.initialize(), m.agy.initialize()]);
    const cwd = await repo(f.home);
    await runCommand(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-q',
        '-m',
        'init',
      ],
      cwd
    );
    m.codex.store.create(
      meta(f.home, { id: 'source', connector: 'codex', state: 'completed', cwd }),
      'p'
    );
    // Once the new worktree exists, report the source as resumed elsewhere (the re-check inside create()).
    const store = m.agy.store as unknown as { get(id: string): ReturnType<typeof m.agy.store.get> };
    const get = store.get.bind(store);
    const worktrees = `${cwd}.worktrees`;
    store.get = id => {
      const job = get(id);
      return id === 'source' && existsSync(worktrees) && readdirSync(worktrees).length
        ? { ...job, state: 'running' }
        : job;
    };
    await assert.rejects(
      () => m.agy.start({ prompt: 'continue', cwd, worktree: true, handoffFrom: 'source' }),
      /stopped, paused or failed|changed state/
    );
    assert.deepEqual(existsSync(worktrees) ? readdirSync(worktrees) : [], []);
    assert.equal(await runCommand('git', ['branch', '--list', 'agy/*'], cwd), '');
    assert.deepEqual(
      m.agy.store.list().map(job => job.id),
      ['source']
    );
  } finally {
    await m.dispose();
    f.cleanup();
  }
});
