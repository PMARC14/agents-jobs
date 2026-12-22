import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  Connector,
  ConnectorCapabilities,
  JobLogger,
  JobMeta,
  JobSpec,
  JobState,
  Owner,
  UsagePoolLookup,
} from './connector.js';
import type { JobsConfig } from './config.js';
import { JobError } from './errors.js';
import { sameOwner, terminal, type JobStore, type QuotaPause } from './store.js';
import { withLock } from './lock.js';
import { ownerAlive } from './proc.js';
import {
  agyReadOnly,
  DEFAULT_STALL_TIMEOUT_MIN,
  VERIFY_MODES,
  VERIFY_MODE_ERROR,
  type JobSupervisor,
} from './supervisor.js';
import type { WorktreeService } from './worktree-service.js';
import { advisory, observe, readPools, stampUsage } from './scheduling.js';
import { expiredQuestion } from './question-expiry.js';
import {
  handoffSource,
  orchestratorToWorkerHandoff,
  ORCHESTRATOR,
  stripHandoff,
} from './handoff.js';
import { assertPathsFree, normalizeOwnedPaths, resolveGitCommonDir } from './owned-paths.js';

export const LAUNCH_WINDOW_MS = 60 * 60 * 1000;
export const MAX_READABLE_JOBS = 10;

const DETECT_TTL_MS = 60_000;
/** A quota pause is checked against fresh usage at most this often per pause scope. */
const PAUSE_PROBE_MS = 5 * 60_000;
const PRUNE_INTERVAL_MS = 60 * 60_000;
/** How often the pump checks whether other servers' job owners are still alive. */
export const FOREIGN_SWEEP_MS = 15_000;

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
  maxToolCalls?: number;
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
  /** Repo-relative paths this job intends to edit (coordination declaration, not a sandbox). */
  ownedPaths?: string[];
}

/** A preset job's resolved launch settings, shown in the launch result and agent_status. */
export const presetView = (job: JobMeta) =>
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
          maxToolCalls: job.maxToolCalls,
          stallTimeoutMin: job.stallTimeoutMin,
          onStall: job.onStall,
          verify: job.verifyCommand,
          verifyTimeoutMin: job.verifyTimeoutMin,
          category: job.usage?.category,
        },
      }
    : {};

export interface FollowUpOptions {
  bypassLaunchCap?: boolean;
  mergePending?: boolean;
  beforeFollowUpCheck?: (original: JobMeta) => void;
  beforeFollowUpCreate?: (newJobId: string, original: JobMeta, meta: JobMeta) => void;
  afterFollowUpCreate?: (newJobId: string, original: JobMeta, meta: JobMeta) => void;
}

const effectiveApprovals = (
  connector: string,
  mode: string,
  approvals: JobMeta['approvals'] = 'never'
): NonNullable<JobMeta['approvals']> =>
  agyReadOnly({ connector, mode } as JobMeta) ? 'never' : approvals;

/** Records from before `ownSession` count as job-started when they resumed nothing. */
const ownSession = (job: Pick<JobMeta, 'ownSession' | 'resumeSession'>) =>
  job.ownSession ?? !job.resumeSession;

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

interface SchedulerCallbacks {
  getConnector(): Connector;
  getOwner(): Owner;
  owns(job: JobMeta): boolean;
  isDisposed(): boolean;
  getSignal(): AbortSignal;
  initialize(): Promise<void>;
  connectorFor(id: string): Connector | undefined;
  capabilities(job: Pick<JobMeta, 'connector' | 'transport'>): ConnectorCapabilities | undefined;
  launchWarning(job: JobMeta): string | undefined;
  failoverText(job: JobMeta): Promise<string>;
}

export class JobScheduler {
  private timer?: NodeJS.Timeout;
  private pumping?: Promise<void>;

  constructor(
    private readonly config: JobsConfig,
    private readonly store: JobStore,
    private readonly logger: JobLogger,
    private readonly id: string,
    private readonly usagePools: UsagePoolLookup,
    private readonly supervisor: Pick<
      JobSupervisor,
      | 'hasActive'
      | 'releaseTerminalReservationLocked'
      | 'recoverOrphanLocked'
      | 'cancelReservedIfRequestedLocked'
      | 'launchReservedLocked'
      | 'sampleAndApplyControl'
      | 'withSteers'
    >,
    private readonly worktrees: Pick<
      WorktreeService,
      | 'createLocked'
      | 'discardLocked'
      | 'assertFreeLocked'
      | 'liveCollectsLocked'
      | 'recordBaseline'
    >,
    private readonly callbacks: SchedulerCallbacks
  ) {}

