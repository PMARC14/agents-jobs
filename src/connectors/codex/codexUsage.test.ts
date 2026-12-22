import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fromAppServer,
  mergeCodexSessionLog,
  readCodexUsage,
  readLiveCodexUsage,
  recordCodexRateLimits,
} from './codexUsage.js';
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

const logEntry = (
  timestamp: string,
  primary: number,
  secondary: number,
  resetsPrimary: number,
  resetsSecondary: number,
  limitId: string | null = 'codex'
) =>
  JSON.stringify({
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: limitId,
        limit_name: null,
        primary: { used_percent: primary, window_minutes: 300, resets_at: resetsPrimary },
        secondary: { used_percent: secondary, window_minutes: 10080, resets_at: resetsSecondary },
        plan_type: 'plus',
        rate_limit_reached_type: null,
      },
    },
  });

test('mergeCodexSessionLog merges newer codex entries with log timestamp and skips older, other limit_id, missing timestamp, and expired windows', () => {
  const jobsHome = mkdtempSync(join(tmpdir(), 'codex-merge-home-'));
  const codexHome = mkdtempSync(join(tmpdir(), 'codex-merge-log-'));
  try {
    const cacheDir = join(jobsHome, 'cache');
    const cacheFile = join(cacheDir, 'codex-usage.json');
    const failureFile = join(cacheDir, 'codex-usage.failure.json');
    const dayDir = join(codexHome, 'sessions', '2026', '12', '21');
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(dayDir, { recursive: true });

    const now = Date.UTC(2026, 11, 21, 12, 0, 0);
    const future5h = Math.floor(now / 1000) + 3 * 3600;
    const futureWk = Math.floor(now / 1000) + 72 * 3600;
    const past5h = Math.floor(now / 1000) - 600;
    const pastWk = Math.floor(now / 1000) - 1200;
    const env = { CODEX_HOME: codexHome };

    const writeLog = (name: string, lines: string[], mtimeMs: number) => {
      const p = join(dayDir, name);
      writeFileSync(p, lines.join('\n') + '\n');
      utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
    };

    // Seed cache at now - 10 min.
    const cacheTs = now - 10 * 60_000;
    writeFileSync(
      cacheFile,
      JSON.stringify({
        takenAt: cacheTs,
        ok: true,
        raw: { seeded: true },
        parsed: {
          available: true,
          plan: 'plus',
          source: 'live',
          fiveHour: {
            usedPercent: 10,
            resetsAt: future5h,
            resetAtIso: new Date(future5h * 1000).toISOString(),
            windowMinutes: 300,
            resetIn: 'in 3h 0m',
          },
          weekly: {
            usedPercent: 20,
            resetsAt: futureWk,
            resetAtIso: new Date(futureWk * 1000).toISOString(),
            windowMinutes: 10080,
            resetIn: 'in 72h 0m',
          },
        },
      })
    );

    // Older entry is ignored.
    const olderTs = cacheTs - 60_000;
    writeLog(
      'rollout-1.jsonl',
      [logEntry(new Date(olderTs).toISOString(), 88, 99, future5h, futureWk)],
      olderTs
    );
    assert.equal(mergeCodexSessionLog(jobsHome, env, now), undefined);
    assert.equal(JSON.parse(readFileSync(cacheFile, 'utf8')).takenAt, cacheTs);

    // Newer entry with other limit_id is skipped; valid codex entry beneath it wins with its own timestamp.
    const logTs = now - 2 * 60_000;
    const otherTs = now - 60_000;
    writeLog(
      'rollout-2.jsonl',
      [
        logEntry(new Date(logTs).toISOString(), 35, 45, future5h, futureWk, 'codex'),
        logEntry(new Date(otherTs).toISOString(), 99, 99, future5h, futureWk, 'codex_other'),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            rate_limits: {
              limit_id: 'codex',
              primary: { used_percent: 77, window_minutes: 300, resets_at: future5h },
              secondary: { used_percent: 77, window_minutes: 10080, resets_at: futureWk },
            },
          },
        }),
      ],
      otherTs
    );
    const merged = mergeCodexSessionLog(jobsHome, env, now);
    assert.ok(merged);
    const afterMerge = JSON.parse(readFileSync(cacheFile, 'utf8'));
    assert.equal(afterMerge.takenAt, logTs, 'uses log entry timestamp, never nowMs');
    assert.equal(afterMerge.parsed.source, 'session-log');
    assert.equal(afterMerge.parsed.fiveHour.usedPercent, 35);
    assert.equal(afterMerge.parsed.weekly.usedPercent, 45);
    assert.equal(afterMerge.parsed.snapshotAt, new Date(logTs).toISOString());

    // readCodexUsage also skips non-codex limit_ids.
    const filterHome = mkdtempSync(join(tmpdir(), 'codex-filter-'));
    try {
      const filterDir = join(filterHome, 'sessions', '2026', '12', '21');
      mkdirSync(filterDir, { recursive: true });
      writeFileSync(
        join(filterDir, 'rollout.jsonl'),
        [
          logEntry(new Date(logTs).toISOString(), 35, 45, future5h, futureWk, 'codex'),
          logEntry(new Date(otherTs).toISOString(), 99, 99, future5h, futureWk, 'codex_other'),
        ].join('\n') + '\n'
      );
      const fallback = readCodexUsage({ CODEX_HOME: filterHome }, now);
      assert.equal(fallback.available, true);
      assert.equal(fallback.fiveHour?.usedPercent, 35);
    } finally {
      rmSync(filterHome, { recursive: true, force: true });
    }

    // All-expired incoming windows do not overwrite newer cached data.
    const expiredTs = now - 30_000;
    writeLog(
      'rollout-3.jsonl',
      [logEntry(new Date(expiredTs).toISOString(), 91, 92, past5h, pastWk, 'codex')],
      expiredTs
    );
    assert.equal(mergeCodexSessionLog(jobsHome, env, now), undefined);
    const afterExpired = JSON.parse(readFileSync(cacheFile, 'utf8'));
    assert.equal(afterExpired.takenAt, logTs);
    assert.equal(afterExpired.parsed.fiveHour.usedPercent, 35);

    // Partial-expired incoming entry keeps the existing non-expired window and updates the valid one.
    const partialTs = now - 20_000;
    writeLog(
      'rollout-4.jsonl',
      [logEntry(new Date(partialTs).toISOString(), 95, 50, past5h, futureWk, 'codex')],
      partialTs
    );
    mergeCodexSessionLog(jobsHome, env, now);
    const afterPartial = JSON.parse(readFileSync(cacheFile, 'utf8'));
    assert.equal(afterPartial.takenAt, partialTs);
    assert.equal(afterPartial.parsed.fiveHour.usedPercent, 35, 'expired 5h does not overwrite');
    assert.equal(afterPartial.parsed.weekly.usedPercent, 50, 'valid weekly updates');

    // A failure strictly newer than the log entry is kept; an older failure is cleared.
    writeFileSync(
      failureFile,
      JSON.stringify({ takenAt: now - 5_000, ok: false, raw: 'timeout', parsed: null })
    );
    const beforeFailureTs = now - 10_000;
    writeLog(
      'rollout-5.jsonl',
      [logEntry(new Date(beforeFailureTs).toISOString(), 40, 52, future5h, futureWk, 'codex')],
      beforeFailureTs
    );
    mergeCodexSessionLog(jobsHome, env, now);
    assert.equal(existsSync(failureFile), true, 'newer failure is preserved');

    const afterFailureTs = now - 1_000;
    writeLog(
      'rollout-6.jsonl',
      [logEntry(new Date(afterFailureTs).toISOString(), 41, 53, future5h, futureWk, 'codex')],
      afterFailureTs
    );
    mergeCodexSessionLog(jobsHome, env, now);
    assert.equal(existsSync(failureFile), false, 'older failure is cleared');
  } finally {
    rmSync(jobsHome, { recursive: true, force: true });
    rmSync(codexHome, { recursive: true, force: true });
  }
});

