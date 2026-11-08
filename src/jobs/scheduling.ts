import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JobMeta } from './connector.js';
import { atomicWrite } from './store.js';

/**
 * Advisory scheduling. Nothing here blocks or delays a launch: every reader fails open and every
 * function returns text or numbers for the caller to weigh. Pools come from `models.json` in the
 * agent-jobs home; observed usage comes from the shared connector caches.
 */

export interface Pool { name: string; models: string[]; windows: string[] }
export interface SnapRef { pool: string; window: string; usedPercent: number; resetsAt: number; takenAt: number }
export type Commitment = number | 'unknown';
export interface JobUsage {
  category?: string;
  model?: string;
  effort?: string;
  pools: string[];
  /** Estimate key: category|model|effort. */
  key: string;
  start?: SnapRef[];
  end?: SnapRef[];
  /** Estimated percentage points per `pool:window`, or `unknown`. */
  commitments: Record<string, Commitment>;
  released?: boolean;
  learned?: 'isolated' | 'aggregate' | 'none';
}

interface Stat { n: number; min: number; max: number; sum: number }
interface Estimates {
  learned: Record<string, Record<string, Stat>>;
  aggregate: { key: string; pool: string; window: string; delta: number; jobs: string[]; at: number }[];
}
export interface Estimate { percent: number | 'unknown'; confidence: 'unknown' | 'provisional' | 'moderate'; samples: number; range?: [number, number] }
export interface Observation {
  state: 'ok' | 'unknown — reset passed' | 'unavailable';
  usedPercent?: number;
  lastObservedPercent?: number;
  snapshotAgeSec?: number;
  resetsAt?: number;
  resetIn?: string;
  takenAt?: number;
}

const readJson = (path: string): any => {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; }
};
const globToRegExp = (pattern: string) =>
  new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
const matches = (pattern: string, model: string) =>
  globToRegExp(pattern).test(model) || (pattern.endsWith('-*') && model === pattern.slice(0, -2));

export function readPools(home: string): Pool[] {
  const pools = readJson(join(home, 'models.json'))?.pools;
  if (!pools || typeof pools !== 'object') return [];
  return Object.entries<any>(pools).map(([name, value]) => ({
    name,
    models: Array.isArray(value?.models) ? value.models.map(String) : [],
    windows: Array.isArray(value?.windows) ? value.windows.map(String) : [],
  }));
}

/** Pools whose model patterns match; with no model, the connector's own pool. */
export function poolsFor(home: string, connector: string, model?: string): Pool[] {
  const pools = readPools(home);
  if (!model) return pools.filter(pool => pool.name === connector);
  const found = pools.find(pool => pool.models.some(pattern => matches(pattern, model)));
  return found ? [found] : [];
}

const AGY_GROUPS: Record<string, string> = { gemini: 'gem', argon: 'argon', 'claude-gpt': '3p' };
const windowKey = (window: string) => (window === '5h' ? 'fiveHour' : window === 'weekly' ? 'weekly' : undefined);

/** Raw cached window for a pool, or undefined when no source exists (e.g. native Claude). */
function cachedWindow(home: string, pool: string, window: string): { usedPercent: number; resetsAt: number; takenAt: number } | undefined {
  const key = windowKey(window);
  if (!key) return undefined;
  const source = pool === 'codex' ? 'codex' : pool.startsWith('agy-') ? 'agy' : undefined;
  if (!source) return undefined;
  const snapshot = readJson(join(home, 'cache', `${source}-usage.json`));
  if (!snapshot?.parsed || !Number.isFinite(snapshot.takenAt)) return undefined;
  const parsed = snapshot.parsed;
  const win = source === 'codex'
    ? parsed[key]
    : (Array.isArray(parsed.groups) ? parsed.groups : []).find((group: any) => group?.short === AGY_GROUPS[pool.slice(4)])?.[key];
  if (!win || !Number.isFinite(win.usedPercent) || !Number.isFinite(win.resetsAt)) return undefined;
  return { usedPercent: win.usedPercent, resetsAt: win.resetsAt, takenAt: snapshot.takenAt };
}

