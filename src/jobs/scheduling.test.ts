import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';
import { JobManager } from './manager.js';
import { advisory, finishUsage, observe, stampUsage } from './scheduling.js';
import { getUsage } from './usage-cache.js';
import type { Connector } from './connector.js';

const POOLS = { pools: { codex: { models: ['gpt-6-*'], windows: ['5h', 'weekly'] } } };
const day = () => Math.floor(Date.now() / 1000) + 86400;

interface Snap { value: number; resetsAt: number }

function setup(f: ReturnType<typeof fixture>, snap: Snap = { value: 10, resetsAt: day() }) {
  writeFileSync(join(f.home, 'models.json'), JSON.stringify(POOLS));
  mkdirSync(join(f.home, 'cache'), { recursive: true });
  const write = () => {
    const win = { usedPercent: snap.value, resetsAt: snap.resetsAt };
    const parsed = { available: true, fiveHour: win, weekly: win };
    writeFileSync(join(f.home, 'cache', 'codex-usage.json'), JSON.stringify({ takenAt: Date.now(), ok: true, raw: parsed, parsed }));
  };
  write();
  // A probe at a job edge rewrites the snapshot, like the real connector does.
  const connector: Connector = { ...fakeConnector(f.script), async refreshUsage() { write(); } };
  return { connector, write };
}
const estimates = (f: ReturnType<typeof fixture>) => {
  try { return JSON.parse(readFileSync(join(f.home, 'usage-estimates.json'), 'utf8')); } catch { return { learned: {}, aggregate: [] }; }
};
const win = (r: any, window: string) => r.advisory.windows.find((x: any) => x.window === window);

