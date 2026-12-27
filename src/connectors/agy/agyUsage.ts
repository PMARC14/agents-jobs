import { getUsage, type UsageCacheOptions } from '../../jobs/usage-cache.js';
import { usageWindow, type UsageWindow as CommonUsageWindow } from '../../jobs/usage.js';
import { lookup } from 'dns/promises';
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { spawnCommand } from '../../server/processSpawner.js';
import { probeEnv } from '../../jobs/worker-env.js';
import { AGY_ENV_PASSTHROUGH, AGY_NO_AUTO_UPDATE } from './constants.js';

// ---------------------------------------------------------------------------
// Official quota: `agy -p /usage --output-format json`
// ---------------------------------------------------------------------------

export interface UsageWindow extends CommonUsageWindow {
  /** Compatibility alias for resetAtIso. */
  resetAt: string;
  resetIn: string;
}

export interface UsageGroup {
  name: string;
  short: string;
  fiveHour?: UsageWindow;
  weekly?: UsageWindow;
}

export interface AgyQuota {
  available: boolean;
  reason?: string;
  source: 'live' | 'cache';
  snapshotAt?: string;
  snapshotAgeSec?: number;
  meter?: string;
  /** Compatibility aliases: takenAt is epoch seconds; summary is meter. */
  takenAt?: number;
  groups: UsageGroup[];
  summary?: string;
}

const shortName = (name: string): string =>
  /gemini/i.test(name)
    ? 'gem'
    : /claude|gpt/i.test(name)
      ? '3p'
      : name.toLowerCase().replace(/\W+/g, '-');

/** Parse the JSON printed by `agy -p /usage --output-format json`. */
export function parseAgyQuota(raw: string, now = Date.now()): AgyQuota {
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    return {
      available: false,
      source: 'live',
      reason: 'agy /usage did not return JSON',
      groups: [],
    };
  }
  const rawGroups = data?.command?.data?.groups;
  if (!Array.isArray(rawGroups)) {
    const why =
      typeof data?.response === 'string' && data.response.trim()
        ? data.response.trim().slice(0, 300)
        : 'no usage groups in agy output (sign in again?)';
    return { available: false, source: 'live', reason: why, groups: [] };
  }
  const groups: UsageGroup[] = [];
  for (const g of rawGroups) {
    const name = String(g?.name ?? '?');
    const group: UsageGroup = { name, short: shortName(name) };
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      const reset = Date.parse(b?.reset_time);
      if (typeof b?.remaining_fraction !== 'number' || Number.isNaN(reset)) continue;
      const window: UsageWindow = {
        ...usageWindow(
          Math.round((1 - b.remaining_fraction) * 100),
          reset / 1000,
          now,
          b.window === '5h' ? 300 : b.window === 'weekly' ? 10080 : undefined
        ),
        resetAt: new Date(reset).toISOString(),
      };
      if (b.window === '5h') group.fiveHour = window;
      else if (b.window === 'weekly') group.weekly = window;
    }
    if (group.fiveHour || group.weekly) groups.push(group);
  }
  if (!groups.length)
    return {
      available: false,
      source: 'live',
      reason: 'agy returned no quota buckets',
      groups,
    };
  const summary =
    'agy ' +
    groups
      .map(g =>
        [
          g.fiveHour ? `5h ${g.fiveHour.usedPercent}%` : '',
          g.weekly ? `wk ${g.weekly.usedPercent}%` : '',
        ]
          .filter(Boolean)
          .map((part, i) => (i === 0 ? `${g.short} ${part}` : part))
          .join(' · ')
      )
      .join(' · ');
  return {
    available: true,
    source: 'live',
    snapshotAt: new Date(now).toISOString(),
    snapshotAgeSec: 0,
    meter: summary,
    takenAt: Math.floor(now / 1000),
    groups,
    summary,
  };
}

export type UsageRunner = (timeoutMs: number) => Promise<string>;

/**
 * The probe's environment: the worker allowlist plus agy's own auth variables. AGENTS_JOBS_PROBE makes
 * the `agents` server agy loads from its global MCP config a zero-tool stub; agy's background updater stays off.
 */
export const agyUsageEnv = (base = process.env): NodeJS.ProcessEnv =>
  probeEnv(AGY_ENV_PASSTHROUGH, base, AGY_NO_AUTO_UPDATE);

const SIGN_IN_HOST = 'oauth2.googleapis.com';

/**
 * Throws while Google's sign-in host cannot be resolved, as in the first seconds after the PC wakes. agy
 * (1.6.4) then fails to renew its hourly token and opens the sign-in page, even in print mode. Behind a
 * proxy the local lookup says nothing, so it is skipped.
 */
