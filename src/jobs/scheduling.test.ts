import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';
import { JobManager } from './manager.js';
import { advisory, observe, poolsFor, stampUsage } from './scheduling.js';
import { usagePools as sources } from '../connectors/index.js';

const POOLS = { pools: { codex: { models: ['gpt-6-*'], windows: ['5h', 'weekly'] } } };
const day = () => Math.floor(Date.now() / 1000) + 86400;

function setup(f: ReturnType<typeof fixture>, value = 10, resetsAt = day(), takenAt = Date.now()) {
  writeFileSync(join(f.home, 'models.json'), JSON.stringify(POOLS));
  mkdirSync(join(f.home, 'cache'), { recursive: true });
  const win = { usedPercent: value, resetsAt };
  writeFileSync(
    join(f.home, 'cache', 'codex-usage.json'),
    JSON.stringify({ takenAt, ok: true, parsed: { fiveHour: win, weekly: win } })
  );
}
const win = (r: any, window: string) => r.advisory.windows.find((x: any) => x.window === window);

test('scheduling counts active jobs per window and releases settled jobs without cost records', async () => {
  const f = fixture();
  f.config.maxJobs = 3;
  setup(f);
  const manager = new JobManager(fakeConnector(f.script), f.config, undefined, {
    usagePools: sources,
  });
  const gate = join(f.home, 'gate');
  const options = {
    cwd: f.home,
    model: 'gpt-6-astra',
    effort: 'high',
    category: 'frontier-review',
    prompt: JSON.stringify({ gate }),
  };
  try {
    const one = (await manager.start(options)) as any;
    assert.equal(win(one, '5h').activeJobs, 0);
    const two = (await manager.start(options)) as any;
    assert.equal(win(two, '5h').activeJobs, 1);
    assert.equal(win(two, 'weekly').activeJobs, 1);
    const three = (await manager.start({ ...options, category: 'different' })) as any;
    assert.equal(win(three, '5h').activeJobs, 2);
    assert.deepEqual(Object.keys(win(three, '5h')).sort(), [
      'activeJobs',
      'observed',
      'pool',
      'window',
    ]);
    const stored = manager.store.get(one.jobId).usage!;
    assert.equal(stored.category, 'frontier-review');
    assert.deepEqual(stored.pools, ['codex']);
    assert.deepEqual(Object.keys(stored).sort(), ['category', 'effort', 'model', 'pools']);
    writeFileSync(gate, '1');
    await until(
      () => [one, two, three].every(j => manager.store.get(j.jobId).usage?.released),
      'all released'
    );
    assert.equal(
      advisory(f.home, sources, manager.store.list(), ['codex']).windows[0].activeJobs,
      0
    );
    assert.deepEqual(
      readdirSync(f.home).filter(name => /estimate/.test(name)),
      []
    );
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('snapshot warnings remain advisory for reset, old and missing windows', async () => {
  const f = fixture();
  setup(f, 99, Math.floor(Date.now() / 1000) - 60);
  const manager = new JobManager(fakeConnector(f.script), f.config, undefined, {
    usagePools: sources,
  });
  try {
    const past = observe(f.home, sources, 'codex', '5h');
    assert.match(past.state, /reset passed/);
    assert.equal(past.usedPercent, undefined);
    assert.equal(past.lastObservedPercent, 99);
    assert.match(advisory(f.home, sources, [], ['codex']).warnings.join(' '), /reset passed/);
    setup(f, 100, day(), Date.now() - 1900000);
    assert.match(advisory(f.home, sources, [], ['codex']).warnings.join(' '), /min old/);
    const launched = (await manager.start({
      cwd: f.home,
      model: 'gpt-6-sol',
      prompt: '{}',
    })) as any;
    assert.ok(launched.jobId);
    assert.equal(win(launched, '5h').observed.usedPercent, 100);
    assert.doesNotMatch(launched.advisory.warnings.join(' '), /may reach|learned/);
    assert.match(
      advisory(f.home, sources, [], ['codex'], undefined, Date.now() + 86400000).warnings.join(' '),
      /reset passed/
    );
    writeFileSync(join(f.home, 'cache', 'codex-usage.json'), '{}');
    assert.match(advisory(f.home, sources, [], ['codex']).warnings.join(' '), /no usage snapshot/);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('active pool counts include queued jobs, exclude paused jobs, and separate pools', () => {
  const f = fixture();
  setup(f);
  try {
    const usage = { pools: ['codex'] };
    const jobs = [
      meta(f.home, { id: 'queued', usage }),
      meta(f.home, { id: 'paused', state: 'paused', usage }),
      meta(f.home, { id: 'running', state: 'running', usage }),
      meta(f.home, { id: 'foreign', state: 'running', usage: { pools: ['agy-gemini'] } }),
    ];
    assert.deepEqual(
      advisory(f.home, sources, jobs, ['codex']).windows.map(w => w.activeJobs),
      [2, 2]
    );
  } finally {
    f.cleanup();
  }
});

test('stampUsage never throws on malformed pools or snapshot caches', () => {
  const f = fixture();
  try {
    setup(f);
    writeFileSync(join(f.home, 'cache', 'codex-usage.json'), 'invalid');
    assert.deepEqual(
      stampUsage(f.home, sources, { connector: 'codex', model: 'gpt-6-sol' }, 'x').pools,
      ['codex']
    );
    writeFileSync(join(f.home, 'models.json'), 'invalid');
    assert.deepEqual(stampUsage(f.home, sources, { connector: 'codex' }, 'x'), {
      category: 'x',
      model: undefined,
      effort: undefined,
      pools: ['codex'],
    });
  } finally {
    f.cleanup();
  }
});

test("poolsFor prefers the job connector's pools over pattern matches elsewhere", () => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.home, 'models.json'),
      JSON.stringify({
        pools: {
          'agy-claude-gpt': { models: ['claude-*'], windows: ['5h'] },
          claude: { models: ['opus', 'sonnet', 'haiku', 'claude-*'], windows: ['5h', 'weekly'] },
        },
      })
    );
    assert.deepEqual(
      poolsFor(f.home, sources, 'claude', 'claude-sonnet-5-5').map(p => p.name),
      ['claude']
    );
    assert.deepEqual(
      poolsFor(f.home, sources, 'agy', 'claude-opus-5-5-high').map(p => p.name),
      ['agy-claude-gpt']
    );
    assert.deepEqual(
      poolsFor(f.home, sources, 'codex', 'claude-opus-5-5-high').map(p => p.name),
      []
    );
  } finally {
    f.cleanup();
  }
});

test('poolsFor counts configured pools named for the connector as its own', () => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.home, 'models.json'),
      JSON.stringify({
        pools: {
          'agy-claude-gpt': { models: ['claude-*'], windows: ['5h'] },
          'claude-team': { models: ['claude-*'], windows: ['5h'] },
        },
      })
    );
    assert.deepEqual(
      poolsFor(f.home, sources, 'claude', 'claude-sonnet-5-5').map(p => p.name),
      ['claude-team']
    );
  } finally {
    f.cleanup();
  }
});

