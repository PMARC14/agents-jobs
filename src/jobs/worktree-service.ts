import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Connector, JobLogger, JobMeta, Owner, Worktree } from './connector.js';
import type { JobsConfig } from './config.js';
import { withLock } from './lock.js';
import { mkdirPrivate } from './private-fs.js';
import { ownerAlive } from './proc.js';
import { atomicWrite, sameOwner, terminal, type JobStore } from './store.js';
import {
  createWorktree,
  collectWorktree,
  discardWorktree,
  mainCheckoutState,
  diffMainCheckout,
  type MainCheckoutState,
} from './worktree.js';

const GIT_BOUND_MS = 10_000;
/** Live collect claims in this process: marker file -> claim token. Shared by every manager, whatever its connector. */
const collectClaims = new Map<string, string>();
/** Resolves to the promise's value, or undefined after `ms`; the promise keeps running but its result is dropped. */
function bounded<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout;
  promise.catch(() => {});
  return Promise.race([
    promise,
    new Promise<undefined>(done => {
      timer = setTimeout(() => done(undefined), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export class WorktreeService {
  constructor(
    private readonly config: Pick<JobsConfig, 'home'>,
    private readonly store: JobStore,
    private readonly connector: Pick<Connector, 'id'>,
    private readonly logger: JobLogger,
    private readonly getOwner: () => Owner,
    private readonly owns: (job: JobMeta) => boolean,
    private readonly replaceable: (other: JobMeta, original: JobMeta) => boolean
  ) {}

  /** Create and discard run under the caller's admission lock. */
  createLocked(cwd: string, label: string | undefined, id: string): Promise<Worktree> {
    return createWorktree(cwd, label, id, this.connector.id, this.config.home);
  }

  discardLocked(worktree: Worktree): Promise<void> {
    return discardWorktree(worktree, this.config.home);
  }

  /** Must run under the shared lock. Two continuations must never edit one worktree at once. */
  assertFreeLocked(path: string, original: JobMeta): void {
    const busy = this.store
      .list()
      .find(
        other =>
          other.id !== original.id &&
          other.worktree?.path === path &&
          !other.worktree.removed &&
          (other.reserved ||
            (!terminal(other) &&
              !(
                other.state === 'paused' &&
                (other.pauseCleared || this.replaceable(other, original))
              )))
      );
    if (busy)
      throw new Error(
        `Job ${busy.id} already continues in this worktree; wait for it to stop or stop it first`
      );
    if (existsSync(this.collectMark(path)))
      throw new Error('This worktree is being collected; retry after agent_collect returns');
  }

  /** Marker that reserves a worktree while agent_collect runs its git calls outside the shared lock. */
  private collectMark(worktreePath: string) {
    return join(
      this.config.home,
      'collecting',
      `${createHash('sha256').update(worktreePath).digest('hex').slice(0, 16)}.json`
    );
  }

  /** Under the caller's lock, lists live collect reservations and optionally reaps stale markers. */
  async liveCollectsLocked(reap: boolean): Promise<Set<string>> {
    const dir = join(this.config.home, 'collecting'),
      paths = new Set<string>();
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return paths;
    }
    for (const name of names) {
      const file = join(dir, name);
      try {
        const mark = JSON.parse(readFileSync(file, 'utf8')) as {
          path: string;
          owner: Owner;
          token?: string;
        };
        // A marker of this process outlives its collect only if the final unlink failed. Every manager
        // in the process shares the claim registry, so a sibling connector's live claim is never reaped.
        const mine = sameOwner(mark.owner, this.getOwner());
        if (
          reap &&
          (mine
            ? !mark.token || collectClaims.get(file) !== mark.token
            : !(await ownerAlive(mark.owner)))
        ) {
          unlinkSync(file);
          continue;
        }
        paths.add(mark.path);
      } catch {
        /* Partly written or already removed. */
      }
    }
    return paths;
  }

  // The shared lock is held only to claim and to record. The claim writes a per-worktree marker that
  // promotion, follow-ups, requeue and other collects treat as busy, so the git calls (10 minute
  // timeout each) run without stalling every server's queue.
  async collect(jobId: string, remove: 'none' | 'worktree' | 'worktree+branch' = 'none') {
    const mark = { path: '', file: '', token: randomUUID() };
    const job = await withLock(this.config.home, async () => {
      const job = this.store.get(jobId);
      if (!job.worktree) throw new Error('This job has no worktree');
      if (job.state === 'running' || job.reserved || job.state === 'queued')
        throw new Error('Wait for the job to stop before collecting its worktree');
      if (job.connector !== this.connector.id || (!this.owns(job) && !terminal(job)))
        throw new Error(
          'Only the same connector can collect a terminal job; non-terminal jobs require the owning server'
        );
      // Requeue copies the worktree reference, so every job that points at it must be idle.
      // A paused job that was requeued will never resume and does not count.
      const busy = this.store
        .list()
        .find(
          other =>
            other.id !== job.id &&
            other.worktree?.path === job.worktree!.path &&
            (other.reserved ||
              (!terminal(other) && !(other.state === 'paused' && other.pauseCleared)))
        );
      if (busy)
        throw new Error(`Job ${busy.id} still uses this worktree; wait for it to stop first`);
      if ((await this.liveCollectsLocked(true)).has(job.worktree.path))
        throw new Error('This worktree is already being collected');
      mark.path = job.worktree.path;
      mark.file = this.collectMark(mark.path);
      mkdirPrivate(dirname(mark.file));
      atomicWrite(
        mark.file,
        JSON.stringify({
          path: mark.path,
          jobId,
          owner: this.getOwner(),
          token: mark.token,
          ts: Date.now(),
        })
      );
      collectClaims.set(mark.file, mark.token);
      return job;
    });
    try {
      const worktree = job.worktree!;
      const root = worktree.root;
      const start = Date.now();
      const before = await mainCheckoutState(root, this.config.home).catch(() => undefined);
      const result = await collectWorktree(
        worktree,
        this.store.path(jobId, 'patch'),
        remove,
        this.config.home
      );
      if (result.gitDirTampered && result.warning)
        this.logger.warn(`Job ${jobId}: ${result.warning}`);
      const after =
        before &&
        (await mainCheckoutState(root, this.config.home, Object.keys(before.entries)).catch(
          () => undefined
        ));
      return await withLock(this.config.home, async () => {
        if (before && after) {
          const diff = diffMainCheckout(before, after);
          if (diff.changed.length || diff.headMoved) {
            const horizon = start - 7 * 86400000;
            atomicWrite(
              this.collectWindows,
              JSON.stringify([
                ...this.readWindows().filter(window => window.end > horizon),
                { start, end: Date.now(), root, ...diff },
              ])
            );
          }
        }
        // Re-read: other fields may have changed while the git calls ran; only the worktree is ours.
        // A job pruned meanwhile has no record left to update; its siblings still do.
        const fresh = this.store.list().find(job => job.id === jobId);
        if (fresh) {
          fresh.worktree = worktree;
          if (worktree.removed && fresh.state === 'paused') fresh.pauseCleared = true;
          this.store.write(fresh);
        }
        if (worktree.removed)
          for (const other of this.store.list()) {
            if (other.id === jobId || other.worktree?.path !== mark.path) continue;
            other.worktree.removed = true;
            this.store.write(other);
          }
        return result;
      });
    } finally {
      if (collectClaims.get(mark.file) === mark.token) collectClaims.delete(mark.file);
      // Remove only this claim's marker; a failed unlink (a scanner holding the file) is retried by the next reap.
      try {
        if (
          (JSON.parse(readFileSync(mark.file, 'utf8')) as { token?: string }).token === mark.token
        )
          unlinkSync(mark.file);
      } catch {
        /* Reaped, never written, or reaped later. */
      }
    }
  }

  private get collectWindows() {
    return join(this.config.home, 'collect-windows.json');
  }
  private readWindows(): {
    start: number;
    end: number;
    root: string;
    changed: string[];
    headMoved: boolean;
  }[] {
    try {
      return JSON.parse(readFileSync(this.collectWindows, 'utf8'));
    } catch {
      return [];
    }
  }

  /** Baseline of the main checkout, taken after the queue lock is released and before spawn; bounded, skipped on timeout. */
  async recordBaseline(job: JobMeta): Promise<void> {
    if (!job.worktree || job.worktree.removed) return;
    const path = join(this.store.dir(job.id), 'main-baseline.json');
    try {
      unlinkSync(path);
    } catch {
      /* No stale baseline. */
    }
    try {
      const takenAt = Date.now();
      const state = await bounded(
        mainCheckoutState(job.worktree.root, this.config.home),
        GIT_BOUND_MS
      );
      if (!state) {
        this.logger.warn(`Job ${job.id} main checkout baseline timed out; escape check skipped`);
        return;
      }
      atomicWrite(path, JSON.stringify({ ...state, takenAt }));
    } catch (error) {
      this.logger.warn(`Job ${job.id} main checkout baseline failed`, error);
    }
  }

  /** A worktree job must not change the main checkout. Warns only; never changes the job's state. */
  async checkEscape(job: JobMeta): Promise<void> {
    if (!job.worktree) return;
    try {
      const before = JSON.parse(
        readFileSync(join(this.store.dir(job.id), 'main-baseline.json'), 'utf8')
      ) as MainCheckoutState & { takenAt?: number };
      const after = await bounded(
        mainCheckoutState(job.worktree.root, this.config.home, Object.keys(before.entries ?? {})),
        GIT_BOUND_MS
      );
      if (!after) {
        this.logger.warn(`Job ${job.id} worktree escape check timed out; skipped`);
        return;
      }
      const diff = diffMainCheckout(before, after);
      // Collect windows are filtered from the moment the baseline was taken, not from the job's start.
      const since = before.takenAt ?? job.startedAt ?? job.createdAt;
      for (const window of this.readWindows()) {
        if (window.root !== job.worktree.root || window.end < since) continue;
        diff.changed = diff.changed.filter(path => !window.changed.includes(path));
        if (window.headMoved) diff.headMoved = false;
      }
      if (diff.changed.length || diff.headMoved) job.worktreeEscape = diff;
    } catch (error) {
      this.logger.warn(`Job ${job.id} worktree escape check failed`, error);
    }
  }
}
