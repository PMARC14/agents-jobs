import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observe } from '../../jobs/scheduling.js';
import { usagePools as sources } from '../index.js';
import {
  CLAUDE_USAGE_ARGS,
  claudeUsageEnv,
  getClaudeUsage,
  recordRateLimit,
} from './claudeUsage.js';
import type { RateLimitInfo } from './claudeParse.js';

const fixture = (name: string) =>
  readFileSync(new URL(`../../../src/connectors/claude/fixtures/${name}`, import.meta.url), 'utf8');
const NOW = Date.parse('2026-11-24T20:00:00Z');
const wrapper = (text: string) =>
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 0,
    total_cost_usd: 0,
    result: text,
  });
const withHome = async (body: (home: string) => Promise<void>) => {
  const home = mkdtempSync(join(tmpdir(), 'claude-usage-'));
  try {
    await body(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};
const cacheOf = (home: string) =>
  JSON.parse(readFileSync(join(home, 'cache', 'claude-usage.json'), 'utf8'));
const options = (home: string) => ({ home, onBattery: false });

test('claude usage: the probe args start no model turn and run no hooks', () => {
  assert.deepEqual(CLAUDE_USAGE_ARGS.slice(0, 5), [
    '-p',
    '/usage',
    '--no-session-persistence',
    '--output-format',
    'json',
  ]);
  const settings = CLAUDE_USAGE_ARGS[CLAUDE_USAGE_ARGS.indexOf('--settings') + 1];
  assert.deepEqual(JSON.parse(settings), { disableAllHooks: true, hooks: {} });
  assert.ok(CLAUDE_USAGE_ARGS.includes('--strict-mcp-config'));
  assert.ok(!CLAUDE_USAGE_ARGS.includes('--mcp-config'));
});

test('claude usage: the probe env keeps auth and config vars and drops nested-session markers', () => {
  const env = claudeUsageEnv({
    ANTHROPIC_API_KEY: 'k',
    ANTHROPIC_BASE_URL: 'http://gw',
    CLAUDE_CONFIG_DIR: 'x',
    CLAUDE_CODE_USE_VERTEX: '1',
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_SSE_PORT: '1',
    GH_TOKEN: 'g',
  });
  assert.equal(env.ANTHROPIC_API_KEY, 'k');
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://gw');
  assert.equal(env.CLAUDE_CONFIG_DIR, 'x');
  assert.equal(env.CLAUDE_CODE_USE_VERTEX, '1');
  assert.equal(env.AGENTS_JOBS_PROBE, '1');
  for (const name of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'GH_TOKEN'])
    assert.equal(env[name], undefined, name);
});

test('claude usage: the JSON wrapper is unwrapped and cached in the scheduler shape', () =>
  withHome(async home => {
    let runs = 0;
    const run = async () => {
      runs++;
      return wrapper(fixture('claude-usage.txt'));
    };
    const snapshot = await getClaudeUsage({ run, now: NOW, usageCache: options(home) });
    assert.equal(snapshot?.ok, true);
    assert.equal(snapshot?.parsed?.fiveHour?.usedPercent, 25);
    assert.equal(snapshot?.parsed?.weekly?.usedPercent, 60);
    const cached = cacheOf(home);
    assert.equal(cached.takenAt, NOW);
    assert.equal(cached.parsed.fiveHour.usedPercent, 25);
    assert.equal(cached.parsed.fiveHour.resetsAt, Date.parse('2026-11-25T08:09:00Z') / 1000);
    // The scheduler reads the same file.
    assert.equal(observe(home, sources, 'claude', '5h', NOW).usedPercent, 25);
    assert.equal(observe(home, sources, 'claude', 'weekly', NOW).usedPercent, 60);
    // A second call inside the interval reuses the snapshot.
    await getClaudeUsage({ run, now: NOW + 60_000, usageCache: options(home) });
    assert.equal(runs, 1);
  }));

test('claude usage: plain text output also parses', () =>
  withHome(async home => {
    const snapshot = await getClaudeUsage({
      run: async () => fixture('claude-usage.txt'),
      now: NOW,
      usageCache: options(home),
    });
    assert.equal(snapshot?.parsed?.weekly?.usedPercent, 60);
  }));

test('claude usage: a missing weekly line still caches the session line', () =>
  withHome(async home => {
    const snapshot = await getClaudeUsage({
      run: async () => wrapper(fixture('claude-usage-session-only.txt')),
      now: NOW,
      usageCache: options(home),
    });
    assert.equal(snapshot?.ok, true);
    const cached = cacheOf(home);
    assert.equal(cached.parsed.fiveHour.usedPercent, 25);
    assert.equal(cached.parsed.weekly, undefined);
    assert.equal(observe(home, sources, 'claude', 'weekly', NOW).state, 'unavailable');
  }));

test('claude usage: unreadable output and a failing runner are failures, not throws', () =>
  withHome(async home => {
    const garbage = await getClaudeUsage({
      run: async () => wrapper('Not signed in'),
      now: NOW,
      usageCache: options(home),
    });
    assert.equal(garbage?.ok, false);
    assert.equal(garbage?.parsed, null);
  }).then(() =>
    withHome(async home => {
      const boom = await getClaudeUsage({
        run: async () => {
          throw new Error('spawn claude ENOENT');
        },
        now: NOW,
        usageCache: options(home),
      });
      assert.equal(boom?.ok, false);
      assert.match(String(boom?.raw), /ENOENT/);
    })
  ));

test('claude usage: an explicit call re-probes a failed snapshot after the 60 s gap', () =>
  withHome(async home => {
    let runs = 0;
    const run = async () =>
      ++runs === 1 ? wrapper('Not signed in') : wrapper(fixture('claude-usage.txt'));
    await getClaudeUsage({ run, now: NOW, usageCache: options(home) });
    await getClaudeUsage({ run, now: NOW + 70_000, usageCache: options(home) });
    assert.equal(runs, 1, 'a background call keeps the failure backoff');
    const again = await getClaudeUsage({
      run,
      now: NOW + 70_000,
      explicit: true,
      usageCache: options(home),
    });
    assert.equal(runs, 2);
    assert.equal(again?.ok, true);
  }));

const live = (fiveHour: number, weekly?: number): RateLimitInfo => ({
  status: 'allowed',
  unifiedWindows: {
    five_hour: { utilization: fiveHour, resetsAt: 1795594200, status: 'allowed' },
    ...(weekly === undefined
      ? {}
      : { seven_day: { utilization: weekly, resetsAt: 1795626000, status: 'allowed' } }),
  },
});

test('claude usage: recordRateLimit creates the cache the scheduler and getUsage both read', () =>
  withHome(async home => {
    recordRateLimit(home, live(0.1, 0.6), NOW);
    const cached = cacheOf(home);
    assert.equal(cached.takenAt, NOW);
    assert.equal(cached.ok, true);
    assert.equal(cached.parsed.fiveHour.usedPercent, 10);
    assert.equal(cached.parsed.fiveHour.resetsAt, 1795594200);
    assert.equal(cached.parsed.weekly.usedPercent, 60);
    let runs = 0;
    const snapshot = await getClaudeUsage({
      run: async () => (runs++, ''),
      now: NOW + 1000,
      usageCache: options(home),
    });
    assert.equal(runs, 0, 'a fresh event snapshot is reused');
    assert.equal(snapshot?.parsed?.weekly?.usedPercent, 60);
  }));

test('claude usage: recordRateLimit merges, keeping windows an event omits', () =>
  withHome(async home => {
    await getClaudeUsage({
      run: async () => wrapper(fixture('claude-usage.txt')),
      now: NOW,
      usageCache: options(home),
    });
    recordRateLimit(home, live(0.5), NOW + 5000);
    const cached = cacheOf(home);
    assert.equal(cached.takenAt, NOW + 5000);
    assert.equal(cached.parsed.fiveHour.usedPercent, 50);
    assert.equal(cached.parsed.weekly.usedPercent, 60);
    assert.match(cached.raw, /Current session/);
  }));

test('claude usage: recordRateLimit ignores events without windows and survives a corrupt cache', () =>
  withHome(async home => {
    recordRateLimit(home, { status: 'allowed' }, NOW);
    assert.throws(() => cacheOf(home));
    await getClaudeUsage({
      run: async () => wrapper(fixture('claude-usage.txt')),
      now: NOW,
      usageCache: options(home),
    });
    const path = join(home, 'cache', 'claude-usage.json');
    writeFileSync(path, '{ not json');
    recordRateLimit(home, live(0.2), NOW);
    assert.equal(cacheOf(home).parsed.fiveHour.usedPercent, 20);
  }));

test('claude usage: a live event clears an older probe failure', () =>
  withHome(async home => {
    const failure = join(home, 'cache', 'claude-usage.failure.json');
    mkdirSync(join(home, 'cache'), { recursive: true });
    writeFileSync(
      failure,
      JSON.stringify({ takenAt: NOW - 1000, ok: false, raw: 'network', parsed: null })
    );
    recordRateLimit(home, live(0.3), NOW);
    assert.equal(existsSync(failure), false);
  }));

test('claude usage: live updates and probe writes share a short snapshot write lock', () =>
  withHome(async home => {
    const path = join(home, 'cache', 'claude-usage.json');
    const lock = `${path}.write`;
    mkdirSync(join(home, 'cache'), { recursive: true });
    recordRateLimit(home, live(0.1, 0.4), NOW);
    // Another process holds the lock: the event is skipped within the wait, not written past it.
    writeFileSync(lock, 'other-process');
    const started = Date.now();
    recordRateLimit(home, live(0.9), NOW + 1000);
    assert.ok(Date.now() - started < 2000);
    assert.equal(cacheOf(home).parsed.fiveHour.usedPercent, 10);
    // A probe finishing under the held lock returns its result without writing it.
    const probed = await getClaudeUsage({
      run: async () => wrapper(fixture('claude-usage.txt')),
      now: NOW + 3_600_000,
      usageCache: options(home),
    });
    assert.equal(probed?.ok, true);
    assert.equal(cacheOf(home).takenAt, NOW, 'the held lock kept the probe from writing');
    // A lock abandoned by a crashed holder is reclaimed after it goes stale.
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    recordRateLimit(home, live(0.7), NOW + 2000);
    assert.equal(cacheOf(home).parsed.fiveHour.usedPercent, 70);
    assert.equal(cacheOf(home).parsed.weekly.usedPercent, 40);
    assert.equal(existsSync(lock), false, 'the writer releases the lock');
  }));

test('claude usage: recordRateLimit throttles unchanged non-rejected updates for 30 s', () =>
  withHome(async home => {
    const t0 = NOW;
    recordRateLimit(home, live(0.2, 0.5), t0);
    assert.equal(cacheOf(home).takenAt, t0);
    // Identical values within 30 s do not rewrite.
    recordRateLimit(home, live(0.2, 0.5), t0 + 10_000);
    assert.equal(cacheOf(home).takenAt, t0);
    recordRateLimit(home, live(0.2, 0.5), t0 + 29_999);
    assert.equal(cacheOf(home).takenAt, t0);
    // At 30 s, identical values write again.
    recordRateLimit(home, live(0.2, 0.5), t0 + 30_000);
    assert.equal(cacheOf(home).takenAt, t0 + 30_000);
    // A changed value writes immediately.
    recordRateLimit(home, live(0.25, 0.5), t0 + 31_000);
    assert.equal(cacheOf(home).takenAt, t0 + 31_000);
    // A rejected limit writes immediately even when values repeat within 30 s.
    const rejected: RateLimitInfo = {
      status: 'rejected',
      unifiedWindows: {
        five_hour: { utilization: 1, resetsAt: 1795594200, status: 'rejected' },
      },
    };
    recordRateLimit(home, rejected, t0 + 32_000);
    assert.equal(cacheOf(home).takenAt, t0 + 32_000);
    recordRateLimit(home, rejected, t0 + 33_000);
    assert.equal(cacheOf(home).takenAt, t0 + 33_000);
  }));
