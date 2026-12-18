import spawn from 'cross-spawn';
import { spawnStats } from './spawn-stats.js';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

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
let blocked: { until: number; id: string } | undefined;
export const jobWrapperHash = () =>
  createHash('sha256').update(JOB_WRAPPER_SOURCE).digest('hex').slice(0, 8);
export function jobWrapperDir(dir = process.env.AGENTS_JOBS_JOBWRAP_DIR) {
  const home = process.env.AGENTS_JOBS_HOME || join(homedir(), '.agents-jobs');
  return resolve(dir || join(home, 'bin'));
}
const marker = (exe: string) => exe.replace(/\.exe$/i, '.blocked');
const day = 86400000;

export function resetJobWrapperCache() {
  cached = blocked = undefined;
  warned = false;
}

export const jobWrapperIssue = () =>
  blocked ? 'Windows refused the Job Object launcher. Cleanup runs on cancel only.' : undefined;

function discard(path: string) {
  try {
    fs.rmSync(path, { force: true });
  } catch {
    /* Best effort. */
  }
}

const identity = (exe: string) => {
  const stat = fs.statSync(exe, { throwIfNoEntry: false });
  return stat ? `${stat.size}:${stat.mtimeMs}` : '';
};

function available(exe: string) {
  if (blocked) {
    const remaining = blocked.until - Date.now();
    if (remaining > 0 && remaining <= day && blocked.id === identity(exe)) return undefined;
    blocked = undefined;
    discard(marker(exe));
  }
  return exe;
}

export function recordRefusal(exe: string, error: unknown, args: string[]) {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code !== 'UNKNOWN' && code !== 'EPERM' && code !== 'EACCES') return false;
  // Windows counts quoting, doubled backslashes before quotes and the final NUL.
  const length = (s: string) => {
    if (s && !/[ \t"]/.test(s)) return s.length;
    const escaped = s.replace(/\\+|"/g, (m, i) =>
      m === '"' || i + m.length === s.length || s[i + m.length] === '"' ? m + m : m
    );
    return 2 + escaped.length;
  };
  if ([exe, ...args].reduce((n, s) => n + length(s) + 1, 0) > 32767) return false;
  spawnStats.count++;
  const temp = `${marker(exe)}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    blocked = { until: Date.now() + day, id: identity(exe) };
    fs.writeFileSync(temp, JSON.stringify({ ...blocked, code }));
    fs.renameSync(temp, marker(exe));
  } catch {
    discard(temp);
  }
  console.warn(`agents-jobs: ${jobWrapperIssue() ?? 'Launcher unavailable'} (${code})`);
  return true;
}

/** The optional arguments make compiler failure testable without changing the machine. */
export function jobWrapper(
  options: { compiler?: string; cacheDir?: string; warn?: (message: string) => void } = {}
): string | undefined {
  if (process.platform !== 'win32' || process.env.AGENTS_JOBS_NO_JOBOBJECT === '1')
    return undefined;
  const custom = options.compiler !== undefined || options.cacheDir !== undefined;
  if (!custom && cached !== undefined && (cached === null || fs.existsSync(cached)))
    return cached ? available(cached) : undefined;
  const hash = jobWrapperHash();
  const dir = jobWrapperDir(options.cacheDir);
  const target = join(dir, `jobwrap-${hash}.exe`);
  let result: string | undefined;
  let source: string | undefined;
  let output: string | undefined;
  try {
    if (!fs.existsSync(target)) {
      const compiler =
        options.compiler ??
        join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
      fs.mkdirSync(dir, { recursive: true });
      const temporary = join(
        dir,
        `jobwrap-${hash}-${process.pid}-${randomBytes(8).toString('hex')}`
      );
      source = `${temporary}.cs`;
      output = `${temporary}.exe`;
      fs.writeFileSync(source, JOB_WRAPPER_SOURCE);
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
        fs.linkSync(output, target);
      } catch {
        if (!fs.existsSync(target)) {
          // Serialize publishers on volumes without hard links.
          const lock = target + '.lock';
          fs.writeFileSync(lock, '', { flag: 'wx' });
          try {
            if (!fs.existsSync(target)) fs.renameSync(output, target);
          } finally {
            discard(lock);
          }
        }
      }
    }
    result = target;
  } catch (error) {
    if (!warned || options.warn)
      (options.warn ?? console.warn)(
        `agents-jobs: Job Object launcher unavailable; using process-tree cleanup: ${String(error)}`
      );
    warned = true;
  } finally {
    if (source) discard(source);
    if (output) discard(output);
  }
  if (custom) return result;
  cached = result ?? null;
  blocked = undefined;
  if (!result) return;
  try {
    blocked = JSON.parse(fs.readFileSync(marker(result), 'utf8'));
  } catch {
    /* No verdict. */
  }
  return available(result);
}
