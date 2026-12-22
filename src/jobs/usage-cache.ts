import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWrite } from './store.js';
import { mkdirPrivate } from './private-fs.js';
import {
  reclaimStale,
  releaseOwned,
  tryAcquire,
  tryAcquireMutex,
  type MutexHandle,
} from './lock.js';
import { runCommand, systemBinary } from './proc.js';
import { startupUsageIntervals } from './config.js';

export const USAGE_TTL_MS = 5 * 60 * 1000;
export const USAGE_BATTERY_TTL_MS = 30 * 60 * 1000;
/** A failed probe is not retried sooner than this (or the interval, whichever is longer). */
export const USAGE_BACKOFF_MS = 5 * 60 * 1000;
/** Never more than one probe per connector in this window, even for forced job-edge refreshes. */
export const MIN_PROBE_GAP_MS = 60 * 1000;
/** Identical non-rejected live rate-limit updates are written at most this often. */
export const RATE_LIMIT_THROTTLE_MS = 30 * 1000;
/** Power status is read at most this often (Windows needs a PowerShell start for it). */
export const POWER_TTL_MS = 10 * 60 * 1000;

export interface RateLimitThrottleEntry {
  key: string;
  writtenAt: number;
}

/** Whether an identical non-rejected rate-limit update should be skipped until the throttle window passes. */
export function isRateLimitThrottled(
  state: Map<string, RateLimitThrottleEntry>,
  home: string,
  key: string,
  hitLimit: boolean,
  nowMs: number
): boolean {
  if (hitLimit) return false;
  const previous = state.get(resolve(home));
  return (
    !!previous &&
    previous.key === key &&
    nowMs >= previous.writtenAt &&
    nowMs - previous.writtenAt < RATE_LIMIT_THROTTLE_MS
  );
}

export function markRateLimitWritten(
  state: Map<string, RateLimitThrottleEntry>,
  home: string,
  key: string,
  nowMs: number
): void {
  state.set(resolve(home), { key, writtenAt: nowMs });
}

export interface UsageProbe<T> {
  ok: boolean;
  raw: unknown;
  parsed: T | null;
}
export interface UsageSnapshot<T> extends UsageProbe<T> {
  takenAt: number;
}
export interface UsageCacheOptions {
  /** Defaults to AGENTS_JOBS_HOME or ~/.agents-jobs. */
  home?: string;
  now?: () => number;
  onBattery?: boolean | (() => boolean | Promise<boolean>);
  /** Probe interval on AC / on battery; default from config (5 / 30 minutes). */
  ttlMs?: number;
  batteryTtlMs?: number;
  backoffMs?: number;
  /** Job edge (about to start / just stopped): probe now unless one ran in the last 60 s. */
  force?: boolean;
  /** Must exceed the probe's timeout; defaults to two minutes. */
  staleLockMs?: number;
}

function readSnapshot<T>(path: string): UsageSnapshot<T> | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (
      value &&
      Number.isFinite(value.takenAt) &&
      typeof value.ok === 'boolean' &&
      'raw' in value &&
      'parsed' in value
    )
      return value;
  } catch {
    /* Missing, partial or invalid cache is a miss. */
  }
  return undefined;
}

/**
 * Reads the effective snapshot for a connector: the failure record wins when it is at least as
 * recent as the last good snapshot, so failed probes never overwrite usable cached data.
 */
export function readCurrentUsageSnapshot<T>(
  connector: string,
  home?: string
): UsageSnapshot<T> | undefined {
  if (!/^[a-zA-Z0-9_-]+$/.test(connector)) throw new Error('Invalid usage cache connector');
  const dir = join(
    resolve(home ?? process.env.AGENTS_JOBS_HOME ?? join(homedir(), '.agents-jobs')),
    'cache'
  );
  const value = readSnapshot<T>(join(dir, `${connector}-usage.json`));
  const failure = readSnapshot<T>(join(dir, `${connector}-usage.failure.json`));
  return failure?.ok === false && (!value || failure.takenAt >= value.takenAt) ? failure : value;
}

/**
 * Reads AC power state via the precompiled .NET GAC assembly (no `Add-Type` C# compilation or
 * temp files). `PowerLineStatus` maps Win32 `GetSystemPowerStatus().ACLineStatus`: `Offline` is
 * battery; `Online` (including desktops without a battery) and `Unknown` read as AC (`False`).
 */
