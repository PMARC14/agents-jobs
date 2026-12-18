import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadPresets, type Preset } from './presets.js';

export interface JobsConfig {
  home: string;
  maxJobs: number;
  /** Maximum machine-wide job creations per 60-minute rolling window (0 disables). */
  maxLaunchesPerHour: number;
  wakeHold: boolean;
  /** When false, launch and advancing tools that omit wait return immediately. AGENTS_JOBS_WAIT=0|1 wins; unset returns immediately. */
  defaultWait?: boolean;
  /** Show a client its own connector's tools (claude_agent to Claude Code, and so on). Default false; AGENTS_JOBS_SHOW_SELF_CONNECTOR=0|1 wins. */
  showSelfConnector?: boolean;
  /** Client names (clientInfo.name, case-insensitive) that may only view jobs: launch, steer and stop tools are hidden and refused. */
  readOnlyClients?: string[];
  /** Minutes between CLI version/sign-in checks and usage probes (AC / battery). */
  usage?: { intervalMin?: number; batteryIntervalMin?: number };
  /** Terminal jobs older than this many days are pruned (startup and hourly). */
  retention?: { terminalDays?: number };
  retentionDays: number;
  /** Extra environment variable names allowed through to worker and verify processes. */
  workerEnv?: { allow: string[] };
  /** PR feedback defaults (`agent_pr_feedback`). */
  prFeedback?: {
    associations?: string[];
    includeAuthor?: boolean;
    maxRounds?: number;
    hosts?: string[];
  };
  /** Valid named launch presets from config.json `presets`; invalid ones are dropped. */
  presets?: Record<string, Preset>;
  /** Why presets were dropped at startup; reported in health.issues. */
  presetIssues?: string[];
  connectors: Record<
    string,
    {
      enabled?: boolean;
      defaultModel?: string | null;
      defaultTransport?: 'exec' | 'app-server';
      reviewModel?: string;
      requestOnlyModels?: string[];
      /** Delete the CLI's native conversation when retention prunes the last job record naming it. Default false (agy: connectors.agy.deleteConversations, or AGENTS_JOBS_AGY_DELETE_CONVERSATIONS=0|1). */
      deleteConversations?: boolean;
    }
  >;
}

let startup: JobsConfig | undefined;
/** The configuration this process started with. Managers keep it, so server-level handlers must too: a later edit or a half-written config.json takes effect on restart. */
export function startupConfig(): JobsConfig {
  if (!startup) {
    startup = readConfig();
    startupUsageIntervals();
  }
  return startup;
}

