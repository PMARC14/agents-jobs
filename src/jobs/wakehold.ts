import type { ChildProcess } from 'node:child_process';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { atomicWrite } from './store.js';
import { runCommand, safeSpawn, systemBinary } from './proc.js';
import type { JobLogger } from './connector.js';

/** Delay before stopping a shared wake hold once the last job ends, so back-to-back jobs reuse it. */
export const WAKE_HOLD_STOP_DELAY_MS = 30_000;

export interface WakeHoldCommand {
  exe: string;
  args: string[];
  /** `stdin` ends the holder by closing its stdin; `kill` terminates it (it does not read stdin). */
  stop: 'stdin' | 'kill';
}

export interface WakeHoldHandle {
  start(): Promise<void>;
  stop(): void;
  dispose(): void;
}

/** The inhibitor for a non-Windows platform: `caffeinate` on macOS, `systemd-inhibit` elsewhere (no hold without systemd). */
export function unixWakeHoldCommand(
  platform: NodeJS.Platform,
  pid: number,
  execPath: string
): WakeHoldCommand {
  if (platform === 'darwin')
    return { exe: 'caffeinate', args: ['-i', '-w', String(pid)], stop: 'kill' };
  return {
    exe: 'systemd-inhibit',
    args: [
      '--what=sleep:idle',
      '--who=agents-jobs',
      '--why=Agent jobs running',
      '--mode=block',
      execPath,
      '-e',
      'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));',
    ],
    stop: 'stdin',
  };
}

export interface WakeHoldDeps {
  platform?: NodeJS.Platform;
  pid?: number;
  spawn?: typeof safeSpawn;
  /** Delay before stop() ends the inhibitor; 0 stops at once. dispose() always stops at once. */
  stopDelayMs?: number;
}

const activeHolds = new Set<WakeHold>();
let exitHookRegistered = false;

function stopActiveHoldsOnExit(): void {
  for (const hold of [...activeHolds]) hold.stopNow(true);
}

function registerExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on('exit', stopActiveHoldsOnExit);
}

function unrefStream(stream: unknown): void {
  (stream as { unref?: () => void } | null | undefined)?.unref?.();
}

export class WakeHold implements WakeHoldHandle {
  private child?: ChildProcess;
  private starting?: Promise<void>;
  private stopTimer?: NodeJS.Timeout;
  private stopBy: WakeHoldCommand['stop'] = 'stdin';
  private generation = 0;
  private readonly platform: NodeJS.Platform;
  private readonly pid: number;
  private readonly spawn: typeof safeSpawn;
  private readonly stopDelayMs: number;
  constructor(
    private home: string,
    private logger: JobLogger,
    deps: WakeHoldDeps = {}
  ) {
    this.platform = deps.platform ?? process.platform;
    this.pid = deps.pid ?? process.pid;
    this.spawn = deps.spawn ?? safeSpawn;
    this.stopDelayMs = deps.stopDelayMs ?? 0;
  }

  private async modernStandby(): Promise<boolean> {
    const cache = join(this.home, 'modern-standby.json');
    try {
      const saved = JSON.parse(readFileSync(cache, 'utf8'));
      if (Date.now() - saved.time < 86400000) return saved.modern;
    } catch {
      /* Detect once a day. */
    }
    const states = await runCommand(systemBinary('powercfg.exe'), ['/a']);
    const available = states.split(/not available/i)[0];
    const modern = /S0 Low Power Idle/i.test(available) && !/Standby \(S[123]\)/i.test(available);
    atomicWrite(cache, JSON.stringify({ time: Date.now(), modern }));
    return modern;
  }

  private clearStopTimer(): void {
    if (!this.stopTimer) return;
    clearTimeout(this.stopTimer);
    this.stopTimer = undefined;
  }

