import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnCommand } from '../../server/processSpawner.js';
import { atomicWrite } from '../../jobs/store.js';
import {
  getUsage,
  isRateLimitThrottled,
  markRateLimitWritten,
  withSnapshotWrite,
  type RateLimitThrottleEntry,
  type UsageCacheOptions,
} from '../../jobs/usage-cache.js';
import { probeEnv } from '../../jobs/worker-env.js';
import { CLAUDE_ENV_PASSTHROUGH, CLAUDE_EXE } from './constants.js';
import {
  parseClaudeUsageText,
  rateLimitToParsed,
  type ClaudeUsageWindows,
  type RateLimitInfo,
} from './claudeParse.js';

export { parseClaudeUsageText, rateLimitToParsed, type ClaudeUsageWindows, type RateLimitInfo };

export type UsageRunner = (timeoutMs: number) => Promise<string>;

const SOURCE = 'claude';

/** `/usage` is a slash command, so no model turn starts. Hooks are off so the probe has no side effects. */
export const CLAUDE_USAGE_ARGS = [
  '-p',
  '/usage',
  '--no-session-persistence',
  '--output-format',
  'json',
  '--settings',
  JSON.stringify({ disableAllHooks: true, hooks: {} }),
  // Without --mcp-config this loads no MCP servers, so the probe stays fast and spawns no grandchildren.
  '--strict-mcp-config',
];

/** The probe's environment: claude auth/config variables pass, nested-session markers and other secrets do not. */
export const claudeUsageEnv = (base = process.env): NodeJS.ProcessEnv =>
  probeEnv(CLAUDE_ENV_PASSTHROUGH, base, { MSYS_NO_PATHCONV: '1' });

/** Spawns claude directly (no shell), stdin ignored, with the claude auth/config variables but without nested-session markers or other inherited secrets. */
const runClaudeUsage: UsageRunner = timeoutMs =>
  new Promise((resolveRun, reject) => {
    const child = spawnCommand(CLAUDE_EXE, CLAUDE_USAGE_ARGS, {
      stdio: ['ignore', 'pipe', 'pipe'],
      // AGENTS_JOBS_PROBE makes the `agents` server loaded from the user's MCP config a zero-tool stub.
      env: claudeUsageEnv(),
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('claude /usage timed out'));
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

/** The probe prints one JSON object whose `result` is the text; anything else is taken as the text itself. */
function usageText(raw: string): string {
  try {
    const data = JSON.parse(raw);
    if (typeof data?.result === 'string') return data.result;
  } catch {
    /* Plain text. */
  }
  return raw;
}

export interface ClaudeUsageOptions {
  run?: UsageRunner;
  /** Epoch ms. */
  now: number;
  /** An explicit tool call re-probes a failed snapshot instead of waiting out the backoff (still at most one probe per minute). */
  explicit?: boolean;
  usageCache?: UsageCacheOptions;
}

export const homeOf = (usageCache?: UsageCacheOptions): string =>
  resolve(usageCache?.home ?? process.env.AGENTS_JOBS_HOME ?? join(homedir(), '.agents-jobs'));

function readCache(path: string): any {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Every caller shares one probe, `cache/claude-usage.json`, and the failure/battery backoff. */
export async function getClaudeUsage(options: ClaudeUsageOptions) {
  const home = homeOf(options.usageCache);
  let force = options.usageCache?.force;
  if (options.explicit) {
    // A failed probe is kept apart from the last good snapshot; either one failing means retry now.
    for (const name of ['claude-usage.failure.json', 'claude-usage.json'])
      if (readCache(join(home, 'cache', name))?.ok === false) force = true;
  }
  return getUsage<ClaudeUsageWindows>(
    SOURCE,
    async () => {
      const raw = await (options.run ?? runClaudeUsage)(15000);
      const parsed = parseClaudeUsageText(usageText(raw), new Date(options.now));
      const ok = Boolean(parsed.fiveHour || parsed.weekly);
      return { ok, raw, parsed: ok ? parsed : null };
    },
    { ...options.usageCache, ...(force ? { force } : {}), now: () => options.now }
  );
}

const lastClaudeRateLimit = new Map<string, RateLimitThrottleEntry>();

/**
 * Merges the windows of a live `rate_limit_event` into the shared snapshot, in the shape `getUsage`
 * writes, so the scheduler and quota band read one file. Windows the event omits keep their old values.
 * Unchanged non-rejected updates are written at most every 30 seconds.
 */
export function recordRateLimit(home: string, info: RateLimitInfo, nowMs: number): void {
  const windows = rateLimitToParsed(info, nowMs);
  if (!windows.fiveHour && !windows.weekly) return;
  const hitLimit =
    info.status === 'rejected' ||
    Object.values(info.unifiedWindows ?? {}).some(window => window.status === 'rejected');
  const key = JSON.stringify([
    info.status,
    windows.fiveHour?.usedPercent,
    windows.fiveHour?.resetsAt,
    info.unifiedWindows?.five_hour?.status,
    windows.weekly?.usedPercent,
    windows.weekly?.resetsAt,
    info.unifiedWindows?.seven_day?.status,
  ]);
  if (isRateLimitThrottled(lastClaudeRateLimit, home, key, hitLimit, nowMs)) return;
  const dir = join(resolve(home), 'cache');
  const path = join(dir, `${SOURCE}-usage.json`);
  // Merge under the snapshot write lock: another server's live update or a finishing probe
  // would otherwise read the same old file and drop this event's windows. A busy lock skips
  // this event; the next one carries current windows again.
  const wrote = withSnapshotWrite(
    path,
    () => {
      const previous = existsSync(path) ? readCache(path) : undefined;
      const valid = previous && Number.isFinite(previous.takenAt) && 'raw' in previous;
      const parsed = {
        ...(valid && previous.parsed && typeof previous.parsed === 'object' ? previous.parsed : {}),
        ...windows,
      };
      atomicWrite(
        path,
        JSON.stringify({ takenAt: nowMs, ok: true, raw: valid ? previous.raw : null, parsed })
      );
      // Live windows prove the plan works; an older probe failure must no longer win the read.
      try {
        rmSync(join(dir, `${SOURCE}-usage.failure.json`), { force: true });
      } catch {
        /* Advisory cache. */
      }
      return true;
    },
    () => false
  );
  if (wrote) markRateLimitWritten(lastClaudeRateLimit, home, key, nowMs);
}
