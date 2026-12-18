import { Worker } from 'node:worker_threads';
import spawn from 'cross-spawn';
import { spawnStats } from './spawn-stats.js';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  linkSync,
  statSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';

/** CreateProcess flags. CREATE_NO_WINDOW (0x08000000) means no grandchild ever gets a visible console
 * (Windows Terminal tab). The launcher creates the child inside its job (PROC_THREAD_ATTRIBUTE_JOB_LIST
 * through EXTENDED_STARTUPINFO_PRESENT), so killing the launcher at any moment kills the child. If
 * Windows rejects the attribute, it falls back to CREATE_SUSPENDED, assign, then resume; a kill
 * between creation and assignment there would leave a suspended orphan. */
export const CREATE_SUSPENDED = 0x00000004;
export const CREATE_NO_WINDOW = 0x08000000;
export const EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
export const PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x0002000d;
export const LAUNCHER_CREATE_FLAGS = EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW;
export const LAUNCHER_FALLBACK_FLAGS = CREATE_SUSPENDED | CREATE_NO_WINDOW;
/** The C# compiler runs hidden too. */
export const COMPILER_SPAWN_OPTIONS = {
  windowsHide: true,
  encoding: 'utf8',
  timeout: 30000,
} as const;

// The child is in the job before it can create any descendants. The job handle is deliberately
// non-inheritable, so terminating this wrapper closes the last handle and kills the entire job.
export const JOB_WRAPPER_SOURCE = String.raw`
using System;
using System.Text;
using System.Runtime.InteropServices;
class JobWrap {
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a,b,c,d,e,f; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT {
    public long processTime, jobTime; public uint flags; public UIntPtr min, max;
    public uint active; public UIntPtr affinity; public uint priority, scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] struct EXTENDED_LIMIT {
    public BASIC_LIMIT basic; public IO_COUNTERS io; public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
  }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct STARTUPINFO {
    public int cb; public string reserved, desktop, title; public int x,y,xSize,ySize,xCount,yCount,fill,flags;
    public short show, reserved2; public IntPtr reservedPtr, stdin, stdout, stderr;
  }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO si; public IntPtr attributes; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr process, thread; public int pid, tid; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, IntPtr info, uint length);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string app, StringBuilder command, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, EntryPoint="CreateProcessW")] static extern bool CreateProcessEx(string app, StringBuilder command, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);
  static string Quote(string s) {
    var b = new StringBuilder("\""); int slashes = 0;
    foreach (char c in s) {
      if (c == '\\') { slashes++; continue; }
      if (c == '"') { b.Append('\\', slashes * 2 + 1); b.Append(c); }
      else { b.Append('\\', slashes); b.Append(c); }
      slashes = 0;
    }
    b.Append('\\', slashes * 2); return b.Append('"').ToString();
  }
  // Creates the child already inside the job, so no kill can orphan it half-started.
  static bool CreateInJob(IntPtr job, string app, string command, STARTUPINFO si, out PROCESS_INFORMATION pi) {
    pi = new PROCESS_INFORMATION();
    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    if (size == IntPtr.Zero) return false;
    IntPtr list = Marshal.AllocHGlobal(size); IntPtr jobs = Marshal.AllocHGlobal(IntPtr.Size);
    try {
      if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) return false;
      try {
        Marshal.WriteIntPtr(jobs, job);
        if (!UpdateProcThreadAttribute(list, 0, (IntPtr)0x0002000d, jobs, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) return false;
        var ex = new STARTUPINFOEX(); ex.si = si; ex.si.cb = Marshal.SizeOf(ex); ex.attributes = list;
        return CreateProcessEx(app, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true, 0x08080000, IntPtr.Zero, null, ref ex, out pi);
      } finally { DeleteProcThreadAttributeList(list); }
    } finally { Marshal.FreeHGlobal(jobs); Marshal.FreeHGlobal(list); }
  }
  static int Main(string[] args) {
    if (args.Length == 0) return 127;
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) return 127;
    var limits = new EXTENDED_LIMIT(); limits.basic.flags = 0x2000;
    int size = Marshal.SizeOf(limits); IntPtr ptr = Marshal.AllocHGlobal(size);
    Marshal.StructureToPtr(limits, ptr, false);
    bool configured = SetInformationJobObject(job, 9, ptr, (uint)size); Marshal.FreeHGlobal(ptr);
    if (!configured) { CloseHandle(job); return 127; }
    var command = new StringBuilder(); foreach (string arg in args) { if (command.Length != 0) command.Append(' '); command.Append(Quote(arg)); }
    var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si); si.flags = 0x100;
    si.stdin = GetStdHandle(-10); si.stdout = GetStdHandle(-11); si.stderr = GetStdHandle(-12);
    PROCESS_INFORMATION pi;
    bool trace = Environment.GetEnvironmentVariable("AGENTS_JOBS_LAUNCHER_TRACE") == "1";
    if (CreateInJob(job, args[0], command.ToString(), si, out pi)) {
      if (trace) Console.Error.WriteLine("agents-jobs launcher: job-list");
    } else {
      if (trace) Console.Error.WriteLine("agents-jobs launcher: suspend-assign");
      if (!CreateProcess(args[0], new StringBuilder(command.ToString()), IntPtr.Zero, IntPtr.Zero, true, 0x08000004, IntPtr.Zero, null, ref si, out pi)) { CloseHandle(job); return 127; }
      if (!AssignProcessToJobObject(job, pi.process)) {
        // Preserve job execution on systems that forbid nested jobs, without claiming containment.
        Console.Error.WriteLine("agents-jobs: Job Object assignment failed; using process-tree cleanup");
      }
      if (ResumeThread(pi.thread) == 0xffffffff) { TerminateProcess(pi.process, 127); CloseHandle(pi.thread); CloseHandle(pi.process); CloseHandle(job); return 127; }
    }
    CloseHandle(pi.thread); WaitForSingleObject(pi.process, 0xffffffff);
    uint code; if (!GetExitCodeProcess(pi.process, out code)) code = 127;
    CloseHandle(pi.process); CloseHandle(job); return unchecked((int)code);
  }
}
`;