  start(): Promise<void> {
    this.clearStopTimer();
    if (this.child) return Promise.resolve();
    if (this.starting) return this.starting;
    const generation = ++this.generation;
    let starting!: Promise<void>;
    starting = (async () => {
      try {
        let exe: string;
        let args: string[];
        let stopBy: WakeHoldCommand['stop'] = 'stdin';
        if (this.platform === 'win32') {
          const flags = (await this.modernStandby()) ? '2147483651' : '2147483649';
          exe = systemBinary('powershell.exe');
          const script = `$ErrorActionPreference='Stop'; Add-Type -Namespace AgentsJobs -Name Wake -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'; if ([AgentsJobs.Wake]::SetThreadExecutionState([uint32]${flags}) -eq 0) { throw 'SetThreadExecutionState failed' }; while ([Console]::In.Read() -ne -1) { }; [void][AgentsJobs.Wake]::SetThreadExecutionState([uint32]2147483648)`;
          args = ['-NoProfile', '-NonInteractive', '-Command', script];
        } else {
          ({
            exe,
            args,
            stop: stopBy,
          } = unixWakeHoldCommand(this.platform, this.pid, process.execPath));
        }
        if (generation !== this.generation) return;
        const child = this.spawn(exe, args, { stdio: ['pipe', 'ignore', 'pipe'] });
        this.child = child;
        this.stopBy = stopBy;
        registerExitHook();
        activeHolds.add(this);
        child.unref?.();
        unrefStream(child.stdin);
        unrefStream(child.stderr);
        child.stdin?.on('error', () => {});
        let stderr = '';
        child.stderr?.on('data', data => {
          stderr = (stderr + data).slice(-2000);
        });
        child.on('error', error => this.logger.warn('Wake hold unavailable', error));
        child.on('close', code => {
          if (this.child === child) {
            this.child = undefined;
            activeHolds.delete(this);
          }
          if (code) this.logger.warn(`Wake hold exited ${code}: ${stderr}`);
        });
      } catch (error) {
        this.logger.warn('Wake hold unavailable', error);
      } finally {
        if (this.starting === starting) this.starting = undefined;
      }
    })();
    this.starting = starting;
    return starting;
  }

  stop(): void {
    if (this.stopDelayMs > 0 && this.child) {
      if (!this.stopTimer) {
        this.stopTimer = setTimeout(() => {
          this.stopTimer = undefined;
          this.stopNow();
        }, this.stopDelayMs);
        this.stopTimer.unref?.();
      }
      return;
    }
    this.stopNow();
  }

  /** Stops the inhibitor immediately, cancelling any delayed stop. */
  stopNow(forceKill = false): void {
    this.clearStopTimer();
    this.generation++;
    this.starting = undefined;
    const child = this.child;
    this.child = undefined;
    activeHolds.delete(this);
    child?.stdin?.end();
    if (forceKill || this.stopBy === 'kill') child?.kill();
  }

  dispose(): void {
    this.stopNow();
  }
}

interface SharedWakeHoldEntry {
  hold: WakeHold;
  holders: Set<object>;
  leases: Set<object>;
}

const sharedHolds = new Map<string, SharedWakeHoldEntry>();

function homeKey(home: string): string {
  const normalized = resolve(home);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Returns a reference-counted handle to the single WakeHold shared by all managers for `home` in
 * this process. Stopping the last active holder delays teardown by `WAKE_HOLD_STOP_DELAY_MS` so
 * back-to-back jobs reuse the running inhibitor; `dispose()` releases at once when idle.
 */
export function sharedWakeHold(
  home: string,
  logger: JobLogger,
  deps: WakeHoldDeps = {}
): WakeHoldHandle {
  const key = homeKey(home);
  let entry = sharedHolds.get(key);
  if (!entry) {
    entry = {
      hold: new WakeHold(home, logger, { stopDelayMs: WAKE_HOLD_STOP_DELAY_MS, ...deps }),
      holders: new Set(),
      leases: new Set(),
    };
    sharedHolds.set(key, entry);
  }
  const token = {};
  entry.leases.add(token);
  let disposed = false;
  return {
    start() {
      if (disposed) return Promise.resolve();
      entry.holders.add(token);
      return entry.hold.start();
    },
    stop() {
      if (disposed || !entry.holders.delete(token)) return;
      if (entry.holders.size === 0) entry.hold.stop();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      entry.holders.delete(token);
      entry.leases.delete(token);
      if (entry.holders.size === 0) entry.hold.stopNow();
      if (entry.leases.size === 0 && sharedHolds.get(key) === entry) sharedHolds.delete(key);
    },
  };
}

/** Test hook: clears all shared wake holds and stops any running inhibitor immediately. */
export function resetSharedWakeHoldsForTest(): void {
  for (const entry of sharedHolds.values()) entry.hold.stopNow();
  sharedHolds.clear();
}

/** Test hook: number of active shared wake hold entries across homes. */
export const sharedWakeHoldCountForTest = () => sharedHolds.size;
