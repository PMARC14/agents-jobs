import { randomUUID } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  Connector,
  JobLogger,
  JobMeta,
  JobState,
  Owner,
  UsagePoolLookup,
} from './connector.js';
import { stdoutActivity } from './activity.js';
import { readConfig, type JobsConfig } from './config.js';
import { JobError } from './errors.js';
import { JobStore, pauseNote, sameOwner, terminal, type JobFile } from './store.js';
import { withLock } from './lock.js';
import { PRIVATE_FILE } from './private-fs.js';
import { currentOwner, JobInputClosedError, ownerAlive } from './proc.js';
import { JobSupervisor, agyReadOnly, type SupervisorProcessOverrides } from './supervisor.js';
import { WorktreeService } from './worktree-service.js';
import {
  JobScheduler,
  isDirectory,
  presetView,
  type FollowUpOptions,
  type StartOptions,
} from './scheduler.js';
import {
  filesFromPatch,
  findSection,
  sectionText,
  splitPatch,
  statFromFiles,
} from './patch-view.js';
import { watchJob, type WatchOptions } from './watch.js';
import type { ApprovalDecision, SteerResult } from './stdin.js';
import { expiredQuestion } from './question-expiry.js';
import {
  changedFiles,
  failoverHandoff,
  handoffSource,
  ORCHESTRATOR,
  stripHandoff,
  workerToOrchestratorHandoff,
  type JobHandoffInput,
} from './handoff.js';
import {
  PROMPT_LIMIT,
  PrError,
  fetchPrSnapshot,
  ghRunner,
  markPrInFlight,
  newPrRecord,
  normalizeRounds,
  parsePrUrl,
  persistPrScan,
  planFeedbackPrompt,
  prTestHooks,
  readPrRecord,
  resolvePrInFlight,
  resolvePrInFlightInMemory,
  selectFeedback,
  snapshotVisibleKeys,
  type GhRunner,
  type PrCheck,
  type PrInFlightOutcome,
  type PrRecord,
  type PrRef,
  type PrSnapshot,
} from './pr.js';

export { JobError, type JobErrorReason } from './errors.js';
export { DEFAULT_STALL_TIMEOUT_MIN } from './supervisor.js';
export {
  FOREIGN_SWEEP_MS,
  LAUNCH_WINDOW_MS,
  MAX_READABLE_JOBS,
  type StartOptions,
} from './scheduler.js';

/** Raw job metadata for verbose status, which names the job `jobId` like every other result. */
const withoutId = ({ id: _id, ...rest }: JobMeta) => rest;

const sleep = (ms: number) => new Promise(resolveResult => setTimeout(resolveResult, ms));
const quiet: JobLogger = { warn() {} };
/** The last 30 lines of stderr then stdout, each cut to 300 characters, at most 4000 in total. */
export function compactDiagnostics(stderr: string, stdout: string): string {
  const lines = `${stderr.trim()}\n${stdout.trim()}`
    .split(/\r?\n/)
    .filter(line => line.trim())
    .slice(-30)
    .map(line => (line.length > 300 ? `${line.slice(0, 300)}…` : line));
  // Drop the oldest lines first, so the newest (most telling) ones survive.
  while (lines.length > 1 && lines.join('\n').length > 4000) lines.shift();
  return lines.join('\n').slice(-4000);
}

const VIEWER_PATCH_LIMIT = 64 * 1024 * 1024;
/** Children `agent_status` names for one job; `childCount` gives the full number. */
const MAX_LISTED_CHILDREN = 50;
/** Deepest parent chain `agent_stop` cascade follows. */
const MAX_JOB_DEPTH = 10;

/** Newest first, with each job's children (newest first) directly after it; orphans keep their place. */
export function groupByParent(jobs: JobMeta[]): JobMeta[] {
  const ids = new Set(jobs.map(job => job.id));
  const children = new Map<string, JobMeta[]>();
  for (const job of jobs)
    if (job.parentJobId && job.parentJobId !== job.id && ids.has(job.parentJobId))
      children.set(job.parentJobId, [...(children.get(job.parentJobId) ?? []), job]);
  const out: JobMeta[] = [];
  const placed = new Set<string>();
  const place = (job: JobMeta) => {
    if (placed.has(job.id)) return;
    placed.add(job.id);
    out.push(job);
    for (const child of children.get(job.id) ?? []) place(child);
  };
  for (const job of jobs)
    if (!job.parentJobId || !ids.has(job.parentJobId) || job.parentJobId === job.id) place(job);
  // A parent cycle has no root in the list: keep those jobs in their original place.
  for (const job of jobs) place(job);
  return out;
}

export class JobManager {
  readonly store: JobStore;
  readonly config: JobsConfig;
  private owner!: Owner;
  private readonly id = randomUUID();
  private initialized?: Promise<void>;
  private readonly scheduler: JobScheduler;
  private readonly supervisor: JobSupervisor;
  private readonly worktrees: WorktreeService;
  private disposed = false;
  readonly connectorFor: (id: string) => Connector | undefined;
  private readonly watchShutdown = new AbortController();