let cached: string | null | undefined;
let warned = false;
let issue: string | undefined;
let checking = false;

/** Keep both compilation and the first probe off the MCP event loop. Early requests go direct. */
export async function warmJobWrapper(): Promise<void> {
  if (
    process.platform !== 'win32' ||
    process.env.AGENTS_JOBS_NO_JOBOBJECT === '1' ||
    cached !== undefined ||
    checking
  )
    return;
  checking = true;
  try {
    await new Promise<void>((resolve, reject) => {
      const worker = new Worker(new URL('./jobobject-worker.js', import.meta.url), {
        execArgv: [],
      });
      worker.once('message', result => {
        cached = result.exe ?? null;
        issue = result.issue;
        spawnStats.count += result.count;
        resolve();
      });
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('Launcher check exited without a result')));
    });
  } catch (error) {
    cached = null;
    issue = `Job Object launcher check failed: ${String(error)}`;
  } finally {
    checking = false;
  }
}

/** The health issue for a refused launcher, and the warning text. */
export const BLOCKED_MESSAGE =
  'Smart App Control or an application-control policy blocked the Job Object launcher; using process-tree cleanup';
/** A negative verdict on disk is trusted this long, so each server start does not trigger (and show) a new block. */
export const BLOCKED_RETRY_MS = 24 * 60 * 60 * 1000;
/** The probe child and the exit code it must return through the launcher. */
export const PROBE_EXIT_CODE = 7;

/** `refused`: Windows would not start the launcher. Otherwise it ran badly (timeout, wrong exit code). */
export type ProbeResult = { ok: true } | { ok: false; refused: boolean; error: string };

/** How libuv reports an image that Windows will not start; a policy block is UNKNOWN. */
const REFUSED_CODES = new Set(['UNKNOWN', 'EACCES', 'EPERM']);

/** Runs the launcher once with a trivial child (this Node with a known exit code), through the
 * same cross-spawn path real launches use. A policy refusal surfaces as a spawn error (UNKNOWN). */
