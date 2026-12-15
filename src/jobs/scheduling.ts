import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JobMeta, UsagePoolLookup } from './connector.js';

/**
 * Advisory scheduling. Nothing here blocks or delays a launch: every reader fails open and every
 * function returns text or numbers for the caller to weigh. Connectors declare default pools, which
 * `models.json` in the agents-jobs home can override; observed usage comes from the shared connector caches.
 */

export interface Pool {
  name: string;
  models: string[];
  windows: string[];
}
export interface JobUsage {
  category?: string;
  model?: string;
  effort?: string;
  pools: string[];
  released?: boolean;
}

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
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
};
const globToRegExp = (pattern: string) =>
  new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
const matches = (pattern: string, model: string) =>
  globToRegExp(pattern).test(model) || (pattern.endsWith('-*') && model === pattern.slice(0, -2));

function parsePools(models: any): Pool[] {
  const pools = models?.pools;
  if (!pools || typeof pools !== 'object') return [];
  return Object.entries<any>(pools).map(([name, value]) => ({
    name,
    models: Array.isArray(value?.models) ? value.models.map(String) : [],
    windows: Array.isArray(value?.windows) ? value.windows.map(String) : [],
  }));
}

/** One read of `models.json`: its pools, and the connector defaults whose names it does not define. */
function loadPools(
  home: string,
  sources: UsagePoolLookup
): { configured: Pool[]; defaults: Pool[] } {
  const configured = parsePools(readJson(join(home, 'models.json')));
  const taken = new Set(configured.map(pool => pool.name));
  const defaults = Array.from(sources).flatMap(([name, { models, windows }]) =>
    !taken.has(name) && models && windows
      ? [{ name, models: [...models], windows: [...windows] }]
      : []
  );
  return { configured, defaults };
}

/** Configured pools, then the connector defaults whose names `models.json` does not define. */
export function readPools(home: string, sources: UsagePoolLookup): Pool[] {
  const { configured, defaults } = loadPools(home, sources);
  return [...configured, ...defaults];
}

/** The registry's first `frontier-review` model for a connector, so health needs no code change when models move on. */
export function registryReviewModel(home: string, connector: string): string | undefined {
  const entry = readJson(join(home, 'models.json'))?.categories?.['frontier-review']?.[connector];
  const model = Array.isArray(entry) ? entry[0] : entry;
  return typeof model === 'string' && model ? model : undefined;
}

/** Prefer declared pools for model matches. A model-less launch uses the pool named for its connector. */
export function poolsFor(
  home: string,
  sources: UsagePoolLookup,
  connector: string,
  model?: string
): Pool[] {
  return resolvePools(loadPools(home, sources), sources, connector, model);
}

function resolvePools(
  { configured, defaults }: { configured: Pool[]; defaults: Pool[] },
  sources: UsagePoolLookup,
  connector: string,
  model?: string
): Pool[] {
  if (!model) return [...configured, ...defaults].filter(pool => pool.name === connector);
  // Configured pools the connector declares win, then configured pools named for it (`claude-team`),
  // then its remaining defaults, then any other configured match. A pool another connector declares
  // never applies to this connector, so a `*` override of one connector cannot capture another's models.
  const declared = (pool: Pool) => sources.get(pool.name)?.connectorId === connector;
  const named = (pool: Pool) => pool.name === connector || pool.name.startsWith(`${connector}-`);
  const hits = (pool: Pool) => pool.models.some(pattern => matches(pattern, model));
  const foreign = (pool: Pool) => {
    const owner = sources.get(pool.name)?.connectorId;
    return owner !== undefined && owner !== connector;
  };
  const found =
    configured.filter(declared).find(hits) ??
    configured.filter(named).find(hits) ??
    defaults.filter(declared).find(hits) ??
    configured.filter(pool => !foreign(pool)).find(hits);
  return found ? [found] : [];
}

/**
 * Names of the pools a connector's usage report covers, from one read of `models.json`: pools the connector
 * declares, pools named for it, and the pool each of its registry models resolves to, as a launch would.
 */
export function poolNamesFor(home: string, sources: UsagePoolLookup, connector: string): string[] {
  const loaded = loadPools(home, sources);
  const categories = readJson(join(home, 'models.json'))?.categories;
  const models = new Set<string>();
  if (categories && typeof categories === 'object') {
    for (const category of Object.values<any>(categories)) {
      const entry = category?.[connector];
      for (const model of Array.isArray(entry) ? entry : [entry])
        if (typeof model === 'string' && model) models.add(model);
    }
  }
  const names = new Set<string>();
  for (const pool of [...loaded.configured, ...loaded.defaults])
    if (
      sources.get(pool.name)?.connectorId === connector ||
      pool.name === connector ||
      pool.name.startsWith(`${connector}-`)
    )
      names.add(pool.name);
  for (const model of models)
    for (const pool of resolvePools(loaded, sources, connector, model)) names.add(pool.name);
  return [...names];
}