  constructor(
    readonly connector: Connector,
    config = readConfig(),
    private logger = quiet,
    deps: SupervisorProcessOverrides & {
      connectorFor?: (id: string) => Connector | undefined;
      usagePools?: UsagePoolLookup;
    } = {}
  ) {
    this.connectorFor = id => (id === this.connector.id ? this.connector : deps.connectorFor?.(id));
    this.config = config;
    this.store = new JobStore(config.home);
    this.worktrees = new WorktreeService(
      config,
      this.store,
      connector,
      logger,
      () => this.owner,
      job => this.owns(job),
      (other, original) => this.scheduler.replaceable(other, original)
    );
    this.supervisor = new JobSupervisor(
      config,
      this.store,
      logger,
      this.id,
      {
        getConnector: () => this.connector,
        getOwner: () => this.owner,
        owns: job => this.owns(job),
        initialize: () => this.initialize(),
        connectorFor: id => this.connectorFor(id),
        capabilities: job => this.capabilities(job),
        watch: (id, maxWaitSec, options) => this.watch(id, maxWaitSec, options),
        resumeAnswer: (id, answer) => this.send(id, answer, {}, { bypassLaunchCap: true }),
        status: id => this.status(id),
        cancel: id => this.cancel(id),
        steer: (id, message, fromForeign) => this.steer(id, message, fromForeign),
        respond: (id, decision) => this.respond(id, decision),
        checkEscape: job => this.worktrees.checkEscape(job),
        recordQuota: (job, limit) => this.scheduler.recordQuota(job, limit),
        refreshUsage: () => this.scheduler.refreshUsage(),
        pump: () => this.scheduler.tick(),
      },
      deps
    );
    this.scheduler = new JobScheduler(
      config,
      this.store,
      logger,
      this.id,
      deps.usagePools ?? new Map(),
      this.supervisor,
      this.worktrees,
      {
        getConnector: () => this.connector,
        getOwner: () => this.owner,
        owns: job => this.owns(job),
        isDisposed: () => this.disposed,
        getSignal: () => this.watchShutdown.signal,
        initialize: () => this.initialize(),
        connectorFor: id => this.connectorFor(id),
        capabilities: job => this.capabilities(job),
        launchWarning: job => this.launchWarning(job),
        failoverText: job => this.failoverText(job),
      }
    );
  }

  initialize(): Promise<void> {
    return (this.initialized ??= (async () => {
      this.owner = await currentOwner();
      await withLock(this.config.home, async () => {
        const alive = new Map<string, boolean>();
        for (const job of this.store.list()) {
          if (!job.owner || (terminal(job) && !job.reserved)) continue;
          const key = JSON.stringify(job.owner);
          if (!alive.has(key)) alive.set(key, await ownerAlive(job.owner));
          if (alive.get(key)) continue;
          if (job.state === 'paused') {
            if (job.connector === this.connector.id) {
              job.owner = this.owner;
              job.managerId = this.id;
              this.store.write(job);
            }
          } else {
            await this.supervisor.recoverOrphanLocked(job, Date.now());
          }
        }
        this.scheduler.pruneLocked();
      });
      this.scheduler.startPump();
    })().catch(error => {
      // A failed scan must stay retryable; a cached rejection would disable this server for good.
      this.initialized = undefined;
      throw error;
    }));
  }

  /**
   * Subscribes to job state changes written by this process. The listener runs synchronously after
   * the record is persisted, with a copy of the job and its previous state; it receives records
   * for every owner, so use isOwn() to filter. Returns an unsubscribe function.
   */
  onTransition(listener: (job: JobMeta, previous: JobState | undefined) => void): () => void {
    return this.store.onWrite(listener);
  }

  /** True when this manager (not another server or an earlier run) owns the job. */
  isOwn(job: JobMeta): boolean {
    return this.owns(job);
  }

  private owns(job: JobMeta): boolean {
    return sameOwner(job.owner, this.owner) && job.managerId === this.id;
  }

  start(options: StartOptions, followUpOf?: string, internal: FollowUpOptions = {}) {
    return this.scheduler.enqueue(options, followUpOf, internal);
  }

  async send(
    jobId: string,
    message: string,
    overrides: Pick<StartOptions, 'mode' | 'model' | 'effort' | 'timeoutMin'> = {},
    internal: { bypassLaunchCap?: boolean } = {}
  ) {
    await this.initialize();
    const original = this.store.get(jobId);
    this.scheduler.assertSendable(original);
    if (!message.trim()) throw new Error('Follow-up message must not be empty');
    if (original.reason === 'question_expired' && original.awaitingInput) {
      message = `The previous turn paused because this question expired:\n${original.awaitingInput.question}\n\nOrchestrator answer:\n${message}`;
    }
    const result = await this.start({ ...overrides, prompt: message, cwd: original.cwd }, jobId, {
      ...internal,
      mergePending: true,
    });
    return {
      jobId: result.jobId,
      state: result.state,
      model: result.model,
      effort: result.effort,
      followUpOf: jobId,
      ...presetView(this.store.get(result.jobId)),
      ...(result.warning ? { warning: result.warning } : {}),
    };
  }

  async message(
    jobId: string,
    message: string,
    overrides: Pick<StartOptions, 'mode' | 'model' | 'effort' | 'timeoutMin'> = {}
  ) {
    await this.initialize();
    const dir = this.store.dir(jobId);
    this.store.get(jobId);
    const expiredInput = expiredQuestion(dir);
    if (expiredInput) {
      const finished = this.supervisor.activeFinished(jobId, true);
      if (finished) await finished;
      else if (this.store.get(jobId).state === 'running')
        await this.watch(jobId, 0, {
          unlimited: true,
          observeOnly: true,
          untilNextEvent: { qid: expiredInput.qid },
        });
    }
    const job = this.store.get(jobId);
    const expired = job.state === 'paused' && job.reason === 'question_expired';
    if ((job.awaitingInput && !expired) || job.pendingApproval)
      throw new Error(
        `Job needs input; use agent_answer (qid ${job.awaitingInput?.qid ?? job.pendingApproval!.id})`
      );
    if (job.state === 'queued')
      throw new JobError(
        'not_resumable',
        'Queued agents must start or stop before they can be messaged'
      );
    if (job.state === 'running') {
      try {
        return { ...(await this.steer(jobId, message)), jobId };
      } catch (error) {
        if (!(error instanceof JobInputClosedError)) throw error;
        // Input closed while finishing (or steer raced stop): wait for stop, then resume.
        const finished = this.supervisor.activeFinished(jobId);
        if (finished) await finished;
        else if (this.store.get(jobId).state === 'running')
          await this.watch(jobId, 0, { unlimited: true, observeOnly: true });
        const resumed = await this.send(jobId, message, overrides);
        return { ...resumed, resumedJobId: resumed.jobId, delivered: 'resume-after-stop' as const };
      }
    }
    return { ...(await this.send(jobId, message, overrides)), delivered: 'resumed' as const };
  }