  private get connector(): Connector {
    return this.callbacks.getConnector();
  }

  private get owner(): Owner {
    return this.callbacks.getOwner();
  }

  startPump(): void {
    this.timer = setInterval(
      () => void this.tick().catch(error => this.logger.warn('Job queue error', error)),
      500
    );
    this.timer.unref();
  }

  stop(): Promise<void> | undefined {
    clearInterval(this.timer);
    return this.pumping;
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
  async refreshUsage(): Promise<void> {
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

  async enqueue(options: StartOptions, followUpOf?: string, internal: FollowUpOptions = {}) {
    await this.callbacks.initialize();
    if (this.callbacks.isDisposed()) throw new Error('Job manager is shutting down');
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
          capabilities: this.callbacks.capabilities(existing),
          ...presetView(existing),
          warning: this.callbacks.launchWarning(existing),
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
      else prompt = (await this.callbacks.failoverText(from)) + prompt;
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
      options.maxToolCalls !== undefined &&
      (!Number.isInteger(options.maxToolCalls) || options.maxToolCalls <= 0)
    )
      throw new JobError('invalid_arguments', 'maxToolCalls must be a positive integer');
    if (
      !Number.isFinite(options.stallTimeoutMin ?? DEFAULT_STALL_TIMEOUT_MIN) ||
      (options.stallTimeoutMin ?? DEFAULT_STALL_TIMEOUT_MIN) < 0
    )
      throw new JobError('invalid_arguments', 'stallTimeoutMin must be non-negative');
    const transport = followUpOf
      ? (this.store.get(followUpOf).transport ?? 'exec')
      : (options.transport ??
        this.config.connectors[this.connector.id]?.defaultTransport ??
        this.connector.defaultTransport ??
        'exec');
    const checkTarget = this.callbacks.connectorFor(connector) ?? this.connector;
    const unsupportedByTransport = checkTarget.unsupportedOptionsFor?.({ transport }) ?? {};
    const unsupported = { ...checkTarget.unsupportedOptions, ...unsupportedByTransport };
    for (const [option, values] of Object.entries(unsupported)) {
      const value = (options as any)[option];
      if (value !== undefined && values.includes('*'))
        throw new JobError(
          'invalid_arguments',
          `${checkTarget.id} does not support ${option}${unsupportedByTransport[option]?.includes('*') ? ` with transport ${transport}` : ''}`
        );
      if (values.includes(value))
        throw new JobError(
          'invalid_arguments',
          `${checkTarget.id} does not support ${option}: ${String(value)}`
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
    const explicitOwnedPaths =
      options.ownedPaths !== undefined ? normalizeOwnedPaths(options.ownedPaths) : undefined;
    const inheritedOwnedSource =
      explicitOwnedPaths === undefined
        ? followUpOf
          ? this.store.get(followUpOf)
          : options.handoffFrom
            ? this.store.get(options.handoffFrom)
            : resumeSession
              ? this.store
                  .list()
                  .find(
                    other =>
                      other.connector === connector &&
                      (other.sessionId === resumeSession ||
                        other.resumeSession === resumeSession) &&
                      other.ownedPaths?.length
                  )
              : undefined
        : undefined;
    const preResolvedOwnedPaths = explicitOwnedPaths ?? inheritedOwnedSource?.ownedPaths;
    let resolvedOwnedPathsRepo: string | undefined;
    if (preResolvedOwnedPaths?.length) {
      if (followUpOf && explicitOwnedPaths === undefined && inheritedOwnedSource?.ownedPathsRepo) {
        resolvedOwnedPathsRepo = inheritedOwnedSource.ownedPathsRepo;
      } else {
        const repoCwd =
          followUpOf && inheritedOwnedSource
            ? (inheritedOwnedSource.originalCwd ??
              inheritedOwnedSource.worktree?.root ??
              inheritedOwnedSource.cwd)
            : options.cwd;
        resolvedOwnedPathsRepo = await resolveGitCommonDir(repoCwd, this.config.home);
      }
    }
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
            capabilities: this.callbacks.capabilities(existing),
            ...presetView(existing),
            warning: this.callbacks.launchWarning(existing),
          };
      }
      const original = followUpOf ? this.store.get(followUpOf) : undefined;
      const requested = {
        model: this.selectModel(options.model ?? original?.model, connector),
        effort: options.effort ?? original?.effort,
      };
      const targetConnector = this.callbacks.connectorFor(connector);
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
      let handoffFromJob: JobMeta | undefined;
      if (followUpOf) {
        internal.beforeFollowUpCheck?.(original!);
        if (original!.reason === 'superseded' && expiredQuestion(this.store.dir(original!.id)))
          throw new Error('This expired question already has a resumed job');
        this.assertSendable(original!);
        // Checked before any worktree exists, so a rejected resume leaves nothing behind.
        if (original!.verifyCommand && !VERIFY_MODES.includes(options.mode ?? original!.mode))
          throw new JobError('invalid_arguments', VERIFY_MODE_ERROR);
      } else if (handoffSourceId) {
        handoffFromJob = this.store.get(handoffSourceId);
        this.assertHandoffSource(handoffFromJob, connector, resumeSession);
        if (handoffFromJob.state !== initialHandoffState)
          throw new Error('handoffFrom job changed state while preparing hand-off');
      }
      const effectiveOwnedPaths =
        explicitOwnedPaths ??
        (followUpOf
          ? original!.ownedPaths
          : handoffFromJob
            ? handoffFromJob.ownedPaths
            : inheritedOwnedSource?.ownedPaths);
      const effectiveOwnedPathsRepo = effectiveOwnedPaths?.length
        ? (resolvedOwnedPathsRepo ??
          (followUpOf ? original!.ownedPathsRepo : handoffFromJob?.ownedPathsRepo))
        : undefined;
      if (effectiveOwnedPaths?.length && effectiveOwnedPathsRepo) {
        if (followUpOf) this.assertSessionFree(original!);
        else if (resumeSession) this.assertSessionFree({ id: '', connector, resumeSession });
        const jobs = this.store.list();
        const excludeIds = new Set<string>();
        if (followUpOf) {
          excludeIds.add(original!.id);
          for (const other of jobs)
            if (other.id !== original!.id && this.replaceable(other, original!))
              excludeIds.add(other.id);
        } else if (handoffFromJob) {
          excludeIds.add(handoffFromJob.id);
        }
        assertPathsFree(jobs, effectiveOwnedPathsRepo, effectiveOwnedPaths, excludeIds);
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
        ...(options.maxToolCalls !== undefined ? { maxToolCalls: options.maxToolCalls } : {}),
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
        ...(effectiveOwnedPaths?.length
          ? { ownedPaths: effectiveOwnedPaths, ownedPathsRepo: effectiveOwnedPathsRepo }
          : {}),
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
            original.worktree && !original.worktree.removed && isDirectory(original.worktree.path)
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
            maxToolCalls: options.maxToolCalls ?? original.maxToolCalls,
            toolCalls: undefined,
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
      void this.tick().catch(error => this.logger.warn('Job queue error', error));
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
        capabilities: this.callbacks.capabilities(meta),
        ...presetView(meta),
        warning:
          [worktree?.warning, this.callbacks.launchWarning(meta)].filter(Boolean).join(' ') ||
          undefined,
        ...(schedule ? { advisory: schedule } : {}),
      };
    });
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

