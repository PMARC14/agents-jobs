import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture } from './test-helpers.js';
import { getUsage } from './usage-cache.js';
import { fetchAgyQuota, getAgyUsage } from '../connectors/agy/agyUsage.js';

test('a failed snapshot is held for the battery interval when the power state is not yet cached', async () => {
  const f = fixture();
  let time = 1000000;
  let calls = 0;
  const opts = {
    home: f.home,
    now: () => time,
    onBattery: async () => true,
    ttlMs: 300000,
    batteryTtlMs: 900000,
    backoffMs: 60000,
  };
  const probe = async () => {
    calls++;
    return { ok: false, raw: 'offline', parsed: null };
  };
  try {
    await getUsage('fake', probe, opts);
    assert.equal(calls, 1);
    time += 400000; // past the normal interval, inside the battery interval
    await getUsage('fake', probe, opts);
    assert.equal(calls, 1, 'battery backoff applies to failures');
    time += 500000;
    await getUsage('fake', probe, opts);
    assert.equal(calls, 2);
  } finally {
    f.cleanup();
  }
});

test('automatic usage refresh never re-probes or clears a signed-out snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-auto-'));
  try {
    let now = 1000000;
    let calls = 0;
    // This case tests the normal interval; host battery state has its own coverage.
    const run = async () => {
      calls++;
      return 'AGY_ERROR: {"status":"UNAUTHENTICATED","short_error":"not signed in"}';
    };
    await getAgyUsage({ run, now, usageCache: { home: dir, onBattery: false } });
    assert.equal(calls, 1);
    const snapshot = join(dir, 'cache', 'agy-usage.json');
    const before = readFileSync(snapshot, 'utf8');
    // Past the 60 s negative expiry, an automatic call still waits for the normal backoff.
    now += 61000;
    const result = await getAgyUsage({
      run,
      now,
      automatic: true,
      usageCache: { home: dir, onBattery: false },
    });
    assert.equal(result?.ok, false);
    assert.equal(calls, 1, 'no probe');
    assert.equal(existsSync(snapshot), true, 'snapshot kept');
    assert.equal(readFileSync(snapshot, 'utf8'), before);
    await fetchAgyQuota({ run, now, automatic: true, usageCache: { home: dir, onBattery: false } });
    assert.equal(calls, 1, 'fetchAgyQuota honours automatic');
    // The normal backoff still applies once it has elapsed.
    now += 20 * 60000;
    await getAgyUsage({ run, now, automatic: true, usageCache: { home: dir, onBattery: false } });
    assert.equal(calls, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