export async function assertSignInReachable(
  env: NodeJS.ProcessEnv = process.env,
  resolveHost: (host: string) => Promise<unknown> = lookup,
  timeoutMs = 3000
): Promise<void> {
  if (env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      resolveHost(SIGN_IN_HOST),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('lookup timed out')), timeoutMs);
      }),
    ]);
  } catch {
    throw new Error('agy /usage skipped: no network');
  } finally {
    clearTimeout(timer);
  }
}

/** Spawns agy directly (no shell). Starts no model turn; takes about a second. */
const runAgyUsage: UsageRunner = async timeoutMs => {
  await assertSignInReachable();
  return new Promise((resolveRun, reject) => {
    const child = spawnCommand('agy', ['-p', '/usage', '--output-format', 'json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: agyUsageEnv(),
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('agy /usage timed out'));
    }, timeoutMs);
    child.stdout?.on('data', chunk => (out += chunk));
    child.stderr?.on('data', chunk => (err += chunk));
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolveRun(out || err);
    });
  });
};

export function isUnauthenticated(raw: string): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;

  for (const line of trimmed.split('\n')) {
    const t = line.trim();
    if (t.startsWith('AGY_ERROR:')) {
      try {
        const data = JSON.parse(t.slice('AGY_ERROR:'.length).trim());
        if (
          String(data?.status).toUpperCase() === 'UNAUTHENTICATED' ||
          data?.error_code === 401 ||
          data?.error_code === '401'
        ) {
          return true;
        }
        const text = `${data?.short_error ?? ''} ${data?.error ?? ''}`;
        if (
          /unauthenticated|not authenticated|sign[ -]?in|login|unauthorized|\b401\b/i.test(text)
        ) {
          return true;
        }
      } catch {
        /* fall through */
      }
    }
  }

  try {
    const data = JSON.parse(trimmed);
    if (
      String(data?.status).toUpperCase() === 'SUCCESS' ||
      data?.command?.data?.groups ||
      data?.groups ||
      data?.quotaGroups ||
      data?.quota_groups
    ) {
      return false;
    }
    if (
      String(data?.status).toUpperCase() === 'UNAUTHENTICATED' ||
      data?.error_code === 401 ||
      data?.error_code === '401' ||
      data?.code === 401
    ) {
      return true;
    }
    const text = `${data?.response ?? ''} ${data?.error ?? ''} ${data?.message ?? ''} ${data?.short_error ?? ''}`;
    if (/unauthenticated|not authenticated|sign[ -]?in|login|unauthorized|\b401\b/i.test(text)) {
      return true;
    }
    return false;
  } catch {
    /* not JSON */
  }

  if (
    /unauthenticated|not authenticated|not signed in|please sign in|sign in again|\b401\b/i.test(
      trimmed
    )
  ) {
    return true;
  }

  return false;
}

export interface FetchUsageOptions {
  /** Compatibility flag: the shared cache and failure backoff always apply. */
  refresh?: boolean;
  /** Explicit tool invocation (e.g. agy_usage tool): re-probes unauthenticated results immediately. */
  explicit?: boolean;
  /** Background refresh: skips the unauthenticated re-probe block, so cached failures keep their normal interval and backoff. */
  automatic?: boolean;
  run?: UsageRunner;
  now?: number;
  usageCache?: UsageCacheOptions;
}

/** Every caller shares one probe, cache, and failure/battery backoff. */
export async function getAgyUsage(options: FetchUsageOptions = {}) {
  const home = resolve(
    options.usageCache?.home ?? process.env.AGENTS_JOBS_HOME ?? join(homedir(), '.agents-jobs')
  );
  const cacheFile = join(home, 'cache', 'agy-usage.json');
  const now = options.now ?? (options.usageCache?.now ? options.usageCache.now() : Date.now());

  let force = options.usageCache?.force;
  // A failed probe after a good one is kept in agy-usage.failure.json; check both.
  for (const cacheFile of options.automatic
    ? []
    : [join(home, 'cache', 'agy-usage.failure.json'), join(home, 'cache', 'agy-usage.json')])
    if (existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
        if (
          cached?.ok === false &&
          isUnauthenticated(typeof cached.raw === 'string' ? cached.raw : '')
        ) {
          // Negative sign-in results expire after 60 s; the automatic path keeps the file so
          // concurrent readers see "signed out" until the new probe replaces it. An explicit
          // agy_usage call (the user just signed in) must skip the 60 s probe gap, so it clears it.
          if (options.explicit) {
            try {
              unlinkSync(cacheFile);
            } catch {
              /* ignore */
            }
            force = true;
          } else if (now - cached.takenAt >= 60000) force = true;
        }
      } catch {
        /* ignore */
      }
    }

  return getUsage<AgyQuota>(
    'agy',
    async () => {
      const raw = await (options.run ?? runAgyUsage)(15000);
      const parsed = parseAgyQuota(raw, now);
      return { ok: parsed.available, raw, parsed };
    },
    {
      ...options.usageCache,
      force,
      ...(options.now === undefined ? {} : { now: () => now }),
    }
  );
}