const windowKey = (window: string) =>
  window === '5h' ? 'fiveHour' : window === 'weekly' ? 'weekly' : undefined;

/** Raw cached window for a pool, or undefined when no source exists. */
function cachedWindow(
  home: string,
  sources: UsagePoolLookup,
  pool: string,
  window: string
): { usedPercent: number; resetsAt: number; takenAt: number } | undefined {
  const key = windowKey(window);
  if (!key) return undefined;
  const source = sources.get(pool);
  if (!source) return undefined;
  const snapshot = readJson(join(home, 'cache', `${source.cache}-usage.json`));
  if (!snapshot?.parsed || !Number.isFinite(snapshot.takenAt)) return undefined;
  const parsed = snapshot.parsed;
  const win = source.window ? source.window(parsed, key) : parsed[key];
  if (!win || !Number.isFinite(win.usedPercent) || !Number.isFinite(win.resetsAt)) return undefined;
  return { usedPercent: win.usedPercent, resetsAt: win.resetsAt, takenAt: snapshot.takenAt };
}

export function observe(
  home: string,
  sources: UsagePoolLookup,
  pool: string,
  window: string,
  now = Date.now()
): Observation {
  const win = cachedWindow(home, sources, pool, window);
  if (!win) return { state: 'unavailable' };
  const base = {
    snapshotAgeSec: Math.max(0, Math.round((now - win.takenAt) / 1000)),
    resetsAt: win.resetsAt,
    takenAt: win.takenAt,
  };
  if (win.resetsAt * 1000 <= now)
    return { state: 'unknown — reset passed', lastObservedPercent: win.usedPercent, ...base };
  const minutes = Math.floor((win.resetsAt * 1000 - now) / 60000);
  return {
    state: 'ok',
    usedPercent: win.usedPercent,
    resetIn: `in ${Math.floor(minutes / 60)}h ${minutes % 60}m`,
    ...base,
  };
}

/** Builds the advisory label and pool record. Never throws. */
export function stampUsage(
  home: string,
  sources: UsagePoolLookup,
  job: Pick<JobMeta, 'connector' | 'model' | 'effort'>,
  category?: string
): JobUsage {
  let pools: string[] = [];
  try {
    pools = poolsFor(home, sources, job.connector, job.model).map(pool => pool.name);
  } catch {
    /* Malformed pools must never fail a launch. */
  }
  return { category, model: job.model, effort: job.effort, pools };
}

const isActive = (job: JobMeta) =>
  !!job.usage &&
  !job.usage.released &&
  (job.state === 'queued' || job.state === 'running' || !!job.reserved);

/** Advisory summary per pool window. `proposed` is the job about to start (already included in `jobs`). */
export function advisory(
  home: string,
  sources: UsagePoolLookup,
  jobs: JobMeta[],
  poolNames: string[],
  proposed?: JobMeta,
  now = Date.now()
) {
  const pools = readPools(home, sources).filter(pool => poolNames.includes(pool.name));
  const warnings: string[] = [];
  const windows = pools.flatMap(pool =>
    pool.windows.map(window => {
      const observed = observe(home, sources, pool.name, window, now);
      const active = jobs.filter(
        job => isActive(job) && job.usage!.pools.includes(pool.name) && job.id !== proposed?.id
      );
      const label = `${pool.name} ${window}`;
      if (observed.state === 'unknown — reset passed')
        warnings.push(
          `${label}: observed usage unknown — reset passed (last read ${observed.lastObservedPercent}% before the reset).`
        );
      else if (observed.state === 'unavailable')
        warnings.push(`${label}: no usage snapshot for this pool.`);
      else if ((observed.snapshotAgeSec ?? 0) > 1800)
        warnings.push(
          `${label}: snapshot is ${Math.round(observed.snapshotAgeSec! / 60)} min old.`
        );
      return {
        pool: pool.name,
        window,
        observed,
        activeJobs: active.length,
      };
    })
  );
  return {
    note: 'Advisory only; launches are never blocked. Active jobs are counts per pool window, with no cost projection.',
    windows,
    warnings,
  };
}

/** Releases a settled job from the advisory active count. */
export function finishUsage(job: JobMeta): JobUsage | undefined {
  return job.usage && !job.usage.released ? { ...job.usage, released: true } : job.usage;
}
