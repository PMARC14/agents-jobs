import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';
import { JobManager } from './manager.js';
import { registerJobTools, type JobTool } from './tools.js';
import { runCommand } from './proc.js';
import type { Connector } from './connector.js';

const withResume = (connector: Connector): Connector => ({ ...connector, resumeCommand: id => `${connector.id} resume ${id}` });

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
  return { codex, agy, managers: { codex, agy } as Record<string, JobManager>, dispose: () => Promise.all([codex.dispose(), agy.dispose()]) };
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
    m.codex.store.create(meta(f.home, { id: 'old-claude-record', connector: 'codex', state: 'completed', handoffFrom: 'claude' }), 'p');
    m.codex.store.create(meta(f.home, { id: 'failover-record', connector: 'codex', state: 'completed', handoffFrom: 'job-abc' }), 'p');
    assert.equal(((await m.codex.status('old-claude-record')) as any).handoffFrom, 'orchestrator');
    assert.equal(((await m.codex.status('old-claude-record', true)) as any).handoffFrom, 'orchestrator');
    assert.equal(((await m.codex.status('failover-record')) as any).handoffFrom, 'job-abc');
    m.codex.store.create(meta(f.home, { id: 'plain', connector: 'codex', state: 'completed' }), 'p');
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
      ['failover-opened', '## Hand-off from job old-1 (codex)\nAnother agent started this work.\n\n## Task\n'],
    ] as const) {
      m.codex.store.create(meta(f.home, { id, connector: 'codex', state: 'failed', cwd, mode: 'write' }), `${opening}finish the parser`);
      const retried = await m.codex.requeue(id, undefined, 'agy');
      await until(() => !['queued', 'running'].includes(m.agy.store.get(retried.jobId).state), 'retry done');
      const prompt = m.agy.store.read(retried.jobId, 'prompt');
      assert.match(prompt, /^## Hand-off from job /);
      assert.ok(prompt.endsWith('\n## Task\nfinish the parser'), prompt.slice(-80));
      assert.equal(prompt.split('## Hand-off from').length, 2, 'exactly one hand-off, never nested');
    }
  } finally {
    await m.dispose();
    f.cleanup();
  }
});

for (const [from, to] of [['codex', 'agy'], ['agy', 'codex']] as const) {
  test(`failover hand-off from ${from} to ${to} via retry and handoffFrom, same connector keeps the native session`, async () => {
    const f = fixture();
    const m = pair(f);
    try {
      await Promise.all([m.codex.initialize(), m.agy.initialize()]);
      const cwd = await repo(f.home);
      const task = `Refactor the parser ${'x'.repeat(3000)}`;
      const old = await m.managers[from].start({ prompt: JSON.stringify({ limit: true, final: task }), cwd, mode: 'write' });
      await until(() => m.managers[from].store.get(old.jobId).state === 'paused', 'paused');
      const retried = await m.managers[from].requeue(old.jobId, undefined, to);
      await until(() => !['queued', 'running'].includes(m.managers[to].store.get(retried.jobId).state), 'retry done');
      assert.equal(m.managers[to].store.get(retried.jobId).state, 'completed', JSON.stringify(m.managers[to].store.get(retried.jobId)));
      const job = m.managers[to].store.get(retried.jobId);
      assert.equal(job.handoffFrom, old.jobId);
      const prompt = m.managers[to].store.read(retried.jobId, 'prompt');
      assert.match(prompt, /^## Hand-off from job /);
      assert.ok(prompt.includes('changed-file.txt'), 'files changed from git status');
      assert.ok(prompt.includes(`in the old job's directory ${cwd}`), 'names where the listed files live');
      assert.ok(prompt.includes(`${from} session fake-session`) || prompt.includes(`${from} resume fake-session`), 'resume line');
      assert.match(prompt, /### Original task/);
      assert.match(prompt, /### Remaining/);
      const handoff = prompt.slice(0, prompt.indexOf('\n## Task\n'));
      assert.ok(handoff.length <= 4096, `hand-off is ${handoff.length} bytes`);
      assert.equal(job.resumeSession, undefined, 'a native session belongs to one CLI');

      // A new launch with handoffFrom behaves the same on the other connector...
      const fresh = await m.managers[to].start({ prompt: 'continue the parser work', cwd, handoffFrom: old.jobId });
      assert.match(m.managers[to].store.read(fresh.jobId, 'prompt'), /^## Hand-off from job [\s\S]*## Task\ncontinue the parser work$/);
      // ...and on the same connector it resumes the native session without a summary.
      const same = await m.managers[from].start({ prompt: 'continue', cwd, handoffFrom: old.jobId });
      assert.equal(m.managers[from].store.read(same.jobId, 'prompt'), 'continue');
      assert.equal(m.managers[from].store.get(same.jobId).resumeSession, 'fake-session');
      assert.equal(m.managers[from].store.get(same.jobId).handoffFrom, old.jobId);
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
      await assert.rejects(() => manager.start({ prompt: 'go', cwd, handoff: { summary: 's', transcriptPath: join(f.home, 'missing.jsonl') } }), /does not exist/);
      await assert.rejects(() => manager.start({ prompt: 'go', cwd, handoff: { summary: 's', transcriptPath: f.home } }), /not a file/);
      const job = await manager.start({ prompt: 'finish the task', cwd, mode: 'write', handoff: { summary: 'Claude fixed the lexer; parser remains.', transcriptPath: transcript } });
      await until(() => manager.store.get(job.jobId).state === 'completed', 'worker done');
      const meta = manager.store.get(job.jobId);
      assert.equal(meta.handoffFrom, 'orchestrator');
      const status = await manager.status(job.jobId) as { handoffFrom?: string };
      assert.equal(status.handoffFrom, 'orchestrator');
      const prompt = manager.store.read(job.jobId, 'prompt');
      assert.match(prompt, /^## Hand-off from the orchestrator\nClaude fixed the lexer; parser remains\./);
      assert.ok(prompt.includes(`Read the transcript at ${transcript} for detail; it is read-only.`));
      assert.ok(prompt.endsWith('## Task\nfinish the task'));
      assert.ok(!prompt.includes('SECRET-TRANSCRIPT-BODY'), 'the transcript is referenced, never copied');

      // Back to Claude through the tool, compact.
      const tools: JobTool[] = [];
      registerJobTools(tools, to, manager);
      const resultTool = tools.find(tool => tool.name === 'agent_result')!;
      const back = JSON.parse(await resultTool.execute({ jobId: job.jobId, handoff: true, includeReasoning: false, waitSec: 0 }));
      assert.equal(back.state, 'completed');
      assert.ok(back.handoff.length <= 2048);
      assert.match(back.handoff, /State: completed/);
      assert.match(back.handoff, /Files changed \(git status in [^)]*\):\nrepo|Files changed \(git status in [^)]*\):\n\?\? /);
      assert.match(back.handoff, /Open questions:/);
      assert.ok(back.handoff.includes(`Resume: ${to} resume fake-session`));
      assert.equal(back.final, undefined, 'only the compact hand-off is returned');
    } finally {
      await m.dispose();
      f.cleanup();
    }
  });
}