test('a claude pool overridden with * does not capture codex or agy models', () => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.home, 'models.json'),
      JSON.stringify({ pools: { claude: { models: ['*'], windows: ['5h', 'weekly'] } } })
    );
    assert.deepEqual(
      poolsFor(f.home, sources, 'claude', 'anything-at-all').map(p => p.name),
      ['claude']
    );
    assert.deepEqual(
      poolsFor(f.home, sources, 'codex', 'gpt-6-sol').map(p => p.name),
      ['codex']
    );
    assert.deepEqual(poolsFor(f.home, sources, 'codex', 'unlisted-model'), []);
    assert.deepEqual(
      poolsFor(f.home, sources, 'agy', 'gemini-4-neon-high').map(p => p.name),
      ['agy-gemini']
    );
    assert.deepEqual(poolsFor(f.home, sources, 'agy', 'unlisted-model'), []);
  } finally {
    f.cleanup();
  }
});

test('an undeclared custom pool still matches any connector, even beside a claude * override', () => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.home, 'models.json'),
      JSON.stringify({
        pools: {
          claude: { models: ['*'], windows: ['5h'] },
          local: { models: ['llama-*'], windows: ['5h'] },
        },
      })
    );
    assert.deepEqual(
      poolsFor(f.home, sources, 'codex', 'llama-5').map(p => p.name),
      ['local']
    );
    assert.deepEqual(
      poolsFor(f.home, sources, 'agy', 'llama-5').map(p => p.name),
      ['local']
    );
  } finally {
    f.cleanup();
  }
});

