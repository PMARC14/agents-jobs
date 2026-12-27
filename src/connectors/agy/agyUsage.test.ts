import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  rmSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  agyUsageEnv,
  assertSignInReachable,
  computeAgyUsage,
  fetchAgyQuota,
  getAgyUsage,
  isUnauthenticated,
  parseAgyQuota,
} from './agyUsage.js';

const NOW = Date.parse('2026-10-31T18:00:00Z');
const bucket = (id: string, window: string, remaining: number, reset: string) => ({
  id,
  window,
  remaining_fraction: remaining,
  reset_time: reset,
});
const usageJson = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: 'tsv',
  usage: { total_tokens: 0 },
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            bucket('gemini-weekly', 'weekly', 0.7526, '2026-11-01T00:17:22Z'),
            bucket('gemini-5h', '5h', 0.9799, '2026-10-31T20:39:33Z'),
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            bucket('3p-weekly', 'weekly', 1, '2026-11-07T15:48:01Z'),
            bucket('3p-5h', '5h', 1, '2026-10-31T20:48:01Z'),
          ],
        },
      ],
    },
  },
});

test('parses /usage into used percentages, resets and a meter line', () => {
  const q = parseAgyQuota(usageJson, NOW);
  assert.equal(q.available, true);
  assert.equal(q.source, 'live');
  assert.equal(q.snapshotAt, new Date(NOW).toISOString());
  assert.equal(q.snapshotAgeSec, 0);
  assert.equal(q.meter, q.summary);
  assert.equal(q.groups[0].fiveHour?.resetsAt, Date.parse('2026-10-31T20:39:33Z') / 1000);
  assert.equal(q.groups[0].fiveHour?.resetAtIso, '2026-10-31T20:39:33.000Z');
  assert.equal(q.groups[0].fiveHour?.windowMinutes, 300);
  assert.equal(q.groups[0].fiveHour?.usedPercent, 2);
  assert.equal(q.groups[0].weekly?.usedPercent, 25);
  assert.equal(q.groups[0].fiveHour?.resetIn, 'in 2h 39m');
  assert.equal(q.groups.length, 2);
  assert.equal(q.summary, 'agy gem 5h 2% · wk 25% · 3p 5h 0% · wk 0%');
});