test('scheduling commitments add while jobs are active and release when they settle', async () => {
  const f = fixture();
  f.config.maxJobs = 3;
  const { connector } = setup(f);
  writeFileSync(join(f.home, 'usage-estimates.json'), JSON.stringify({ learned: { 'frontier-review|gpt-6-astra|high': { 'codex:5h': { n: 2, min: 8, max: 12, sum: 20 }, 'codex:weekly': { n: 1, min: 3, max: 3, sum: 3 } } }, aggregate: [] }));
  const manager = new JobManager(connector, f.config);
  const gate = join(f.home, 'gate');
  const options = { cwd: f.home, model: 'gpt-6-astra', effort: 'high', category: 'frontier-review' };
  try {
    const one = await manager.start({ ...options, prompt: JSON.stringify({ gate }) }) as any;
    assert.equal(win(one, '5h').proposedEstimate.percent, 10);
    assert.equal(win(one, '5h').proposedEstimate.confidence, 'provisional');
    assert.equal(win(one, '5h').proposedEstimate.samples, 2);
    assert.deepEqual(win(one, '5h').proposedEstimate.range, [8, 12]);
    assert.equal(win(one, '5h').activeCommitmentsPercent, 0);
    const two = await manager.start({ ...options, prompt: JSON.stringify({ gate }) }) as any;
    assert.equal(win(two, '5h').activeCommitmentsPercent, 10);
    assert.equal(win(two, '5h').activeJobs, 1);
    assert.equal(win(two, 'weekly').activeCommitmentsPercent, 3);
    const stored = manager.store.get(one.jobId).usage!;
    assert.equal(stored.category, 'frontier-review');
    assert.deepEqual(stored.pools, ['codex']);
    // A job with no learned cost is counted as unknown and adds nothing to the sum.
    const other = await manager.start({ cwd: f.home, model: 'gpt-6-luna', prompt: JSON.stringify({ gate }) }) as any;
    assert.equal(win(other, '5h').proposedEstimate.percent, 'unknown');
    assert.equal(win(other, '5h').activeJobs, 2);
    assert.equal(win(other, '5h').activeCommitmentsPercent, 20);
    const peek = await manager.start({ cwd: f.home, model: 'gpt-6-luna', prompt: JSON.stringify({ gate }) }) as any;
    assert.equal(win(peek, '5h').unknownCostJobs, 1);
    writeFileSync(gate, '1');
    await until(() => [one, two, other, peek].every(j => manager.store.get(j.jobId).usage?.released), 'all released');
    const after = await manager.start({ ...options, prompt: JSON.stringify({ gate }) }) as any;
    assert.equal(win(after, '5h').activeJobs, 0);
    assert.equal(win(after, '5h').activeCommitmentsPercent, 0);
    assert.ok(manager.store.get(one.jobId).usage!.end?.length);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('scheduling learns an isolated same-window delta but not an overlapping one', async () => {
  const f = fixture();
  f.config.maxJobs = 2;
  const snap: Snap = { value: 10, resetsAt: day() };
  const { connector } = setup(f, snap);
  const manager = new JobManager(connector, f.config);
  const key = 'build|gpt-6-sol|-';
  const options = { cwd: f.home, model: 'gpt-6-sol', category: 'build' };
  try {
    const gate = join(f.home, 'gate1');
    const solo = await manager.start({ ...options, prompt: JSON.stringify({ gate }) });
    await until(() => manager.store.get(solo.jobId).state === 'running', 'running');
    snap.value = 16;
    writeFileSync(gate, '1');
    await until(() => manager.store.get(solo.jobId).usage?.released === true, 'solo released');
    assert.equal(manager.store.get(solo.jobId).usage!.learned, 'isolated');
    assert.deepEqual(estimates(f).learned[key]['codex:5h'], { n: 1, min: 6, max: 6, sum: 6 });

    const gate2 = join(f.home, 'gate2');
    const a = await manager.start({ ...options, prompt: JSON.stringify({ gate: gate2 }) });
    const b = await manager.start({ ...options, prompt: JSON.stringify({ gate: gate2 }) });
    await until(() => [a, b].every(j => manager.store.get(j.jobId).state === 'running'), 'both running');
    snap.value = 40;
    writeFileSync(gate2, '1');
    await until(() => [a, b].every(j => manager.store.get(j.jobId).usage?.released), 'pair released');
    assert.equal(estimates(f).learned[key]['codex:5h'].n, 1, 'overlap adds no per-job sample');
    assert.ok(estimates(f).aggregate.some((x: any) => x.key === key && x.delta === 24 && x.jobs.length >= 2));
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('scheduling does not learn across a reset', async () => {
  const f = fixture();
  const snap: Snap = { value: 80, resetsAt: day() };
  const { connector } = setup(f, snap);
  const manager = new JobManager(connector, f.config);
  try {
    const gate = join(f.home, 'gate');
    const job = await manager.start({ cwd: f.home, model: 'gpt-6-sol', prompt: JSON.stringify({ gate }) });
    await until(() => manager.store.get(job.jobId).state === 'running', 'running');
    // The window resets while the job runs: lower usage and a later reset time.
    snap.value = 5;
    snap.resetsAt = day() + 3600;
    writeFileSync(gate, '1');
    await until(() => manager.store.get(job.jobId).usage?.released === true, 'released');
    assert.equal(manager.store.get(job.jobId).usage!.learned, 'none');
    assert.deepEqual(estimates(f).learned, {});
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('an expired window reads unknown, never zero, and a hot pool never blocks a launch', async () => {
  const f = fixture();
  const snap: Snap = { value: 99, resetsAt: Math.floor(Date.now() / 1000) - 60 };
  const { connector, write } = setup(f, snap);
  const past = observe(f.home, 'codex', '5h');
  assert.equal(past.state, 'unknown — reset passed');
  assert.equal(past.usedPercent, undefined);
  assert.equal(past.lastObservedPercent, 99);
  const manager = new JobManager(connector, f.config);
  try {
    const started = await manager.start({ cwd: f.home, model: 'gpt-6-sol', prompt: '{}' }) as any;
    assert.ok(['queued', 'running', 'completed'].includes(started.state));
    assert.equal(win(started, '5h').observed.state, 'unknown — reset passed');
    assert.ok(started.advisory.warnings.some((w: string) => /reset passed/.test(w)));
    await until(() => manager.store.get(started.jobId).state === 'completed', 'completed');

    // A live window at 99% only warns.
    snap.resetsAt = day();
    write();
    const hot = await manager.start({ cwd: f.home, model: 'gpt-6-sol', prompt: '{}' }) as any;
    assert.ok(hot.jobId);
    assert.ok(hot.advisory.warnings.some((w: string) => /may reach/.test(w)));
    await until(() => manager.store.get(hot.jobId).state === 'completed', 'hot completed');
    assert.equal(advisory(f.home, manager.store.list(), ['codex']).windows.length, 2);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('jobs shorter than the probe gap are not learned: the real getUsage throttle returns the old snapshot', async () => {
  const f = fixture();
  const snap: Snap = { value: 10, resetsAt: day() };
  const { connector } = setup(f, snap);
  // The real cache and its 60 s throttle; the probe would report the new value if it were allowed to run.
  connector.refreshUsage = async () => {
    await getUsage('codex', async () => {
      const win = { usedPercent: snap.value, resetsAt: snap.resetsAt };
      const parsed = { available: true, fiveHour: win, weekly: win };
      return { ok: true, raw: parsed, parsed };
    }, { home: f.home, force: true });
  };
  const manager = new JobManager(connector, f.config);
  try {
    const gate = join(f.home, 'gate');
    const job = await manager.start({ cwd: f.home, model: 'gpt-6-sol', prompt: JSON.stringify({ gate }) });
    await until(() => manager.store.get(job.jobId).state === 'running', 'running');
    snap.value = 16;
    writeFileSync(gate, '1');
    await until(() => manager.store.get(job.jobId).usage?.released === true, 'released');
    assert.equal(manager.store.get(job.jobId).usage!.learned, 'none');
    assert.deepEqual(estimates(f).learned, {});
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('learning treats a job that starts between the job end and the end snapshot as overlapping', () => {
  const f = fixture();
  const snap: Snap = { value: 16, resetsAt: day() };
  setup(f, snap);
  try {
    const t = Date.now();
    const usage = { pools: ['codex'], key: 'k|m|-', commitments: {}, start: [{ pool: 'codex', window: '5h', usedPercent: 10, resetsAt: snap.resetsAt, takenAt: t - 6000 }] };
    const job = meta(f.home, { id: 'done', state: 'completed', startedAt: t - 5000, finishedAt: t - 1000, usage });
    // Started after the job ended but before the end snapshot (taken at about t): it may have moved the usage.
    const late = meta(f.home, { id: 'late', state: 'running', startedAt: t - 500, usage: { ...usage, start: [] } });
    const out = finishUsage(f.home, job, [job, late], t + 10);
    assert.equal(out?.learned, 'aggregate');
    assert.deepEqual(estimates(f).learned, {});
  } finally { f.cleanup(); }
});

test('stampUsage never throws on a malformed snapshot cache', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.home, 'models.json'), JSON.stringify({ pools: { 'agy-gemini': { models: ['gemini-*'], windows: ['5h'] } } }));
    mkdirSync(join(f.home, 'cache'), { recursive: true });
    writeFileSync(join(f.home, 'cache', 'agy-usage.json'), JSON.stringify({ takenAt: Date.now(), ok: true, parsed: { groups: 'not-an-array' } }));
    const usage = stampUsage(f.home, { connector: 'agy', model: 'gemini-3', effort: undefined }, 'x');
    assert.deepEqual(usage.start, []);
    assert.deepEqual(usage.pools, ['agy-gemini']);
  } finally { f.cleanup(); }
});