let startupIntervals: ReturnType<typeof usageIntervals> | undefined;
/** Usage cache intervals as of startup; the usage cache and version caches use these instead of rereading config.json on every probe. */
export function startupUsageIntervals() {
  return (startupIntervals ??= usageIntervals());
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): JobsConfig {
  const home = resolve(env.AGENTS_JOBS_HOME || join(homedir(), '.agents-jobs'));
  let config: Partial<JobsConfig> = {};
  try {
    config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const maxJobs = Number(env.AGENTS_JOBS_MAX ?? config.maxJobs ?? 8);
  if (!Number.isInteger(maxJobs) || maxJobs < 1)
    throw new Error('AGENTS_JOBS_MAX / maxJobs must be a positive integer');
  const rawMaxLaunches = env.AGENTS_JOBS_MAX_LAUNCHES_PER_HOUR ?? config.maxLaunchesPerHour ?? 40;
  const maxLaunchesPerHour =
    typeof rawMaxLaunches === 'string' && !rawMaxLaunches.trim() ? NaN : Number(rawMaxLaunches);
  if (!Number.isInteger(maxLaunchesPerHour) || maxLaunchesPerHour < 0)
    throw new Error(
      'AGENTS_JOBS_MAX_LAUNCHES_PER_HOUR / maxLaunchesPerHour must be a non-negative integer'
    );
  const retentionDays = Number(
    env.AGENTS_JOBS_RETENTION_DAYS ?? config.retention?.terminalDays ?? 7
  );
  if (!Number.isFinite(retentionDays) || retentionDays <= 0)
    throw new Error(
      'AGENTS_JOBS_RETENTION_DAYS / retention.terminalDays must be a positive number'
    );
  const rawWait: unknown = env.AGENTS_JOBS_WAIT?.trim()
    ? env.AGENTS_JOBS_WAIT.trim().toLowerCase()
    : config.defaultWait;
  let defaultWait: boolean | undefined;
  if (rawWait === undefined || rawWait === null) defaultWait = undefined;
  else if (rawWait === true || rawWait === '1' || rawWait === 'true') defaultWait = true;
  else if (rawWait === false || rawWait === '0' || rawWait === 'false') defaultWait = false;
  else
    throw new Error(
      'AGENTS_JOBS_WAIT must be 0, 1, true or false, and defaultWait must be a boolean'
    );
  const rawSelf = env.AGENTS_JOBS_SHOW_SELF_CONNECTOR?.trim().toLowerCase();
  const showSelfConnector = rawSelf
    ? rawSelf === '1' || rawSelf === 'true'
    : config.showSelfConnector === true;
  const readOnlyClients: unknown = config.readOnlyClients;
  if (
    readOnlyClients !== undefined &&
    (!Array.isArray(readOnlyClients) || readOnlyClients.some(name => typeof name !== 'string'))
  )
    throw new Error('readOnlyClients must be an array of client names');
  const connectors = config.connectors ?? {};
  const transport =
    env.AGENTS_JOBS_CODEX_TRANSPORT ?? connectors.codex?.defaultTransport ?? 'app-server';
  if (transport !== 'exec' && transport !== 'app-server')
    throw new Error(
      'AGENTS_JOBS_CODEX_TRANSPORT / connectors.codex.defaultTransport must be exec or app-server'
    );
  // Resolution order: environment, then config.json, then the connector's own default
  // (Connector.defaultTransport: app-server for Codex). exec stays selectable.
  if (
    env.AGENTS_JOBS_CODEX_TRANSPORT !== undefined ||
    connectors.codex?.defaultTransport !== undefined
  )
    connectors.codex = { ...connectors.codex, defaultTransport: transport };
  const fileDelete: unknown = connectors.agy?.deleteConversations;
  if (fileDelete !== undefined && typeof fileDelete !== 'boolean')
    throw new Error('connectors.agy.deleteConversations must be a boolean');
  const rawDelete: unknown =
    env.AGENTS_JOBS_AGY_DELETE_CONVERSATIONS?.trim().toLowerCase() || fileDelete;
  if (rawDelete !== undefined && rawDelete !== null) {
    const on = rawDelete === true || rawDelete === '1' || rawDelete === 'true';
    const off = rawDelete === false || rawDelete === '0' || rawDelete === 'false';
    if (!on && !off)
      throw new Error(
        'AGENTS_JOBS_AGY_DELETE_CONVERSATIONS must be 0, 1, true or false, and connectors.agy.deleteConversations must be a boolean'
      );
    connectors.agy = { ...connectors.agy, deleteConversations: on };
  }
  const rawAllow =
    config.workerEnv && typeof config.workerEnv === 'object' && !Array.isArray(config.workerEnv)
      ? (config.workerEnv as { allow?: unknown }).allow
      : undefined;
  const allow = [
    ...(Array.isArray(rawAllow)
      ? rawAllow.filter((name): name is string => typeof name === 'string')
      : []),
    ...(typeof env.AGENTS_JOBS_WORKER_ENV_ALLOW === 'string'
      ? env.AGENTS_JOBS_WORKER_ENV_ALLOW.split(',')
      : []),
  ]
    .map(name => name.trim())
    .filter(Boolean);
  const workerEnv = allow.length ? { allow } : undefined;
  const rawPr: unknown = config.prFeedback;
  let prFeedback: JobsConfig['prFeedback'];
  if (rawPr !== undefined) {
    if (!rawPr || typeof rawPr !== 'object' || Array.isArray(rawPr))
      throw new Error('prFeedback must be an object');
    const obj = rawPr as Record<string, unknown>;
    if (
      obj.associations !== undefined &&
      (!Array.isArray(obj.associations) ||
        obj.associations.some(a => typeof a !== 'string' || !a.trim()))
    )
      throw new Error('prFeedback.associations must be an array of non-empty strings');
    if (obj.includeAuthor !== undefined && typeof obj.includeAuthor !== 'boolean')
      throw new Error('prFeedback.includeAuthor must be a boolean');
    if (
      obj.maxRounds !== undefined &&
      (typeof obj.maxRounds !== 'number' ||
        !Number.isInteger(obj.maxRounds) ||
        obj.maxRounds < 1 ||
        obj.maxRounds > 10)
    )
      throw new Error('prFeedback.maxRounds must be an integer between 1 and 10');
    if (
      obj.hosts !== undefined &&
      (!Array.isArray(obj.hosts) || obj.hosts.some(h => typeof h !== 'string' || !h.trim()))
    )
      throw new Error('prFeedback.hosts must be an array of non-empty hostnames');
    prFeedback = {
      ...(obj.associations
        ? { associations: (obj.associations as string[]).map(a => a.trim()) }
        : {}),
      ...(obj.includeAuthor !== undefined ? { includeAuthor: obj.includeAuthor } : {}),
      ...(obj.maxRounds !== undefined ? { maxRounds: obj.maxRounds } : {}),
      ...(obj.hosts ? { hosts: (obj.hosts as string[]).map(h => h.trim().toLowerCase()) } : {}),
    };
  }
  const { presets, issues: presetIssues } = loadPresets(config.presets);
  return {
    home,
    maxJobs,
    maxLaunchesPerHour,
    retentionDays,
    wakeHold: config.wakeHold ?? true,
    defaultWait,
    showSelfConnector,
    readOnlyClients: readOnlyClients as string[] | undefined,
    connectors,
    usage: config.usage,
    workerEnv,
    prFeedback,
    presets,
    presetIssues,
  };
}

export const DEFAULT_USAGE_INTERVAL_MIN = 15;
export const DEFAULT_USAGE_BATTERY_INTERVAL_MIN = 30;

/**
 * Cadence of version/sign-in checks and usage probes, in milliseconds. Order: environment
 * (AGENTS_JOBS_USAGE_INTERVAL_MIN, AGENTS_JOBS_USAGE_BATTERY_INTERVAL_MIN), then
 * config.json usage.{intervalMin,batteryIntervalMin}, then 15 and 30 minutes. Tolerant: a bad
 * value falls back to the next source, and the battery interval is never shorter than the AC one.
 */
export function usageIntervals(env: NodeJS.ProcessEnv = process.env): {
  intervalMs: number;
  batteryIntervalMs: number;
} {
  let file: JobsConfig['usage'];
  try {
    file = JSON.parse(
      readFileSync(
        join(resolve(env.AGENTS_JOBS_HOME || join(homedir(), '.agents-jobs')), 'config.json'),
        'utf8'
      )
    ).usage;
  } catch {
    /* No or unreadable config: defaults. */
  }
  const pick = (...values: unknown[]) => {
    for (const value of values) {
      const n = typeof value === 'string' && value.trim() ? Number(value) : value;
      if (typeof n === 'number' && Number.isFinite(n) && n > 0) return n;
    }
    return undefined;
  };
  const interval =
    pick(env.AGENTS_JOBS_USAGE_INTERVAL_MIN, file?.intervalMin) ?? DEFAULT_USAGE_INTERVAL_MIN;
  const battery =
    pick(env.AGENTS_JOBS_USAGE_BATTERY_INTERVAL_MIN, file?.batteryIntervalMin) ??
    DEFAULT_USAGE_BATTERY_INTERVAL_MIN;
  return { intervalMs: interval * 60_000, batteryIntervalMs: Math.max(battery, interval) * 60_000 };
}
