import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromAppServer, readCodexUsage, recordCodexRateLimits } from './codexUsage.js';
import { CodexConnector } from './codex.js';
import { existsSync, readFileSync } from 'node:fs';

const NOW = Date.parse('2026-10-31T18:00:00Z');
const snapshot = (timestamp: string, primary: number, secondary: number) =>
  JSON.stringify({
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: 'codex',
        limit_name: null,
        primary: { used_percent: primary, window_minutes: 300, resets_at: 1793338687 },
        secondary: { used_percent: secondary, window_minutes: 10080, resets_at: 1793886361 },
        credits: { has_credits: false },
        plan_type: 'plus',
        rate_limit_reached_type: null,
      },
    },
  });

test('reads the newest snapshot, walking back past files without one', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-usage-'));
  try {
    const day = join(home, 'sessions', '2026', '10', '31');
    mkdirSync(day, { recursive: true });
    const write = (name: string, body: string, mtimeSec: number) => {
      writeFileSync(join(day, name), body);
      utimesSync(join(day, name), mtimeSec, mtimeSec);
    };
    const old = NOW / 1000 - 7200;
    write('old.jsonl', snapshot('2026-10-31T10:00:00Z', 5, 6) + '\n', old - 100);
    write(
      'mid.jsonl',
      snapshot('2026-10-31T15:00:00Z', 10, 11) +
        '\n' +
        snapshot('2026-10-31T16:00:00Z', 15, 18) +
        '\n{"partial":',
      old
    );
    write('new.jsonl', '{"type":"session_meta"}\n', NOW / 1000 - 60);
    const usage = readCodexUsage({ CODEX_HOME: home }, NOW);
    assert.equal(usage.available, true);
    assert.equal(usage.plan, 'plus');
    assert.equal(usage.fiveHour?.usedPercent, 15);
    assert.equal(usage.weekly?.usedPercent, 18);
    assert.equal(usage.fiveHour?.windowMinutes, 300);
    assert.equal(usage.fiveHour?.resetAtIso, new Date(1793338687 * 1000).toISOString());
    assert.equal(usage.snapshotAt, '2026-10-31T16:00:00.000Z');
    assert.equal(usage.snapshotAgeSec, 7200);
    assert.match(usage.meter ?? '', /^codex 5h 15% · wk 18%\n/);
    assert.equal(usage.rateLimitReached, null);
    assert.match(usage.fiveHour?.resetIn ?? '', /^(in \d+h \d+m|reset)$/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('reports unavailable when no snapshot or no sessions directory exists', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-usage-'));
  try {
    assert.equal(readCodexUsage({ CODEX_HOME: home }, NOW).available, false);
    mkdirSync(join(home, 'sessions'));
    writeFileSync(join(home, 'sessions', 'a.jsonl'), '{"type":"x"}\n');
    const usage = readCodexUsage({ CODEX_HOME: home }, NOW);
    assert.equal(usage.available, false);
    assert.match(usage.reason ?? '', /no Codex usage snapshot/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// A real `account/rateLimits/read` reply from `codex app-server` (0.166.0), trimmed.
const LIVE = {
  ordinaryUsageAllowed: true,
  rateLimits: {
    limitId: 'codex',
    primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1793776003 },
    secondary: { usedPercent: 70, windowDurationMins: 10080, resetsAt: 1793886362 },
    planType: 'plus',
    rateLimitReachedType: null,
  },
  rateLimitsByLimitId: {
    codex: {
      limitId: 'codex',
      primary: { usedPercent: 2, windowDurationMins: 300, resetsAt: 1793776003 },
      secondary: { usedPercent: 70, windowDurationMins: 10080, resetsAt: 1793886362 },
      planType: 'plus',
      rateLimitReachedType: null,
    },
  },
  rateLimitResetCredits: {
    availableCount: 2,
    credits: [{ status: 'available' }, { status: 'available' }],
  },
};

test('live app-server rate limits map to the usage shape, preferring the codex bucket', () => {
  const usage = fromAppServer(LIVE, Date.parse('2026-11-03T22:10:00Z'));
  assert.ok(usage);
  assert.equal(usage.available, true);
  assert.equal(usage.source, 'live');
  assert.equal(usage.plan, 'plus');
  assert.equal(usage.fiveHour?.usedPercent, 2);
  assert.equal(usage.weekly?.usedPercent, 70);
  assert.equal(usage.weekly?.windowMinutes, 10080);
  assert.equal(usage.resetCreditsAvailable, 2);
  assert.match(usage.meter ?? '', /^codex 5h 2% · wk 70%/);
});

test('a live reply with no windows is treated as unavailable', () => {
  assert.equal(
    fromAppServer(
      { rateLimits: { limitId: 'premium', primary: null, secondary: null } },
      Date.now()
    ),
    undefined
  );
});

test('rolling account/rateLimits/updated notifications merge into the shared codex snapshot', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-live-'));
  try {
    const cache = join(home, 'cache'),
      file = join(cache, 'codex-usage.json');
    const now = Date.UTC(2026, 11, 10, 6, 0, 0);
    const reset = (h: number) => Math.floor(now / 1000) + h * 3600;
    const win = (usedPercent: number, h: number, windowDurationMins: number) => ({
      usedPercent,
      resetsAt: reset(h),
      windowDurationMins,
    });
    // A single window with nothing to merge into waits for a probe.
    recordCodexRateLimits(home, { rateLimits: { primary: win(10, 4, 300) } }, now);
    assert.equal(existsSync(file), false);
    mkdirSync(cache, { recursive: true });
    writeFileSync(
      join(cache, 'codex-usage.failure.json'),
      JSON.stringify({ takenAt: now - 1000, ok: false, raw: null, parsed: null })
    );
    recordCodexRateLimits(
      home,
      {
        rateLimits: {
          limitId: 'codex',
          planType: 'plus',
          primary: win(12, 4, 300),
          secondary: win(40, 100, 10080),
        },
      },
      now
    );
    let snap = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(snap.ok, true);
    assert.equal(snap.takenAt, now);
    assert.equal(snap.parsed.fiveHour.usedPercent, 12);
    assert.equal(snap.parsed.weekly.usedPercent, 40);
    assert.equal(snap.parsed.plan, 'plus');
    assert.equal(snap.parsed.source, 'live');
    assert.match(snap.parsed.meter, /^codex 5h 12% · wk 40%/);
    assert.equal(
      existsSync(join(cache, 'codex-usage.failure.json')),
      false,
      'live windows clear an older probe failure'
    );
    // Sparse update: the weekly window and plan carry over.
    recordCodexRateLimits(
      home,
      { rateLimits: { primary: win(15, 4, 300), planType: null } },
      now + 60000
    );
    snap = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(snap.parsed.fiveHour.usedPercent, 15);
    assert.equal(snap.parsed.weekly.usedPercent, 40);
    assert.equal(snap.parsed.plan, 'plus');
    // A carried window that has reset since is not reused: the update waits for a probe.
    const later = now + 5 * 3600 * 1000;
    recordCodexRateLimits(home, { rateLimits: { secondary: win(42, 100, 10080) } }, later);
    assert.equal(
      JSON.parse(readFileSync(file, 'utf8')).parsed.weekly.usedPercent,
      40,
      'no write with an expired carried 5h window'
    );
    // A stale signed-out reason does not survive next to available: true.
    snap = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(
      file,
      JSON.stringify({ ...snap, parsed: { ...snap.parsed, reason: 'signed out' } })
    );
    recordCodexRateLimits(home, { rateLimits: { primary: win(16, 4, 300) } }, now + 90000);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).parsed.reason, undefined);
    // Other limit buckets (per-model aliases) never overwrite the account windows.
    recordCodexRateLimits(
      home,
      { rateLimits: { limitId: 'other', primary: win(99, 1, 300), secondary: win(99, 1, 10080) } },
      now + 120000
    );
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).parsed.fiveHour.usedPercent, 16);
    // The connector feeds job lines to it and emits no job event.
    const connector = new CodexConnector(undefined, undefined, () => now + 180000, { home });
    const line = JSON.stringify({
      method: 'account/rateLimits/updated',
      params: { rateLimits: { secondary: win(41, 100, 10080) } },
    });
    assert.equal(connector.parse(line, 'stdout'), null);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).parsed.weekly.usedPercent, 41);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
