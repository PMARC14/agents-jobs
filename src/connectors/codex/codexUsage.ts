import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { atomicWrite } from '../../jobs/store.js';
import { withSnapshotWrite } from '../../jobs/usage-cache.js';
import type { ChildProcess } from 'node:child_process';
import { safeSpawn, terminateHelper } from '../../jobs/proc.js';
import { probeEnv } from '../../jobs/worker-env.js';
import { CODEX_ENV_PASSTHROUGH } from './constants.js';
import { childEnvWithAugmentedPath } from './binaryResolver.js';

import { usageWindow, type UsageWindow } from '../../jobs/usage.js';
export type { UsageWindow } from '../../jobs/usage.js';

export interface CodexUsage {
  available: boolean;
  reason?: string;
  plan?: string;
  fiveHour?: UsageWindow;
  weekly?: UsageWindow;
  rateLimitReached?: string | null;
  snapshotAt?: string;
  snapshotAgeSec?: number;
  meter?: string;
  /** live: asked codex app-server just now; session-log: last snapshot a Codex session wrote. */
  source?: 'live' | 'session-log';
  /** Free full-reset credits on the account (never spent automatically). */
  resetCreditsAvailable?: number;
}

const TAIL_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 50;

function listSessionFiles(dir: string): { path: string; mtime: number }[] {
  const found: { path: string; mtime: number }[] = [];
  const walk = (current: string) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith('.jsonl'))
        try {
          found.push({ path, mtime: statSync(path).mtimeMs });
        } catch {
          /* file vanished */
        }
    }
  };
  walk(dir);
  return found.sort((a, b) => b.mtime - a.mtime);
}

function readTail(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function findLatestSnapshot(
  text: string
): { limits: Record<string, any>; timestamp?: number } | undefined {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    try {
      const event = JSON.parse(lines[i]);
      const limits = event?.payload?.rate_limits ?? event?.rate_limits;
      if (limits?.primary && limits?.secondary) {
        const stamp = Date.parse(event.timestamp);
        return { limits, timestamp: Number.isNaN(stamp) ? undefined : stamp };
      }
    } catch {
      /* partial first line of the tail or malformed line */
    }
  }
  return undefined;
}

function windowOf(raw: any, nowMs: number): UsageWindow {
  return usageWindow(Number(raw.used_percent), Number(raw.resets_at), nowMs, raw.window_minutes);
}

const bar = (percent: number) => {
  const filled = Math.max(0, Math.min(20, Math.floor(percent / 5)));
  return '#'.repeat(filled) + '.'.repeat(20 - filled);
};

const meterOf = (fiveHour: UsageWindow, weekly: UsageWindow) => {
  const line = (label: string, w: UsageWindow) =>
    `${label.padEnd(7)} [${bar(w.usedPercent)}] ${String(w.usedPercent).padStart(5)}%  resets ${w.resetIn === 'reset' ? '(window has reset since)' : `${w.resetAtIso} (${w.resetIn})`}`;
  return `codex 5h ${fiveHour.usedPercent}% · wk ${weekly.usedPercent}%
${line('5-hour', fiveHour)}
${line('weekly', weekly)}`;
};

function usageFromLimits(limits: Record<string, any>, at: number, nowMs: number): CodexUsage {
  const fiveHour = windowOf(limits.primary, nowMs);
  const weekly = windowOf(limits.secondary, nowMs);
  const line = (label: string, w: UsageWindow) =>
    `${label.padEnd(7)} [${bar(w.usedPercent)}] ${String(w.usedPercent).padStart(5)}%  resets ${w.resetIn === 'reset' ? '(window has reset since)' : `${w.resetAtIso} (${w.resetIn})`}`;
  return {
    available: true,
    plan: limits.plan_type ?? undefined,
    fiveHour,
    weekly,
    rateLimitReached: limits.rate_limit_reached_type ?? null,
    snapshotAt: new Date(at).toISOString(),
    snapshotAgeSec: Math.max(0, Math.round((nowMs - at) / 1000)),
    meter: `codex 5h ${fiveHour.usedPercent}% · wk ${weekly.usedPercent}%
${line('5-hour', fiveHour)}
${line('weekly', weekly)}`,
  };
}

/**
 * Merges a sparse `account/rateLimits/updated` notification from a running Codex job into the shared
 * snapshot that `getUsage('codex')` writes, so the band and scheduler stay current without a probe.
 * Windows the update omits keep their last values; buckets other than `codex` are ignored.
 */
export function recordCodexRateLimits(home: string, params: any, nowMs: number): void {
  const rl = params?.rateLimits;
  if (!rl || (rl.limitId != null && rl.limitId !== 'codex')) return;
  const live = (w: any) =>
    Number.isFinite(w?.usedPercent) && Number.isFinite(w?.resetsAt)
      ? usageWindow(
          Number(w.usedPercent),
          Number(w.resetsAt),
          nowMs,
          w.windowDurationMins ?? undefined
        )
      : undefined;
  const primary = live(rl.primary),
    secondary = live(rl.secondary);
  if (!primary && !secondary) return;
  const dir = join(resolve(home), 'cache');
  const path = join(dir, 'codex-usage.json');
  // Same write lock as probes and other servers; a busy lock skips this update, and the next carries current values.
  withSnapshotWrite(
    path,
    () => {
      let previous: any;
      try {
        previous = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
      } catch {
        /* Rewritten below. */
      }
      const old: CodexUsage | undefined =
        previous?.parsed && typeof previous.parsed === 'object' ? previous.parsed : undefined;
      // A carried window is recomputed for now; one that has reset since waits for a probe.
      const carry = (w: UsageWindow | undefined) =>
        w && Number.isFinite(w.resetsAt) && w.resetsAt * 1000 > nowMs
          ? usageWindow(w.usedPercent, w.resetsAt, nowMs, w.windowMinutes)
          : undefined;
      const fiveHour = primary ?? carry(old?.fiveHour),
        weekly = secondary ?? carry(old?.weekly);
      if (!fiveHour || !weekly) return; // Wait for a probe to supply the other window.
      const parsed: CodexUsage = {
        ...old,
        available: true,
        reason: undefined,
        plan: rl.planType ?? old?.plan,
        fiveHour,
        weekly,
        rateLimitReached:
          rl.rateLimitReachedType !== undefined
            ? rl.rateLimitReachedType
            : (old?.rateLimitReached ?? null),
        snapshotAt: new Date(nowMs).toISOString(),
        snapshotAgeSec: 0,
        meter: meterOf(fiveHour, weekly),
        source: 'live',
      };
      atomicWrite(
        path,
        JSON.stringify({ takenAt: nowMs, ok: true, raw: previous?.raw ?? null, parsed })
      );
      // Live windows prove the account works; an older probe failure must no longer win the read.
      try {
        rmSync(join(dir, 'codex-usage.failure.json'), { force: true });
      } catch {
        /* Advisory cache. */
      }
    },
    () => undefined
  );
}