export function probeJobWrapper(exe: string): ProbeResult {
  spawnStats.count++;
  const run = spawn.sync(exe, [process.execPath, '-e', `process.exit(${PROBE_EXIT_CODE})`], {
    ...COMPILER_SPAWN_OPTIONS,
    timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (run.error) {
    const code = (run.error as NodeJS.ErrnoException).code ?? '';
    return { ok: false, refused: !run.pid && REFUSED_CODES.has(code), error: run.error.message };
  }
  if (run.status !== PROBE_EXIT_CODE)
    return {
      ok: false,
      refused: false,
      error: `exit ${String(run.status)} instead of ${PROBE_EXIT_CODE}: ${String(run.stderr ?? '').trim()}`,
    };
  return { ok: true };
}

/** The launcher's file name is keyed by this hash of its source: `jobwrap-<hash>.exe`. */
export function jobWrapperHash(): string {
  return createHash('sha256').update(JOB_WRAPPER_SOURCE).digest('hex').slice(0, 8);
}

/** The folder that holds the launcher: an explicit cacheDir, AGENTS_JOBS_JOBWRAP_DIR, then `<home>/bin`. */
export function jobWrapperDir(cacheDir?: string): string {
  return resolve(
    cacheDir ??
      (process.env.AGENTS_JOBS_JOBWRAP_DIR ||
        join(process.env.AGENTS_JOBS_HOME || join(homedir(), '.agents-jobs'), 'bin'))
  );
}

function markerFor(exe: string): string {
  return exe.replace(/\.exe$/i, '.blocked');
}

function identity(exe: string): string {
  const { size, mtimeMs } = statSync(exe);
  return `${size}:${mtimeMs}`;
}

/** A negative verdict newer than BLOCKED_RETRY_MS, for an executable that still exists. */
function blockedRecently(exe: string, now: number): boolean {
  if (!existsSync(exe)) return false;
  try {
    const verdict = JSON.parse(readFileSync(markerFor(exe), 'utf8')) as {
      blockedAt?: string;
      identity?: string;
    };
    if (verdict.identity !== identity(exe)) return false;
    const at = Date.parse(verdict.blockedAt ?? '');
    return Number.isFinite(at) && now - at >= 0 && now - at < BLOCKED_RETRY_MS;
  } catch {
    return false;
  }
}

function writeVerdict(exe: string, error: string, now: number, id: string): void {
  const temp = `${markerFor(exe)}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    const hash = /jobwrap-([0-9a-f]+)\.exe$/i.exec(exe)?.[1];
    writeFileSync(
      temp,
      JSON.stringify(
        { hash, exe, identity: id, blockedAt: new Date(now).toISOString(), error },
        null,
        2
      )
    );
    renameSync(temp, markerFor(exe));
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* Read-only directory. */
    }
  }
}

/**
 * Health text for a failed probe. Only a refusal is saved for a day and blamed on a policy; a
 * timeout or wrong exit code can be passing (heavy load), so it counts for this process only.
 */
function recordFailure(
  exe: string,
  verdict: Extract<ProbeResult, { ok: false }>,
  now: number,
  id: string,
  cause = verdict.error
): string {
  if (!verdict.refused)
    return `Job Object launcher probe failed (${verdict.error}); using process-tree cleanup until this server restarts`;
  writeVerdict(exe, cause, now, id);
  return BLOCKED_MESSAGE;
}

/** The current launcher problem for health.issues, if any. */
export function jobWrapperIssue(): string | undefined {
  return checking ? 'Job Object launcher not checked yet' : issue;
}

/** Test hook: forget the in-process verdict. */
export function resetJobWrapperCache(): void {
  cached = undefined;
  warned = false;
  issue = undefined;
}

/**
 * A spawn through the launcher failed before the child started. The caller retries directly either
 * way; the launcher is marked unavailable only if a fresh probe fails too, so an unrelated spawn
 * error (an overlong command line) does not turn the launcher off.
 */
export function markJobWrapperBlocked(
  exe: string,
  error: unknown,
  probe: (exe: string) => ProbeResult = probeJobWrapper,
  now = Date.now()
): boolean {
  let id: string;
  try {
    id = identity(exe);
  } catch {
    return false;
  }
  const verdict = probe(exe);
  if (verdict.ok) return false;
  const message = error instanceof Error ? error.message : String(error);
  issue = recordFailure(exe, verdict, now, id, `${message}; probe: ${verdict.error}`);
  if (cached === exe) cached = null;
  if (!warned) console.warn(`agents-jobs: ${issue}: ${message}`);
  warned = true;
  return true;
}

/** The optional arguments make compiler failure and the probe testable without changing the machine. */
export function jobWrapper(
  options: {
    compiler?: string;
    cacheDir?: string;
    warn?: (message: string) => void;
    probe?: (exe: string) => ProbeResult;
    now?: number;
  } = {}
): string | undefined {
  if (checking || process.platform !== 'win32' || process.env.AGENTS_JOBS_NO_JOBOBJECT === '1')
    return undefined;
  const custom =
    options.compiler !== undefined || options.cacheDir !== undefined || options.probe !== undefined;
  if (!custom && cached !== undefined && (cached === null || existsSync(cached)))
    return cached ?? undefined;
  const hash = jobWrapperHash();
  const dir = jobWrapperDir(options.cacheDir);
  const target = join(dir, `jobwrap-${hash}.exe`);
  const now = options.now ?? Date.now();
  const warn = (message: string) => {
    if (!warned || options.warn) (options.warn ?? console.warn)(message);
    if (!options.warn) warned = true;
  };
  let result: string | undefined;
  let problem: string | undefined;
  let source: string | undefined;
  let output: string | undefined;
  try {
    if (blockedRecently(target, now)) {
      problem = BLOCKED_MESSAGE;
      warn(`agents-jobs: ${BLOCKED_MESSAGE} (cached verdict ${markerFor(target)})`);
    } else {
      if (!existsSync(target)) {
        const compiler =
          options.compiler ??
          join(
            process.env.WINDIR || 'C:\\Windows',
            'Microsoft.NET',
            'Framework64',
            'v4.0.30319',
            'csc.exe'
          );
        mkdirSync(dir, { recursive: true });
        const temporary = join(
          dir,
          `jobwrap-${hash}-${process.pid}-${randomBytes(8).toString('hex')}`
        );
        source = `${temporary}.cs`;
        output = `${temporary}.exe`;
        writeFileSync(source, JOB_WRAPPER_SOURCE);
        spawnStats.count++;
        const compilation = spawn.sync(
          compiler,
          ['/nologo', '/target:exe', `/out:${output}`, source],
          { ...COMPILER_SPAWN_OPTIONS }
        );
        if (compilation.error || compilation.status !== 0)
          throw new Error(
            compilation.error?.message ||
              compilation.stderr ||
              compilation.stdout ||
              'compiler failed'
          );
        try {
          // Atomic create-if-absent. A competing server may already have an allowed binary.
          linkSync(output, target);
        } catch (error) {
          if (!existsSync(target)) throw error;
        }
      }
      const id = identity(target);
      const verdict = (options.probe ?? probeJobWrapper)(target);
      if (verdict.ok) {
        try {
          rmSync(markerFor(target), { force: true });
        } catch {
          /* A stale marker is ignored once the executable is replaced or the verdict expires. */
        }
        result = target;
      } else {
        problem = recordFailure(target, verdict, now, id);
        warn(`agents-jobs: ${problem}: ${verdict.error}`);
      }
    }
  } catch (error) {
    problem = `Job Object launcher unavailable; using process-tree cleanup: ${String(error)}`;
    warn(`agents-jobs: ${problem}`);
  } finally {
    try {
      if (source) rmSync(source, { force: true });
    } catch {
      /* Best effort. */
    }
    try {
      if (output) rmSync(output, { force: true });
    } catch {
      /* Best effort. */
    }
  }
  if (!custom) {
    cached = result ?? null;
    issue = problem;
  }
  return result;
}