  assertSendable(job: JobMeta): void {
    if (job.state === 'queued' || job.state === 'running' || job.reserved)
      throw new JobError(
        job.reserved ? 'still_reserved' : 'not_resumable',
        `Job is still running or queued; use agent_follow and send once it stops, or agent_stop first (wait for process cleanup if reserved)`
      );
    if (!job.sessionId && !(this.quotaPaused(job) && job.resumeSession))
      throw new JobError('no_session', 'Job has no sessionId; cannot send a follow-up');
  }

  /** Any other queued, running or reserved job on the same connector and native session. */
  liveSessionContinuation(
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
  quotaPaused(job: JobMeta): boolean {
    return (
      job.state === 'paused' && job.reason === 'usage_limit' && !job.reserved && !job.pauseCleared
    );
  }

  /**
   * An unstarted quota-paused continuation of the same session on the same connector and worktree. Only such a
   * job is replaceable: one paused mid-turn, or a retry on another connector, holds work a newer job would drop.
   */
  replaceable(other: JobMeta, original: JobMeta): boolean {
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

  pendingSibling(original: JobMeta): JobMeta | undefined {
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

  async requeue(jobId: string, model?: string, agent = this.connector.id) {
    await this.callbacks.initialize();
    // The slow availability check stays outside the lock; the record is read again inside it.
    if (this.config.connectors[agent]?.enabled === false)
      throw new Error(
        `${agent} is disabled in agents-jobs config; enable it and restart this MCP server`
      );
    if (agent === this.connector.id) {
      await this.available();
    } else {
      const target = this.callbacks.connectorFor(agent);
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
    const ownedPathsRepo = source.ownedPaths?.length
      ? (source.ownedPathsRepo ??
        (await resolveGitCommonDir(
          source.originalCwd ?? source.worktree?.root ?? source.cwd,
          this.config.home
        )))
      : undefined;
    const handoff =
      agent !== source.connector && !source.worktree?.removed
        ? await this.callbacks.failoverText(source)
        : '';
    const result = await withLock(this.config.home, () => {
      const original = this.store.get(jobId);
      if (
        !['paused', 'lost', 'failed'].includes(original.state) &&
        !(original.state === 'killed' && original.reason === 'stalled') &&
        !(original.state === 'killed' && original.reason === 'limit_reached') &&
        !(original.state === 'completed' && original.verify?.passed === false)
      )
        throw new Error('Only paused, lost, failed, stalled or limit_reached jobs can be requeued');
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
      if (original.ownedPaths?.length) {
        const jobs = this.store.list();
        const excludeIds = new Set<string>([original.id]);
        for (const other of jobs)
          if (other.id !== original.id && this.replaceable(other, original))
            excludeIds.add(other.id);
        assertPathsFree(
          jobs,
          original.ownedPathsRepo ?? ownedPathsRepo!,
          original.ownedPaths,
          excludeIds
        );
      }
      this.assertLaunchCap();
      const id = randomUUID();
      const meta: JobMeta = {
        ...original,
        ...(original.ownedPaths?.length
          ? { ownedPathsRepo: original.ownedPathsRepo ?? ownedPathsRepo }
          : {}),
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
              this.callbacks.connectorFor(agent)?.defaultTransport ??
              'exec'),
        orphanPreserved: undefined,
        pendingApproval: undefined,
        awaitingInput: undefined,
        progressNote: undefined,
        approvalReason: undefined,
        steers: 0,
        toolCalls: undefined,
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
      const targetConnector = this.callbacks.connectorFor(agent);
      Object.assign(
        meta,
        targetConnector?.normalizeOptions?.({
          model: this.selectModel(meta.model, agent),
          effort: meta.effort,
        })
      );
      // Stamp after normalization so the usage key carries the target connector's model and effort.
      meta.usage = stampUsage(this.config.home, this.usagePools, meta, original.usage?.category);
      const targetTransport = meta.transport ?? 'exec';
      const targetUnsupportedByTransport =
        targetConnector?.unsupportedOptionsFor?.({ transport: targetTransport }) ?? {};
      const targetUnsupported = {
        ...targetConnector?.unsupportedOptions,
        ...targetUnsupportedByTransport,
      };
      if (meta.maxToolCalls !== undefined && targetUnsupported.maxToolCalls?.includes('*'))
        throw new JobError(
          'invalid_arguments',
          `${agent} does not support maxToolCalls${targetUnsupportedByTransport.maxToolCalls?.includes('*') ? ` with transport ${targetTransport}` : ''}`
        );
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
        capabilities: this.callbacks.capabilities(meta),
        ...presetView(meta),
        warning: this.callbacks.launchWarning(meta),
      };
    });
    void this.tick().catch(error => this.logger.warn('Job queue error', error));
    return result;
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
  tick(): Promise<void> {
    if (this.callbacks.isDisposed()) return Promise.resolve();
    this.supervisor.sampleAndApplyControl();
    return (this.pumping ??= this.pruneDue()
      .then(() => this.promote())
      .finally(() => {
        this.pumping = undefined;
      }));
  }

  pruneLocked(): void {
    this.forgetSessions(this.store.prune(Date.now(), this.config.retentionDays));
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
        this.callbacks.connectorFor(job.connector)?.forgetSession?.(job.sessionId);
      } catch (error) {
        this.logger.warn(`Forgetting session ${job.sessionId} failed`, error);
      }
    }
  }

  private async pruneDue(): Promise<void> {
    if (Date.now() - this.lastPrune < PRUNE_INTERVAL_MS) return;
    this.lastPrune = Date.now();
    try {
      await withLock(this.config.home, () => this.pruneLocked());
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

  /** True when a pump pass can change this job now, rather than at the next foreign sweep. */
  private needsQueue(job: JobMeta): boolean {
    if (job.orphanPreserved) return true;
    if (!job.owner) return job.state === 'queued' && job.connector === this.connector.id;
    if (!this.callbacks.owns(job)) return false;
    return terminal(job) ? !!job.reserved : job.state !== 'running';
  }

  private async promote(): Promise<void> {
    if (this.config.connectors[this.connector.id]?.enabled === false) return;
    // Idle servers (the common case in every orchestrator session) only scan metadata: nothing is
    // spawned, detect() is not called and the shared lock is not taken unless a job needs work.
    const peek = this.store.peek();
    if (!peek.some(job => !terminal(job) || job.reserved)) return;
    // detect() can spawn the CLI; ask only when a job is about to start or retry. Quota pauses matter
    // only to this connector's waiting jobs.
    const waiting = peek.some(
      job =>
        job.connector === this.connector.id && (job.state === 'queued' || job.state === 'paused')
    );
    const dueProbes = waiting ? this.duePauseProbes() : [];
    if (dueProbes.length) await this.liftResetPauses(dueProbes);
    const now0 = Date.now();
    const activePauses = (waiting ? this.store.pauses() : []).filter(
      pause => !pause.resetAt || pause.resetAt > now0
    );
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
    // A running job needs nothing from the queue, and other servers' jobs only the sweep. Taking the
    // lock anyway made every manager in every server write lock files twice a second during any job.
    const sweepDue = Date.now() - this.lastForeignSweep >= FOREIGN_SWEEP_MS;
    if (!sweepDue && !peek.some(job => this.needsQueue(job))) return;
    const ready: JobMeta[] = [];
    try {
      await withLock(this.config.home, async () => {
        const jobs = this.store.list();
        const now = Date.now();
        for (const job of jobs) {
          if (
            this.callbacks.owns(job) &&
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
          if (!this.callbacks.owns(job) || !terminal(job) || !job.reserved) continue;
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
            !this.callbacks.owns(job) ||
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
                await this.connector.prepare?.(job, this.callbacks.getSignal());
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
            if (
              !(
                stored &&
                stored.state === 'queued' &&
                stored.reserved &&
                this.callbacks.owns(stored)
              )
            )
              continue;
            // A foreign stop cannot end a reserved job directly; it leaves a request for this server. A
            // shutting-down server hands the job back instead of starting a worker it would stop at once.
            if (this.callbacks.isDisposed()) {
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
    const connector = this.callbacks.connectorFor(job.connector) ?? this.connector;
    return (
      pause.connector === job.connector &&
      (pause.scope !== undefined
        ? pause.scope === connector.quotaPauseScope?.(job.model)
        : !pause.model || (unknownModelMatches && !job.model) || pause.model === job.model)
    );
  }

  activeQuotaPause(
    job: Pick<JobMeta, 'connector' | 'model'>,
    now = Date.now()
  ): QuotaPause | undefined {
    return this.store
      .pauses()
      .find(p => (!p.resetAt || p.resetAt > now) && this.quotaMatches(p, job, true));
  }

  // A usage limit adds or extends its scope's pause (no reset time means until lifted). A
  // job that started after the pause and completed proves the quota is back, which lifts it.
  recordQuota(job: JobMeta, limit?: { resetAt?: number; model?: string }): Promise<void> {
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
}