test('observe reads the claude cache', () => {
  const f = fixture();
  try {
    const now = Date.now();
    mkdirSync(join(f.home, 'cache'), { recursive: true });
    writeFileSync(
      join(f.home, 'cache', 'claude-usage.json'),
      JSON.stringify({
        takenAt: now,
        parsed: {
          fiveHour: { usedPercent: 28, resetsAt: Math.floor(now / 1000) + 3600 },
          weekly: { usedPercent: 66, resetsAt: Math.floor(now / 1000) + 8 * 3600 },
        },
      })
    );
    assert.equal(observe(f.home, sources, 'claude', '5h', now).usedPercent, 28);
    assert.equal(observe(f.home, sources, 'claude', 'weekly', now).usedPercent, 66);
  } finally {
    f.cleanup();
  }
});

test('observe selects the group and window declared by agy', () => {
  const f = fixture();
  try {
    const now = Date.now();
    const window = (usedPercent: number) => ({
      usedPercent,
      resetsAt: Math.floor(now / 1000) + 3600,
    });
    mkdirSync(join(f.home, 'cache'), { recursive: true });
    writeFileSync(
      join(f.home, 'cache', 'agy-usage.json'),
      JSON.stringify({
        takenAt: now,
        parsed: {
          groups: [
            { short: '3p', weekly: window(45) },
            { short: 'gem', fiveHour: window(12) },
          ],
        },
      })
    );
    assert.equal(observe(f.home, sources, 'agy-gemini', '5h', now).usedPercent, 12);
    assert.equal(observe(f.home, sources, 'agy-claude-gpt', 'weekly', now).usedPercent, 45);
    assert.equal(observe(f.home, sources, 'agy-gemini', 'weekly', now).state, 'unavailable');
    assert.equal(observe(f.home, sources, 'agy-other', '5h', now).state, 'unavailable');
  } finally {
    f.cleanup();
  }
});

test('without models.json, launches get advisories from the connector default pools', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config, undefined, {
    usagePools: sources,
  });
  try {
    const launched = (await manager.start({
      cwd: f.home,
      model: 'gpt-6-sol',
      prompt: '{}',
    })) as any;
    assert.deepEqual(
      launched.advisory.windows.map((w: any) => [w.pool, w.window]),
      [
        ['codex', '5h'],
        ['codex', 'weekly'],
      ]
    );
    const pools = (connector: string, model?: string) =>
      poolsFor(f.home, sources, connector, model).map(p => p.name);
    assert.deepEqual(pools('codex'), ['codex']);
    assert.deepEqual(pools('agy', 'gemini-4-neon-high'), ['agy-gemini']);
    assert.deepEqual(pools('agy', 'claude-opus-5-5-high'), ['agy-claude-gpt']);
    assert.deepEqual(pools('agy', 'gpt-oss-120b'), ['agy-claude-gpt']);
    assert.deepEqual(pools('claude', 'sonnet'), ['claude']);
    assert.deepEqual(pools('claude', 'claude-sonnet-5-5'), ['claude']);
    assert.deepEqual(pools('codex', 'unlisted-model'), []);
    writeFileSync(join(f.home, 'models.json'), JSON.stringify({ categories: {} }));
    assert.deepEqual(pools('codex', 'gpt-6-sol'), ['codex']);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a models.json pool replaces the default of the same name and leaves the others', () => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.home, 'models.json'),
      JSON.stringify({ pools: { codex: { models: ['gpt-6-*'], windows: ['weekly'] } } })
    );
    assert.deepEqual(
      advisory(f.home, sources, [], ['codex']).windows.map(w => w.window),
      ['weekly']
    );
    assert.deepEqual(poolsFor(f.home, sources, 'codex', 'gpt-7'), []);
    assert.deepEqual(
      advisory(f.home, sources, [], ['claude']).windows.map(w => w.window),
      ['5h', 'weekly']
    );
  } finally {
    f.cleanup();
  }
});

test('a models.json pool with a new name adds to the connector defaults', () => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.home, 'models.json'),
      JSON.stringify({ pools: { local: { models: ['llama-*'], windows: ['5h'] } } })
    );
    assert.deepEqual(
      poolsFor(f.home, sources, 'codex', 'llama-5').map(p => p.name),
      ['local']
    );
    assert.deepEqual(
      poolsFor(f.home, sources, 'codex', 'gpt-6-sol').map(p => p.name),
      ['codex']
    );
    assert.deepEqual(
      advisory(f.home, sources, [], ['local', 'codex']).windows.map(w => `${w.pool} ${w.window}`),
      ['local 5h', 'codex 5h', 'codex weekly']
    );
  } finally {
    f.cleanup();
  }
});