  watch(jobId: string, maxWaitSec = 1800, options: WatchOptions = {}) {
    return watchJob(this, jobId, maxWaitSec, options, this.watchShutdown.signal);
  }

  steer(jobId: string, message: string, fromForeign = false) {
    return this.supervisor.steer(jobId, message, fromForeign);
  }

  respond(
    jobId: string,
    decision: ApprovalDecision | { answer: string; qid?: string },
    approvalId?: string | number,
    qid?: string
  ) {
    return this.supervisor.respond(jobId, decision, approvalId, qid);
  }

  private async handoffInput(job: JobMeta): Promise<JobHandoffInput> {
    const read = (name: 'prompt' | 'final') => {
      try {
        return this.store.read(job.id, name);
      } catch {
        return '';
      }
    };
    let notes = '';
    try {
      notes = this.store.tail(job.id, 'notes', 5);
    } catch {
      /* No notes file. */
    }
    return {
      job,
      prompt: stripHandoff(read('prompt')),
      final: read('final'),
      notes: job.progressNote ?? notes,
      files: await changedFiles(job, this.config.home),
      resumeCommand: job.sessionId
        ? this.connectorFor(job.connector)?.resumeCommand?.(job.sessionId)
        : undefined,
    };
  }

  private async failoverText(job: JobMeta): Promise<string> {
    return failoverHandoff(await this.handoffInput(job));
  }

  /** Compact hand-off (about 2 KB) for the orchestrator to continue a worker's job. */
  async handoffResult(jobId: string) {
    await this.initialize();
    const job = this.store.get(jobId);
    return {
      jobId,
      state: job.state,
      handoff: workerToOrchestratorHandoff({
        ...(await this.handoffInput(job)),
        question: job.awaitingInput?.question,
      }),
    };
  }

  async list(limit = 50) {
    await this.initialize();
    return groupByParent(this.store.list().slice(0, Math.min(100, Math.max(1, limit)))).map(job =>
      this.summary(job)
    );
  }

  /** Live descendants of a job, deepest first, for a cascading stop. Cycles and chains past MAX_JOB_DEPTH stop the walk. */
  liveDescendants(jobId: string): string[] {
    const jobs = this.store.list();
    const found: { id: string; depth: number }[] = [];
    const seen = new Set([jobId]);
    let level = [jobId];
    for (let depth = 1; depth <= MAX_JOB_DEPTH && level.length; depth++) {
      const next = jobs
        .filter(job => job.parentJobId && level.includes(job.parentJobId) && !seen.has(job.id))
        .map(job => job.id);
      for (const id of next) {
        seen.add(id);
        found.push({ id, depth });
      }
      level = next;
    }
    // Like status and cancel: a kill-failed or lost job that still holds its slot is live.
    const live = new Set(jobs.filter(job => !terminal(job) || job.reserved).map(job => job.id));
    return found
      .filter(entry => live.has(entry.id))
      .sort((a, b) => b.depth - a.depth)
      .map(entry => entry.id);
  }

  private tail(id: string, name: 'stdout' | 'stderr', count = 20): string {
    return this.store.tail(id, name, count).slice(-10000);
  }

  private publicEvents(id: string, count = 20): string {
    return this.tail(id, 'stdout', count)
      .split('\n')
      .map(line => {
        try {
          const event = JSON.parse(line);
          return event.item?.type === 'reasoning'
            ? JSON.stringify({ type: event.type, item: { type: 'reasoning' } })
            : line;
        } catch {
          return line.endsWith('"}}') ? '' : line;
        }
      })
      .join('\n');
  }

  capabilities(job: Pick<JobMeta, 'connector' | 'transport'>) {
    const connector = this.connectorFor(job.connector);
    return connector?.capabilitiesFor?.(job) ?? connector?.capabilities;
  }

  private launchWarning(job: JobMeta) {
    const warnings = [
      this.capabilities(job)?.approvals === 'experimental' &&
      job.approvals === 'on-request' &&
      !agyReadOnly(job)
        ? 'Experimental agy approvals: a missing hook is detected only after one tool call has run; use Codex for approval-dependent work.'
        : undefined,
      job.mode === 'write' && this.connectorFor(job.connector)?.unsandboxedWrite
        ? 'This connector has no OS sandbox: write mode runs shell commands unsandboxed, the same as trusted.'
        : undefined,
    ].filter(Boolean);
    return warnings.length ? warnings.join(' ') : undefined;
  }

  private summary(job: JobMeta) {
    return {
      jobId: job.id,
      connector: job.connector,
      label: job.label,
      state: job.state,
      model: job.model,
      ...(job.parentJobId ? { parentJobId: job.parentJobId } : {}),
      ...(job.finishedAt
        ? { finishedAt: job.finishedAt }
        : { elapsedSec: (Date.now() - (job.startedAt ?? job.createdAt)) / 1000 }),
    };
  }