export function observe(home: string, pool: string, window: string, now = Date.now()): Observation {
  const win = cachedWindow(home, pool, window);
  if (!win) return { state: 'unavailable' };
  const base = { snapshotAgeSec: Math.max(0, Math.round((now - win.takenAt) / 1000)), resetsAt: win.resetsAt, takenAt: win.takenAt };
  if (win.resetsAt * 1000 <= now) return { state: 'unknown — reset passed', lastObservedPercent: win.usedPercent, ...base };
  const minutes = Math.floor((win.resetsAt * 1000 - now) / 60000);
  return { state: 'ok', usedPercent: win.usedPercent, resetIn: `in ${Math.floor(minutes / 60)}h ${minutes % 60}m`, ...base };
}

/** Snapshot references for a job's pools and windows; windows without a usable observation are skipped. */
export function snapshotRefs(home: string, pools: Pool[], now = Date.now()): SnapRef[] {
  const refs: SnapRef[] = [];
  for (const pool of pools) for (const window of pool.windows) {
    const win = cachedWindow(home, pool.name, window);
    if (win && win.resetsAt * 1000 > now) refs.push({ pool: pool.name, window, ...win });
  }
  return refs;
}

const estimatesPath = (home: string) => join(home, 'usage-estimates.json');
function readEstimates(home: string): Estimates {
  const value = readJson(estimatesPath(home));
  return { learned: value?.learned ?? {}, aggregate: Array.isArray(value?.aggregate) ? value.aggregate : [] };
}

export function estimateFor(home: string, key: string, pool: string, window: string): Estimate {
  const stat = readEstimates(home).learned[key]?.[`${pool}:${window}`];
  if (!stat?.n) return { percent: 'unknown', confidence: 'unknown', samples: 0 };
  return {
    percent: Math.round((stat.sum / stat.n) * 10) / 10,
    confidence: stat.n >= 3 ? 'moderate' : 'provisional',
    samples: stat.n,
    range: [stat.min, stat.max],
  };
}

/** Builds the usage record stored on a new job. Never throws. */
export function stampUsage(home: string, job: Pick<JobMeta, 'connector' | 'model' | 'effort'>, category?: string, now = Date.now()): JobUsage {
  const key = `${category ?? '-'}|${job.model ?? '-'}|${job.effort ?? '-'}`;
  try {
    const pools = poolsFor(home, job.connector, job.model);
    const commitments: Record<string, Commitment> = {};
    for (const pool of pools) for (const window of pool.windows) commitments[`${pool.name}:${window}`] = estimateFor(home, key, pool.name, window).percent;
    return { category, model: job.model, effort: job.effort, pools: pools.map(pool => pool.name), key, start: snapshotRefs(home, pools, now), commitments };
  } catch {
    // Malformed pool or cache files must never fail a launch: stamp an empty, advisory-free record.
    return { category, model: job.model, effort: job.effort, pools: [], key, start: [], commitments: {} };
  }
}

const isActive = (job: JobMeta) => !!job.usage && !job.usage.released && (job.state === 'queued' || job.state === 'running' || !!job.reserved);

