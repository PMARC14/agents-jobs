import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { atomicWrite } from './store.js';
import { runCommand, safeSpawn, systemBinary } from './proc.js';
import type { JobLogger } from './connector.js';

export interface WakeHoldCommand {
  exe: string;
  args: string[];
  /** `stdin` ends the holder by closing its stdin; `kill` terminates it (it does not read stdin). */
  stop: 'stdin' | 'kill';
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
}

export class WakeHold {
  private child?: ChildProcess;
  private stopBy: WakeHoldCommand['stop'] = 'stdin';
  private generation = 0;
  private readonly platform: NodeJS.Platform;
  private readonly pid: number;
  private readonly spawn: typeof safeSpawn;
  constructor(
    private home: string,
    private logger: JobLogger,
    deps: WakeHoldDeps = {}
  ) {
    this.platform = deps.platform ?? process.platform;
    this.pid = deps.pid ?? process.pid;
    this.spawn = deps.spawn ?? safeSpawn;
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

  async start(): Promise<void> {
    if (this.child) return;
    const generation = ++this.generation;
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
      child.stdin?.on('error', () => {});
      let stderr = '';
      child.stderr?.on('data', data => {
        stderr = (stderr + data).slice(-2000);
      });
      child.on('error', error => this.logger.warn('Wake hold unavailable', error));
      child.on('close', code => {
        if (this.child === child) this.child = undefined;
        if (code) this.logger.warn(`Wake hold exited ${code}: ${stderr}`);
      });
    } catch (error) {
      this.logger.warn('Wake hold unavailable', error);
    }
  }

  stop(): void {
    this.generation++;
    this.child?.stdin?.end();
    if (this.stopBy === 'kill') this.child?.kill();
    this.child = undefined;
  }
}
