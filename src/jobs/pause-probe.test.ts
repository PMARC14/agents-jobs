import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';
import { JobManager } from './manager.js';
import { JobStore } from './store.js';
import type { Connector } from './connector.js';

const sources = new Map([
  ['codex', { cache: 'fake', connectorId: 'codex', models: ['*'], windows: ['5h'] }],
]);

function snapshot(home: string, usedPercent: number, takenAt = Date.now() + 600_000) {
  mkdirSync(join(home, 'cache'), { recursive: true });
  writeFileSync(
    join(home, 'cache', 'fake-usage.json'),
    JSON.stringify({
      ok: true,
      raw: null,
      takenAt,
      parsed: { fiveHour: { usedPercent, resetsAt: Math.floor(Date.now() / 1000) + 3600 } },
    })
  );
}

function setup(
  script: string,
  home: string,
  config: any,
  pause: Record<string, unknown> = {},
  connectorExtra: Partial<Connector> = {},
  pools: any = sources
) {
  const store = new JobStore(home);
  store.create(
    meta(home, {
      id: 'paused',
      owner: { pid: process.pid, startTime: 'old-owner' },
      state: 'paused',
      reason: 'usage_limit',
    }),
    '{}'
  );
  store.writePauses([
    {
      connector: 'codex',
      since: Date.now() - 6 * 60_000,
      resetAt: Date.now() + 3_600_000,
      ...pause,
    } as any,
  ]);
  const probes = { count: 0 };
  const connector: Connector = {
    ...fakeConnector(script),
    async refreshUsage() {
      probes.count++;
    },
    ...connectorExtra,
  };
  return {
    store,
    probes,
    manager: new JobManager(connector, config, undefined, { usagePools: pools }),
  };
}

test('a quota pause lifts early when fresh usage shows headroom', async () => {
  const f = fixture();
  const { store, manager, probes } = setup(f.script, f.home, f.config);
  snapshot(f.home, 12);
  try {
    await manager.initialize();
    await until(() => store.get('paused').state === 'completed', 'early resume');
    assert.deepEqual(store.pauses(), []);
    assert.ok(probes.count >= 1);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('an exhausted, stale or missing usage reading keeps the pause, probing at most once per interval', async () => {
  for (const reading of [100, 'stale', 'missing'] as const) {
    const f = fixture();
    const { store, manager, probes } = setup(f.script, f.home, f.config);
    if (reading === 100) snapshot(f.home, 100);
    else if (reading === 'stale') snapshot(f.home, 5, Date.now() - 3_600_000);
    try {
      await manager.initialize();
      for (let i = 0; i < 4; i++) {
        await (manager as any).scheduler.tick();
        await new Promise(r => setTimeout(r, 50));
      }
      assert.equal(store.get('paused').state, 'paused', String(reading));
      assert.equal(store.pauses().length, 1, String(reading));
      assert.equal(probes.count, 1, String(reading));
    } finally {
      await manager.dispose();
      f.cleanup();
    }
  }
});

test('a fresh pause is not probed before a full interval, so a lagging meter cannot lift it at once', async () => {
  const f = fixture();
  const { store, manager, probes } = setup(f.script, f.home, f.config, { since: Date.now() });
  snapshot(f.home, 5);
  try {
    await manager.initialize();
    for (let i = 0; i < 3; i++) {
      await (manager as any).scheduler.tick();
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(store.get('paused').state, 'paused');
    assert.equal(store.pauses().length, 1);
    assert.equal(probes.count, 0);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a pause naming a model is left to its reset time', async () => {
  const f = fixture();
  const { store, manager, probes } = setup(f.script, f.home, f.config, { model: 'gpt-x' });
  snapshot(f.home, 5);
  try {
    await manager.initialize();
    for (let i = 0; i < 3; i++) {
      await (manager as any).scheduler.tick();
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(store.get('paused').state, 'paused');
    assert.equal(store.pauses().length, 1);
    assert.equal(probes.count, 0);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a scoped pause lifts on its own scope pool only', async () => {
  const pools = new Map([
    ['agy-gemini', { cache: 'gem', connectorId: 'codex', models: ['gemini-*'], windows: ['5h'] }],
    ['agy-claude-gpt', { cache: '3p', connectorId: 'codex', models: ['gpt-*'], windows: ['5h'] }],
  ]);
  for (const [gem, lifted] of [
    [12, true],
    [100, false],
  ] as const) {
    const f = fixture();
    const extra = {
      quotaPausePools: (scope: string) => [scope === '3p' ? 'agy-claude-gpt' : 'agy-gemini'],
    };
    const { store, manager } = setup(f.script, f.home, f.config, { scope: 'gem' }, extra, pools);
    mkdirSync(join(f.home, 'cache'), { recursive: true });
    const reading = (used: number) =>
      JSON.stringify({
        ok: true,
        raw: null,
        takenAt: Date.now() + 600_000,
        parsed: { fiveHour: { usedPercent: used, resetsAt: Math.floor(Date.now() / 1000) + 3600 } },
      });
    writeFileSync(join(f.home, 'cache', 'gem-usage.json'), reading(gem));
    writeFileSync(join(f.home, 'cache', '3p-usage.json'), reading(100));
    try {
      await manager.initialize();
      if (lifted) await until(() => store.pauses().length === 0, 'scoped lift');
      else {
        for (let i = 0; i < 2; i++) {
          await (manager as any).scheduler.tick();
          await new Promise(r => setTimeout(r, 50));
        }
      }
      assert.equal(store.pauses().length, lifted ? 0 : 1);
    } finally {
      await manager.dispose();
      f.cleanup();
    }
  }
});