  async status(jobId?: string, verbose = false): Promise<unknown> {
    await this.initialize();
    if (!jobId)
      return groupByParent(
        this.store
          .list()
          .filter(job => !terminal(job) || job.reserved)
          .slice(0, 100)
      ).map(job => this.summary(job));
    const job = this.store.get(jobId);
    const allChildren = this.store
      .list()
      .filter(child => child.parentJobId === jobId && child.id !== jobId);
    const children = allChildren.slice(0, MAX_LISTED_CHILDREN).map(child => ({
      jobId: child.id,
      label:
        child.label && child.label.length > 200 ? `${child.label.slice(0, 200)}...` : child.label,
      state: child.state,
    }));
    const exit = this.store.readExit(jobId);
    const finishedAt = (terminal(job) ? exit?.finishedAt : undefined) ?? job.finishedAt;
    const activity =
      job.progressNote ?? stdoutActivity(this.connectorFor(job.connector), this.store, jobId);
    return {
      ...(verbose
        ? {
            ...withoutId(job),
            stderr: this.tail(jobId, 'stderr'),
            events: this.publicEvents(jobId),
          }
        : {}),
      ...(job.handoffFrom
        ? {
            handoffFrom:
              handoffSource(job.handoffFrom)!.kind === 'orchestrator'
                ? ORCHESTRATOR
                : job.handoffFrom,
          }
        : {}),
      jobId: job.id,
      connector: job.connector,
      label: job.label,
      state: job.state,
      reason: job.reason,
      model: job.model,
      effort: job.effort,
      finishedAt,
      supersededBy: job.supersededBy,
      seq: job.seq ?? 0,
      capabilities: this.capabilities(job),
      elapsedSec: ((finishedAt ?? Date.now()) - (job.startedAt ?? job.createdAt)) / 1000,
      awaitingInput: job.awaitingInput,
      pendingApproval: job.pendingApproval,
      ...(pauseNote(job) ? { pauseNote: pauseNote(job) } : {}),
      worktree: job.worktree?.path,
      ...(job.parentJobId ? { parentJobId: job.parentJobId } : {}),
      ...(job.readableJobs?.length ? { readableJobs: job.readableJobs } : {}),
      ...presetView(job),
      ...(children.length
        ? {
            children,
            childCount: allChildren.length,
            ...(allChildren.length > children.length ? { childrenTruncated: true } : {}),
          }
        : {}),
      lastActivity: activity.replace(/\s+/g, ' ').slice(0, 200),
    };
  }