test('without a network agy is not asked, and the last numbers stay', async () => {
  const offline = async () => {
    throw new Error('getaddrinfo ENOTFOUND');
  };
  await assert.rejects(assertSignInReachable({}, offline), /no network/);
  await assert.rejects(
    assertSignInReachable({}, () => new Promise(() => {}), 20),
    /no network/
  );
  await assertSignInReachable({}, async () => 'found');
  await assertSignInReachable({ HTTPS_PROXY: 'http://proxy' }, offline);

  const dir = mkdtempSync(join(tmpdir(), 'agy-usage-'));
  try {
    const usageCache = { home: dir, onBattery: false };
    await fetchAgyQuota({ usageCache, run: async () => usageJson, now: NOW });
    const later = await fetchAgyQuota({
      usageCache,
      run: async () => {
        await assertSignInReachable({}, offline);
        return 'agy was started';
      },
      now: NOW + 900000,
    });
    assert.equal(later.available, true);
    assert.equal(later.groups[0].fiveHour?.usedPercent, 2);
    assert.equal(isUnauthenticated('agy /usage skipped: no network'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('failures are reported as unavailable', async () => {
  assert.equal(parseAgyQuota('not json').available, false);
  assert.equal(
    parseAgyQuota('{"status":"ERROR","response":"please sign in"}').reason,
    'please sign in'
  );
  const dir = mkdtempSync(join(tmpdir(), 'agy-usage-'));
  try {
    const opts = {
      usageCache: { home: dir, onBattery: false },
    };
    const failed = await fetchAgyQuota({
      ...opts,
      run: async () => {
        throw new Error('spawn agy ENOENT');
      },
    });
    assert.equal(failed.available, false);
    assert.match(failed.reason ?? '', /ENOENT/);
    assert.equal((await fetchAgyQuota({ ...opts, run: async () => 'garbage' })).available, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared cache caps refresh requests and writes nothing outside the agents-jobs cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-usage-'));
  try {
    let calls = 0;
    const run = async () => (calls++, usageJson);
    const options = { run, usageCache: { home: dir, onBattery: false } };
    await fetchAgyQuota({ ...options, now: NOW });
    const cached = await fetchAgyQuota({
      ...options,
      now: NOW + 1000,
      refresh: true,
    });
    assert.equal(calls, 1);
    assert.equal(cached.source, 'cache');
    assert.equal(cached.snapshotAgeSec, 1);
    assert.deepEqual(readdirSync(dir).sort(), ['cache']);
    await fetchAgyQuota({ ...options, now: NOW + 900000 });
    assert.equal(calls, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('optional tallies sum tokens per model from a fake store', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-store-'));
  try {
    const now = new Date('2026-10-31T18:00:00');
    const add = (id: string, connector: string, finishedAt: number, stdout: string, extra = {}) => {
      mkdirSync(join(home, 'jobs', id), { recursive: true });
      writeFileSync(
        join(home, 'jobs', id, 'meta.json'),
        JSON.stringify({ id, connector, finishedAt, ...extra })
      );
      writeFileSync(join(home, 'jobs', id, 'stdout'), stdout);
    };
    const run = (model: string, tokens: number) =>
      JSON.stringify({ event: 'init', conversation_id: 'c', init: { model } }) +
      '\n' +
      JSON.stringify({
        event: 'result',
        result: { usage: { total_tokens: tokens } },
      }) +
      '\n';
    add('a', 'agy', now.getTime() - 3600000, run('m1', 100));
    add('b', 'agy', now.getTime() - 3600000, run('m1', 50));
    add('c', 'agy', now.getTime() - 8 * 3600000, run('m2', 7));
    add('d', 'codex', now.getTime() - 3600000, run('m1', 999));
    add('e', 'agy', now.getTime() - 1800000, '', {
      reason: 'usage_limit',
      resetAt: Date.parse('2026-10-31T23:00:00Z'),
      error: 'quota',
    });
    const report = computeAgyUsage(now, { AGENTS_JOBS_HOME: home });
    assert.deepEqual(report.last5h, { m1: { jobs: 2, totalTokens: 150 } });
    assert.deepEqual(report.today.m1, { jobs: 2, totalTokens: 150 });
    assert.equal(report.lastUsageLimit?.jobId, 'e');
    assert.equal(report.lastUsageLimit?.resetAt, '2026-10-31T23:00:00.000Z');
    assert.deepEqual(computeAgyUsage(now, { AGENTS_JOBS_HOME: join(home, 'missing') }).today, {});
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('negative sign-in results expire after 60s and re-probe immediately on explicit agy_usage call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-neg-'));
  try {
    let now = 1000000;
    let calls = 0;
    const run = async () => {
      calls++;
      return 'AGY_ERROR: {"status":"UNAUTHENTICATED","short_error":"not signed in"}';
    };
    // 1. Initial probe returns signed out and caches
    const res1 = await getAgyUsage({ run, now, usageCache: { home: dir } });
    assert.equal(res1?.ok, false);
    assert.equal(calls, 1);

    // 2. Probing at 30s (under 60s) reuses the negative cache
    now += 30000;
    const res2 = await getAgyUsage({ run, now, usageCache: { home: dir } });
    assert.equal(res2?.ok, false);
    assert.equal(calls, 1);

    // 3. Explicit call re-probes immediately even before 60s
    const resExplicit = await getAgyUsage({
      run,
      now,
      explicit: true,
      usageCache: { home: dir },
    });
    assert.equal(resExplicit?.ok, false);
    assert.equal(calls, 2);

    // 4. Another call within 60s of the second probe reuses the cache
    now += 30000;
    const res3 = await getAgyUsage({ run, now, usageCache: { home: dir } });
    assert.equal(res3?.ok, false);
    assert.equal(calls, 2);

    // 5. Advancing past 60s expires the negative cache and re-probes
    now += 31000; // now is 61s past the second probe
    const res4 = await getAgyUsage({ run, now, usageCache: { home: dir } });
    assert.equal(res4?.ok, false);
    assert.equal(calls, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('probes and helper calls turn off the agy background updater, which opens console windows', () => {
  const env = agyUsageEnv({ PATH: 'p', AGY_CLI_DISABLE_AUTO_UPDATE: '0' });
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(env.AGENTS_JOBS_PROBE, '1');
});
