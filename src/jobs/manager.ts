import { randomUUID } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  Connector,
  JobLogger,
  JobMeta,
  JobSpec,
  JobState,
  Owner,
  UsagePoolLookup,
} from './connector.js';
import { stdoutActivity } from './activity.js';
import { readConfig, type JobsConfig } from './config.js';
import { JobError } from './errors.js';
import {
  JobStore,
  pauseNote,
  sameOwner,
  terminal,
  type JobFile,
  type QuotaPause,
} from './store.js';
import { withLock } from './lock.js';
import { PRIVATE_FILE } from './private-fs.js';
import { currentOwner, JobInputClosedError, ownerAlive } from './proc.js';
import {
  JobSupervisor,
  agyReadOnly,
  DEFAULT_STALL_TIMEOUT_MIN,
  VERIFY_MODES,
  VERIFY_MODE_ERROR,
  type SupervisorProcessOverrides,
} from './supervisor.js';
import { WorktreeService } from './worktree-service.js';
import {
  filesFromPatch,
  findSection,
  sectionText,
  splitPatch,
  statFromFiles,
} from './patch-view.js';
import { watchJob, type WatchOptions } from './watch.js';
import type { ApprovalDecision, SteerResult } from './stdin.js';
import { advisory, observe, readPools, stampUsage } from './scheduling.js';
import { expiredQuestion } from './question-expiry.js';
import {
  changedFiles,
  orchestratorToWorkerHandoff,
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

export const LAUNCH_WINDOW_MS = 60 * 60 * 1000;

export { JobError, type JobErrorReason } from './errors.js';
export { DEFAULT_STALL_TIMEOUT_MIN } from './supervisor.js';

/** Raw job metadata for verbose status, which names the job `jobId` like every other result. */
const withoutId = ({ id: _id, ...rest }: JobMeta) => rest;

export interface StartOptions {
  prompt?: string;
  promptFile?: string;
  cwd: string;
  mode?: JobSpec['mode'];
  model?: string;
  effort?: string;
  label?: string;
  worktree?: boolean;
  /** The worker may commit in its worktree; omits the do-not-commit line. */
  commits?: boolean;
  resumeSession?: string;
  transport?: JobSpec['transport'];
  approvalTimeoutMin?: number;
  approvals?: 'never' | 'on-request';
  timeoutMin?: number;
  stallTimeoutMin?: number;
  onStall?: 'report' | 'kill';
  verify?: string;
  verifyTimeoutMin?: number;
  idempotencyKey?: string;
  /** Recorded category label. */
  category?: string;
  /** Hand-off from the orchestrator: summary text and an optional read-only transcript path. */
  handoff?: { summary: string; transcriptPath?: string };
  /** Continue a stopped job: a different connector gets a hand-off summary, the same one its native session. */
  handoffFrom?: string;
  /** Jobs the worker may read through the bridge's `read_job`; at most 10, each must exist. */
  readableJobs?: string[];
  /** The worker job launching this one (a nested server's AGENT_JOB_ID); dropped when unknown. */
  parentJobId?: string;
  /** Launch preset already merged into these options; recorded on the job. */
  preset?: string;
  /** The preset's prompt prefix: placed after any hand-off and before the prompt. */
  promptPrefix?: string;
}

/** A preset job's resolved launch settings, shown in the launch result and agent_status. */
const presetView = (job: JobMeta) =>
  job.preset
    ? {
        preset: job.preset,
        settings: {
          mode: job.mode,
          model: job.model,
          effort: job.effort,
          worktree: !!job.worktree,
          commits: !!job.commits,
          approvals: job.approvals,
          approvalTimeoutMin: job.approvalTimeoutMin,
          timeoutMin: job.timeoutMin,
          stallTimeoutMin: job.stallTimeoutMin,
          onStall: job.onStall,
          verify: job.verifyCommand,
          verifyTimeoutMin: job.verifyTimeoutMin,
          category: job.usage?.category,
        },
      }
    : {};

const sleep = (ms: number) => new Promise(resolveResult => setTimeout(resolveResult, ms));
const effectiveApprovals = (
  connector: string,
  mode: string,
  approvals: JobMeta['approvals'] = 'never'
): NonNullable<JobMeta['approvals']> =>
  agyReadOnly({ connector, mode } as JobMeta) ? 'never' : approvals;

const quiet: JobLogger = { warn() {} };
const DETECT_TTL_MS = 60_000;
/** A quota pause is checked against fresh usage at most this often per pause scope. */
const PAUSE_PROBE_MS = 5 * 60_000;
const PRUNE_INTERVAL_MS = 60 * 60_000;
/** How often the pump checks whether other servers' job owners are still alive. */
export const FOREIGN_SWEEP_MS = 15_000;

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

/** Records from before `ownSession` count as job-started when they resumed nothing. */
const ownSession = (job: Pick<JobMeta, 'ownSession' | 'resumeSession'>) =>
  job.ownSession ?? !job.resumeSession;

const VIEWER_PATCH_LIMIT = 64 * 1024 * 1024;
export const MAX_READABLE_JOBS = 10;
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
  private timer?: NodeJS.Timeout;
  private pumping?: Promise<void>;
  private readonly supervisor: JobSupervisor;
  private readonly worktrees: WorktreeService;
  private disposed = false;
  readonly connectorFor: (id: string) => Connector | undefined;
  private readonly usagePools: UsagePoolLookup;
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
    this.usagePools = deps.usagePools ?? new Map();
    this.config = config;
    this.store = new JobStore(config.home);
    this.worktrees = new WorktreeService(
      config,
      this.store,
      connector,
      logger,
      () => this.owner,
      job => this.owns(job),
      (other, original) => this.replaceable(other, original)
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
        recordQuota: (job, limit) => this.recordQuota(job, limit),
        refreshUsage: () => this.refreshUsage(),
        pump: () => this.pump(),
      },
      deps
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
        this.forgetSessions(this.store.prune(Date.now(), this.config.retentionDays));
      });
      this.timer = setInterval(
        () => void this.pump().catch(error => this.logger.warn('Job queue error', error)),
        500
      );
      this.timer.unref();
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

  private async available(): Promise<void> {
    if (this.config.connectors[this.connector.id]?.enabled === false)
      throw new Error(
        `${this.connector.id} is disabled in agents-jobs config; enable it and restart this MCP server`
      );
    await this.refreshUsage(); // pre-dispatch budget check; also keeps detect() on a fresh snapshot
    const detected = await this.connector.detect();
    if (!detected.available)
      throw new Error(
        detected.reason || `Install ${this.connector.id} CLI and sign in before starting jobs`
      );
  }

  /** Job-edge usage refresh (about to start / just stopped). Never throws and never probes more than the connector allows. */
  private async refreshUsage(): Promise<void> {
    try {
      await this.connector.refreshUsage?.();
    } catch (error) {
      this.logger.warn('Usage refresh failed', error);
    }
  }

  private selectModel(requested?: string, connector = this.connector.id): string | undefined {
    const settings = this.config.connectors[connector];
    const model = requested ?? settings?.defaultModel ?? undefined;
    if (
      !requested &&
      model &&
      settings?.requestOnlyModels?.some(pattern => {
        const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
        return new RegExp(`^${escaped}$`).test(model);
      })
    )
      throw new Error(
        'Configured default model is request-only; provide model explicitly or change defaultModel'
      );
    return model;
  }

  /** Must run under the shared lock. Enforces the machine-wide rolling 60-minute launch cap. */
  private assertLaunchCap(now = Date.now()): void {
    const cap = this.config.maxLaunchesPerHour;
    if (!cap || cap <= 0) return;
    const cutoff = now - LAUNCH_WINDOW_MS;
    const recent = this.store.list().filter(job => job.createdAt > cutoff);
    if (recent.length < cap) return;
    const oldest = recent.reduce(
      (min, job) => (job.createdAt < min ? job.createdAt : min),
      Infinity
    );
    const nextAvailableAt = oldest + LAUNCH_WINDOW_MS;
    const waitSec = Math.max(1, Math.ceil((nextAvailableAt - now) / 1000));
    const waitMin = Math.floor(waitSec / 60);
    const remSec = waitSec % 60;
    const waitText =
      waitMin > 0 ? (remSec > 0 ? `${waitMin}m ${remSec}s` : `${waitMin}m`) : `${waitSec}s`;
    throw new Error(
      `Hourly launch cap reached: ${recent.length}/${cap} jobs created in the last 60 minutes. Oldest counted launch ages out at ${new Date(nextAvailableAt).toISOString()} (in ${waitText}). Raise maxLaunchesPerHour in config.json (or AGENTS_JOBS_MAX_LAUNCHES_PER_HOUR; 0 disables) to override.`
    );
  }

  async start(
    options: StartOptions,
    followUpOf?: string,
    internal: {
      bypassLaunchCap?: boolean;
      mergePending?: boolean;
      beforeFollowUpCheck?: (original: JobMeta) => void;
      beforeFollowUpCreate?: (newJobId: string, original: JobMeta, meta: JobMeta) => void;
      afterFollowUpCreate?: (newJobId: string, original: JobMeta, meta: JobMeta) => void;
    } = {}
  ) {
    await this.initialize();
    if (this.disposed) throw new Error('Job manager is shutting down');
    const connector = followUpOf ? this.store.get(followUpOf).connector : this.connector.id;
    if (options.idempotencyKey && !followUpOf) {
      const existing = await withLock(this.config.home, () =>
        this.store
          .list()
          .find(
            job =>
              job.connector === connector &&
              job.idempotencyKey === options.idempotencyKey &&
              Date.now() - job.createdAt < 86400000
          )
      );
      if (existing)
        return {
          jobId: existing.id,
          reused: true,
          state: existing.state,
          model: existing.model,
          effort: existing.effort,
          capabilities: this.capabilities(existing),
          ...presetView(existing),
          warning: this.launchWarning(existing),
        };
    }
    if (connector === this.connector.id) await this.available();
    else if (this.config.connectors[connector]?.enabled === false)
      throw new Error(`${connector} is disabled in agents-jobs config`);
    if ((options.prompt === undefined) === (options.promptFile === undefined))
      throw new Error('Provide exactly one of prompt or promptFile');
    let prompt = options.prompt ?? readFileSync(options.promptFile!, 'utf8');
    if (options.promptPrefix) prompt = `${options.promptPrefix}\n\n${prompt}`;
    let handoffFrom: string | undefined;
    let initialHandoffState: JobState | undefined;
    let resumeSession = options.resumeSession;
    if (options.handoff && options.handoffFrom)
      throw new Error('Provide handoff or handoffFrom, not both');
    const readableJobs = options.readableJobs?.length
      ? [...new Set(options.readableJobs)]
      : undefined;
    if (readableJobs && readableJobs.length > MAX_READABLE_JOBS)
      throw new JobError(
        'invalid_arguments',
        `readableJobs names at most ${MAX_READABLE_JOBS} jobs`
      );
    for (const readable of readableJobs ?? []) this.store.get(readable);
    let parentJobId: string | undefined;
    if (options.parentJobId && !followUpOf) {
      try {
        parentJobId = this.store.get(options.parentJobId).id;
      } catch {
        parentJobId = undefined;
      }
    }
    if (options.handoff) {
      prompt = orchestratorToWorkerHandoff(options.handoff) + prompt;
      handoffFrom = ORCHESTRATOR;
    } else if (options.handoffFrom && !followUpOf) {
      const from = this.store.get(options.handoffFrom);
      this.assertHandoffSource(from, connector, resumeSession);
      initialHandoffState = from.state;
      handoffFrom = from.id;
      if (from.connector === connector && from.sessionId) resumeSession ??= from.sessionId;
      else prompt = (await this.failoverText(from)) + prompt;
    }
    const timeoutMin = options.timeoutMin ?? 120;
    if (!Number.isFinite(timeoutMin) || timeoutMin <= 0)
      throw new JobError('invalid_arguments', 'timeoutMin must be positive');
    if (options.verify !== undefined && !options.verify.trim())
      throw new JobError('invalid_arguments', 'verify requires a non-empty command');
    if (options.verify !== undefined && !VERIFY_MODES.includes(options.mode ?? 'read'))
      throw new JobError('invalid_arguments', VERIFY_MODE_ERROR);
    if (
      options.verifyTimeoutMin !== undefined &&
      (!Number.isFinite(options.verifyTimeoutMin) || options.verifyTimeoutMin <= 0)
    )
      throw new JobError('invalid_arguments', 'verifyTimeoutMin must be positive');
    if (
      !Number.isFinite(options.stallTimeoutMin ?? DEFAULT_STALL_TIMEOUT_MIN) ||
      (options.stallTimeoutMin ?? DEFAULT_STALL_TIMEOUT_MIN) < 0
    )
      throw new JobError('invalid_arguments', 'stallTimeoutMin must be non-negative');
    for (const [option, values] of Object.entries(this.connector.unsupportedOptions ?? {})) {
      if (values.includes((options as any)[option]))
        throw new JobError(
          'invalid_arguments',
          `${this.connector.id} does not support ${option}: ${String((options as any)[option])}`
        );
    }
    if (options.transport !== undefined && !['exec', 'app-server'].includes(options.transport))
      throw new JobError('invalid_arguments', 'Unknown job transport');
    if (options.approvals !== undefined && !['never', 'on-request'].includes(options.approvals))
      throw new JobError('invalid_arguments', 'approvals must be never or on-request');
    if (
      !Number.isFinite(options.approvalTimeoutMin ?? 30) ||
      (options.approvalTimeoutMin ?? 30) <= 0
    )
      throw new JobError('invalid_arguments', 'approvalTimeoutMin must be positive');
    return withLock(this.config.home, async () => {
      if (options.idempotencyKey && !followUpOf) {
        const existing = this.store
          .list()
          .find(
            job =>
              job.connector === connector &&
              job.idempotencyKey === options.idempotencyKey &&
              Date.now() - job.createdAt < 86400000
          );
        if (existing)
          return {
            jobId: existing.id,
            reused: true,
            state: existing.state,
            model: existing.model,
            effort: existing.effort,
            capabilities: this.capabilities(existing),
            ...presetView(existing),
            warning: this.launchWarning(existing),
          };
      }
      const original = followUpOf ? this.store.get(followUpOf) : undefined;
      const requested = {
        model: this.selectModel(options.model ?? original?.model, connector),
        effort: options.effort ?? original?.effort,
      };
      const targetConnector = this.connectorFor(connector);
      const { model, effort } = targetConnector?.normalizeOptions?.(requested) ?? requested;
      targetConnector?.validateLaunch?.({
        mode: options.mode ?? original?.mode ?? 'read',
        approvals: effectiveApprovals(
          connector,
          options.mode ?? original?.mode ?? 'read',
          options.approvals ?? original?.approvals
        ),
        approvalTimeoutMin: original?.approvalTimeoutMin ?? options.approvalTimeoutMin ?? 30,
      });
      const handoffSourceId = !followUpOf ? options.handoffFrom : undefined;
      if (followUpOf) {
        internal.beforeFollowUpCheck?.(original!);
        if (original!.reason === 'superseded' && expiredQuestion(this.store.dir(original!.id)))
          throw new Error('This expired question already has a resumed job');
        this.assertSendable(original!);
        // Checked before any worktree exists, so a rejected resume leaves nothing behind.
        if (original!.verifyCommand && !VERIFY_MODES.includes(options.mode ?? original!.mode))
          throw new JobError('invalid_arguments', VERIFY_MODE_ERROR);
      } else if (handoffSourceId) {
        const from = this.store.get(handoffSourceId);
        this.assertHandoffSource(from, connector, resumeSession);
        if (from.state !== initialHandoffState)
          throw new Error('handoffFrom job changed state while preparing hand-off');
      }
      if (!internal.bypassLaunchCap) this.assertLaunchCap();
      const id = randomUUID();
      const worktree = options.worktree
        ? await this.worktrees.createLocked(options.cwd, options.label, id)
        : undefined;
      if (worktree?.warning) this.logger.warn(worktree.warning);
      let meta: JobMeta = {
        id,
        connector: this.connector.id,
        cwd: worktree?.path ?? resolve(options.cwd),
        mode: options.mode ?? 'read',
        model,
        effort,
        label: options.label,
        resumeSession,
        ownSession:
          !resumeSession ||
          this.store
            .list()
            .some(
              other =>
                other.connector === connector &&
                other.sessionId === resumeSession &&
                ownSession(other)
            ),
        handoffFrom,
        transport:
          options.transport ??
          this.config.connectors[this.connector.id]?.defaultTransport ??
          this.connector.defaultTransport ??
          'exec',
        approvalTimeoutMin: options.approvalTimeoutMin ?? 30,
        approvals: effectiveApprovals(connector, options.mode ?? 'read', options.approvals),
        steers: 0,
        timeoutMin,
        stallTimeoutMin: options.stallTimeoutMin ?? DEFAULT_STALL_TIMEOUT_MIN,
        onStall: options.onStall ?? 'report',
        idempotencyKey: options.idempotencyKey,
        verifyCommand: options.verify,
        verifyTimeoutMin: options.verifyTimeoutMin ?? 10,
        worktree,
        commits: options.commits || undefined,
        readableJobs,
        parentJobId,
        ...(options.preset ? { preset: options.preset } : {}),
        originalCwd: resolve(options.cwd),
        finalPath: this.store.path(id, 'final'),
        state: 'queued',
        owner: this.owner,
        managerId: this.id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const create = () => {
        if (followUpOf) {
          // Re-read under the queue lock: a paused source may have resumed during detect().
          const original = this.store.get(followUpOf);
          if (original.reason === 'superseded' && expiredQuestion(this.store.dir(original.id)))
            throw new Error('This expired question already has a resumed job');
          this.assertSendable(original);
          const reusable =
            original.worktree &&
            !original.worktree.removed &&
            this.isDirectory(original.worktree.path)
              ? original.worktree
              : undefined;
          this.assertSessionFree(original);
          if (reusable) this.worktrees.assertFreeLocked(reusable.path, original);
          // A resume that paused on a quota pause before starting is still pending: the new message joins its
          // prompt and replaces it, whether sent to the pending follow-up or to the job it continues.
          if (internal.mergePending) {
            const pending =
              this.quotaPaused(original) && !original.sessionId
                ? original
                : this.pendingSibling(original);
            if (pending)
              prompt = `${this.supervisor.withSteers(pending.id, this.store.read(pending.id, 'prompt')).trimEnd()}\n\n${prompt}`;
          }
          meta = {
            ...meta,
            connector: original.connector,
            owner: original.connector === this.connector.id ? this.owner : undefined,
            managerId: original.connector === this.connector.id ? this.id : undefined,
            cwd: reusable?.path ?? original.originalCwd ?? original.worktree?.root ?? original.cwd,
            originalCwd: original.originalCwd ?? original.worktree?.root ?? original.cwd,
            worktree: reusable,
            commits: options.commits ?? original.commits,
            mode: options.mode ?? original.mode,
            model,
            effort,
            label: options.label ?? original.label,
            timeoutMin: options.timeoutMin ?? original.timeoutMin,
            stallTimeoutMin:
              options.stallTimeoutMin ?? original.stallTimeoutMin ?? DEFAULT_STALL_TIMEOUT_MIN,
            onStall: options.onStall ?? original.onStall ?? 'report',
            verifyCommand: original.verifyCommand,
            verifyTimeoutMin: original.verifyTimeoutMin,
            resumeSession: original.sessionId ?? original.resumeSession,
            ownSession: ownSession(original),
            transport: original.transport ?? 'exec',
            approvalTimeoutMin: original.approvalTimeoutMin ?? 30,
            approvals: effectiveApprovals(
              original.connector,
              options.mode ?? original.mode,
              options.approvals ?? original.approvals
            ),
            followUpOf,
            readableJobs: readableJobs ?? original.readableJobs,
            parentJobId: original.parentJobId,
            preset: original.preset,
          };
          meta.usage = stampUsage(
            this.config.home,
            this.usagePools,
            meta,
            options.category ?? original.usage?.category
          );
          internal.beforeFollowUpCreate?.(id, original, meta);
          this.store.create(meta, prompt);
          internal.afterFollowUpCreate?.(id, original, meta);
          // A follow-up supersedes a paused job's automatic retry, like requeue does.
          if (original.state === 'paused') this.supersede(original, id);
          this.supersedeQuotaPaused(original, id);
        } else {
          const from = handoffSourceId ? this.store.get(handoffSourceId) : undefined;
          if (from) {
            this.assertHandoffSource(from, connector, resumeSession);
            if (from.state !== initialHandoffState)
              throw new Error('handoffFrom job changed state while preparing hand-off');
          }
          meta.usage = stampUsage(this.config.home, this.usagePools, meta, options.category);
          if (meta.resumeSession) this.assertSessionFree(meta);
          this.store.create(meta, prompt);
          if (from?.state === 'paused') this.supersede(from, id);
        }
      };
      try {
        create();
      } catch (error) {
        // The re-checks inside create() run after worktree creation. Roll back under the admission lock.
        if (worktree) await this.worktrees.discardLocked(worktree).catch(() => undefined);
        throw error;
      }
      // Promotion is asynchronous; returning queued also covers spawn-in-progress.
      void this.pump().catch(error => this.logger.warn('Job queue error', error));
      let schedule: ReturnType<typeof advisory> | undefined;
      try {
        schedule = advisory(
          this.config.home,
          this.usagePools,
          this.store.list(),
          meta.usage?.pools ?? [],
          meta
        );
      } catch (error) {
        this.logger.warn('Scheduling advisory failed', error);
      }
      return {
        jobId: id,
        state: meta.state,
        model: meta.model,
        effort: meta.effort,
        capabilities: this.capabilities(meta),
        ...presetView(meta),
        warning:
          [worktree?.warning, this.launchWarning(meta)].filter(Boolean).join(' ') || undefined,
        ...(schedule ? { advisory: schedule } : {}),
      };
    });
  }

  private isDirectory(path: string): boolean {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  }

  private assertHandoffSource(job: JobMeta, connector: string, resumeSession?: string): void {
    // Two continuations of one source would resume the same native session twice.
    if (job.reason === 'superseded')
      throw new Error(
        `handoffFrom job was superseded by ${job.supersededBy ?? 'another job'}; hand off from that job instead`
      );
    const continuation = this.store
      .list()
      .find(
        other =>
          other.id !== job.id &&
          !terminal(other) &&
          [other.handoffFrom, other.followUpOf, other.requeuedFrom].includes(job.id)
      );
    if (continuation) {
      this.assertSessionFree({
        id: job.id,
        connector,
        resumeSession: resumeSession ?? (job.connector === connector ? job.sessionId : undefined),
      });
      throw new Error(
        `handoffFrom job already continues in ${continuation.id}; hand off from that job, or stop it first`
      );
    }
    if (!terminal(job) && job.state !== 'paused')
      throw new Error('handoffFrom must name a stopped, paused or failed job');
    if (job.reserved)
      throw new Error(
        'handoffFrom job process is still alive or cleaning up; wait until cleanup finishes'
      );
  }

  private assertSendable(job: JobMeta): void {
    if (job.state === 'queued' || job.state === 'running' || job.reserved)
      throw new JobError(
        job.reserved ? 'still_reserved' : 'not_resumable',
        `Job is still running or queued; use agent_follow and send once it stops, or agent_stop first (wait for process cleanup if reserved)`
      );
    if (!job.sessionId && !(this.quotaPaused(job) && job.resumeSession))
      throw new JobError('no_session', 'Job has no sessionId; cannot send a follow-up');
  }

  /** Any other queued, running or reserved job on the same connector and native session. */
  private liveSessionContinuation(
    target: Pick<JobMeta, 'id' | 'connector' | 'sessionId' | 'resumeSession'>
  ): JobMeta | undefined {
    const sessions = [target.sessionId, target.resumeSession].filter((s): s is string => !!s);
    if (!sessions.length) return undefined;
    return this.store.list().find(other => {
      if (other.id === target.id || other.connector !== target.connector) return false;
      if (other.state !== 'queued' && other.state !== 'running' && !other.reserved) return false;
      return sessions.some(s => other.sessionId === s || other.resumeSession === s);
    });
  }

  /** Call under the shared lock before publishing a job, even if a preflight already checked. */
  private assertSessionFree(
    original: Pick<JobMeta, 'id' | 'connector' | 'sessionId' | 'resumeSession'>
  ): void {
    const active = this.liveSessionContinuation(original);
    if (active)
      throw new JobError(
        'session_busy',
        `Job ${active.id} already continues this session; wait for it to stop or stop it first`
      );
  }

  /** A quota-paused job has no process, so a newer continuation of its worktree may replace it. */
  private quotaPaused(job: JobMeta): boolean {
    return (
      job.state === 'paused' && job.reason === 'usage_limit' && !job.reserved && !job.pauseCleared
    );
  }

  /**
   * An unstarted quota-paused continuation of the same session on the same connector and worktree. Only such a
   * job is replaceable: one paused mid-turn, or a retry on another connector, holds work a newer job would drop.
   */
  private replaceable(other: JobMeta, original: JobMeta): boolean {
    const session = original.sessionId ?? original.resumeSession;
    return (
      this.quotaPaused(other) &&
      !other.sessionId &&
      other.connector === original.connector &&
      !!session &&
      other.resumeSession === session &&
      other.worktree?.path === original.worktree?.path
    );
  }

  private pendingSibling(original: JobMeta): JobMeta | undefined {
    return this.store
      .list()
      .find(other => other.id !== original.id && this.replaceable(other, original));
  }

  /** Must run under the shared lock after worktree admission checks: retire the quota-paused continuations the new job replaces. */
  private supersedeQuotaPaused(original: JobMeta, replacementId: string): void {
    for (const other of this.store.list())
      if (other.id !== original.id && this.replaceable(other, original))
        this.supersede(other, replacementId);
  }

  async send(
    jobId: string,
    message: string,
    overrides: Pick<StartOptions, 'mode' | 'model' | 'effort' | 'timeoutMin'> = {},
    internal: { bypassLaunchCap?: boolean } = {}
  ) {
    await this.initialize();
    const original = this.store.get(jobId);
    this.assertSendable(original);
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

  // Must run under the shared lock after the replacement exists. Quota pauses are independent.
  private supersede(job: JobMeta, replacementId: string): void {
    Object.assign(job, {
      state: 'killed',
      reason: 'superseded',
      supersededBy: replacementId,
      pauseCleared: true,
      awaitingInput: undefined,
      pendingApproval: undefined,
      finishedAt: Date.now(),
    });
    this.store.write(job);
  }

  private lastPrune = Date.now();
  private pump(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.supervisor.sampleAndApplyControl();
    return (this.pumping ??= this.pruneDue()
      .then(() => this.promote())
      .finally(() => {
        this.pumping = undefined;
      }));
  }

  /**
   * Runs under the shared lock: a session is forgotten only when a job started it and no remaining
   * record names it.
   */
  private forgetSessions(pruned: JobMeta[]): void {
    if (!pruned.length) return;
    const kept = new Set<string>();
    for (const job of this.store.list())
      for (const id of [job.sessionId, job.resumeSession])
        if (id) kept.add(`${job.connector}:${id}`);
    const forgotten = new Set<string>();
    for (const job of pruned) {
      const key = `${job.connector}:${job.sessionId}`;
      if (!job.sessionId || !ownSession(job) || kept.has(key) || forgotten.has(key)) continue;
      // Native conversations may hold work the user continued by hand, so deleting them is opt-in.
      if (this.config.connectors[job.connector]?.deleteConversations !== true) continue;
      forgotten.add(key);
      try {
        this.connectorFor(job.connector)?.forgetSession?.(job.sessionId);
      } catch (error) {
        this.logger.warn(`Forgetting session ${job.sessionId} failed`, error);
      }
    }
  }

  private async pruneDue(): Promise<void> {
    if (Date.now() - this.lastPrune < PRUNE_INTERVAL_MS) return;
    this.lastPrune = Date.now();
    try {
      await withLock(this.config.home, () =>
        this.forgetSessions(this.store.prune(Date.now(), this.config.retentionDays))
      );
    } catch (error) {
      this.logger.warn('Job retention sweep failed', error);
    }
  }

  // detect() can spawn the CLI (agy runs `agy --version`), and the pump ticks every 500 ms in
  // every server instance, so the queue reuses the answer for DETECT_TTL_MS.
  private detected?: { available: boolean; at: number };
  private lastForeignSweep = 0;
  private readonly pauseProbes = new Map<string, number>();
  private async pumpAvailable(): Promise<boolean> {
    const now = Date.now();
    if (!this.detected || now - this.detected.at >= DETECT_TTL_MS)
      this.detected = {
        available: (
          await (async () => {
            await this.refreshUsage();
            return this.connector.detect();
          })()
        ).available,
        at: now,
      };
    return this.detected.available;
  }

  private async promote(): Promise<void> {
    if (this.config.connectors[this.connector.id]?.enabled === false) return;
    // Idle servers (the common case in every orchestrator session) only scan metadata: nothing is
    // spawned, detect() is not called and the shared lock is not taken unless a job needs work.
    const peek = this.store.peek();
    if (!peek.some(job => !terminal(job) || job.reserved)) return;
    // detect() can spawn the CLI; ask only when a job is about to start or retry.
    const dueProbes = this.duePauseProbes();
    if (dueProbes.length) await this.liftResetPauses(dueProbes);
    const now0 = Date.now();
    const activePauses = this.store
      .pauses()
      .filter(pause => !pause.resetAt || pause.resetAt > now0);
    const aboutToStart = peek.some(
      job =>
        job.connector === this.connector.id &&
        !job.pauseCleared &&
        (job.state === 'queued' ||
          (job.state === 'paused' &&
            job.reason !== 'question_expired' &&
            (job.reason === 'usage_limit' || (!!job.resetAt && job.resetAt <= now0)) &&
            !activePauses.some(pause => this.quotaMatches(pause, job, true))))
    );
    if (aboutToStart && !(await this.pumpAvailable())) return;
    const ready: JobMeta[] = [];
    try {
      await withLock(this.config.home, async () => {
        const jobs = this.store.list();
        const now = Date.now();
        for (const job of jobs) {
          if (
            this.owns(job) &&
            job.state === 'queued' &&
            job.reserved &&
            !this.supervisor.hasActive(job.id)
          ) {
            Object.assign(job, {
              state: 'failed',
              reserved: false,
              reason: 'spawn_error',
              error: 'Start interrupted before the process was registered',
              finishedAt: now,
            });
            this.store.save(job, this.owner);
          }
          if (!this.owns(job) || !terminal(job) || !job.reserved) continue;
          await this.supervisor.releaseTerminalReservationLocked(job, now);
        }
        // Other servers' jobs only need an occasional liveness check; doing it every 500 ms in
        // every server instance was the main CPU/battery cost on Windows.
        const sweepForeign = now - this.lastForeignSweep >= FOREIGN_SWEEP_MS;
        if (sweepForeign) this.lastForeignSweep = now;
        const liveOwners = new Map<string, boolean>();
        const candidateJobs = sweepForeign ? jobs : jobs.filter(job => job.orphanPreserved);
        for (const job of candidateJobs) {
          if (!job.owner || sameOwner(job.owner, this.owner) || (terminal(job) && !job.reserved))
            continue;
          const key = JSON.stringify(job.owner);
          if (!liveOwners.has(key)) liveOwners.set(key, await ownerAlive(job.owner));
          if (!liveOwners.get(key)) {
            if (job.state === 'paused') {
              if (job.connector === this.connector.id) {
                job.owner = this.owner;
                job.managerId = this.id;
                this.store.write(job);
              }
              continue;
            }
            await this.supervisor.recoverOrphanLocked(job, now);
          }
        }
        // Pauses live in their own per-connector/scope/model state, so handing a paused job
        // to another connector cannot lift them. Expired ones are dropped here.
        const replacements = new Map<string, string>();
        // list() is newest first; prefer the latest replacement when recovering old records.
        for (const job of jobs) {
          const handoff = handoffSource(job.handoffFrom);
          for (const originalId of [
            job.requeuedFrom,
            job.followUpOf,
            handoff?.kind === 'job' ? handoff.jobId : undefined,
          ]) {
            if (originalId && !replacements.has(originalId)) replacements.set(originalId, job.id);
          }
        }
        const saved = this.store.pauses();
        const pauses = saved.filter(pause => !pause.resetAt || pause.resetAt > now);
        if (pauses.length !== saved.length) this.store.writePauses(pauses);
        let slots = jobs.filter(job => job.state === 'running' || job.reserved).length;
        const busyWorktrees = new Set(
          jobs
            .filter(
              job =>
                (job.state === 'running' || job.reserved) && job.worktree && !job.worktree.removed
            )
            .map(job => job.worktree!.path)
        );
        for (const path of await this.worktrees.liveCollectsLocked(sweepForeign))
          busyWorktrees.add(path);
        const jobSessions = (job: Pick<JobMeta, 'connector' | 'sessionId' | 'resumeSession'>) =>
          [...new Set([job.sessionId, job.resumeSession].filter(Boolean))].map(
            session => `${job.connector}:${session}`
          );
        const busySessions = new Set<string>();
        for (const job of jobs) {
          if (job.state !== 'running' && !job.reserved) continue;
          for (const key of jobSessions(job)) busySessions.add(key);
        }
        for (const job of jobs.reverse()) {
          if (job.connector !== this.connector.id || terminal(job)) continue;
          if (!job.owner && job.state === 'queued') {
            job.owner = this.owner;
            job.managerId = this.id;
            try {
              Object.assign(
                job,
                this.connector.normalizeOptions?.({
                  model: this.selectModel(job.model),
                  effort: job.effort,
                }) ?? { model: this.selectModel(job.model) }
              );
            } catch (error) {
              Object.assign(job, {
                state: 'failed',
                reason: 'config_error',
                error: String(error),
                finishedAt: now,
              });
            }
            this.store.write(job);
          }
          if (terminal(job)) continue;
          // A settling attempt keeps its active entry until its usage refresh ends; a paused or
          // queued record it just wrote must not start a second worker under the same id.
          if (
            !this.owns(job) ||
            job.state === 'running' ||
            job.reserved ||
            this.supervisor.hasActive(job.id)
          )
            continue;
          const replacementId = replacements.get(job.id);
          if (job.state === 'paused' && replacementId) {
            this.supersede(job, replacementId);
            continue;
          }
          if (job.state === 'paused' && job.pauseCleared) continue;
          const pause = !job.manualRequeue && pauses.find(p => this.quotaMatches(p, job, true));
          if (job.state === 'paused' && job.reason !== 'question_expired') {
            if (pause) {
              const pauseModel = pause.model ?? job.pauseModel;
              if (job.resetAt !== pause.resetAt || job.pauseModel !== pauseModel) {
                Object.assign(job, { resetAt: pause.resetAt, pauseModel });
                this.store.save(job, this.owner);
              }
              continue;
            }
            if (job.reason !== 'usage_limit' && (!job.resetAt || job.resetAt > now)) continue;
            Object.assign(job, {
              state: 'queued',
              reason: undefined,
              resetAt: undefined,
              pauseModel: undefined,
            });
            this.store.save(job, this.owner);
          }
          if (job.state !== 'queued') continue;
          if (pause) {
            Object.assign(job, {
              state: 'paused',
              reason: 'usage_limit',
              resetAt: pause.resetAt,
              pauseModel: pause.model,
            });
            this.store.save(job, this.owner);
            continue;
          }
          const keys = jobSessions(job);
          const sessionBusy = keys.some(key => busySessions.has(key));
          const previousReason = job.reason;
          if (sessionBusy) job.reason = 'session_busy';
          else if (job.reason === 'session_busy') job.reason = undefined;
          if (
            sessionBusy ||
            slots >= this.config.maxJobs ||
            (job.worktree && !job.worktree.removed && busyWorktrees.has(job.worktree.path))
          ) {
            if (job.reason !== previousReason) this.store.save(job, this.owner);
            continue;
          }
          if (job.worktree && !job.worktree.removed) busyWorktrees.add(job.worktree.path);
          for (const key of keys) busySessions.add(key);
          // Reserve before spawning, under the same lock used by both forks.
          if (job.usage)
            job.usage = stampUsage(this.config.home, this.usagePools, job, job.usage.category);
          job.reserved = true;
          job.manualRequeue = false;
          this.store.save(job, this.owner);
          slots++;
          ready.push(job);
        }
      });
    } finally {
      // A later reservation failure must not strand slots already reserved. The git baselines and
      // connector preflight run here, after the machine lock is released and before the workers spawn.
      const prepErrors = new Map<string, unknown>();
      await Promise.all(
        ready.map(async job => {
          await Promise.all([
            this.worktrees.recordBaseline(job),
            (async () => {
              try {
                await this.connector.prepare?.(job, this.watchShutdown.signal);
              } catch (error) {
                prepErrors.set(job.id, error);
              }
            })(),
          ]);
        })
      );
      if (ready.length) {
        // A cancel can land during preflight. Re-read each record under the lock and spawn only a
        // job that is still queued, reserved and ours; launchReservedLocked() registers it before the lock is released.
        await withLock(this.config.home, () => {
          for (const job of ready) {
            let stored: JobMeta | undefined;
            try {
              stored = this.store.get(job.id);
            } catch {
              /* Removed meanwhile. */
            }
            // Otherwise cancel() already ended the record and released its reservation.
            if (!(stored && stored.state === 'queued' && stored.reserved && this.owns(stored)))
              continue;
            // A foreign stop cannot end a reserved job directly; it leaves a request for this server. A
            // shutting-down server hands the job back instead of starting a worker it would stop at once.
            if (this.disposed) {
              this.store.write({
                ...stored,
                state: 'queued',
                reserved: false,
                owner: undefined,
                managerId: undefined,
              });
              continue;
            }
            if (this.supervisor.cancelReservedIfRequestedLocked(stored)) continue;
            if (prepErrors.has(job.id)) {
              this.store.save(
                {
                  ...stored,
                  state: 'failed',
                  reserved: false,
                  reason: 'spawn_error',
                  error: String(prepErrors.get(job.id)),
                  finishedAt: Date.now(),
                },
                this.owner
              );
              continue;
            }
            this.supervisor.launchReservedLocked(job);
          }
        });
      }
    }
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

  /**
   * A job that stops and starts again from its prompt (an automatic retry after a quota pause, or agent_retry)
   * never saw the steers it was sent while running, or it saw them in a run that is gone. Append the ones in
   * steer.log to the prompt as follow-up instructions. `consume` moves the log aside (steer.delivered.log) after
   * writing them into the job's own prompt, so a later restart does not repeat them.
   */

  /**
   * A recorded pause lasts until its `resetAt`, but usage can reset earlier. For each of this connector's
   * pauses, at most once per PAUSE_PROBE_MS (the first probe a full interval after the pause began), take a fresh
   * usage reading and lift the pause when every window of its pools shows headroom in a snapshot taken after the
   * probe started. Unreadable or missing usage keeps the pause. A pause naming a model is left to its `resetAt` or
   * agent_retry, because account-wide headroom does not show that model's own limit has reset.
   */
  private duePauseProbes(): QuotaPause[] {
    const now = Date.now();
    return this.store
      .pauses()
      .filter(
        pause =>
          pause.connector === this.connector.id &&
          !pause.model &&
          (!pause.resetAt || pause.resetAt > now) &&
          now -
            Math.max(
              this.pauseProbes.get(JSON.stringify([pause.scope, pause.model])) ?? 0,
              pause.since
            ) >=
            PAUSE_PROBE_MS
      );
  }

  /** The pools whose windows must all show headroom for a pause to lift: its scope's pools, else all of the connector's. */
  private pausePools(pause: QuotaPause) {
    const names =
      pause.scope !== undefined && this.connector.quotaPausePools
        ? this.connector.quotaPausePools(pause.scope)
        : Array.from(this.usagePools)
            .filter(([, source]) => source.connectorId === pause.connector)
            .map(([name]) => name);
    return readPools(this.config.home, this.usagePools).filter(pool => names.includes(pool.name));
  }

  private async liftResetPauses(due: QuotaPause[]): Promise<void> {
    const now = Date.now();
    for (const pause of due) this.pauseProbes.set(JSON.stringify([pause.scope, pause.model]), now);
    try {
      await this.refreshUsage();
      const cleared = due.filter(pause => {
        const pools = this.pausePools(pause);
        return (
          pools.length > 0 &&
          pools.every(
            pool =>
              pool.windows.length > 0 &&
              pool.windows.every(window => {
                const seen = observe(this.config.home, this.usagePools, pool.name, window);
                return (
                  seen.state === 'ok' &&
                  seen.usedPercent! < 100 &&
                  (seen.takenAt ?? 0) >= now &&
                  (seen.takenAt ?? 0) > pause.since
                );
              })
          )
        );
      });
      if (!cleared.length) return;
      await withLock(this.config.home, () => {
        const gone = (pause: QuotaPause) =>
          cleared.some(
            c => c.scope === pause.scope && c.model === pause.model && c.since === pause.since
          );
        this.store.writePauses(
          this.store.pauses().filter(pause => pause.connector !== this.connector.id || !gone(pause))
        );
      });
    } catch (error) {
      this.logger.warn('Quota pause usage check failed', error);
    }
  }

  private quotaMatches(
    pause: QuotaPause,
    job: Pick<JobMeta, 'connector' | 'model'>,
    unknownModelMatches = false
  ): boolean {
    const connector = this.connectorFor(job.connector) ?? this.connector;
    return (
      pause.connector === job.connector &&
      (pause.scope !== undefined
        ? pause.scope === connector.quotaPauseScope?.(job.model)
        : !pause.model || (unknownModelMatches && !job.model) || pause.model === job.model)
    );
  }

  private activeQuotaPause(
    job: Pick<JobMeta, 'connector' | 'model'>,
    now = Date.now()
  ): QuotaPause | undefined {
    return this.store
      .pauses()
      .find(p => (!p.resetAt || p.resetAt > now) && this.quotaMatches(p, job, true));
  }

  // A usage limit adds or extends its scope's pause (no reset time means until lifted). A
  // job that started after the pause and completed proves the quota is back, which lifts it.
  private recordQuota(job: JobMeta, limit?: { resetAt?: number; model?: string }): Promise<void> {
    return withLock(this.config.home, () => {
      let pauses = this.store.pauses();
      if (limit) {
        const scope = this.connector.quotaPauseScope?.(limit.model ?? job.model);
        const model = scope === undefined ? limit.model : undefined;
        const existing = pauses.find(
          pause =>
            pause.connector === job.connector && pause.scope === scope && pause.model === model
        );
        const resetAt =
          existing && (!existing.resetAt || !limit.resetAt)
            ? undefined
            : Math.max(existing?.resetAt ?? 0, limit.resetAt ?? 0) || undefined;
        pauses = pauses.filter(pause => pause !== existing);
        pauses.push({ connector: job.connector, scope, model, resetAt, since: Date.now() });
      } else {
        pauses = pauses.filter(
          pause => !this.quotaMatches(pause, job) || pause.since > (job.startedAt ?? 0)
        );
      }
      this.store.writePauses(pauses);
    });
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

  async requeue(jobId: string, model?: string, agent = this.connector.id) {
    await this.initialize();
    // The slow availability check stays outside the lock; the record is read again inside it.
    if (this.config.connectors[agent]?.enabled === false)
      throw new Error(
        `${agent} is disabled in agents-jobs config; enable it and restart this MCP server`
      );
    if (agent === this.connector.id) {
      await this.available();
    } else {
      const target = this.connectorFor(agent);
      if (target) {
        try {
          await target.refreshUsage?.();
        } catch (error) {
          this.logger.warn('Usage refresh failed', error);
        }
        const detected = await target.detect();
        if (!detected.available)
          throw new Error(
            detected.reason || `Install ${agent} CLI and sign in before starting jobs`
          );
      }
    }
    const source = this.store.get(jobId);
    const handoff =
      agent !== source.connector && !source.worktree?.removed
        ? await this.failoverText(source)
        : '';
    const result = await withLock(this.config.home, () => {
      const original = this.store.get(jobId);
      if (
        !['paused', 'lost', 'failed'].includes(original.state) &&
        !(original.state === 'killed' && original.reason === 'stalled') &&
        !(original.state === 'completed' && original.verify?.passed === false)
      )
        throw new Error('Only paused, lost, failed or stalled jobs can be requeued');
      if (original.reserved)
        throw new Error(
          'The process is still alive after kill-failed or owner loss; wait until cleanup is confirmed before requeueing'
        );
      if (original.verifyCommand && !VERIFY_MODES.includes(original.mode))
        throw new Error(VERIFY_MODE_ERROR);
      if (original.worktree?.removed)
        throw new Error('The worktree was removed; start a new job with the saved prompt');
      const resumeSession = agent === original.connector ? original.resumeSession : undefined;
      if (resumeSession)
        this.assertSessionFree({ id: original.id, connector: agent, resumeSession });
      if (original.worktree) this.worktrees.assertFreeLocked(original.worktree.path, original);
      this.assertLaunchCap();
      const id = randomUUID();
      const meta: JobMeta = {
        ...original,
        id,
        seq: 0,
        connector: agent,
        followUpOf: undefined,
        model:
          agent === this.connector.id
            ? this.selectModel(model ?? (agent === original.connector ? original.model : undefined))
            : (model ?? (agent === original.connector ? original.model : undefined)),
        state: 'queued',
        owner: agent === this.connector.id ? this.owner : undefined,
        managerId: agent === this.connector.id ? this.id : undefined,
        process: undefined,
        descendants: undefined,
        reserved: false,
        sessionId: undefined,
        // A native session belongs to one CLI; another connector must start fresh.
        resumeSession,
        ownSession: agent === original.connector ? ownSession(original) : true,
        transport:
          agent === original.connector
            ? original.transport
            : (this.config.connectors[agent]?.defaultTransport ??
              this.connectorFor(agent)?.defaultTransport ??
              'exec'),
        orphanPreserved: undefined,
        pendingApproval: undefined,
        awaitingInput: undefined,
        progressNote: undefined,
        approvalReason: undefined,
        steers: 0,
        reason: undefined,
        failureReason: undefined,
        partial: undefined,
        idempotencyKey: undefined,
        error: undefined,
        resetAt: undefined,
        pauseModel: undefined,
        exitCode: undefined,
        verify: undefined,
        worktreeEscape: undefined,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        startedAt: undefined,
        stalled: false,
        stalledSince: undefined,
        finishedAt: undefined,
        finalPath: this.store.path(id, 'final'),
      };
      if (handoff) meta.handoffFrom = original.id;
      meta.pauseCleared = false;
      const targetConnector = this.connectorFor(agent);
      Object.assign(
        meta,
        targetConnector?.normalizeOptions?.({
          model: this.selectModel(meta.model, agent),
          effort: meta.effort,
        })
      );
      // Stamp after normalization so the usage key carries the target connector's model and effort.
      meta.usage = stampUsage(this.config.home, this.usagePools, meta, original.usage?.category);
      targetConnector?.validateLaunch?.(meta);
      meta.manualRequeue = true;
      meta.requeuedFrom = original.id;
      this.store.create(
        meta,
        handoff +
          this.supervisor.withSteers(
            jobId,
            handoff
              ? stripHandoff(this.store.read(jobId, 'prompt'))
              : this.store.read(jobId, 'prompt')
          )
      );
      // Publishing the replacement and suppressing the original's retry are one critical section.
      if (original.state === 'paused') this.supersede(original, id);
      this.supersedeQuotaPaused(original, id);
      return {
        jobId: id,
        state: meta.state,
        model: meta.model,
        effort: meta.effort,
        capabilities: this.capabilities(meta),
        ...presetView(meta),
        warning: this.launchWarning(meta),
      };
    });
    void this.pump().catch(error => this.logger.warn('Job queue error', error));
    return result;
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
      !job.worktree || (!job.worktree.removed && this.isDirectory(job.worktree.path));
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
          (terminal(rep) || (rep.state === 'paused' && !this.quotaPaused(rep))) &&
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
      const live = this.liveSessionContinuation(job);
      if (live) return live;
      if (this.quotaPaused(job) && !job.sessionId) return job;
      return this.pendingSibling(job);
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
      if (!job.sessionId && !(this.quotaPaused(job) && job.resumeSession))
        throw noSessionError(job.id);
    };
    const quotaPauseFor = (job: Pick<JobMeta, 'connector' | 'model'>) =>
      this.activeQuotaPause({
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
            const pause = this.activeQuotaPause(meta);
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
    clearInterval(this.timer);
    await this.pumping;
    await this.supervisor.dispose();
  }
}