export const WINDOWS_POWER_SCRIPT = `[void][Reflection.Assembly]::Load('System.Windows.Forms, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089'); [System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus -eq 'Offline'`;

export async function systemOnBattery(): Promise<boolean> {
  if (process.platform === 'win32') {
    return /^true$/i.test(
      (
        await runCommand(
          systemBinary('powershell.exe'),
          ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_POWER_SCRIPT],
          undefined,
          5000
        )
      ).trim()
    );
  }
  if (process.platform === 'darwin')
    return /Now drawing from 'Battery Power'/i.test(
      await runCommand('pmset', ['-g', 'batt'], undefined, 5000)
    );
  return readdirSync('/sys/class/power_supply').some(name => {
    try {
      return (
        readFileSync(join('/sys/class/power_supply', name, 'status'), 'utf8').trim() ===
        'Discharging'
      );
    } catch {
      return false;
    }
  });
}

async function onBattery(opts: UsageCacheOptions): Promise<boolean> {
  if (typeof opts.onBattery === 'boolean') return opts.onBattery;
  // Even power detection is shared: Windows needs a short native power-status
  // query, never a CLI authentication or quota probe. Don't launch it per reader.
  const power = await getUsage(
    'machine-power',
    async () => {
      const battery =
        typeof opts.onBattery === 'function' ? await opts.onBattery() : await systemOnBattery();
      return { ok: true, raw: battery, parsed: battery };
    },
    { home: opts.home, now: opts.now, onBattery: false, ttlMs: POWER_TTL_MS }
  );
  return power?.parsed === true;
}

/**
 * Shared snapshot and single probe per connector. Contending readers never wait:
 * they receive the last snapshot, even stale, or undefined on the first cache miss.
 * Probes should have a timeout shorter than staleLockMs. Failures retain the last
 * parsed value and back off; callers can distinguish it with ok/takenAt.
 */
const WRITE_LOCK_STALE_MS = 5000;
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Runs one read-merge-write of a usage snapshot under `<snapshot>.write`, a lock held for
 * milliseconds and shared by probes and live updates (the probe lock is held for the whole probe).
 * Returns `busy()` without writing when another process keeps the lock past `waitMs`.
 */
export function withSnapshotWrite<T>(
  snapshot: string,
  write: () => T,
  busy: () => T,
  waitMs = 250
): T {
  const lock = `${snapshot}.write`,
    token = randomUUID(),
    deadline = Date.now() + waitMs;
  mkdirPrivate(resolve(snapshot, '..'));
  while (!tryAcquire(lock, token)) {
    try {
      const judged = readFileSync(lock, 'utf8');
      if (
        Date.now() - statSync(lock).mtimeMs > WRITE_LOCK_STALE_MS &&
        reclaimStale(lock, judged) === 'reclaimed'
      )
        continue;
    } catch {
      /* Released meanwhile: retry. */
    }
    if (Date.now() >= deadline) return busy();
    pause(5);
  }
  try {
    return write();
  } finally {
    try {
      releaseOwned(lock, content => content === token);
    } catch {
      /* Reclaimed as stale. */
    }
  }
}