test('CodexConnector.usage merges a newer session log snapshot into the cache', async () => {
  const jobsHome = mkdtempSync(join(tmpdir(), 'codex-conn-home-'));
  const codexHome = mkdtempSync(join(tmpdir(), 'codex-conn-log-'));
  const prevCodexHome = process.env.CODEX_HOME;
  const prevJobsHome = process.env.AGENTS_JOBS_HOME;
  try {
    process.env.CODEX_HOME = codexHome;
    process.env.AGENTS_JOBS_HOME = jobsHome;
    const now = Date.UTC(2026, 11, 21, 14, 0, 0);
    const logTs = now - 60_000;
    const future5h = Math.floor(now / 1000) + 3 * 3600;
    const futureWk = Math.floor(now / 1000) + 72 * 3600;
    const dayDir = join(codexHome, 'sessions', '2026', '12', '21');
    mkdirSync(dayDir, { recursive: true });
    const logPath = join(dayDir, 'rollout.jsonl');
    writeFileSync(
      logPath,
      logEntry(new Date(logTs).toISOString(), 22, 33, future5h, futureWk, 'codex') + '\n'
    );
    utimesSync(logPath, logTs / 1000, logTs / 1000);

    let probes = 0;
    const connector = new CodexConnector(
      undefined,
      () => ({ resolved: true, command: 'codex', tried: [] }) as any,
      () => now,
      {
        home: jobsHome,
        onBattery: false,
        live: async () => {
          probes++;
          return { available: false, source: 'live', reason: 'should not probe' };
        },
      }
    );
    const usage = await connector.usage();
    assert.equal(usage.available, true);
    assert.equal(usage.fiveHour?.usedPercent, 22);
    assert.equal(usage.weekly?.usedPercent, 33);
    assert.equal(probes, 0, 'fresh merged session log satisfies TTL without probing');
    const cached = JSON.parse(readFileSync(join(jobsHome, 'cache', 'codex-usage.json'), 'utf8'));
    assert.equal(cached.takenAt, logTs);
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevJobsHome === undefined) delete process.env.AGENTS_JOBS_HOME;
    else process.env.AGENTS_JOBS_HOME = prevJobsHome;
    rmSync(jobsHome, { recursive: true, force: true });
    rmSync(codexHome, { recursive: true, force: true });
  }
});

