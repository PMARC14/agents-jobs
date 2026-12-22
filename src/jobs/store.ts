import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  renameSync,
  readdirSync,
  rmSync,
  existsSync,
  createReadStream,
  openSync,
  closeSync,
  readSync,
  fstatSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { FailureReason, JobMeta, JobState, Owner } from './connector.js';
import { JobError } from './errors.js';
import { mkdirPrivate, PRIVATE_DIR, PRIVATE_FILE, tightenHome } from './private-fs.js';

export type TransitionListener = (job: JobMeta, previous: JobState | undefined) => void;

export const files = {
  prompt: 'prompt.txt',
  stdout: 'stdout',
  stderr: 'stderr',
  final: 'final.txt',
  patch: 'patch.diff',
  stat: 'stat.txt',
  verify: 'verify',
  reasoning: 'reasoning',
  notes: 'notes.ndjson',
} as const;
export type JobFile = keyof typeof files;
export const terminal = (job: JobMeta) =>
  ['completed', 'failed', 'killed', 'lost'].includes(job.state);
/** The one place a quota pause is explained to callers: until when, the re-check cadence, and the override. */
export function pauseNote(
  job: Pick<JobMeta, 'state' | 'reason' | 'resetAt' | 'pauseCleared'>
): string | undefined {
  if (job.state !== 'paused' || job.reason !== 'usage_limit' || job.pauseCleared) return undefined;
  const until = job.resetAt
    ? `until ${new Date(job.resetAt).toLocaleString()}`
    : 'until the usage limit resets (reset time unknown)';
  return `Paused by a usage limit ${until}; usage is re-checked every 5 minutes; agent_retry starts it now.`;
}
export const sameOwner = (a: Owner | undefined, b: Owner) =>
  a?.pid === b.pid && a.startTime === b.startTime;

/** A connector, quota scope or legacy model that hit a usage limit, independent of any job record. */
export interface QuotaPause {
  connector: string;
  model?: string;
  scope?: string;
  resetAt?: number;
  since: number;
}