  async result(
    jobId: string,
    waitSec = 0,
    includeReasoning = false,
    options: { markCollected?: boolean } = {}
  ) {
    await this.initialize();
    const deadline = Date.now() + Math.min(10, Math.max(0, waitSec)) * 1000;
    let job = this.store.get(jobId);
    while (['queued', 'running'].includes(job.state) && Date.now() < deadline) {
      await sleep(Math.min(100, deadline - Date.now()));
      job = this.store.get(jobId);
    }
    const final = await this.store.page(jobId, 'final', 0, 20000);
    let reasoningTail: string | undefined;
    if (includeReasoning) {
      try {
        reasoningTail = readFileSync(this.store.path(jobId, 'reasoning'), 'utf8').slice(-4000);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const result = {
      ...(includeReasoning && reasoningTail ? { reasoningTail } : {}),
      stalled: job.stalled ?? false,
      stalledSince: job.stalledSince,
      jobId,
      connector: job.connector,
      seq: job.seq ?? 0,
      capabilities: this.capabilities(job),
      state: job.state,
      model: job.model,
      effort: job.effort,
      verify: job.verify,
      reason: job.reason,
      failureReason: job.failureReason,
      partial: job.partial,
      supersededBy: job.supersededBy,
      error: job.error?.slice(0, 20000),
      sessionId: job.sessionId,
      resetAt: job.resetAt,
      ...(pauseNote(job) ? { pauseNote: pauseNote(job) } : {}),
      awaitingInput: job.awaitingInput,
      final: final.text,
      truncated: final.total > 20000,
      finalPath: job.finalPath,
      finishedAt:
        (terminal(job) ? this.store.readExit(jobId)?.finishedAt : undefined) ?? job.finishedAt,
      worktreeEscape: job.worktreeEscape,
      warning: job.worktreeEscape
        ? `Main checkout changed during this worktree job (may be unrelated): ${[...job.worktreeEscape.changed.slice(0, 5), ...(job.worktreeEscape.headMoved ? ['HEAD moved'] : [])].join(', ')}${job.worktreeEscape.changed.length > 5 ? `, +${job.worktreeEscape.changed.length - 5} more` : ''}.`
        : undefined,
      resume: this.resumeLine(job),
      // Only once a job has stopped with no final text: while it runs, the
      // stdout tail is raw event JSON that would flood the caller's context.
      diagnostics:
        final.text.trim() || ['queued', 'running'].includes(job.state)
          ? undefined
          : compactDiagnostics(this.tail(jobId, 'stderr', 30), this.publicEvents(jobId, 30)),
    };
    if (options.markCollected && !['queued', 'running'].includes(result.state))
      this.markCollected(jobId);
    return result;
  }

  private resumeLine(job: JobMeta) {
    if (!job.sessionId || job.connector !== this.connector.id || !this.connector.resumeCommand)
      return undefined;
    return {
      command: this.connector.resumeCommand(job.sessionId),
      sessionId: job.sessionId,
      cwd: job.cwd,
    };
  }

  /** Called only after an explicit tool has successfully built its result. */
  markCollected(jobId: string): void {
    if (!['queued', 'running'].includes(this.store.get(jobId).state))
      writeFileSync(resolve(this.store.dir(jobId), 'collected'), '', { mode: PRIVATE_FILE });
  }

  /** Whole-patch reads for the per-file view and the stat fallback are capped; name 'patch' pages any size. */
  private readPatchForViewer(jobId: string): string {
    const path = this.store.path(jobId, 'patch');
    if (statSync(path).size > VIEWER_PATCH_LIMIT)
      throw new JobError(
        'invalid_arguments',
        "The saved patch is too large for a per-file view; page it with agent_read name: 'patch'"
      );
    return readFileSync(path, 'utf8');
  }

  async read(jobId: string, name: JobFile, offset = 0, limit = 20000, file?: string) {
    await this.initialize();
    this.store.get(jobId);
    const start = Math.max(0, Math.floor(offset));
    const size = Math.min(20000, Math.max(1, Math.floor(limit)));
    if (file !== undefined) {
      if (name !== 'patch')
        throw new JobError('invalid_arguments', "'file' is valid only with name: 'patch'");
      const path = this.store.path(jobId, name);
      const sections = splitPatch(this.readPatchForViewer(jobId));
      const section = findSection(sections, file);
      if (!section)
        throw new JobError(
          'invalid_arguments',
          `No changes to ${file} in the saved patch; agent_read name: 'stat' lists the changed paths (use them as file)`
        );
      return {
        ...this.store.pageText(sectionText(section), start, size, path),
        file: section.path,
      };
    }
    if (name === 'stat') {
      const path = this.store.path(jobId, name);
      let saved = '';
      try {
        saved = readFileSync(path, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      // Jobs collected before stat.txt existed: derive a numstat-style listing from the patch headers.
      const text = saved || statFromFiles(filesFromPatch(this.readPatchForViewer(jobId)));
      return this.store.pageText(text, start, size, path);
    }
    if (name === 'reasoning') {
      try {
        statSync(this.store.path(jobId, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return {
          text: '',
          offset: start,
          nextOffset: 0,
          total: 0,
          path: this.store.path(jobId, name),
        };
      }
    }
    return this.store.page(jobId, name, start, size);
  }

  /**
   * Whether `cancel` can stop this job from here, checked by the same rules `cancel` applies: an
   * owned job, or a live job whose owning server is alive (it is ended under the lock or asked to
   * stop). Returns true when the job has already ended, so there is nothing to stop; throws for
   * anything `cancel` would refuse.
   */
  assertCancellable(jobId: string): Promise<boolean> {
    return this.supervisor.assertCancellable(jobId);
  }

  cancel(jobId: string) {
    return this.supervisor.cancel(jobId);
  }

  requeue(jobId: string, model?: string, agent = this.connector.id) {
    return this.scheduler.requeue(jobId, model, agent);
  }

  async collect(jobId: string, remove: 'none' | 'worktree' | 'worktree+branch' = 'none') {
    await this.initialize();
    return this.worktrees.collect(jobId, remove);
  }

  /**
   * Read new GitHub PR feedback through `gh` and resume the stopped worker once per call
   * (at-least-once: batches commit only on observed child completion, otherwise re-send).
   */
  async prFeedback(options: {
    jobId: string;
    pr: string;
    dryRun?: boolean;
    maxRounds?: number;
    gh?: GhRunner;
  }) {
    await this.initialize();
    const allowedHosts = this.config.prFeedback?.hosts;
    let ref: PrRef;
    try {
      ref = parsePrUrl(options.pr, allowedHosts);
    } catch (error) {
      if (error instanceof PrError) throw new JobError('invalid_arguments', error.message);
      throw error;
    }
    const home = this.config.home;
    const maxRounds = normalizeRounds(options.maxRounds ?? this.config.prFeedback?.maxRounds);
    const feedbackOpts = {
      associations: this.config.prFeedback?.associations,
      includeAuthor: this.config.prFeedback?.includeAuthor,
    };
    const mismatchWarning = (stored: PrRecord | undefined, effectiveId: string) =>
      stored && effectiveId !== options.jobId
        ? `PR record tracks ${effectiveId}, not ${options.jobId}; using ${effectiveId}`
        : undefined;
    const compactChecks = (checks: PrCheck[]) =>
      checks.slice(0, 20).map(({ name, url, conclusion }) => ({ name, url, conclusion }));
    const worktreeOk = (job: JobMeta) =>
      !job.worktree || (!job.worktree.removed && isDirectory(job.worktree.path));
    const hasActiveInput = (job: JobMeta) => {
      const expired = job.state === 'paused' && job.reason === 'question_expired';
      return (!!job.awaitingInput && !expired) || !!job.pendingApproval;
    };
    const isResumableJob = (job: JobMeta | undefined): job is JobMeta =>
      !!job &&
      job.state !== 'queued' &&
      job.state !== 'running' &&
      !job.reserved &&
      job.reason !== 'superseded' &&
      !!job.sessionId &&
      worktreeOk(job) &&
      !hasActiveInput(job);
    const sessionsOf = (job: JobMeta) =>
      [job.sessionId, job.resumeSession].filter((s): s is string => !!s);
    const withAnchorIdentity = (rec: PrRecord, job: JobMeta): PrRecord => {
      const anchorSession = job.sessionId ?? job.resumeSession ?? rec.anchorSession;
      return {
        ...rec,
        anchorConnector: job.connector,
        ...(anchorSession ? { anchorSession } : {}),
      };
    };
    const tryReanchor = (stored: PrRecord | undefined, record: PrRecord): PrRecord => {
      if (!stored || record.anchorJobId === options.jobId) return record;
      const jobs = this.store.list();
      const anchor = jobs.find(j => j.id === record.anchorJobId);
      const caller = jobs.find(j => j.id === options.jobId);
      if (!caller || !isResumableJob(caller)) return record;
      const expectedConnector = record.anchorConnector ?? anchor?.connector;
      if (!expectedConnector || caller.connector !== expectedConnector) return record;
      const expectedSessions = [
        ...(record.anchorSession ? [record.anchorSession] : []),
        ...(anchor ? sessionsOf(anchor) : []),
      ];
      if (!sessionsOf(caller).some(s => expectedSessions.includes(s))) return record;
      // Move forward, or replace a missing/superseded/unusable anchor; an older ancestor still warns.
      if (anchor && isResumableJob(anchor) && caller.createdAt < anchor.createdAt) return record;
      return withAnchorIdentity({ ...record, anchorJobId: caller.id }, caller);
    };
    const assertNotSuperseded = (job: JobMeta) => {
      if (job.reason !== 'superseded') return;
      const jobs = this.store.list();
      let repId = job.supersededBy;
      let rep = repId ? jobs.find(j => j.id === repId) : undefined;
      const seen = new Set([job.id]);
      while (
        rep &&
        rep.reason === 'superseded' &&
        rep.supersededBy &&
        !seen.has(rep.supersededBy)
      ) {
        seen.add(rep.id);
        repId = rep.supersededBy;
        rep = jobs.find(j => j.id === repId);
      }
      const repUnusable =
        !rep ||
        rep.reason === 'superseded' ||
        (!rep.reserved &&
          (terminal(rep) || (rep.state === 'paused' && !this.scheduler.quotaPaused(rep))) &&
          !rep.sessionId);
      if (repId && repUnusable) {
        throw new JobError(
          'no_session',
          `Job ${job.id} was superseded by ${repId}, which has no resumable session; use agent_retry or launch with handoffFrom instead`
        );
      }
      throw new JobError(
        'not_resumable',
        repId
          ? `Job ${job.id} was superseded by ${repId}; call agent_pr_feedback with ${repId} instead`
          : `Job ${job.id} was superseded; call agent_pr_feedback with its replacement job instead`
      );
    };
    const prBusyJob = (job: JobMeta): JobMeta | undefined => {
      if (job.state === 'queued' || job.state === 'running' || job.reserved) return job;
      const live = this.scheduler.liveSessionContinuation(job);
      if (live) return live;
      if (this.scheduler.quotaPaused(job) && !job.sessionId) return job;
      return this.scheduler.pendingSibling(job);
    };
    const noSessionError = (id: string) =>
      new JobError(
        'no_session',
        `Job ${id} has no sessionId to resume; use agent_retry or launch with handoffFrom instead`
      );
    const assertWorktreeAvailable = (job: JobMeta) => {
      if (!worktreeOk(job)) {
        throw new Error(
          `Job ${job.id}'s worktree (${job.worktree!.path}) is no longer available; refusing to resume in the main checkout. Launch a replacement job with handoffFrom or a fresh worktree instead.`
        );
      }
    };
    const assertResumable = (job: JobMeta) => {
      assertNotSuperseded(job);
      assertWorktreeAvailable(job);
      if (hasActiveInput(job)) {
        throw new Error(
          `Job needs input; use agent_answer (qid ${job.awaitingInput?.qid ?? job.pendingApproval!.id})`
        );
      }
      if (!job.sessionId && !(this.scheduler.quotaPaused(job) && job.resumeSession))
        throw noSessionError(job.id);
    };
    const quotaPauseFor = (job: Pick<JobMeta, 'connector' | 'model'>) =>
      this.scheduler.activeQuotaPause({
        connector: job.connector,
        model: job.model ?? this.config.connectors[job.connector]?.defaultModel ?? undefined,
      });
    const inspectInFlight = (record: PrRecord): { busy: JobMeta } | PrInFlightOutcome => {
      const jobs = this.store.list();
      const childId = record.inFlight!.childId;
      // A live retry/handoff/follow-up spawned from the in-flight child blocks a re-send, even if
      // retention has already removed the child. A paused job whose pause was cleared never resumes.
      const continuation = jobs.find(
        other =>
          other.id !== childId &&
          (other.reserved ||
            (!terminal(other) && !(other.state === 'paused' && other.pauseCleared))) &&
          [other.requeuedFrom, other.handoffFrom, other.followUpOf].includes(childId)
      );
      const child = jobs.find(job => job.id === childId);
      if (!child) return continuation ? { busy: continuation } : { commit: false };
      if (child.followUpOf !== record.anchorJobId) {
        throw new PrError(
          'corrupt_record',
          `PR feedback record for ${record.url} names in-flight job ${child.id} whose followUpOf (${child.followUpOf ?? 'none'}) does not match ${record.anchorJobId}; inspect or remove the PR record before retrying`
        );
      }
      if (
        child.state === 'queued' ||
        child.state === 'running' ||
        (child.state === 'paused' && !child.pauseCleared) ||
        child.reserved
      ) {
        return { busy: child };
      }
      if (child.state === 'completed') {
        return {
          commit: true,
          childId: child.id,
          anchorConnector: child.connector,
          anchorSession: child.sessionId ?? child.resumeSession,
        };
      }
      // On discard, avoid overlapping a live continuation spawned from the discarded child.
      if (continuation) return { busy: continuation };
      const usable = !!child.sessionId && child.reason !== 'superseded' && worktreeOk(child);
      return {
        commit: false,
        ...(usable
          ? {
              nextAnchorId: child.id,
              anchorConnector: child.connector,
              anchorSession: child.sessionId,
            }
          : {}),
      };
    };

    const resolveInFlight = async (): Promise<
      | { kind: 'busy'; jobId: string; rounds: number }
      | { kind: 'dry_record'; record: PrRecord }
      | undefined
    > => {
      const initial = readPrRecord(home, ref.url, allowedHosts);
      if (!initial?.inFlight) return undefined;
      if (options.dryRun) {
        const res = inspectInFlight(initial);
        if ('busy' in res) return { kind: 'busy', jobId: res.busy.id, rounds: initial.rounds };
        return { kind: 'dry_record', record: resolvePrInFlightInMemory(initial, res) };
      }
      return withLock(home, () => {
        const stored = readPrRecord(home, ref.url, allowedHosts);
        if (!stored?.inFlight) return undefined;
        const res = inspectInFlight(stored);
        if ('busy' in res)
          return { kind: 'busy' as const, jobId: res.busy.id, rounds: stored.rounds };
        resolvePrInFlight(home, stored, res);
        return undefined;
      });
    };

    class PrStaleSignal extends Error {}
    class PrBusySignal extends Error {
      constructor(readonly activeJobId: string) {
        super('busy');
      }
    }
    class PrCapSignal extends Error {
      constructor(readonly rounds: number) {
        super('cap_reached');
      }
    }
    class PrQuotaPausedSignal extends Error {
      constructor(readonly resetAt?: number) {
        super('quota_paused');
      }
    }

    const MAX_ATTEMPTS = 3;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const resolved = await resolveInFlight();
      if (resolved?.kind === 'busy') {
        return {
          state: 'busy' as const,
          url: ref.url,
          jobId: resolved.jobId,
          rounds: resolved.rounds,
          maxRounds,
        };
      }

      let stored: PrRecord | undefined;
      let record: PrRecord;
      let observedRevision: number;
      if (resolved?.kind === 'dry_record') {
        stored = resolved.record;
        record = resolved.record;
        observedRevision = resolved.record.revision;
      } else {
        stored = readPrRecord(home, ref.url, allowedHosts);
        if (stored?.inFlight) continue;
        observedRevision = stored ? stored.revision : -1;
        record = stored ?? newPrRecord(ref.url, options.jobId, allowedHosts);
      }
      record = tryReanchor(stored, record);
      const targetId = record.anchorJobId;
      const warning = mismatchWarning(stored, targetId);

      if (record.rounds >= maxRounds) {
        return {
          state: 'cap_reached' as const,
          url: ref.url,
          jobId: targetId,
          rounds: record.rounds,
          maxRounds,
          ...(warning ? { warning } : {}),
        };
      }
      const target = this.store.get(targetId);
      assertNotSuperseded(target);
      const active = prBusyJob(target);
      if (active) {
        return {
          state: 'busy' as const,
          url: ref.url,
          jobId: active.id,
          rounds: record.rounds,
          maxRounds,
          ...(warning ? { warning } : {}),
        };
      }
      if (!options.dryRun) {
        const pause = quotaPauseFor(target);
        if (pause) {
          return {
            state: 'quota_paused' as const,
            url: ref.url,
            jobId: targetId,
            rounds: record.rounds,
            maxRounds,
            ...(pause.resetAt ? { resetAt: pause.resetAt } : {}),
            ...(warning ? { warning } : {}),
          };
        }
      }
      assertWorktreeAvailable(target);

      let snapshot: PrSnapshot;
      try {
        snapshot = await fetchPrSnapshot(ref.url, options.gh ?? ghRunner(), { allowedHosts });
      } catch (error) {
        if (error instanceof PrError && error.code === 'too_large') {
          return {
            state: 'too_large' as const,
            url: ref.url,
            jobId: targetId,
            rounds: record.rounds,
            maxRounds,
            message: error.message,
            ...(warning ? { warning } : {}),
          };
        }
        if (error instanceof PrError && error.code === 'gh_unavailable')
          throw new JobError('gh_unavailable', error.message);
        if (error instanceof PrError && error.code === 'bad_url')
          throw new JobError('invalid_arguments', error.message);
        throw error;
      }
      await prTestHooks.afterFetch?.(snapshot);

      const visibleKeys = snapshotVisibleKeys(snapshot);
      const feedback = selectFeedback(snapshot, record, feedbackOpts);
      const allowCommits = !target.worktree || !!target.commits;

      if (options.dryRun) {
        if (feedback.empty) {
          return {
            state: 'clean' as const,
            url: ref.url,
            jobId: targetId,
            checks: compactChecks(snapshot.checks),
            ...(snapshot.checks.length > 20 ? { checkCount: snapshot.checks.length } : {}),
            rounds: record.rounds,
            maxRounds,
            dropped: feedback.dropped,
            ...(warning ? { warning } : {}),
          };
        }
        const preview = planFeedbackPrompt(feedback, ref.url, { allowCommits });
        return {
          state: 'dry_run' as const,
          url: ref.url,
          jobId: targetId,
          rounds: record.rounds,
          maxRounds,
          reviews: preview.delivered.reviews.length,
          comments: preview.delivered.comments.length,
          checks: compactChecks(preview.delivered.checks),
          ...(preview.delivered.checks.length > 20
            ? { checkCount: preview.delivered.checks.length }
            : {}),
          dropped: feedback.dropped,
          ...(preview.omittedCount > 0 ? { truncated: true, omitted: preview.omittedCount } : {}),
          prompt: preview.prompt,
          ...(warning ? { warning } : {}),
        };
      }

      if (feedback.empty) {
        type ScanOutcome =
          | { kind: 'stale' }
          | { kind: 'busy'; jobId: string; rounds: number }
          | { kind: 'quota_paused'; jobId: string; rounds: number; resetAt?: number }
          | { kind: 'persisted'; record: PrRecord };
        const scanOutcome: ScanOutcome = await withLock(home, () => {
          const fresh = readPrRecord(home, ref.url, allowedHosts);
          if (fresh?.inFlight || (fresh ? fresh.revision : -1) !== observedRevision)
            return { kind: 'stale' };
          const baseRec = fresh
            ? tryReanchor(fresh, fresh)
            : newPrRecord(ref.url, options.jobId, allowedHosts);
          const scanTarget = this.store.get(baseRec.anchorJobId);
          assertNotSuperseded(scanTarget);
          const busy = prBusyJob(scanTarget);
          if (busy) return { kind: 'busy', jobId: busy.id, rounds: baseRec.rounds };
          const pause = quotaPauseFor(scanTarget);
          if (pause)
            return {
              kind: 'quota_paused',
              jobId: scanTarget.id,
              rounds: baseRec.rounds,
              resetAt: pause.resetAt,
            };
          if (!fresh) assertResumable(scanTarget);
          return {
            kind: 'persisted',
            record: persistPrScan(
              home,
              withAnchorIdentity(baseRec, scanTarget),
              visibleKeys,
              snapshot.headSha
            ),
          };
        });
        if (scanOutcome.kind === 'stale') continue;
        if (scanOutcome.kind === 'quota_paused') {
          return {
            state: 'quota_paused' as const,
            url: ref.url,
            jobId: scanOutcome.jobId,
            rounds: scanOutcome.rounds,
            maxRounds,
            ...(scanOutcome.resetAt ? { resetAt: scanOutcome.resetAt } : {}),
            ...(warning ? { warning } : {}),
          };
        }
        if (scanOutcome.kind === 'busy') {
          return {
            state: 'busy' as const,
            url: ref.url,
            jobId: scanOutcome.jobId,
            rounds: scanOutcome.rounds,
            maxRounds,
            ...(warning ? { warning } : {}),
          };
        }
        return {
          state: 'clean' as const,
          url: ref.url,
          jobId: scanOutcome.record.anchorJobId,
          checks: compactChecks(snapshot.checks),
          ...(snapshot.checks.length > 20 ? { checkCount: snapshot.checks.length } : {}),
          rounds: scanOutcome.record.rounds,
          maxRounds,
          dropped: feedback.dropped,
          ...(warning ? { warning } : {}),
        };
      }

      const plan = planFeedbackPrompt(feedback, ref.url, {
        allowCommits,
        ...(prTestHooks.promptLimit !== undefined ? { limit: prTestHooks.promptLimit } : {}),
      });
      const deliveredCount =
        plan.delivered.reviews.length +
        plan.delivered.comments.length +
        plan.delivered.checks.length;
      if (deliveredCount === 0) {
        throw new Error(
          `PR feedback for ${ref.url} could not fit any item within the ${PROMPT_LIMIT}-character prompt limit; refusing to resume with zero delivered feedback`
        );
      }

      const opId = randomUUID();
      let priorRecord: PrRecord = record;
      let lockWarning = warning;

      let resumed: Awaited<ReturnType<JobManager['start']>>;
      try {
        resumed = await this.start({ prompt: plan.prompt, cwd: target.cwd }, targetId, {
          beforeFollowUpCheck: original => {
            const fresh = readPrRecord(home, ref.url, allowedHosts);
            if (fresh?.inFlight || (fresh ? fresh.revision : -1) !== observedRevision)
              throw new PrStaleSignal();
            const currentRec = fresh
              ? tryReanchor(fresh, fresh)
              : newPrRecord(ref.url, options.jobId, allowedHosts);
            if (currentRec.anchorJobId !== targetId) throw new PrStaleSignal();
            lockWarning = mismatchWarning(fresh, currentRec.anchorJobId);
            if (currentRec.rounds >= maxRounds) throw new PrCapSignal(currentRec.rounds);
            assertNotSuperseded(original);
            const live = prBusyJob(original);
            if (live) throw new PrBusySignal(live.id);
            assertResumable(original);
            priorRecord = withAnchorIdentity(currentRec, original);
          },
          beforeFollowUpCreate: (_newJobId, _original, meta) => {
            const pause = this.scheduler.activeQuotaPause(meta);
            if (pause) throw new PrQuotaPausedSignal(pause.resetAt);
          },
          afterFollowUpCreate: newJobId => {
            markPrInFlight(
              home,
              priorRecord,
              plan.deliveredEntries,
              newJobId,
              opId,
              visibleKeys,
              snapshot.headSha
            );
          },
        });
      } catch (error) {
        if (error instanceof PrStaleSignal) continue;
        if (error instanceof PrQuotaPausedSignal) {
          return {
            state: 'quota_paused' as const,
            url: ref.url,
            jobId: targetId,
            rounds: record.rounds,
            maxRounds,
            ...(error.resetAt ? { resetAt: error.resetAt } : {}),
            ...(lockWarning ? { warning: lockWarning } : {}),
          };
        }
        if (error instanceof PrBusySignal) {
          return {
            state: 'busy' as const,
            url: ref.url,
            jobId: error.activeJobId,
            rounds: record.rounds,
            maxRounds,
            ...(lockWarning ? { warning: lockWarning } : {}),
          };
        }
        if (error instanceof PrCapSignal) {
          return {
            state: 'cap_reached' as const,
            url: ref.url,
            jobId: targetId,
            rounds: error.rounds,
            maxRounds,
            ...(lockWarning ? { warning: lockWarning } : {}),
          };
        }
        if (error instanceof JobError && error.reason === 'no_session')
          throw noSessionError(targetId);
        throw error;
      }

      const launchWarning =
        'warning' in resumed && typeof resumed.warning === 'string' ? resumed.warning : undefined;
      return {
        state: 'resumed' as const,
        url: ref.url,
        jobId: resumed.jobId,
        followUpOf: targetId,
        ...presetView(this.store.get(resumed.jobId)),
        rounds: priorRecord.rounds,
        maxRounds,
        reviews: plan.delivered.reviews.length,
        comments: plan.delivered.comments.length,
        checks: compactChecks(plan.delivered.checks),
        ...(plan.delivered.checks.length > 20 ? { checkCount: plan.delivered.checks.length } : {}),
        dropped: feedback.dropped,
        ...(plan.omittedCount > 0 ? { truncated: true, omitted: plan.omittedCount } : {}),
        ...(launchWarning ? { launchWarning } : {}),
        ...(lockWarning ? { warning: lockWarning } : {}),
      };
    }

    throw new Error(
      `PR feedback for ${ref.url} conflicted with concurrent updates ${MAX_ATTEMPTS} times; retry the call`
    );
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.watchShutdown.abort();
    await this.scheduler.stop();
    await this.supervisor.dispose();
  }
}