test('readLiveCodexUsage reports app-server timed out on timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-timeout-'));
  try {
    const hang = join(dir, 'hang.cjs');
    writeFileSync(hang, 'setTimeout(() => {}, 30000);\n');
    const res = await readLiveCodexUsage(hang, 100);
    assert.deepEqual(res, {
      available: false,
      source: 'live',
      reason: 'app-server timed out',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeCodexSessionLog checks other open sessions when the most recently written log has nothing newer', () => {
  const jobsHome = mkdtempSync(join(tmpdir(), 'codex-merge-home-'));
  const codexHome = mkdtempSync(join(tmpdir(), 'codex-merge-log-'));
  try {
    const cacheFile = join(jobsHome, 'cache', 'codex-usage.json');
    const day = join(codexHome, 'sessions', '2026', '10', '31');
    mkdirSync(join(jobsHome, 'cache'), { recursive: true });
    mkdirSync(day, { recursive: true });
    const now = 1793338687_000 - 3_600_000; // an hour before the sample's 5-hour reset
    const minutesAgo = (min: number) => now - min * 60_000;
    writeFileSync(
      cacheFile,
      JSON.stringify({ takenAt: minutesAgo(10), ok: true, raw: null, parsed: null })
    );
    const write = (name: string, entryMin: number, percent: number, mtimeMin: number) => {
      const path = join(day, name);
      writeFileSync(path, snapshot(new Date(minutesAgo(entryMin)).toISOString(), percent, 50));
      utimesSync(path, minutesAgo(mtimeMin) / 1000, minutesAgo(mtimeMin) / 1000);
    };
    write('quiet.jsonl', 20, 5, 1);
    write('active.jsonl', 3, 40, 3);
    assert.equal(
      mergeCodexSessionLog(jobsHome, { CODEX_HOME: codexHome }, now)?.fiveHour?.usedPercent,
      40
    );
    assert.equal(JSON.parse(readFileSync(cacheFile, 'utf8')).takenAt, minutesAgo(3));
  } finally {
    rmSync(jobsHome, { recursive: true, force: true });
    rmSync(codexHome, { recursive: true, force: true });
  }
});

test('codex usage: recordCodexRateLimits throttles unchanged updates for 30 s', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-rl-throttle-'));
  try {
    const file = join(home, 'cache', 'codex-usage.json');
    const now = Date.parse('2026-11-24T20:00:00Z');
    const reset = (h: number) => Math.floor(now / 1000) + h * 3600;
    const makeParams = (p: number, s: number, reached: string | null = null) => ({
      rateLimits: {
        limitId: 'codex',
        planType: 'plus',
        rateLimitReachedType: reached,
        primary: { usedPercent: p, resetsAt: reset(4), windowDurationMins: 300 },
        secondary: { usedPercent: s, resetsAt: reset(100), windowDurationMins: 10080 },
      },
    });
    const takenAt = () => JSON.parse(readFileSync(file, 'utf8')).takenAt;
    recordCodexRateLimits(home, makeParams(20, 40), now);
    assert.equal(takenAt(), now);
    recordCodexRateLimits(home, makeParams(20, 40), now + 10_000);
    assert.equal(takenAt(), now);
    recordCodexRateLimits(home, makeParams(20, 40), now + 29_999);
    assert.equal(takenAt(), now);
    recordCodexRateLimits(home, makeParams(20, 40), now + 30_000);
    assert.equal(takenAt(), now + 30_000);
    recordCodexRateLimits(home, makeParams(21, 40), now + 31_000);
    assert.equal(takenAt(), now + 31_000);
    recordCodexRateLimits(home, makeParams(21, 40, 'primary'), now + 32_000);
    assert.equal(takenAt(), now + 32_000);
    recordCodexRateLimits(home, makeParams(21, 40, 'primary'), now + 33_000);
    assert.equal(takenAt(), now + 33_000);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