export function atomicWrite(path: string, data: string | Buffer): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data, { flag: 'wx', mode: PRIVATE_FILE });
    const deadline = Date.now() + 2000;
    while (true) {
      try {
        renameSync(temp, path);
        break;
      } catch (error) {
        // Windows readers/antivirus can briefly hold a handle without delete sharing.
        if (
          process.platform !== 'win32' ||
          !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '') ||
          Date.now() >= deadline
        )
          throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Immutable record written after a job's outputs; the authority on how it ended. */
export interface ExitSentinel {
  outcome: 'exit' | 'cancel' | 'timeout' | 'error';
  code: number | null;
  signal: string | null;
  finishedAt: number;
  state: 'completed' | 'failed' | 'killed';
  reason?: string;
  /** Settled facts recovery must restore, so a crash cannot turn verify_failed into completed. */
  verify?: JobMeta['verify'];
  error?: string;
  worktreeEscape?: JobMeta['worktreeEscape'];
}

export function failureReason(job: JobMeta): FailureReason | undefined {
  if (
    job.state === 'queued' ||
    job.state === 'running' ||
    (job.state === 'paused' && job.reason === 'question_expired')
  )
    return undefined;
  if (job.verify && !job.verify.passed && job.state === 'completed') return 'verify_failed';
  if (job.state === 'completed') return undefined;
  const reasons: Record<string, FailureReason> = {
    usage_limit: 'quota_exhausted',
    timeout: 'timeout',
    cancelled: 'cancelled',
    stalled: 'stalled',
    limit_reached: 'limit_reached',
    'kill-failed': 'kill_failed',
    owner_gone: 'lost',
    no_result: 'cli_error',
    superseded: 'superseded',
    approval_hook_inactive: 'approval_hook_inactive',
    sample_error: 'cli_error',
  };
  const known = reasons[job.reason ?? ''] ?? (job.state === 'lost' ? 'lost' : undefined);
  if (known) return known;
  if (
    /\b(?:sign[-_ ]?in|log[-_ ]?in|auth|auth(?:enticat|oriz)\w*|unauthori[sz]ed|credentials|api[-_ ]?key)\b/i.test(
      job.error ?? ''
    )
  )
    return 'auth';
  return 'cli_error';
}

function fstatSize(path: string): number {
  const fd = openSync(path, 'r');
  try {
    return fstatSync(fd).size;
  } finally {
    closeSync(fd);
  }
}

// Only observable job events advance seq; output/progress writes and input removal do not.
function startsEvent(job: JobMeta, previous?: JobMeta): boolean {
  if (job.state === 'paused') return previous?.state !== 'paused';
  if (terminal(job)) return !previous || !terminal(previous);
  if (job.state !== 'running') return false;
  // Answering one of several pending inputs leaves the rest as a new event; a watch already claimed the old seq.
  const pending = (item: JobMeta) => (item.awaitingInput ? 1 : 0) + (item.pendingApproval ? 1 : 0);
  if (previous?.state === 'running' && pending(job) > 0 && pending(job) < pending(previous))
    return true;
  return !!(
    (job.awaitingInput && job.awaitingInput.qid !== previous?.awaitingInput?.qid) ||
    (job.pendingApproval &&
      (job.pendingApproval.id !== previous?.pendingApproval?.id ||
        job.pendingApproval.requestedAt !== previous?.pendingApproval?.requestedAt))
  );
}

/** How long the idle scan (`JobStore.peek`) is shared. Writes in this process clear it at once. */
export const PEEK_TTL_MS = 2000;
/** Longer while every job is finished: only another server's new, unowned job could need this one. */
export const IDLE_PEEK_TTL_MS = 10_000;
/** Marker staging files this old were abandoned by a dead server. */
const STALE_TASK_TMP_MS = 5 * 60_000;
/** How long `peek` trusts a finished record it has read; finished jobs never become unfinished. */
export const SETTLED_TTL_MS = 60_000;
interface PeekCache {
  at: number;
  ttl: number;
  jobs: JobMeta[];
  settled: Map<string, JobMeta>;
  settledAt: number;
}
const peekCache = new Map<string, PeekCache>();
/** Makes the next `peek` rescan, rereading this job even if it was finished. */
function expirePeek(home: string, id: string): void {
  const hit = peekCache.get(home);
  if (!hit) return;
  hit.at = -Infinity;
  hit.settled.delete(id);
}
/** Write listeners are per home, so a write through any connector's store reaches every watcher. */
const listenersByHome = new Map<string, Set<TransitionListener>>();

export class JobStore {
  private readonly listeners: Set<TransitionListener>;

  constructor(readonly home: string) {
    mkdirPrivate(join(home, 'jobs'));
    tightenHome(home);
    let listeners = listenersByHome.get(home);
    if (!listeners) listenersByHome.set(home, (listeners = new Set()));
    this.listeners = listeners;
  }

  dir(id: string): string {
    if (!/^[a-zA-Z0-9-]+$/.test(id))
      throw new JobError('invalid_arguments', `Invalid jobId: ${id}`);
    return join(this.home, 'jobs', id);
  }

  path(id: string, name: JobFile): string {
    return join(this.dir(id), files[name]);
  }

  /** Writes exit.json once, atomically; an existing sentinel is never rewritten. */
  writeExit(id: string, sentinel: ExitSentinel): void {
    const path = join(this.dir(id), 'exit.json');
    if (existsSync(path)) return;
    atomicWrite(path, JSON.stringify(sentinel));
  }

  readExit(id: string): ExitSentinel | undefined {
    try {
      const value = JSON.parse(readFileSync(join(this.dir(id), 'exit.json'), 'utf8'));
      return ['completed', 'failed', 'killed'].includes(value?.state) &&
        Number.isFinite(value.finishedAt)
        ? value
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * `list()` for the queue's idle check, shared by every store on this home in this process.
   * Another server's writes show up within the TTL; it pumps its own jobs, so that only delays
   * the rare claim of an unowned queued job. Finished records are reread once per SETTLED_TTL_MS, so
   * the cost follows unfinished jobs, not retained ones. Decisions under the lock use `list()`.
   */
  peek(now = Date.now()): JobMeta[] {
    const hit = peekCache.get(this.home);
    if (hit && now - hit.at >= 0 && now - hit.at < hit.ttl) return hit.jobs;
    const reuse = hit && now - hit.settledAt >= 0 && now - hit.settledAt < SETTLED_TTL_MS;
    const jobs = this.scan(id => (reuse ? hit.settled.get(id) : undefined));
    const settled = jobs.filter(job => terminal(job) && !job.reserved && !job.orphanPreserved);
    peekCache.set(this.home, {
      at: now,
      ttl: settled.length === jobs.length ? IDLE_PEEK_TTL_MS : PEEK_TTL_MS,
      jobs,
      settled: new Map(settled.map(job => [job.id, job])),
      settledAt: reuse ? hit.settledAt : now,
    });
    return jobs;
  }

  create(meta: JobMeta, prompt: string): void {
    expirePeek(this.home, meta.id);
    meta.seq = startsEvent(meta) ? 1 : 0;
    mkdirSync(this.dir(meta.id), { mode: PRIVATE_DIR });
    try {
      // Nobody reads a new folder before meta.json exists, so only that file needs a temp and rename.
      for (const name of Object.keys(files) as JobFile[])
        writeFileSync(this.path(meta.id, name), name === 'prompt' ? prompt : '', {
          flag: 'wx',
          mode: PRIVATE_FILE,
        });
      atomicWrite(join(this.dir(meta.id), 'meta.json'), JSON.stringify(meta));
    } catch (error) {
      rmSync(this.dir(meta.id), { recursive: true, force: true });
      throw error;
    }
  }

  get(id: string): JobMeta {
    try {
      const meta: JobMeta = JSON.parse(readFileSync(join(this.dir(id), 'meta.json'), 'utf8'));
      // A case-variant id reaches the same file on a case-insensitive filesystem but is not the job's id.
      if (meta.id !== id) throw new JobError('unknown_job', `Unknown jobId: ${id}`);
      return meta;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new JobError('unknown_job', `Unknown jobId: ${id}`);
      throw error;
    }
  }

  list(): JobMeta[] {
    return this.scan();
  }

  private scan(known?: (id: string) => JobMeta | undefined): JobMeta[] {
    return readdirSync(join(this.home, 'jobs'))
      .flatMap(id => {
        if (!/^[a-zA-Z0-9-]+$/.test(id)) return [];
        const job = known?.(id) ?? this.readForList(id);
        return job ? [job] : [];
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * A job another server pruned mid-scan is simply gone, and a corrupt record cannot be repaired by
   * waiting. A locked record may be a running job, so it is retried past atomicWrite's 2 s window and
   * then fails the scan: scheduling from a partial list could double-start a job or reuse its slot.
   */
  private readForList(id: string): JobMeta | undefined {
    const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    for (let attempt = 0; ; attempt++) {
      try {
        return this.get(id);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (error instanceof SyntaxError) return undefined; // Writes are atomic: this will not resolve itself.
        const locked = ['EBUSY', 'EPERM', 'EACCES'].includes(code);
        if (!locked) return undefined; // Gone: atomic replacement never leaves meta.json missing.
        if (attempt >= 25) throw error;
        pause();
      }
    }
  }

  save(meta: JobMeta, owner: Owner): void {
    const current = this.get(meta.id);
    if (!sameOwner(current.owner, owner) || !sameOwner(meta.owner, owner))
      throw new Error('Only the job owner may update this job');
    this.write(meta);
  }

  // Recovery and claiming unowned records must be performed under the machine lock.
  write(meta: JobMeta): void {
    let previous: JobState | undefined;
    let current: JobMeta | undefined;
    {
      try {
        current = this.get(meta.id);
        previous = current.state;
      } catch {
        /* No readable previous record. */
      }
    }
    meta.seq = (current?.seq ?? meta.seq ?? 0) + (startsEvent(meta, current) ? 1 : 0);
    if ((meta.state === 'queued' || meta.state === 'running') && previous !== meta.state) {
      for (const marker of ['woken', 'collected'])
        rmSync(join(this.dir(meta.id), marker), { force: true });
    }
    meta.failureReason = failureReason(meta);
    if (meta.state === 'queued' || meta.state === 'running') meta.partial = undefined;
    else {
      const final = readFileSync(this.path(meta.id, 'final'), 'utf8').trim();
      const output = ['stdout', 'stderr'].some(name => {
        try {
          return fstatSize(this.path(meta.id, name as 'stdout' | 'stderr')) > 0;
        } catch {
          return false;
        }
      });
      meta.partial =
        (!final && output) ||
        meta.reason === 'timeout' ||
        (meta.state === 'killed' && !!meta.startedAt && meta.reason !== 'superseded')
          ? true
          : undefined;
    }
    meta.updatedAt = Date.now();
    expirePeek(this.home, meta.id);
    atomicWrite(join(this.dir(meta.id), 'meta.json'), JSON.stringify(meta));
    for (const listener of [...this.listeners]) {
      try {
        listener({ ...meta }, previous);
      } catch {
        /* A listener must never break persistence. */
      }
    }
  }

  /** Subscribes to every persisted record write; returns an unsubscribe function. */
  onWrite(listener: TransitionListener): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  // Quota pauses are shared state: read and change them only under the machine lock.
  pauses(): QuotaPause[] {
    try {
      return JSON.parse(readFileSync(join(this.home, 'pauses.json'), 'utf8')) as QuotaPause[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  writePauses(pauses: QuotaPause[]): void {
    atomicWrite(join(this.home, 'pauses.json'), JSON.stringify(pauses));
  }

  read(id: string, name: JobFile): string {
    return readFileSync(this.path(id, name), 'utf8');
  }

  async page(id: string, name: JobFile, offset: number, limit: number) {
    let total = 0;
    let text = '';
    const path = this.path(id, name);
    for await (const chunk of createReadStream(path, { encoding: 'utf8' })) {
      const part = String(chunk);
      if (total < offset + limit && total + part.length > offset) {
        text += part.slice(Math.max(0, offset - total), Math.max(0, offset + limit - total));
      }
      total += part.length;
    }
    return { text, offset, nextOffset: Math.min(offset + text.length, total), total, path };
  }

  /** Pages an in-memory string with the same shape as `page`. */
  pageText(text: string, offset: number, limit: number, path: string) {
    const part = text.slice(offset, offset + limit);
    return {
      text: part,
      offset,
      nextOffset: Math.min(offset + part.length, text.length),
      total: text.length,
      path,
    };
  }

  tail(
    id: string,
    name: 'stdout' | 'stderr' | 'reasoning' | 'notes',
    count: number,
    completeLines = false
  ): string {
    const fd = openSync(this.path(id, name), 'r');
    try {
      const size = fstatSync(fd).size;
      // Activity scans need room for whole events: one Claude tool result can exceed 64 KiB.
      const start = Math.max(0, size - (completeLines ? 262144 : 65536));
      // A preceding byte distinguishes a full first line from a clipped one.
      const offset = completeLines && start > 0 ? start - 1 : start;
      const buffer = Buffer.alloc(size - offset);
      const length = readSync(fd, buffer, 0, buffer.length, offset);
      let bytes = buffer.subarray(0, length);
      if (completeLines && start > 0) {
        const newline = bytes.indexOf(0x0a);
        if (newline === -1) return '';
        bytes = bytes.subarray(newline + 1);
      }
      if (completeLines) bytes = bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1);
      return bytes.toString('utf8').split(/\r?\n/).slice(-count).join('\n');
    } finally {
      closeSync(fd);
    }
  }

  /** Removes expired finished records and their tasks; returns the removed records. */
  prune(now = Date.now(), retentionDays = 7): JobMeta[] {
    const pruned = new Set<string>();
    const removed: JobMeta[] = [];
    for (const job of this.list()) {
      if (
        terminal(job) &&
        !job.reserved &&
        now - (job.finishedAt ?? job.updatedAt) > retentionDays * 86400000
      ) {
        expirePeek(this.home, job.id);
        rmSync(this.dir(job.id), { recursive: true, force: true });
        pruned.add(job.id);
        removed.push(job);
      }
    }
    const tasks = join(this.home, 'tasks');
    if (existsSync(tasks)) {
      // Terminal-marker staging files (`<taskId>.<uuid>.tmp`) left by a server that died mid-claim.
      for (const file of readdirSync(tasks)) {
        if (!/^[a-zA-Z0-9-]+\.[0-9a-f-]{36}\.tmp$/.test(file)) continue;
        try {
          if (now - statSync(join(tasks, file)).mtimeMs > STALE_TASK_TMP_MS)
            rmSync(join(tasks, file), { force: true });
        } catch {
          /* Gone already. */
        }
      }
      if (pruned.size) {
        for (const file of readdirSync(tasks)) {
          if (file.endsWith('.json')) {
            let jobId: string;
            try {
              jobId = JSON.parse(readFileSync(join(tasks, file), 'utf8')).jobId;
            } catch {
              continue;
            }
            if (pruned.has(jobId)) {
              rmSync(join(tasks, file), { force: true });
              rmSync(join(tasks, `${file.slice(0, -5)}.terminal`), { force: true });
            }
          } else if (file.endsWith('.terminal')) {
            const id = file.slice(0, -'.terminal'.length);
            let jobId: string | undefined;
            try {
              jobId = JSON.parse(readFileSync(join(tasks, file), 'utf8')).jobId;
            } catch {}
            if ((jobId && pruned.has(jobId)) || !existsSync(join(tasks, `${id}.json`)))
              rmSync(join(tasks, file), { force: true });
          }
        }
      }
    }
    const prs = join(this.home, 'prs');
    if (pruned.size && existsSync(prs)) {
      const remaining = this.list();
      const remainingIds = new Set(remaining.map(job => job.id));
      for (const file of readdirSync(prs)) {
        if (!file.endsWith('.json')) continue;
        const path = join(prs, file);
        let parsed: unknown;
        try {
          parsed = JSON.parse(readFileSync(path, 'utf8'));
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const record = parsed as Record<string, unknown>;
        const inFlightObj =
          record.inFlight && typeof record.inFlight === 'object' && !Array.isArray(record.inFlight)
            ? (record.inFlight as { childId?: unknown })
            : undefined;
        const anchor = typeof record.anchorJobId === 'string' ? record.anchorJobId : undefined;
        const child = typeof inFlightObj?.childId === 'string' ? inFlightObj.childId : undefined;
        const anchorAlive = anchor !== undefined && remainingIds.has(anchor);
        const childAlive = child !== undefined && remainingIds.has(child);
        if (anchor && !anchorAlive && !childAlive) rmSync(path, { force: true });
      }
    }
    return removed;
  }
}
