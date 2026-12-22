import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { fixture, fakeConnector, until } from './test-helpers.js';
import { JobManager } from './manager.js';
import { registerJobTools, type JobTool } from './tools.js';
import { JobError } from './errors.js';
import { loadPresets } from './presets.js';
import type { JobEvent } from './connector.js';

function toolConnector(script: string) {
  const connector = fakeConnector(script);
  connector.parse = (line, stream): JobEvent | null => {
    if (stream !== 'stdout') return null;
    try {
      const e = JSON.parse(line);
      if (e.type === 'session') return { sessionId: e.id };
      if (e.type === 'tool') return { toolCalls: e.ids };
      if (e.type === 'step')
        return { toolStep: { conversationId: e.conv, stepIdx: e.idx, state: e.state } };
      if (e.type === 'final') return { final: e.text };
      return null;
    } catch {
      return null;
    }
  };
  return connector;
}

test('exactly at maxToolCalls completes; duplicate IDs count once; no limit changes nothing', async () => {
  const f = fixture();
  writeFileSync(
    f.script,
    [
      `console.log(JSON.stringify({type:'session',id:'s-1'}));`,
      `console.log(JSON.stringify({type:'tool',ids:['a']}));`,
      `console.log(JSON.stringify({type:'tool',ids:['a']}));`,
      `console.log(JSON.stringify({type:'step',conv:'c',idx:1,state:'ACTIVE'}));`,
      `console.log(JSON.stringify({type:'step',conv:'c',idx:1,state:'DONE'}));`,
      `console.log(JSON.stringify({type:'final',text:'all good'}));`,
    ].join('\n')
  );
  const manager = new JobManager(toolConnector(f.script), f.config);
  try {
    const limited = await manager.start({
      prompt: 'p',
      cwd: f.home,
      maxToolCalls: 2,
    });
    await until(() => manager.store.get(limited.jobId).state === 'completed', 'limited completed');
    const limitedMeta = manager.store.get(limited.jobId);
    assert.equal(limitedMeta.toolCalls, 2);
    assert.equal(limitedMeta.maxToolCalls, 2);
    const limitedStatus = (await manager.status(limited.jobId)) as Record<string, unknown>;
    assert.equal(limitedStatus.toolCalls, 2);
    assert.equal(limitedStatus.maxToolCalls, 2);

    const unlimited = await manager.start({ prompt: 'p', cwd: f.home });
    await until(
      () => manager.store.get(unlimited.jobId).state === 'completed',
      'unlimited completed'
    );
    const unlimitedMeta = manager.store.get(unlimited.jobId);
    assert.equal(unlimitedMeta.toolCalls, undefined);
    assert.equal(unlimitedMeta.maxToolCalls, undefined);
    const unlimitedStatus = (await manager.status(unlimited.jobId)) as Record<string, unknown>;
    assert.equal('toolCalls' in unlimitedStatus, false);
    assert.equal('maxToolCalls' in unlimitedStatus, false);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('one over maxToolCalls stops with limit_reached, ignores late events, and does not run verify', async () => {
  const f = fixture();
  writeFileSync(
    f.script,
    [
      `console.log(JSON.stringify({type:'session',id:'s-over'}));`,
      `console.log(JSON.stringify({type:'final',text:'partial output'}));`,
      `console.log(JSON.stringify({type:'tool',ids:['t1']}));`,
      `console.log(JSON.stringify({type:'tool',ids:['t2']}));`,
      `console.log(JSON.stringify({type:'tool',ids:['t3']}));`,
      `console.log(JSON.stringify({type:'tool',ids:['t4','t5']}));`,
      `setTimeout(() => console.log(JSON.stringify({type:'tool',ids:['t6']})), 200);`,
      `setTimeout(() => process.exit(0), 5000);`,
    ].join('\n')
  );
  const manager = new JobManager(toolConnector(f.script), f.config);
  try {
    const { jobId } = await manager.start({
      prompt: 'p',
      cwd: f.home,
      mode: 'trusted',
      maxToolCalls: 2,
      verify: 'node -e "process.exit(1)"',
    });
    await until(() => manager.store.get(jobId).state === 'killed', 'killed');
    await until(() => !manager.store.get(jobId).reserved, 'released');
    const job = manager.store.get(jobId);
    assert.equal(job.reason, 'limit_reached');
    assert.equal(job.failureReason, 'limit_reached');
    assert.equal(job.toolCalls, 3);
    assert.equal(job.maxToolCalls, 2);
    assert.match(job.error ?? '', /3/);
    assert.match(job.error ?? '', /2/);
    assert.equal(job.verify, undefined, 'verify must not run after limit_reached');
    assert.equal(job.sessionId, 's-over');
    assert.equal((await manager.result(jobId)).final, 'partial output');
    assert.equal(job.partial, true);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('exiting 0 at the exact moment maxToolCalls is exceeded settles once as limit_reached', async () => {
  const f = fixture();
  writeFileSync(
    f.script,
    [
      `console.log(JSON.stringify({type:'session',id:'s-race'}));`,
      `console.log(JSON.stringify({type:'tool',ids:['t1','t2']}));`,
      `console.log(JSON.stringify({type:'final',text:'almost done'}));`,
      `process.exit(0);`,
    ].join('\n')
  );
  const manager = new JobManager(toolConnector(f.script), f.config);
  try {
    const { jobId } = await manager.start({
      prompt: 'p',
      cwd: f.home,
      maxToolCalls: 1,
    });
    await until(
      () => ['completed', 'killed', 'failed'].includes(manager.store.get(jobId).state),
      'settled'
    );
    const job = manager.store.get(jobId);
    assert.equal(job.state, 'killed');
    assert.equal(job.reason, 'limit_reached');
    assert.equal(job.failureReason, 'limit_reached');
    assert.equal(job.toolCalls, 2);
    assert.equal(job.maxToolCalls, 1);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('follow-up and requeue inherit maxToolCalls and start a fresh count', async () => {
  const f = fixture();
  writeFileSync(
    f.script,
    [
      `const fs = require('node:fs');`,
      `const path = require('node:path');`,
      `const marker = path.join(process.cwd(), 'run.count');`,
      `const n = fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8')) + 1 : 1;`,
      `fs.writeFileSync(marker, String(n));`,
      `console.log(JSON.stringify({type:'session',id:'s-follow'}));`,
      `if (n === 1) {`,
      `  console.log(JSON.stringify({type:'tool',ids:['t1','t2','t3']}));`,
      `  setTimeout(() => process.exit(0), 5000);`,
      `} else {`,
      `  console.log(JSON.stringify({type:'tool',ids:['r1','r2']}));`,
      `  console.log(JSON.stringify({type:'final',text:'run ' + n}));`,
      `}`,
    ].join('\n')
  );
  const manager = new JobManager(toolConnector(f.script), f.config);
  try {
    const first = await manager.start({ prompt: 'p', cwd: f.home, maxToolCalls: 2 });
    await until(() => manager.store.get(first.jobId).state === 'killed', 'first killed');
    await until(() => !manager.store.get(first.jobId).reserved, 'first released');
    assert.equal(manager.store.get(first.jobId).reason, 'limit_reached');

    const follow = (await manager.message(first.jobId, 'continue')) as { jobId: string };
    await until(() => manager.store.get(follow.jobId).state === 'completed', 'follow completed');
    const followMeta = manager.store.get(follow.jobId);
    assert.equal(followMeta.maxToolCalls, 2);
    assert.equal(followMeta.toolCalls, 2);

    const retried = (await manager.requeue(first.jobId)) as { jobId: string };
    await until(() => manager.store.get(retried.jobId).state === 'completed', 'retry completed');
    const retryMeta = manager.store.get(retried.jobId);
    assert.equal(retryMeta.maxToolCalls, 2);
    assert.equal(retryMeta.toolCalls, 2);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('unsupported connector or transport rejects maxToolCalls, including via preset', async () => {
  const f = fixture();
  const execUnsupported = {
    ...fakeConnector(f.script),
    defaultTransport: 'app-server' as const,
    unsupportedOptionsFor: (job: Pick<import('./connector.js').JobSpec, 'transport'>) =>
      (job.transport === 'exec' ? { maxToolCalls: ['*'] } : {}) as Record<
        string,
        readonly unknown[]
      >,
  };
  const loaded = loadPresets({ capped: { mode: 'read', maxToolCalls: 3 } });
  assert.deepEqual(loaded.issues, []);
  f.config.presets = loaded.presets;
  const manager = new JobManager(execUnsupported, f.config);
  const registry: JobTool[] = [];
  registerJobTools(registry, 'codex', manager);
  const launch = registry.find(t => t.name === 'codex_agent')!;
  try {
    await assert.rejects(
      () =>
        manager.start({
          prompt: 'p',
          cwd: f.home,
          transport: 'exec',
          maxToolCalls: 2,
        }),
      (err: unknown) =>
        err instanceof JobError &&
        err.reason === 'invalid_arguments' &&
        /maxToolCalls.*exec/.test(err.message)
    );
    assert.throws(
      () =>
        launch.prepareArgs!({
          prompt: 'p',
          cwd: f.home,
          transport: 'exec',
          preset: 'capped',
        }),
      (err: unknown) =>
        err instanceof JobError &&
        err.reason === 'invalid_arguments' &&
        /^preset capped:/.test(err.message) &&
        /maxToolCalls/.test(err.message)
    );
    await assert.rejects(
      () => manager.start({ prompt: 'p', cwd: f.home, maxToolCalls: 0 }),
      (err: unknown) => err instanceof JobError && err.reason === 'invalid_arguments'
    );
    await assert.rejects(
      () => manager.start({ prompt: 'p', cwd: f.home, maxToolCalls: 1.5 }),
      (err: unknown) => err instanceof JobError && err.reason === 'invalid_arguments'
    );

    const allUnsupported = {
      ...fakeConnector(f.script),
      unsupportedOptions: { maxToolCalls: ['*'] },
    };
    const manager2 = new JobManager(allUnsupported, f.config);
    const registry2: JobTool[] = [];
    registerJobTools(registry2, 'other', manager2);
    const launch2 = registry2.find(t => t.name === 'other_agent')!;
    assert.throws(
      () => launch2.prepareArgs!({ prompt: 'p', cwd: f.home, maxToolCalls: 2 }),
      (err: unknown) =>
        err instanceof JobError &&
        err.reason === 'invalid_arguments' &&
        /does not support maxToolCalls/.test(err.message)
    );
    await assert.rejects(
      () => manager2.start({ prompt: 'p', cwd: f.home, maxToolCalls: 2 }),
      (err: unknown) => err instanceof JobError && err.reason === 'invalid_arguments'
    );
    await manager2.dispose();
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('does not save meta on every tool call event when maxToolCalls is set', async () => {
  const f = fixture();
  writeFileSync(
    f.script,
    [
      `console.log(JSON.stringify({type:'session',id:'s-cadence'}));`,
      `for (let i = 1; i <= 5; i++) console.log(JSON.stringify({type:'tool',ids:['id-' + i]}));`,
      `console.log(JSON.stringify({type:'final',text:'done'}));`,
    ].join('\n')
  );
  const manager = new JobManager(toolConnector(f.script), f.config);
  const origSave = manager.store.save.bind(manager.store);
  let saves = 0;
  manager.store.save = (job, owner) => {
    saves++;
    return origSave(job, owner);
  };
  try {
    const { jobId } = await manager.start({ prompt: 'p', cwd: f.home, maxToolCalls: 10 });
    await until(() => manager.store.get(jobId).state === 'completed', 'completed');
    // Fewer saves than tool calls + spawn + session + settle proves tool calls don't trigger per-event saves.
    assert.ok(saves <= 6, `expected <= 6 saves, got ${saves}`);
    assert.equal(manager.store.get(jobId).toolCalls, 5);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});