/** Advisory summary per pool window. `proposed` is the job about to start (already included in `jobs`). */
export function advisory(home: string, jobs: JobMeta[], poolNames: string[], proposed?: JobMeta, now = Date.now()) {
  const pools = readPools(home).filter(pool => poolNames.includes(pool.name));
  const warnings: string[] = [];
  const windows = pools.flatMap(pool => pool.windows.map(window => {
    const observed = observe(home, pool.name, window, now);
    const active = jobs.filter(job => isActive(job) && job.usage!.pools.includes(pool.name) && job.id !== proposed?.id);
    const known = active.map(job => job.usage!.commitments[`${pool.name}:${window}`]).filter((value): value is number => typeof value === 'number');
    const unknownJobs = active.length - known.length;
    const committed = Math.round(known.reduce((sum, value) => sum + value, 0) * 10) / 10;
    const estimate = proposed?.usage?.pools.includes(pool.name) ? estimateFor(home, proposed.usage.key, pool.name, window) : undefined;
    const label = `${pool.name} ${window}`;
    if (observed.state === 'unknown — reset passed') warnings.push(`${label}: observed usage unknown — reset passed (last read ${observed.lastObservedPercent}% before the reset).`);
    else if (observed.state === 'unavailable') warnings.push(`${label}: no usage snapshot for this pool.`);
    else if ((observed.snapshotAgeSec ?? 0) > 1800) warnings.push(`${label}: snapshot is ${Math.round(observed.snapshotAgeSec! / 60)} min old.`);
    if (observed.usedPercent !== undefined) {
      const projected = observed.usedPercent + committed + (typeof estimate?.percent === 'number' ? estimate.percent : 0);
      if (projected >= 90) warnings.push(`${label}: observed ${observed.usedPercent}% plus commitments and this job's estimate may reach about ${Math.round(projected)}% (conservative; commitments can double-count usage already observed).`);
    }
    if (estimate?.percent === 'unknown') warnings.push(`${label}: no learned cost for this category/model/effort; estimate unknown.`);
    return {
      pool: pool.name,
      window,
      observed,
      activeCommitmentsPercent: committed,
      activeJobs: active.length,
      unknownCostJobs: unknownJobs,
      ...(estimate ? { proposedEstimate: estimate } : {}),
    };
  }));
  return {
    note: 'Advisory only; launches are never blocked. Commitments are conservative extra exposure and may double-count usage already observed.',
    windows,
    warnings,
  };
}

/**
 * Records an end snapshot, releases the commitment and learns from isolated same-window deltas.
 * Must run under the machine-wide lock (it rewrites the estimates file). Never throws.
 */
export function finishUsage(home: string, job: JobMeta, others: JobMeta[], now = Date.now()): JobUsage | undefined {
  const usage = job.usage;
  if (!usage || usage.released) return usage;
  const pools = readPools(home).filter(pool => usage.pools.includes(pool.name));
  const end = snapshotRefs(home, pools, now);
  const out: JobUsage = { ...usage, end, released: true, learned: 'none' };
  try {
    const startedAt = job.startedAt ?? job.createdAt;
    const finishedAt = job.finishedAt ?? now;
    const estimates = readEstimates(home);
    let changed = false;
    for (const before of usage.start ?? []) {
      const after = end.find(ref => ref.pool === before.pool && ref.window === before.window);
      // Same window (no reset crossed), non-negative delta, both snapshots taken around the run.
      if (!after || after.resetsAt !== before.resetsAt || after.takenAt < finishedAt || before.takenAt > startedAt + 120000 || startedAt - before.takenAt > 120000) continue;
      const delta = after.usedPercent - before.usedPercent;
      if (delta < 0 || job.state === 'paused') continue;
      // Anyone running between the two snapshots, not only during the job, can have moved the usage.
      const from = Math.min(startedAt, before.takenAt);
      const to = Math.max(finishedAt, after.takenAt);
      const overlapping = others.filter(other => other.id !== job.id && other.usage?.pools.includes(before.pool) &&
        other.startedAt !== undefined && other.startedAt <= to && (other.finishedAt ?? Infinity) >= from);
      const slot = `${before.pool}:${before.window}`;
      if (overlapping.length) {
        estimates.aggregate = [...estimates.aggregate, { key: usage.key, pool: before.pool, window: before.window, delta, jobs: [job.id, ...overlapping.map(other => other.id)], at: now }].slice(-100);
        out.learned = out.learned === 'isolated' ? 'isolated' : 'aggregate';
      } else {
        const stats = (estimates.learned[usage.key] ??= {});
        const stat = (stats[slot] ??= { n: 0, min: delta, max: delta, sum: 0 });
        stat.n++; stat.sum += delta; stat.min = Math.min(stat.min, delta); stat.max = Math.max(stat.max, delta);
        out.learned = 'isolated';
      }
      changed = true;
    }
    if (changed) atomicWrite(estimatesPath(home), JSON.stringify(estimates));
  } catch { /* Learning is best effort. */ }
  return out;
}
