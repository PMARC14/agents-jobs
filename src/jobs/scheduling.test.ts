import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';
import { JobManager } from './manager.js';
import { advisory, observe, poolsFor, stampUsage } from './scheduling.js';

const POOLS = { pools: { codex: { models: ['gpt-6-*'], windows: ['5h', 'weekly'] } } };
const day = () => Math.floor(Date.now() / 1000) + 86400;

function setup(f: ReturnType<typeof fixture>, value = 10, resetsAt = day(), takenAt = Date.now()) {
  writeFileSync(join(f.home, 'models.json'), JSON.stringify(POOLS));
  mkdirSync(join(f.home, 'cache'), { recursive: true });
  const win = { usedPercent: value, resetsAt };
  writeFileSync(join(f.home, 'cache', 'codex-usage.json'), JSON.stringify({ takenAt, ok: true, parsed: { fiveHour: win, weekly: win } }));
}
const win = (r: any, window: string) => r.advisory.windows.find((x: any) => x.window === window);

test('scheduling counts active jobs per window and releases settled jobs without cost records', async () => {
  const f = fixture();
  f.config.maxJobs = 3;
  setup(f);
  const manager = new JobManager(fakeConnector(f.script), f.config);
  const gate = join(f.home, 'gate');
  const options = { cwd: f.home, model: 'gpt-6-astra', effort: 'high', category: 'frontier-review', prompt: JSON.stringify({ gate }) };
  try {
    const one = await manager.start(options) as any;
    assert.equal(win(one, '5h').activeJobs, 0);
    const two = await manager.start(options) as any;
    assert.equal(win(two, '5h').activeJobs, 1);
    assert.equal(win(two, 'weekly').activeJobs, 1);
    const three = await manager.start({ ...options, category: 'different' }) as any;
    assert.equal(win(three, '5h').activeJobs, 2);
    assert.deepEqual(Object.keys(win(three, '5h')).sort(), ['activeJobs', 'observed', 'pool', 'window']);
    const stored = manager.store.get(one.jobId).usage!;
    assert.equal(stored.category, 'frontier-review');
    assert.deepEqual(stored.pools, ['codex']);
    assert.deepEqual(Object.keys(stored).sort(), ['category', 'effort', 'model', 'pools']);
    writeFileSync(gate, '1');
    await until(() => [one, two, three].every(j => manager.store.get(j.jobId).usage?.released), 'all released');
    assert.equal(advisory(f.home, manager.store.list(), ['codex']).windows[0].activeJobs, 0);
    assert.deepEqual(readdirSync(f.home).filter(name => /estimate/.test(name)), []);
  } finally { await manager.dispose(); f.cleanup(); }
});

test('snapshot warnings remain advisory for reset, old and missing windows', async () => {
  const f = fixture();
  setup(f, 99, Math.floor(Date.now() / 1000) - 60);
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const past = observe(f.home, 'codex', '5h');
    assert.match(past.state, /reset passed/);
    assert.equal(past.usedPercent, undefined);
    assert.equal(past.lastObservedPercent, 99);
    assert.match(advisory(f.home, [], ['codex']).warnings.join(' '), /reset passed/);
    setup(f, 100, day(), Date.now() - 1900000);
    assert.match(advisory(f.home, [], ['codex']).warnings.join(' '), /min old/);
    const launched = await manager.start({ cwd: f.home, model: 'gpt-6-sol', prompt: '{}' }) as any;
    assert.ok(launched.jobId);
    assert.equal(win(launched, '5h').observed.usedPercent, 100);
    assert.doesNotMatch(launched.advisory.warnings.join(' '), /may reach|learned/);
    assert.match(advisory(f.home, [], ['codex'], undefined, Date.now() + 86400000).warnings.join(' '), /reset passed/);
    writeFileSync(join(f.home, 'cache', 'codex-usage.json'), '{}');
    assert.match(advisory(f.home, [], ['codex']).warnings.join(' '), /no usage snapshot/);
  } finally { await manager.dispose(); f.cleanup(); }
});

test('active pool counts include queued jobs, exclude paused jobs, and separate pools', () => {
  const f = fixture(); setup(f);
  try {
    const usage = { pools: ['codex'] };
    const jobs = [meta(f.home, { id: 'queued', usage }), meta(f.home, { id: 'paused', state: 'paused', usage }),
      meta(f.home, { id: 'running', state: 'running', usage }), meta(f.home, { id: 'foreign', state: 'running', usage: { pools: ['agy-gemini'] } })];
    assert.deepEqual(advisory(f.home, jobs, ['codex']).windows.map(w => w.activeJobs), [2, 2]);
  } finally { f.cleanup(); }
});

test('stampUsage never throws on malformed pools or snapshot caches', () => {
  const f = fixture();
  try {
    setup(f);
    writeFileSync(join(f.home, 'cache', 'codex-usage.json'), 'invalid');
    assert.deepEqual(stampUsage(f.home, { connector: 'codex', model: 'gpt-6-sol' }, 'x').pools, ['codex']);
    writeFileSync(join(f.home, 'models.json'), 'invalid');
    assert.deepEqual(stampUsage(f.home, { connector: 'codex' }, 'x'), { category: 'x', model: undefined, effort: undefined, pools: [] });
  } finally { f.cleanup(); }
});

test('poolsFor prefers the job connector\'s pools over pattern matches elsewhere', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.home, 'models.json'), JSON.stringify({ pools: {
      'agy-claude-gpt': { models: ['claude-*'], windows: ['5h'] },
      claude: { models: ['opus', 'sonnet', 'haiku', 'claude-*'], windows: ['5h', 'weekly'] },
    } }));
    assert.deepEqual(poolsFor(f.home, 'claude', 'claude-sonnet-5-5').map(p => p.name), ['claude']);
    assert.deepEqual(poolsFor(f.home, 'agy', 'claude-opus-5-5-high').map(p => p.name), ['agy-claude-gpt']);
  } finally { f.cleanup(); }
});

test('observe reads the claude cache', () => {
  const f = fixture();
  try {
    const now = Date.now();
    mkdirSync(join(f.home, 'cache'), { recursive: true });
    writeFileSync(join(f.home, 'cache', 'claude-usage.json'), JSON.stringify({ takenAt: now, parsed: {
      fiveHour: { usedPercent: 28, resetsAt: Math.floor(now / 1000) + 3600 },
      weekly: { usedPercent: 66, resetsAt: Math.floor(now / 1000) + 8 * 3600 },
    } }));
    assert.equal(observe(f.home, 'claude', '5h', now).usedPercent, 28);
    assert.equal(observe(f.home, 'claude', 'weekly', now).usedPercent, 66);
  } finally { f.cleanup(); }
});