export async function fetchAgyQuota(options: FetchUsageOptions = {}): Promise<AgyQuota> {
  const now = options.now ?? Date.now();
  let probed = false;
  const snapshot = await getAgyUsage({
    ...options,
    run: async timeout => {
      probed = true;
      return (options.run ?? runAgyUsage)(timeout);
    },
  });
  const quota: AgyQuota = snapshot?.parsed
    ? structuredClone(snapshot.parsed)
    : {
        available: false,
        source: 'cache',
        reason:
          typeof snapshot?.raw === 'string' ? snapshot.raw : 'No shared usage snapshot available',
        groups: [],
      };
  quota.source = probed ? 'live' : 'cache';
  if (quota.snapshotAt)
    quota.snapshotAgeSec = Math.max(0, Math.round((now - Date.parse(quota.snapshotAt)) / 1000));
  for (const group of quota.groups) {
    for (const window of [group.fiveHour, group.weekly]) {
      if (window)
        Object.assign(
          window,
          usageWindow(
            window.usedPercent,
            Date.parse(window.resetAt) / 1000,
            now,
            window.windowMinutes
          )
        );
    }
  }
  return quota;
}

// ---------------------------------------------------------------------------
// Optional extra: token tallies from the shared job store (local files only)
// ---------------------------------------------------------------------------

export interface ModelUsage {
  jobs: number;
  totalTokens: number;
}

export interface AgyTallies {
  note: string;
  today: Record<string, ModelUsage>;
  last5h: Record<string, ModelUsage>;
  lastUsageLimit?: {
    jobId: string;
    model?: string;
    at: string;
    resetAt?: string;
    error?: string;
  };
}

const AGY_TALLY_NOTE =
  'Token tallies are best-effort sums from agy jobs in the shared agents-jobs store; they do not count agy runs made outside these job tools.';

function jobsHome(env: NodeJS.ProcessEnv): string {
  return resolve(env.AGENTS_JOBS_HOME || join(homedir(), '.agents-jobs'));
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

export function computeAgyUsage(
  now = new Date(),
  env: NodeJS.ProcessEnv = process.env
): AgyTallies {
  const jobsDir = join(jobsHome(env), 'jobs');
  const report: AgyTallies = { note: AGY_TALLY_NOTE, today: {}, last5h: {} };
  if (!existsSync(jobsDir)) return report;
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const fiveHoursAgo = now.getTime() - 5 * 3600 * 1000;
  let latestLimit: number | undefined;
  for (const id of readdirSync(jobsDir)) {
    const dir = join(jobsDir, id);
    const meta = readJson(join(dir, 'meta.json'));
    if (!meta || meta.connector !== 'agy') continue;
    const at: number = meta.finishedAt ?? meta.updatedAt ?? meta.createdAt ?? 0;
    let model: string | undefined = meta.model;
    let tokens = 0;
    try {
      for (const line of readFileSync(join(dir, 'stdout'), 'utf8').split('\n')) {
        if (!line.startsWith('{')) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event?.event === 'init' && !model) model = event.init?.model;
        if (event?.event === 'result') {
          const total = event.result?.usage?.total_tokens;
          if (typeof total === 'number') tokens += total;
        }
      }
    } catch {
      /* missing stdout */
    }
    if (tokens > 0) {
      const key = model ?? 'unknown';
      for (const [bucket, since] of [
        [report.today, startOfDay.getTime()],
        [report.last5h, fiveHoursAgo],
      ] as const) {
        if (at < since) continue;
        const entry = (bucket[key] ??= { jobs: 0, totalTokens: 0 });
        entry.jobs += 1;
        entry.totalTokens += tokens;
      }
    }
    if (meta.reason === 'usage_limit' && (latestLimit ?? -1) < at) {
      latestLimit = at;
      report.lastUsageLimit = {
        jobId: meta.id ?? id,
        model: meta.pauseModel ?? meta.model,
        at: new Date(at).toISOString(),
        resetAt: meta.resetAt ? new Date(meta.resetAt).toISOString() : undefined,
        error: meta.error,
      };
    }
  }
  return report;
}