export async function getUsage<T>(
  connector: string,
  probe: () => Promise<UsageProbe<T>>,
  opts: UsageCacheOptions = {}
): Promise<UsageSnapshot<T> | undefined> {
  if (!/^[a-zA-Z0-9_-]+$/.test(connector)) throw new Error('Invalid usage cache connector');
  const home = resolve(
    opts.home ?? process.env.AGENTS_JOBS_HOME ?? join(homedir(), '.agents-jobs')
  );
  const dir = join(home, 'cache');
  const path = join(dir, `${connector}-usage.json`),
    lock = join(dir, `${connector}-usage.lock`);
  const failurePath = join(dir, `${connector}-usage.failure.json`);
  const now = opts.now ?? Date.now;
  const configured = startupUsageIntervals();
  const ttl = opts.ttlMs ?? configured.intervalMs,
    backoff = opts.backoffMs ?? USAGE_BACKOFF_MS;
  const batteryTtl = Math.max(opts.batteryTtlMs ?? configured.batteryIntervalMs, ttl);
  const fresh = (value: UsageSnapshot<unknown> | undefined, limit: number) =>
    value && now() >= value.takenAt && now() - value.takenAt < limit;
  // Keep the last successful disk snapshot intact. Failure/backoff state is separate so a
  // failed overlapping CLI probe cannot replace a usable snapshot with { ok: false, raw: null }.
  const readCurrent = () => readCurrentUsageSnapshot<T>(connector, home);
  let saved = readCurrent();
  const cachedBattery = () => {
    if (typeof opts.onBattery === 'boolean') return opts.onBattery;
    const power = readSnapshot<boolean>(join(dir, 'machine-power-usage.json'));
    return power?.ok === true && power.parsed === true && !!fresh(power, POWER_TTL_MS);
  };
  // Interval by power source; a failed probe waits the longer of that and the backoff.
  const snapshotFresh = (value: UsageSnapshot<T> | undefined) => {
    const interval = cachedBattery() ? batteryTtl : ttl;
    if (opts.force && !(value && fresh(value, MIN_PROBE_GAP_MS))) return false;
    if (opts.force) return true;
    return fresh(value, value?.ok === false ? Math.max(interval, backoff) : interval);
  };
  if (snapshotFresh(saved)) return saved;
  const token = randomUUID();
  let mutex: MutexHandle | null = null;
  try {
    mkdirPrivate(dir);
    try {
      const raw = readFileSync(lock, 'utf8');
      let ts = statSync(lock).mtimeMs;
      try {
        const record = JSON.parse(raw);
        if (Number.isFinite(record.ts)) ts = record.ts;
      } catch {
        /* partial claim */
      }
      if (now() - ts < (opts.staleLockMs ?? 120000)) return readCurrent() ?? saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    mutex = await tryAcquireMutex(lock, home);
    if (!mutex) return readCurrent() ?? saved;
    try {
      writeFileSync(lock, JSON.stringify({ token, ts: now() }), { mode: 0o600 });
    } catch {}

    saved = readCurrent() ?? saved;
    if (snapshotFresh(saved)) return saved;
    if (!opts.force && saved && fresh(saved, batteryTtl)) {
      try {
        if (await onBattery({ ...opts, home })) return saved;
      } catch {
        /* Power status unavailable: normal TTL. */
      }
    }
    let result: UsageProbe<T>;
    // Wall clock, not opts.now: callers may pass a fixed time, and the live writer's file time is real.
    const probeStarted = Date.now();
    try {
      result = await probe();
    } catch (error) {
      result = {
        ok: false,
        raw: String((error as Error)?.message ?? error),
        parsed: saved?.parsed ?? null,
      };
    }
    const unwritten = (): UsageSnapshot<T> => {
      // Lock busy: a newer successful snapshot still beats a failed probe.
      const latest = readSnapshot<T>(path);
      if (!result.ok && latest?.ok && latest.takenAt > (saved?.takenAt ?? -Infinity)) return latest;
      return {
        takenAt: now(),
        ok: result.ok,
        raw: result.raw ?? null,
        parsed: result.parsed ?? saved?.parsed ?? null,
      };
    };
    // Check and write under the snapshot write lock, so a live update cannot land in between.
    return withSnapshotWrite(
      path,
      () => {
        const latest = readSnapshot<T>(path);
        // A newer successful writer (including an older server) wins over a failed in-flight probe.
        if (!result.ok && latest?.ok && latest.takenAt > (saved?.takenAt ?? -Infinity))
          return latest;
        // A live update written while the probe ran (Claude's rate_limit_event) is newer than the probe.
        if (
          latest?.ok &&
          (() => {
            try {
              return statSync(path).mtimeMs >= probeStarted;
            } catch {
              return false;
            }
          })()
        )
          return latest;
        const snapshot: UsageSnapshot<T> = {
          takenAt: now(),
          ok: result.ok,
          raw: result.raw ?? null,
          parsed: result.parsed ?? latest?.parsed ?? saved?.parsed ?? null,
        };
        atomicWrite(!result.ok && latest?.ok ? failurePath : path, JSON.stringify(snapshot));
        if (result.ok) {
          try {
            unlinkSync(failurePath);
          } catch {}
        }
        return snapshot;
      },
      unwritten
    );
  } catch {
    return saved;
  } finally {
    // Cache/lock unavailable: fail open without an uncoordinated probe.
    if (mutex) {
      try {
        if (existsSync(lock)) {
          try {
            if (JSON.parse(readFileSync(lock, 'utf8')).token === token) unlinkSync(lock);
          } catch {
            unlinkSync(lock);
          }
        }
      } catch {}
      await mutex.release();
    }
  }
}