/** Maps a live `account/rateLimits/read` reply (camelCase) onto the usage shape; undefined if it has no windows. */
export function fromAppServer(result: any, nowMs = Date.now()): CodexUsage | undefined {
  const rl = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (!rl?.primary || !rl?.secondary) return undefined;
  const win = (w: any) => ({
    used_percent: w.usedPercent,
    window_minutes: w.windowDurationMins,
    resets_at: w.resetsAt,
  });
  const usage = usageFromLimits(
    {
      plan_type: rl.planType,
      primary: win(rl.primary),
      secondary: win(rl.secondary),
      rate_limit_reached_type: rl.rateLimitReachedType,
    },
    nowMs,
    nowMs
  );
  const credits = result?.rateLimitResetCredits?.credits;
  return {
    ...usage,
    source: 'live',
    resetCreditsAvailable: Array.isArray(credits)
      ? credits.filter((c: any) => c?.status === 'available').length
      : undefined,
  };
}

export function isCodexUnauthenticated(text: string): boolean {
  return /\bnot (?:logged|signed) in\b|unauthenticated|authentication required/i.test(text);
}

/**
 * The probe's environment: the worker allowlist plus Codex's own auth and config variables.
 * AGENTS_JOBS_PROBE makes any `agents` server Codex loads from its config a zero-tool stub.
 */
export const codexUsageEnv = (base = childEnvWithAugmentedPath()): NodeJS.ProcessEnv =>
  probeEnv(CODEX_ENV_PASSTHROUGH, base);

/**
 * Asks a short-lived `codex app-server` for `account/rateLimits/read`: live, no
 * model turn, no quota spent. Hidden window; resolves undefined on non-auth failures.
 */
export function readLiveCodexUsage(
  exe = 'codex',
  timeoutMs = 20000
): Promise<CodexUsage | undefined> {
  return new Promise(resolveUsage => {
    let done = false;
    let child: ChildProcess | undefined;
    let timer: NodeJS.Timeout | undefined;
    const finish = (usage?: CodexUsage) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child) void terminateHelper(child);
      resolveUsage(usage);
    };
    const errorReason = (error: any): string =>
      String(
        typeof error?.message === 'string'
          ? error.message
          : typeof error === 'string'
            ? error
            : JSON.stringify(error)
      ).slice(0, 500);
    try {
      child = safeSpawn(
        exe,
        ['app-server'],
        { stdio: ['pipe', 'pipe', 'pipe'], env: codexUsageEnv() },
        process.platform === 'win32'
      );
    } catch {
      return finish();
    }
    timer = setTimeout(() => finish(), timeoutMs);
    let stderr = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 8192) stderr += chunk.slice(0, 8192 - stderr.length);
    });
    child.on('error', () => finish());
    child.once('close', () => {
      const errText = stderr.trim();
      if (errText && isCodexUnauthenticated(errText)) {
        finish({ available: false, source: 'live', reason: errText.slice(0, 500) });
      } else {
        finish();
      }
    });
    child.stdin?.on('error', () => undefined);
    let buffer = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            finish({ available: false, source: 'live', reason: errorReason(msg.error) });
            return;
          }
          child?.stdin?.write(JSON.stringify({ method: 'initialized' }) + '\n');
          child?.stdin?.write(JSON.stringify({ method: 'account/rateLimits/read', id: 2 }) + '\n');
        } else if (msg.id === 2) {
          if (msg.error) {
            finish({ available: false, source: 'live', reason: errorReason(msg.error) });
            return;
          }
          finish(msg.result ? fromAppServer(msg.result) : undefined);
        }
      }
    });
    child.stdin?.write(
      JSON.stringify({
        method: 'initialize',
        id: 1,
        params: {
          clientInfo: { name: 'agents-jobs', title: 'agents-jobs usage probe', version: '1' },
        },
      }) + '\n'
    );
  });
}

/** Reads the newest rate_limits snapshot from Codex session logs. Local files only. */
export function readCodexUsage(
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now()
): CodexUsage {
  const dir = join(env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
  const files = listSessionFiles(dir).slice(0, MAX_FILES);
  for (const file of files) {
    let snapshot;
    try {
      snapshot = findLatestSnapshot(readTail(file.path));
    } catch {
      continue;
    }
    if (!snapshot) continue;
    return {
      ...usageFromLimits(snapshot.limits, snapshot.timestamp ?? file.mtime, nowMs),
      source: 'session-log',
    };
  }
  return {
    available: false,
    source: 'session-log',
    reason: `no Codex usage snapshot found under ${dir}`,
  };
}
