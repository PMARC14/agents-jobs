import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './test-helpers.js';
import { getUsage, MIN_PROBE_GAP_MS } from './usage-cache.js';
import { runUsageRefresh, type UsageRefreshEntry } from './usage-refresh.js';
import type { JobsConfig } from './config.js';

const testConfig = (home: string, disabled: string[] = []): JobsConfig => ({
  home,
  maxJobs: 4,
  maxLaunchesPerHour: 40,
  wakeHold: false,
  retentionDays: 7,
  connectors: Object.fromEntries(disabled.map(id => [id, { enabled: false }])),
});

test('usage-refresh --force passes force through and respects the 60 s minimum probe gap', async () => {
  const f = fixture();
  let time = 10_000_000;
  let probes = 0;
  const entry: UsageRefreshEntry = {
    id: 'fake',
    usage: async args => {
      return getUsage(
        'fake',
        async () => {
          probes++;
          return { ok: true, raw: `ok-${probes}`, parsed: { n: probes } };
        },
        { home: f.home, now: () => time, onBattery: false, force: args.force }
      );
    },
  };
  try {
    assert.equal(await runUsageRefresh([entry], { home: f.home, config: testConfig(f.home) }), 0);
    assert.equal(probes, 1);

    // Inside 60 s gap: --force does not probe again, still exits 0.
    time += MIN_PROBE_GAP_MS - 1;
    assert.equal(
      await runUsageRefresh([entry], { force: true, home: f.home, config: testConfig(f.home) }),
      0
    );
    assert.equal(probes, 1, '60 s minimum gap still applies with --force');

    // Past 60 s gap (still inside 5 min TTL): without --force is a no-op; with --force probes.
    time += 1;
    assert.equal(await runUsageRefresh([entry], { home: f.home, config: testConfig(f.home) }), 0);
    assert.equal(probes, 1, 'without --force fresh snapshot is reused');

    assert.equal(
      await runUsageRefresh([entry], { force: true, home: f.home, config: testConfig(f.home) }),
      0
    );
    assert.equal(probes, 2, 'with --force probes once 60 s elapsed');
  } finally {
    f.cleanup();
  }
});

test('usage-refresh exit codes: non-zero only when every installed signed-in connector failed', async () => {
  const f = fixture();
  const cacheDir = join(f.home, 'cache');
  mkdirSync(cacheDir, { recursive: true });
  const now = 10_000_000;
  const writeSnap = (name: string, data: unknown) =>
    writeFileSync(join(cacheDir, name), JSON.stringify(data));

  try {
    // 1. Fresh good snapshot (no-op) => 0
    writeSnap('a-usage.json', { takenAt: now, ok: true, raw: 'ok', parsed: { p: 1 } });
    const okEntry: UsageRefreshEntry = { id: 'a', usage: async () => ({ available: true }) };
    assert.equal(await runUsageRefresh([okEntry], { home: f.home, config: testConfig(f.home) }), 0);

    // 2. Installed signed-in connector failed (even with older good snapshot) => 1
    writeSnap('b-usage.json', { takenAt: now - 600_000, ok: true, raw: 'old', parsed: { p: 1 } });
    writeSnap('b-usage.failure.json', {
      takenAt: now,
      ok: false,
      raw: { reason: 'app-server timed out' },
      parsed: { p: 1 },
    });
    const failEntry: UsageRefreshEntry = {
      id: 'b',
      usage: async () => ({ available: true }),
      isSignedOut: t => /unauth|not signed in/i.test(t),
    };
    assert.equal(
      await runUsageRefresh([failEntry], { home: f.home, config: testConfig(f.home) }),
      1
    );

    // 3. One succeeds (fresh no-op), one fails => 0
    assert.equal(
      await runUsageRefresh([okEntry, failEntry], { home: f.home, config: testConfig(f.home) }),
      0
    );

    // 4. Absent and signed-out connectors are skipped => 0 when none eligible
    writeSnap('c-usage.json', {
      takenAt: now,
      ok: false,
      raw: 'Executable not found in PATH: agy',
      parsed: null,
    });
    const pathMissingEntry: UsageRefreshEntry = {
      id: 'c',
      usage: async () => ({ available: false }),
    };
    writeSnap('c2-usage.json', {
      takenAt: now,
      ok: false,
      raw: 'spawn c2 ENOENT',
      parsed: null,
    });
    const enoentEntry: UsageRefreshEntry = { id: 'c2', usage: async () => ({ available: false }) };
    const absentEntry: UsageRefreshEntry = {
      id: 'd',
      isInstalled: () => false,
      usage: async () => {
        throw new Error('must not run');
      },
    };
    writeSnap('e-usage.json', {
      takenAt: now,
      ok: false,
      raw: 'not signed in',
      parsed: null,
    });
    const signedOutEntry: UsageRefreshEntry = {
      id: 'e',
      usage: async () => ({ available: false }),
      isSignedOut: t => /not signed in/i.test(t),
    };
    assert.equal(
      await runUsageRefresh([pathMissingEntry, enoentEntry, absentEntry, signedOutEntry], {
        home: f.home,
        config: testConfig(f.home),
      }),
      0
    );

    // 5. Absent + signed-out + one failing eligible connector => 1
    assert.equal(
      await runUsageRefresh(
        [pathMissingEntry, enoentEntry, absentEntry, signedOutEntry, failEntry],
        {
          home: f.home,
          config: testConfig(f.home),
        }
      ),
      1
    );

    // 6. Disabled connector is skipped => 0
    assert.equal(
      await runUsageRefresh([failEntry], {
        home: f.home,
        config: testConfig(f.home, ['b']),
      }),
      0
    );

    // 7. Rejected promise with non-auth/non-ENOENT error counts as failed => 1
    const boomEntry: UsageRefreshEntry = {
      id: 'f',
      usage: async () => {
        throw new Error('boom');
      },
    };
    assert.equal(
      await runUsageRefresh([boomEntry], { home: f.home, config: testConfig(f.home) }),
      1
    );
  } finally {
    f.cleanup();
  }
});
