import { bridgeSampler, answerBridge } from './bridge.js';
import { answerApproval, hookAcknowledged, sampleApproval } from './approvals.js';
import { HOOK_MARKER } from '../hooks/agy-pretool.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, resolve, win32 } from 'node:path';
import { existsSync } from 'node:fs';
import type {
  Connector,
  JobEvent,
  JobLogger,
  JobMeta,
  JobSpec,
  JobState,
  Owner,
  UsagePoolLookup,
} from './connector.js';
import { stdoutActivity } from './activity.js';
import { readConfig, type JobsConfig } from './config.js';
import { workerEnv } from './worker-env.js';
import { JobError } from './errors.js';
import {
  JobStore,
  atomicWrite,
  pauseNote,
  sameOwner,
  terminal,
  type JobFile,
  type QuotaPause,
} from './store.js';
import { withLock } from './lock.js';
import { mkdirPrivate, PRIVATE_FILE } from './private-fs.js';
import {
  currentOwner,
  JobInputClosedError,
  KILL_TIMEOUT_MS,
  ownerAlive,
  processTreeAlive,
  killTree,
  startProcess,
  type ProcessOutcome,
  type RunningProcess,
  runCommand,
} from './proc.js';
import {
  createWorktree,
  collectWorktree,
  discardWorktree,
  mainCheckoutState,
  diffMainCheckout,
  type MainCheckoutState,
} from './worktree.js';
import {
  filesFromPatch,
  findSection,
  sectionText,
  splitPatch,
  statFromFiles,
} from './patch-view.js';
import { WakeHold } from './wakehold.js';
import { watchJob, type WatchOptions } from './watch.js';
import type { ApprovalDecision, SteerResult } from './stdin.js';
import { advisory, finishUsage, observe, readPools, stampUsage } from './scheduling.js';
import { expiredQuestion } from './question-expiry.js';
import { createPosixShellResolver } from './shell.js';
import { readAnswerFile } from './question-claim.js';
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

/** Above agy's own 10-minute silent-thinking window (agy 1.5.10+), so a long think is not reported or killed as a stall first. */
export const DEFAULT_STALL_TIMEOUT_MIN = 15;
export const LAUNCH_WINDOW_MS = 60 * 60 * 1000;

export { JobError, type JobErrorReason } from './errors.js';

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
let gitBash: Promise<string | undefined> | undefined;
const posixShell = createPosixShellResolver();
/** An agy read job may approve nothing (plan mode, read-only rules), so on-request is meaningless there and treated as never. */
const agyReadOnly = (job: Pick<JobMeta, 'connector' | 'mode'>) =>
  job.connector === 'agy' && job.mode === 'read';
const effectiveApprovals = (
  connector: string,
  mode: string,
  approvals: JobMeta['approvals'] = 'never'
): NonNullable<JobMeta['approvals']> =>
  agyReadOnly({ connector, mode } as JobMeta) ? 'never' : approvals;

/** `verify` runs on the host with no sandbox, so only modes that already run unsandboxed may carry it. */
const VERIFY_MODES: readonly string[] = ['trusted', 'full'];
const VERIFY_MODE_ERROR =
  'verify runs unsandboxed on the host, so it requires mode trusted or full';

async function verifyShell(): Promise<string> {
  if (process.platform !== 'win32') return posixShell();
  const override = process.env.AGENTS_JOBS_BASH || process.env.CLAUDE_CODE_GIT_BASH_PATH;
  if (override) {
    if (!win32.isAbsolute(override)) throw new Error('Git Bash override must be an absolute path');
    if (/(?:^|[\\/])system32[\\/]bash(?:\.exe)?$/i.test(override))
      throw new Error('System32 bash is not supported');
    return override;
  }
  gitBash ??= runCommand('git', ['--exec-path'], undefined, 10000)
    .then(path => {
      const candidate = join(dirname(dirname(dirname(path.trim()))), 'bin', 'bash.exe');
      return existsSync(candidate) ? candidate : undefined;
    })
    .catch(() => undefined);
  const found = await gitBash;
  if (found) return found;
  const fallback = join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe');
  if (existsSync(fallback)) return fallback;
  throw new Error('Git Bash not found; set AGENTS_JOBS_BASH');
}
const quiet: JobLogger = { warn() {} };
const DETECT_TTL_MS = 60_000;
/** Tries for the final mailbox sample at worker exit; a transient file lock usually clears at once. */
const FINAL_SAMPLE_TRIES = 3;
/** A quota pause is checked against fresh usage at most this often per pause scope. */
const PAUSE_PROBE_MS = 5 * 60_000;
const PRUNE_INTERVAL_MS = 60 * 60_000;
/** After a tool step starts, how long the approval hook's marker may take to appear (checked again after). */
// Backstop for a step that never finishes; a finished step is checked at once.
const HOOK_GRACE_MS = 30_000;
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
type ActiveJob = {
  job: JobMeta;
  process: RunningProcess;
  finished: Promise<void>;
  sample?: () => void;
  cancelled: boolean;
};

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

type ControlBody =
  | { kind: 'stop' }
  | { kind: 'approval'; approvalId: string | number; decision: ApprovalDecision }
  | { kind: 'steer'; message: string };
/**
 * A request to the server that owns a running job: `control/<id>.json` in the job folder, answered by
 * `control/<id>.ack.json`. Only the owner named in `targetOwner` acts on it, and only before `expiresAt`.
 */
type ControlRequest = {
  id: string;
  targetOwner: { owner: Owner; managerId?: string };
  requestedAt: number;
  expiresAt: number;
} & ControlBody;
/**
 * `closed`: the owner did not deliver a steer because the job's input closed. `delivered` and `note`
 * carry an applied steer's result.
 */
type ControlAck = {
  id: string;
  status: 'applied' | 'expired' | 'mismatch' | 'closed' | 'error';
  error?: string;
  delivered?: SteerResult['delivered'] | 'answer';
  note?: string;
  ackedAt: number;
  expiresAt?: number;
};
type ControlOutcome = Pick<ControlAck, 'status' | 'error' | 'delivered' | 'note'>;
/** A request older than its caller's wait is void: the caller has already reported failure. */
const CONTROL_STOP_WAIT_MS = KILL_TIMEOUT_MS + 5000;
/** An ack outlives the request deadline so a caller reading just before its deadline still finds it. */
const ACK_GRACE_MS = 60_000;
const CONTROL_APPROVAL_WAIT_MS = 15000;
const CONTROL_STEER_WAIT_MS = 15000;
const STEER_CHECK =
  'check agent_status (verbose: true, for the steer count), agent_read or the job folder steer.log before resending';
/** A foreign answer returns once the owner's sampler (500 ms) cleared the input, so a follow cannot re-deliver it. */
const FOREIGN_ANSWER_CLEAR_WAIT_MS = 2000;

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
  private active = new Map<string, ActiveJob>();
  private hold: WakeHold;
  private disposed = false;
  private readonly kill: typeof killTree;
  private readonly treeAlive: typeof processTreeAlive;
  private readonly resolveVerifyShell: typeof verifyShell;
  readonly connectorFor: (id: string) => Connector | undefined;
  private readonly usagePools: UsagePoolLookup;
  private cleanupTried = new Map<string, number>();
  private readonly watchShutdown = new AbortController();
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    readonly connector: Connector,
    config = readConfig(),
    private logger = quiet,
    deps: {
      killTree?: typeof killTree;
      verifyShell?: typeof verifyShell;
      processTreeAlive?: typeof processTreeAlive;
      connectorFor?: (id: string) => Connector | undefined;
      usagePools?: UsagePoolLookup;
      sleep?: (ms: number) => Promise<void>;
    } = {}
  ) {
    this.sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.kill = deps.killTree ?? killTree;
    this.treeAlive = deps.processTreeAlive ?? processTreeAlive;
    this.resolveVerifyShell = deps.verifyShell ?? verifyShell;
    this.connectorFor = id => (id === this.connector.id ? this.connector : deps.connectorFor?.(id));
    this.usagePools = deps.usagePools ?? new Map();
    this.config = config;
    this.store = new JobStore(config.home);
    this.hold = new WakeHold(config.home, logger);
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
            await this.recoverOrphan(job, Date.now());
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

  // Must run under the shared lock. The slot and the identities needed to retry the cleanup are
  // only dropped once the tree is confirmed dead; a later recovery pass retries the same record.
  private async recoverOrphan(job: JobMeta, now: number): Promise<void> {
    let recoveredFinal = false;
    if (job.state === 'running') {
      const sampled = { ...job };
      bridgeSampler(this.store, sampled, true)();
      if (sampled.reason === 'question_expired') {
        job.reason = sampled.reason;
        job.awaitingInput = sampled.awaitingInput;
        job.resetAt = undefined;
      }
    }
    const questionExpired = job.reason === 'question_expired';
    // A worker that was waiting on a file-based question survives its server and can still be
    // answered by a replacement. It is preserved (and flagged, so an answer does not end the
    // preservation) until its process exits or its wall-clock timeout passes.
    if (!questionExpired && job.state === 'running' && (job.orphanPreserved || job.awaitingInput)) {
      const dir = this.store.dir(job.id);
      let preserve = !!job.orphanPreserved;
      if (!preserve && job.awaitingInput) {
        const { qid, askedAt } = job.awaitingInput;
        const answerFile = join(dir, `answer-${qid}.json`);
        if (readAnswerFile(answerFile) !== undefined) {
          preserve = true;
        } else {
          try {
            const question = JSON.parse(readFileSync(join(dir, 'question.json'), 'utf8'));
            let deadline = askedAt + 1800000;
            try {
              const claim = JSON.parse(readFileSync(join(dir, 'question.lock'), 'utf8'));
              if (claim.id === qid && Number.isFinite(claim.ts) && Number.isFinite(claim.timeoutMs))
                deadline = claim.ts + claim.timeoutMs;
            } catch {
              /* Old mailbox without a claim uses the default timeout. */
            }
            preserve = question.id === qid && now < deadline;
          } catch {
            /* Missing or malformed mailbox permits normal orphan cleanup. */
          }
        }
      }
      const timedOut = now > (job.startedAt ?? job.createdAt) + job.timeoutMin * 60000;
      const workerAlive = !job.process || (await ownerAlive(job.process));
      if (preserve && !timedOut && workerAlive) {
        let changed = !job.orphanPreserved;
        job.orphanPreserved = true;
        if (
          job.awaitingInput &&
          readAnswerFile(join(dir, `answer-${job.awaitingInput.qid}.json`)) !== undefined
        ) {
          job.awaitingInput = undefined; // answered: nobody else is left to clear it
          changed = true;
        }
        try {
          changed = bridgeSampler(this.store, job)() || changed;
        } catch (error) {
          this.logger.warn(`Job ${job.id} bridge sample failed`, error);
        }
        if (changed) this.store.write(job);
        return;
      }
      // A preserved worker can finish after being answered without a server to settle its record.
      // Its exit code is unavailable after reconnect; a published final answer is the completion evidence.
      if (preserve && !timedOut && !workerAlive)
        recoveredFinal = !!readFileSync(job.finalPath, 'utf8').trim();
    }
    if (job.state === 'lost' && now - (this.cleanupTried.get(job.id) ?? 0) < 2000) return;
    this.cleanupTried.set(job.id, now);
    let confirmed = true;
    await this.kill(job.process, job.descendants).catch(error => {
      confirmed = false;
      this.logger.warn(`Lost job ${job.id} cleanup failed; keeping its slot`, error);
    });
    // The sentinel is written after every output and before the record: the job did settle, only
    // the record update was lost with its server.
    const sentinel = this.store.readExit(job.id);
    if (sentinel) {
      this.store.write({
        ...job,
        ...(job.connector === this.connector.id ? { owner: this.owner, managerId: this.id } : {}),
        state: sentinel.state,
        reserved: !confirmed,
        reason: sentinel.reason,
        exitCode: sentinel.code,
        finishedAt: sentinel.finishedAt,
        verify: sentinel.verify ?? job.verify,
        error: sentinel.error ?? job.error,
        worktreeEscape: sentinel.worktreeEscape ?? job.worktreeEscape,
        awaitingInput: undefined,
        pendingApproval: undefined,
        orphanPreserved: undefined,
      });
      if (confirmed) this.cleanupTried.delete(job.id);
      return;
    }
    this.store.write({
      ...job,
      ...(job.connector === this.connector.id ? { owner: this.owner, managerId: this.id } : {}),
      state:
        questionExpired && confirmed
          ? 'paused'
          : recoveredFinal && confirmed
            ? 'completed'
            : 'lost',
      reserved: !confirmed,
      reason: questionExpired
        ? 'question_expired'
        : recoveredFinal && confirmed
          ? undefined
          : 'owner_gone',
      ...(questionExpired ? { resetAt: undefined, orphanPreserved: undefined } : {}),
      ...(recoveredFinal && confirmed
        ? { awaitingInput: undefined, orphanPreserved: undefined }
        : {}),
      finishedAt: job.finishedAt ?? now,
    });
    if (confirmed) this.cleanupTried.delete(job.id);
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
        ? await createWorktree(options.cwd, options.label, id, this.connector.id, this.config.home)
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
          if (reusable) this.assertWorktreeFree(reusable.path, original);
          // A resume that paused on a quota pause before starting is still pending: the new message joins its
          // prompt and replaces it, whether sent to the pending follow-up or to the job it continues.
          if (internal.mergePending) {
            const pending =
              this.quotaPaused(original) && !original.sessionId
                ? original
                : this.pendingSibling(original);
            if (pending)
              prompt = `${this.withSteers(pending.id, this.store.read(pending.id, 'prompt')).trimEnd()}\n\n${prompt}`;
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
        // The re-checks inside create() run after createWorktree: never leave that worktree behind.
        if (worktree) await discardWorktree(worktree, this.config.home).catch(() => undefined);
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

  /** Must run under the shared lock. Two continuations must never edit one worktree at once. */
  private assertWorktreeFree(path: string, original: JobMeta): void {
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

  /** Must run under the shared lock after assertWorktreeFree: retire the quota-paused continuations the new job replaces. */
  private supersedeQuotaPaused(original: JobMeta, replacementId: string): void {
    for (const other of this.store.list())
      if (other.id !== original.id && this.replaceable(other, original))
        this.supersede(other, replacementId);
  }

  /** Marker that reserves a worktree while agent_collect runs its git calls outside the shared lock. */
  private collectMark(worktreePath: string) {
    return join(
      this.config.home,
      'collecting',
      `${createHash('sha256').update(worktreePath).digest('hex').slice(0, 16)}.json`
    );
  }

  /** Worktree paths reserved by live collects. Drops markers of servers that exited mid-collect. */
  private async liveCollects(reap: boolean): Promise<Set<string>> {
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
        const mine = sameOwner(mark.owner, this.owner);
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
      const active = this.active.get(jobId);
      if (active) {
        active.sample?.();
        await active.finished;
      } else if (this.store.get(jobId).state === 'running')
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
        const active = this.active.get(jobId);
        if (active) await active.finished;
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

  /** `fromForeign`: a steer another server sent; it never answers a question that caller did not see. */
  async steer(jobId: string, message: string, fromForeign = false) {
    await this.initialize();
    const job = this.store.get(jobId);
    if (!message.trim()) throw new Error('Steer message must not be blank');
    if (job.state !== 'running') throw new JobInputClosedError('Only a running job can be steered');
    // A non-owner routes to the owner before anything else: it never answers a question it did not check.
    if (!this.owns(job)) return this.steerForeign(jobId, message);
    if (fromForeign && (job.awaitingInput || job.pendingApproval))
      throw new Error(
        `Job needs input; the message was not delivered; use agent_answer (qid ${job.awaitingInput?.qid ?? job.pendingApproval!.id})`
      );
    if (job.awaitingInput) {
      if (!(await this.respond(jobId, { answer: message })).responded)
        throw new Error('The question expired before the message answered it; check agent_status');
      return { delivered: 'answer' as const };
    }
    const active = this.active.get(jobId);
    const capabilities = this.capabilities(job);
    if (!capabilities)
      throw new JobError(
        'unknown_connector',
        `Unknown connector ${job.connector} for job ${jobId}`
      );
    if (capabilities.steering === 'none')
      throw new Error(
        `this job can't take mid-turn messages; use agent_message after it stops, or start it with transport: app-server`
      );
    if (!active)
      throw new JobInputClosedError('Job input has closed; use agent_message after it stops');
    if (!active.process.steer)
      throw new Error(
        `this job can't take mid-turn messages; use agent_message after it stops, or start it with transport: app-server`
      );
    if (active.cancelled) throw new Error('Job is stopping');
    const { delivered } = await active.process.steer(message);
    // Delivered: a failure to record it must not report the message as undelivered.
    try {
      appendFileSync(
        join(this.store.dir(jobId), 'steer.log'),
        JSON.stringify({ timestamp: new Date().toISOString(), message }) + '\n',
        { mode: PRIVATE_FILE }
      );
      active.job.steers = (active.job.steers ?? 0) + 1;
      this.store.save(active.job, this.owner);
    } catch (error) {
      this.logger.warn(`Job ${jobId} steer was delivered but not recorded`, error);
    }
    return {
      delivered,
      ...(capabilities.steering === 'next-turn'
        ? { message: 'Message queued for the next turn.' }
        : {}),
    };
  }

  /**
   * Steers a job another live server owns through its control folder; the owner claims the request and
   * delivers it with its own `steer()` once. `closed` means the owner did not deliver it, so `message()`
   * resumes after the stop. A claimed request whose ack never comes (timeout, dead owner) leaves delivery
   * unknown and throws without resending.
   */
  private async steerForeign(jobId: string, message: string) {
    const ack = await this.requestControl(
      jobId,
      { kind: 'steer', message },
      CONTROL_STEER_WAIT_MS,
      `Delivery unknown: the owning server took the message but did not confirm it in time, and it may still arrive; ${STEER_CHECK}`
    );
    if (ack.status === 'closed')
      throw new JobInputClosedError('Job input has closed; use agent_message after it stops');
    if (ack.status !== 'applied' || !ack.delivered)
      throw new Error('The owning server did not deliver the message; check agent_status');
    return { delivered: ack.delivered, ...(ack.note ? { message: ack.note } : {}) };
  }

  async respond(
    jobId: string,
    decision: ApprovalDecision | { answer: string; qid?: string },
    approvalId?: string | number,
    qid?: string
  ): Promise<{ responded: boolean; qid?: string; expired?: boolean; resumedJobId?: string }> {
    await this.initialize();
    // The sampler runs every 500 ms; a request written since then must not read as expired.
    try {
      this.active.get(jobId)?.sample?.();
    } catch (error) {
      this.logger.warn(`Job ${jobId} sample before answer failed`, error);
    }
    let job = this.store.get(jobId);
    const expiredInput = expiredQuestion(this.store.dir(jobId));
    if (typeof decision === 'object' && (job.reason === 'question_expired' || expiredInput)) {
      // An answer can race the interrupt. Wait for cleanup before starting a continuation.
      const active = this.active.get(jobId);
      if (active) await active.finished;
      else if (job.state === 'running') {
        await this.watch(jobId, 0, {
          unlimited: true,
          observeOnly: true,
          untilNextEvent: { qid: expiredInput?.qid ?? job.awaitingInput?.qid },
        });
      }
      job = this.store.get(jobId);
      if (job.reason === 'question_expired' && job.state === 'paused' && job.awaitingInput) {
        const { qid } = job.awaitingInput;
        if (decision.qid !== undefined && decision.qid !== qid)
          throw new Error('inputResponses key does not match the pending question');
        const resumed = await this.send(jobId, decision.answer, {}, { bypassLaunchCap: true });
        return { responded: true, qid, resumedJobId: resumed.jobId };
      }
      return { responded: false, expired: true };
    }
    // Expired questions pause the worker; an answer resumes its native session as a new job.
    const expired = { responded: false, expired: true };
    if (typeof decision === 'object') {
      const active = this.active.get(jobId);
      if (active?.cancelled) throw new Error('No pending question for this running job');
      // A pending question is answerable on its own; a bare approval still needs a decision.
      if (job.pendingApproval && !job.awaitingInput)
        throw new Error('This job is waiting for an approval; answer it with decision');
      if (job.state === 'queued') throw new Error('No pending question for this running job');
      if (!job.awaitingInput) return expired;
      const qid = job.awaitingInput?.qid;
      let recovered = false;
      try {
        answerBridge(this.store, job, decision.answer, decision.qid);
      } catch (error) {
        // An answer racing expiry must follow the resumed session after cleanup.
        if (String((error as Error)?.message) === 'Question expired; no answer delivered') {
          if (expiredQuestion(this.store.dir(jobId))) {
            recovered = true;
            return await this.respond(jobId, decision);
          }
          return expired;
        }
        throw error;
      } finally {
        // Only the owning server writes job metadata. A foreign responder publishes just the answer
        // file; the owner's sampler clears awaitingInput when it sees the answer (or expiry).
        // Skip if expiry recovery ran or the job is no longer running, so stale metadata cannot
        // overwrite a paused/superseded record.
        if (!recovered && qid && !job.awaitingInput && active && active.job.state === 'running') {
          active.job.awaitingInput = undefined;
          active.job.stalled = false;
          active.job.stalledSince = undefined;
          this.store.save(active.job, this.owner);
        }
      }
      if (!recovered && qid && !this.owns(job)) {
        await this.awaitForeign(
          jobId,
          current => current.awaitingInput?.qid !== qid || current.state !== 'running',
          FOREIGN_ANSWER_CLEAR_WAIT_MS
        );
      }
      return { responded: true, qid };
    }
    const foreign = !this.owns(job);
    if (foreign && !(job.owner && (await ownerAlive(job.owner))))
      throw new Error('The server that ran this job has stopped; it is recovered as lost shortly');
    if (!job.pendingApproval && !job.awaitingInput) return expired;
    if (!['accept', 'acceptForSession', 'decline', 'cancel'].includes(decision))
      throw new Error('Invalid approval decision');
    const active = this.active.get(jobId);
    // A decision names the approval it answers, so a late reply for an expired one cannot approve the next.
    if (job.pendingApproval) {
      const current = job.pendingApproval.id;
      if (approvalId === undefined)
        throw new JobError(
          'invalid_arguments',
          `approvalId is required to answer an approval; the pending approval is ${current}`
        );
      if (approvalId !== current)
        throw new JobError(
          'invalid_arguments',
          `approvalId ${approvalId} does not match the pending approval ${current}; no decision delivered`
        );
    }
    // A decision naming an approval that is no longer pending must not answer whatever question replaced it.
    if (approvalId !== undefined && !job.pendingApproval) return expired;
    // A pending Codex elicitation is a question, not an approval; decline and cancel answer it.
    if (
      (decision === 'decline' || decision === 'cancel') &&
      !job.pendingApproval &&
      job.awaitingInput &&
      job.state === 'running' &&
      !active?.cancelled
    )
      return this.respond(jobId, { answer: decision, qid });
    if (this.mailbox(job)) {
      // The worker reads the committed decision itself, so any server may deliver it.
      if (
        job.state !== 'running' ||
        !job.pendingApproval ||
        (!foreign && (!active || active.cancelled))
      )
        throw new Error('No pending approval for this running job');
      try {
        answerApproval(this.store.dir(jobId), approvalId!, decision);
      } catch (error) {
        if (String((error as Error)?.message) === 'Approval expired; no decision delivered') {
          try {
            active?.sample?.();
          } catch {
            /* the sampler retries */
          }
          return expired;
        }
        throw error;
      }
      active?.sample?.();
      if (foreign) {
        const approvalId = job.pendingApproval.id;
        await this.awaitForeign(
          jobId,
          current => current.pendingApproval?.id !== approvalId || current.state !== 'running',
          FOREIGN_ANSWER_CLEAR_WAIT_MS
        );
      }
      return { responded: true };
    }
    if (foreign) {
      // A native approval needs the worker's process: the owning server applies it.
      if (job.state !== 'running' || !job.pendingApproval)
        throw new Error('No pending approval for this running job');
      const ack = await this.requestControl(
        jobId,
        { kind: 'approval', approvalId: job.pendingApproval.id, decision },
        CONTROL_APPROVAL_WAIT_MS,
        'The owning server did not apply the decision in time; check agent_status'
      );
      return ack.status === 'applied' ? { responded: true } : expired;
    }
    if (
      job.state !== 'running' ||
      !job.pendingApproval ||
      !active?.process.respond ||
      active.cancelled
    )
      throw new Error('No pending approval for this running job');
    active.process.respond(decision, approvalId);
    return { responded: true };
  }

  // Must run under the shared lock after the replacement exists. Quota pauses are independent.
  private controlDir(jobId: string): string {
    return join(this.store.dir(jobId), 'control');
  }
  /** Request ids this manager took, per job; a later tick must not apply one twice even if its file lingers. */
  private readonly handledControl = new Map<string, Set<string>>();
  private handled(jobId: string): Set<string> {
    let ids = this.handledControl.get(jobId);
    if (!ids) this.handledControl.set(jobId, (ids = new Set()));
    return ids;
  }

  private addressedHere(request: ControlRequest): boolean {
    return (
      !!request.targetOwner &&
      sameOwner(request.targetOwner.owner, this.owner) &&
      request.targetOwner.managerId === this.id
    );
  }

  /** Writes the owner's answer to a control request; it stays until the caller's deadline plus a grace. */
  private writeAck(jobId: string, id: string, request: ControlRequest, outcome: ControlOutcome) {
    try {
      atomicWrite(
        join(this.controlDir(jobId), `${id}.ack.json`),
        JSON.stringify({
          id,
          ...outcome,
          ackedAt: Date.now(),
          expiresAt: request.expiresAt + ACK_GRACE_MS,
        } satisfies ControlAck)
      );
    } catch (error) {
      this.logger.warn(`Job ${jobId} control ack failed`, error);
    }
  }

  /** The id of an unexpired stop request addressed to this manager, if any. */
  private pendingStop(jobId: string): string | undefined {
    const dir = this.controlDir(jobId);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return undefined;
    }
    for (const name of names) {
      if (!name.endsWith('.json') || name.endsWith('.ack.json')) continue;
      try {
        const request = JSON.parse(readFileSync(join(dir, name), 'utf8')) as ControlRequest;
        if (
          request.kind === 'stop' &&
          Date.now() < request.expiresAt &&
          this.addressedHere(request)
        )
          return request.id;
      } catch {
        /* Half-written or gone. */
      }
    }
    return undefined;
  }

  /**
   * Caller side of cross-server control: write one uniquely named request addressed to the job's owner and
   * poll for the ack of that request until it expires. Resolves with an `applied`, `expired` or `closed`
   * ack; a mismatch or error ack, a job that ended (a stop counts as done), a dead owner and a timeout
   * reject. The owner claims a request by renaming it to `<id>.taken` before applying it, so a caller that
   * still unlinks its own `<id>.json` knows the request was never applied. A steer whose job ended waits
   * for the ack of a claimed request, and closes an unclaimed one.
   */
  private async requestControl(
    jobId: string,
    body: ControlBody,
    ms: number,
    timeoutMessage: string
  ): Promise<ControlAck> {
    const target = this.store.get(jobId);
    if (!target.owner) throw new Error('This job has no owning server');
    const id = randomUUID(),
      dir = this.controlDir(jobId);
    const file = join(dir, `${id}.json`),
      ackFile = join(dir, `${id}.ack.json`);
    const requestedAt = Date.now();
    mkdirPrivate(dir);
    atomicWrite(
      file,
      JSON.stringify({
        ...body,
        id,
        targetOwner: { owner: target.owner, managerId: target.managerId },
        requestedAt,
        expiresAt: requestedAt + ms,
      } satisfies ControlRequest)
    );
    const acked = (): ControlAck | undefined => {
      try {
        return JSON.parse(readFileSync(ackFile, 'utf8')) as ControlAck;
      } catch {
        return undefined;
      }
    };
    const answer = (ack: ControlAck): ControlAck => {
      try {
        unlinkSync(ackFile);
      } catch {
        /* Swept already. */
      }
      if (ack.status === 'mismatch')
        throw new Error(
          body.kind === 'steer'
            ? 'The owning server runs an older version that cannot take steers from another server; restart the servers together'
            : 'No pending approval for this running job'
        );
      if (ack.status === 'error')
        throw new Error(`The owning server could not apply the request: ${ack.error ?? 'failed'}`);
      return ack;
    };
    /** True when the request was still unclaimed: the owner never applied it and now never will. */
    const withdraw = () => {
      try {
        unlinkSync(file);
        return true;
      } catch {
        return false; // The owner claimed it, or settlement answered it.
      }
    };
    const dropAck = () => {
      try {
        unlinkSync(ackFile);
      } catch {
        /* No ack was written. */
      }
    };
    // A paused job has no process and its owner stopped polling, so it counts as ended: a stop cancels it
    // under the lock, as for a queued or paused job anywhere else, and an approval can no longer apply.
    const ended = async (current: JobMeta): Promise<ControlAck | undefined> => {
      if (current.state === 'paused' && body.kind === 'stop') {
        const cancelled = await withLock(this.config.home, () => {
          const job = this.store.get(jobId);
          if (job.state !== 'paused') return terminal(job);
          this.store.write({
            ...job,
            state: 'killed',
            reserved: false,
            reason: 'cancelled',
            awaitingInput: undefined,
            resetAt: undefined,
            pauseModel: undefined,
            finishedAt: Date.now(),
          });
          return true;
        });
        if (!cancelled) return undefined;
      } else if (!terminal(current) && current.state !== 'paused') return undefined;
      // A claimed steer gets an ack even when the job ends meanwhile, so it waits: a delivery the owner
      // finished as the job ended is never resent. An unclaimed one was never delivered.
      if (body.kind === 'steer') {
        if (!withdraw()) return undefined;
        dropAck();
        throw new JobInputClosedError('Job input has closed; use agent_message after it stops');
      }
      if (body.kind !== 'stop') {
        const ack = acked();
        if (ack) {
          withdraw();
          return answer(ack);
        }
      }
      withdraw();
      dropAck();
      if (body.kind === 'stop') return { id, status: 'applied', ackedAt: Date.now() };
      throw new Error('The job ended before the decision was applied');
    };
    const deadline = requestedAt + ms;
    for (let tick = 0; Date.now() < deadline; tick++) {
      const ack = acked();
      if (ack) return answer(ack);
      const current = this.store.get(jobId);
      const done = await ended(current);
      if (done) return done;
      // The addressed owner, not the current one: a server that recovers the job takes it over.
      if (tick % 8 === 7 && !(await ownerAlive(target.owner))) {
        const lateAck = acked();
        if (lateAck) {
          withdraw();
          return answer(lateAck);
        }
        throw new Error(
          withdraw() || body.kind !== 'steer'
            ? 'The owning server stopped before applying the request; check agent_status'
            : `Delivery unknown: the owning server stopped after taking the message; ${STEER_CHECK}`
        );
      }
      await this.sleep(250);
    }
    const unclaimed = withdraw();
    const late = acked();
    if (late) return answer(late);
    if (unclaimed && body.kind === 'steer')
      throw new Error(
        'The owning server did not take the message in time; it was not delivered and can be sent again'
      );
    const done = await ended(this.store.get(jobId));
    if (done) return done;
    throw new Error(timeoutMessage);
  }

  /**
   * Owner side of cross-server control: applies each request addressed to this manager once and answers
   * it with `control/<id>.ack.json`. Requests for another owner are left alone. A request that expired
   * by the moment of applying is acked `expired` and not applied.
   */
  private applyControl(jobId: string): void {
    const dir = this.controlDir(jobId);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json') || name.endsWith('.ack.json')) continue;
      const id = name.slice(0, -'.json'.length),
        file = join(dir, name),
        ackFile = join(dir, `${id}.ack.json`);
      if (this.handled(jobId).has(id)) continue;
      if (existsSync(ackFile)) {
        try {
          unlinkSync(file);
        } catch {
          /* Gone already. */
        }
        continue;
      }
      let request: ControlRequest;
      try {
        request = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        continue;
      } // Half-written: the next tick reads it again.
      if (!this.addressedHere(request)) continue;
      const taken = join(dir, `${id}.taken`);
      try {
        renameSync(file, taken); // The claim: a caller that withdraws from now on finds it gone.
      } catch {
        continue; // Withdrawn by its caller.
      }
      this.handled(jobId).add(id);
      const applied = (async (): Promise<ControlOutcome> => {
        if (!(Date.now() < request.expiresAt)) return { status: 'expired' };
        if (request.kind === 'stop') {
          await this.cancel(jobId);
          return { status: 'applied' };
        }
        if (request.kind === 'steer') {
          const steered = await this.steer(jobId, request.message, true);
          return {
            status: 'applied',
            delivered: steered.delivered,
            ...('message' in steered && steered.message ? { note: steered.message } : {}),
          };
        }
        if (request.kind !== 'approval') return { status: 'mismatch' };
        const pending = this.store.get(jobId).pendingApproval;
        if (!pending) return { status: 'expired' }; // Expired or answered meanwhile, as a local respond reports it.
        if (pending.id !== request.approvalId) return { status: 'mismatch' };
        return {
          status: (await this.respond(jobId, request.decision, request.approvalId)).responded
            ? 'applied'
            : 'expired',
        };
      })();
      void applied
        .catch((error): ControlOutcome => {
          if (request.kind === 'steer' && error instanceof JobInputClosedError)
            return { status: 'closed' };
          this.logger.warn(`Job ${jobId} control request failed`, error);
          return { status: 'error', error: String((error as Error)?.message ?? error) };
        })
        .then(result => {
          // A stop that ended the job needs no ack: its caller sees the job ended, and nobody would collect it.
          let settled = false;
          try {
            settled =
              request.kind === 'stop' &&
              result.status === 'applied' &&
              terminal(this.store.get(jobId));
          } catch {
            /* Pruned. */
          }
          if (!settled) this.writeAck(jobId, id, request, result);
          try {
            unlinkSync(taken);
          } catch {
            /* Gone already. */
          }
        });
    }
  }

  /**
   * Drops control files a caller never collected (it gave up or died): expired files when a job
   * launches or settles, plus uncollected requests at settlement; fresh acks stay until their own expiry; after settlement the job's pruning removes any that remain.
   */
  private sweepControl(jobId: string, all = false): void {
    const dir = this.controlDir(jobId);
    const now = Date.now();
    try {
      for (const name of readdirSync(dir)) {
        const file = join(dir, name);
        try {
          if (name.endsWith('.ack.json')) {
            let expired: boolean | undefined;
            try {
              const ack = JSON.parse(readFileSync(file, 'utf8')) as Partial<ControlAck>;
              if (Number.isFinite(ack.expiresAt)) expired = now >= ack.expiresAt!;
            } catch {
              /* Fall back to mtime age when unreadable or unparseable. */
            }
            if (expired ?? now - statSync(file).mtimeMs > CONTROL_STOP_WAIT_MS + 60_000)
              unlinkSync(file);
          } else if (all && name.endsWith('.json')) {
            this.closeUntakenSteer(jobId, name);
            unlinkSync(file);
          } else if (now - statSync(file).mtimeMs > CONTROL_STOP_WAIT_MS + 60_000) {
            unlinkSync(file);
          }
        } catch {
          /* Gone already. */
        }
      }
    } catch {
      /* No control folder. */
    }
    if (all) this.handledControl.delete(jobId);
  }

  /**
   * At settlement, answers a steer addressed to this manager that it never took with `closed`, so its
   * caller resumes the session instead of waiting out its deadline. A taken steer gets its ack from
   * `applyControl`.
   */
  private closeUntakenSteer(jobId: string, name: string): void {
    const id = name.slice(0, -'.json'.length);
    if (this.handled(jobId).has(id) || existsSync(join(this.controlDir(jobId), `${id}.ack.json`)))
      return;
    let request: ControlRequest;
    try {
      request = JSON.parse(readFileSync(join(this.controlDir(jobId), name), 'utf8'));
    } catch {
      return;
    }
    if (request.kind === 'steer' && this.addressedHere(request))
      this.writeAck(jobId, id, request, { status: 'closed' });
  }

  /** Waits (bounded) for a condition another server's action should bring about. */
  private async awaitForeign(
    jobId: string,
    done: (job: JobMeta) => boolean,
    ms: number
  ): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (done(this.store.get(jobId))) return true;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return done(this.store.get(jobId));
  }

  /** The job's approvals go through the approval mailbox rather than its process. */
  private mailbox(job: Pick<JobMeta, 'connector' | 'mode' | 'approvals'>): boolean {
    return (
      job.approvals === 'on-request' &&
      !agyReadOnly(job as JobMeta) &&
      !!this.connectorFor(job.connector)?.approvalMailbox
    );
  }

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
    // These run synchronously before the promise below exists, so a transient file error here would
    // escape the interval's catch and crash the server. Isolate each job.
    for (const active of [...this.active.values()]) {
      try {
        active.sample?.();
        this.applyControl(active.job.id);
      } catch (error) {
        this.logger.warn(`Job ${active.job.id} sampling failed`, error);
      }
    }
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
            !this.active.has(job.id)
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
          if (job.state === 'lost') {
            await this.recoverOrphan(job, now);
            continue;
          }
          if (!(await this.treeAlive(job.process, job.descendants))) {
            job.reserved = false;
            this.store.save(job, this.owner);
            this.active.delete(job.id);
            if (!this.active.size) this.hold.stop();
          }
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
            await this.recoverOrphan(job, now);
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
        for (const path of await this.liveCollects(sweepForeign)) busyWorktrees.add(path);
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
          if (!this.owns(job) || job.state === 'running' || job.reserved || this.active.has(job.id))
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
            this.recordBaseline(job),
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
        // job that is still queued, reserved and ours; launch() registers it before the lock is released.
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
            if (this.pendingStop(job.id)) {
              this.store.save(
                {
                  ...stored,
                  state: 'killed',
                  reserved: false,
                  reason: 'cancelled',
                  finishedAt: Date.now(),
                },
                this.owner
              );
              this.sweepControl(job.id, true);
              continue;
            }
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
            this.launch(job);
          }
        });
      }
    }
  }

  private launch(job: JobMeta): void {
    let event: JobEvent = {};
    let timer: NodeJS.Timeout | undefined;
    let killFailed = false;
    let stalledKill = false;
    let workerDone = false;
    let questionStopping = false;
    let sizes = [0, 0];
    let lastGrowth = Date.now();
    // On-request agy write and trusted jobs hold broad session permissions and rely on the PreToolUse hook as the gate.
    // The hook leaves a marker in the job folder; a tool step without one means the hook is not running.
    const hookMarker = join(this.store.dir(job.id), HOOK_MARKER);
    let hookInactive = false;
    // Each tool step must be acknowledged by its own `<conversationId>:<stepIdx>` line in hook-seen.
    const pendingSteps = new Map<string, NodeJS.Timeout>();
    const acknowledged = (key: string) => hookAcknowledged(hookMarker, key);
    const forgetStep = (key: string) => {
      clearTimeout(pendingSteps.get(key));
      pendingSteps.delete(key);
    };
    const watchHook = (key: string, state?: string) => {
      if (hookInactive) return;
      const seen = acknowledged(key);
      if (seen || (state && /CANCEL|ABORT/i.test(state))) {
        forgetStep(key);
        return;
      }
      // The hook runs before its tool, so a finished step that hook-seen proves unacknowledged is proof,
      // not timing. An unreadable hook-seen proves nothing; the backstop below looks again.
      if (state === 'DONE' && seen === false) {
        forgetStep(key);
        hookInactive = true;
        void workerProcess?.stop();
        return;
      }
      if (pendingSteps.has(key)) return;
      pendingSteps.set(
        key,
        setTimeout(() => {
          if (workerDone || hookInactive) return;
          if (acknowledged(key) !== false) {
            pendingSteps.delete(key);
            return;
          }
          hookInactive = true;
          void workerProcess?.stop();
        }, HOOK_GRACE_MS)
      );
    };
    let workerProcess: RunningProcess | undefined;
    let sampleFailed = false;
    let entry: ActiveJob | undefined;
    try {
      this.sweepControl(job.id);
      const prompt = this.withSteers(job.id, this.store.read(job.id, 'prompt'), true);
      try {
        unlinkSync(join(this.store.dir(job.id), 'question.json'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      try {
        unlinkSync(join(this.store.dir(job.id), 'approval.json'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      try {
        unlinkSync(hookMarker);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      atomicWrite(job.finalPath, '');
      job.finishedAt = undefined;
      job.error = undefined;
      job.pendingApproval = undefined;
      job.awaitingInput = undefined;
      job.progressNote = undefined;
      job.approvalReason = undefined;
      job.exitCode = undefined;
      job.worktreeEscape = undefined;
      const command = this.connector.build({
        ...job,
        prompt:
          job.worktree && !job.commits
            ? `${prompt}\n\nDo not commit changes; the orchestrator will collect the patch.`
            : prompt,
      });
      const sampleBridge = bridgeSampler(this.store, job);
      const receive = (parsed: JobEvent | null) => {
        if (!parsed) return;
        if (parsed.toolStep) {
          if (job.connector === 'agy' && job.approvals === 'on-request' && !agyReadOnly(job))
            watchHook(
              `${parsed.toolStep.conversationId}:${parsed.toolStep.stepIdx}`,
              parsed.toolStep.state
            );
          return;
        }
        if (parsed.reasoning) {
          const path = this.store.path(job.id, 'reasoning');
          const previous = readFileSync(path);
          const combined = Buffer.concat([previous, Buffer.from(parsed.reasoning + '\n')]);
          let tail = combined.subarray(Math.max(0, combined.length - 256 * 1024));
          while (tail.length && (tail[0] & 0xc0) === 0x80) tail = tail.subarray(1);
          atomicWrite(path, tail);
        }
        event = { ...event, ...parsed, usageLimit: parsed.usageLimit ?? event.usageLimit };
        if (parsed.final && !parsed.error && !parsed.usageLimit) {
          event.error = undefined;
          event.usageLimit = undefined;
        }
        let changed = false;
        // A transient mailbox read error must never fail the job; the sampler retries.
        try {
          changed = this.mailbox(job) && sampleApproval(this.store.dir(job.id), job);
        } catch (error) {
          this.logger.warn(`Job ${job.id} approval sample failed`, error);
        }
        if (parsed.sessionId) {
          job.sessionId = parsed.sessionId;
          changed = true;
        }
        // Clearing an approval at turn end may leave an obsolete question in metadata. Reconcile it in the same
        // save, or the single-input removal reads as an event that wakes a watcher with a question that is gone.
        if (parsed.pendingApproval === null) {
          try {
            changed = sampleBridge() || changed;
          } catch (error) {
            this.logger.warn(`Job ${job.id} bridge sample failed`, error);
          }
        }
        if ('pendingApproval' in parsed) {
          job.pendingApproval = parsed.pendingApproval ?? undefined;
          lastGrowth = Date.now();
          changed = true;
        }
        if (parsed.approvalReason) {
          job.approvalReason = parsed.approvalReason;
          job.reason = parsed.approvalReason;
          changed = true;
        }
        if (changed) this.store.save(job, this.owner);
      };
      const onClosed = () => {
        void (async () => {
          // done resolves before onClosed runs; settlement and verification may still be
          // awaiting persistence. Release only after their final reserved write, under the lock,
          // re-reading persisted state so a late callback never overwrites cancel()'s retry write.
          await finished;
          await withLock(this.config.home, async () => {
            let current: JobMeta;
            try {
              current = this.store.get(job.id);
            } catch {
              return;
            }
            // Only this attempt's own terminal record: a retry may already hold the reservation and
            // the active entry while its worker identity is not yet recorded.
            if (
              !current.reserved ||
              !this.owns(current) ||
              !terminal(current) ||
              this.active.get(job.id) !== entry
            )
              return;
            if (await this.treeAlive(current.process, current.descendants)) return;
            current.reserved = false;
            job.reserved = false;
            this.store.save(current, this.owner);
            this.active.delete(job.id);
            if (!this.active.size) this.hold.stop();
          });
        })().catch(error => this.logger.warn('Failed checking process cleanup', error));
      };
      // Connectors build their own allowlisted env; anything else gets the same filter.
      const env =
        command.env ?? workerEnv(globalThis.process.env, {}, this.config.workerEnv?.allow ?? []);
      const process = startProcess({
        ...command,
        env,
        cwd: job.cwd,
        stdout: this.store.path(job.id, 'stdout'),
        stderr: this.store.path(job.id, 'stderr'),
        onProvisional: identity => {
          job.process = identity;
          this.store.save(job, this.owner);
        },
        onSpawn: async identity => {
          job.state = 'running';
          job.process = identity;
          job.startedAt = Date.now();
          lastGrowth = job.startedAt;
          sizes = [
            statSync(this.store.path(job.id, 'stdout')).size,
            statSync(this.store.path(job.id, 'stderr')).size,
          ];
          this.store.save(job, this.owner);
          if (this.config.wakeHold) void this.hold.start();
          timer = setTimeout(() => void process.stop('timeout'), job.timeoutMin * 60000);
        },
        onSnapshot: identities => {
          if (!terminal(job)) {
            job.descendants = identities;
            this.store.save(job, this.owner);
          }
        },
        onClosed,
        onEvent: receive,
        onLine: (line, stream) => {
          if (!this.connector.isNoise?.(line)) {
            lastGrowth = Date.now();
            if (job.stalled) {
              job.stalled = false;
              job.stalledSince = undefined;
              this.store.save(job, this.owner);
            }
          }
          receive(this.connector.parse(line, stream));
        },
      });
      workerProcess = process;
      const finished = process.done
        .then(async outcome => {
          workerDone = true;
          // Record an unconfirmed cleanup first: nothing below may lose it, or the slot would be freed.
          killFailed = outcome.killFailed ?? false;
          clearTimeout(timer);
          // A completed step unacknowledged at exit also proves the hook missing.
          for (const [key, timer] of pendingSteps) {
            clearTimeout(timer);
            // A cancelled or timed-out job can stop mid-step; only a normal exit proves the hook missing.
            if (outcome.kind === 'exit' && acknowledged(key) === false) hookInactive = true;
          }
          pendingSteps.clear();
          // Catch expiry even when the CLI exits between sampler ticks. Nothing samples after this, so
          // retry a transient mailbox error briefly; if it persists the job cannot be judged complete.
          for (let attempt = 1; ; attempt++) {
            try {
              bridgeSampler(this.store, job, true)();
              break;
            } catch (error) {
              if (attempt >= FINAL_SAMPLE_TRIES) {
                this.logger.warn(`Job ${job.id} final bridge sample failed`, error);
                sampleFailed = true;
                break;
              }
              await this.sleep(25 * attempt);
            }
          }
          job.pendingApproval = undefined;
          if (job.reason !== 'question_expired') job.awaitingInput = undefined;
          if (event.final && !(await this.store.page(job.id, 'final', 0, 20000)).text.trim())
            atomicWrite(job.finalPath, event.final);
          // Defense in depth: an older record (for example a requeued quota pause) could carry verify in a sandboxed mode.
          const verifyForbidden = !!job.verifyCommand && !VERIFY_MODES.includes(job.mode);
          if (verifyForbidden && !event.error && outcome.kind === 'exit' && outcome.code === 0)
            event.error = VERIFY_MODE_ERROR;
          if (
            job.reason !== 'question_expired' &&
            outcome.kind === 'exit' &&
            outcome.code === 0 &&
            !outcome.killFailed &&
            !sampleFailed &&
            !event.error &&
            !event.usageLimit &&
            !hookInactive &&
            job.verifyCommand &&
            !verifyForbidden &&
            !(this.connector.requiresResult && event.final === undefined)
          ) {
            let shell: string;
            try {
              shell = await this.resolveVerifyShell();
            } catch (error) {
              if (this.active.get(job.id)?.cancelled) {
                await this.settle(job, { kind: 'cancel', code: null }, event);
                return;
              }
              throw error;
            }
            if (this.active.get(job.id)?.cancelled) {
              await this.settle(job, { kind: 'cancel', code: null }, event);
              return;
            }
            const started = Date.now();
            let output = '';
            const verifyProcess = startProcess({
              exe: shell,
              args: ['-c', job.verifyCommand],
              cwd: job.cwd,
              env: workerEnv(globalThis.process.env, {}, this.config.workerEnv?.allow ?? []),
              stdout: this.store.path(job.id, 'verify'),
              stderr: this.store.path(job.id, 'verify'),
              onProvisional: identity => {
                job.process = identity;
                job.descendants = [];
                this.store.save(job, this.owner);
              },
              onSpawn: async identity => {
                job.process = identity;
                job.descendants = [];
                this.store.save(job, this.owner);
              },
              onSnapshot: identities => {
                job.descendants = identities;
                this.store.save(job, this.owner);
              },
              onClosed,
              onLine: () => {},
              onData: data => {
                output = (output + data).slice(-65536);
              },
            });
            const active = this.active.get(job.id);
            if (active) active.process = verifyProcess;
            const verifyTimer = setTimeout(
              () => void verifyProcess.stop('timeout'),
              (job.verifyTimeoutMin ?? 10) * 60000
            );
            const checked = await verifyProcess.done;
            killFailed = checked.killFailed ?? false;
            clearTimeout(verifyTimer);
            // Keep a bounded output tail in the public verification file.
            atomicWrite(
              this.store.path(job.id, 'verify'),
              output + (checked.error ? `\n${checked.error}` : '')
            );
            job.verify = {
              command: job.verifyCommand,
              exitCode: checked.code,
              passed: checked.kind === 'exit' && checked.code === 0,
              durationSec: (Date.now() - started) / 1000,
              timedOut: checked.kind === 'timeout',
            };
            if (checked.kind === 'cancel') {
              await this.settle(job, checked, event);
              return;
            }
            if (checked.killFailed) {
              await this.settle(job, checked, event);
              return;
            }
          }
          await this.settle(job, outcome, event, stalledKill, hookInactive, sampleFailed);
        })
        .catch(error => {
          this.logger.warn(`Failed saving job ${job.id}`, error);
          // Retain a failed record when a transient store error permits it.
          try {
            Object.assign(job, {
              state: 'failed',
              reserved: killFailed,
              reason: 'store_error',
              error: String(error),
              finishedAt: Date.now(),
            });
            this.store.save(job, this.owner);
          } catch (saveError) {
            this.logger.warn('Unable to persist failed job', saveError);
          }
        })
        .finally(() => {
          // Only this attempt's own entry: a replacement worker may already be registered.
          if (!killFailed && this.active.get(job.id) === entry) this.active.delete(job.id);
          if (!this.active.size) this.hold.stop();
          void this.refreshUsage(); // what the job spent; resets the interval timer
          void this.pump().catch(error => this.logger.warn('Job queue error', error));
        });
      entry = {
        job,
        process,
        finished,
        cancelled: false,
        sample: () => {
          if (!workerDone && job.state === 'running') {
            try {
              const bridgeChanged = sampleBridge();
              if (job.reason === 'question_expired' && !questionStopping) {
                questionStopping = true;
                void process.stop();
              }
              const approvalChanged =
                this.mailbox(job) && sampleApproval(this.store.dir(job.id), job);
              if (bridgeChanged || approvalChanged) this.store.save(job, this.owner);
            } catch (error) {
              this.logger.warn(`Job ${job.id} bridge sample failed`, error);
            }
          }
          if (job.pendingApproval || job.awaitingInput) {
            lastGrowth = Date.now();
            return;
          }
          if (
            workerDone ||
            job.state !== 'running' ||
            !(job.stallTimeoutMin ?? DEFAULT_STALL_TIMEOUT_MIN) ||
            stalledKill
          )
            return;
          const current = [
            statSync(this.store.path(job.id, 'stdout')).size,
            statSync(this.store.path(job.id, 'stderr')).size,
          ];
          const now = Date.now();
          // Connectors that classify notifications track progress on complete, non-noise lines.
          if (!this.connector.isNoise && (current[0] > sizes[0] || current[1] > sizes[1])) {
            lastGrowth = now;
            if (job.stalled) {
              job.stalled = false;
              job.stalledSince = undefined;
              this.store.save(job, this.owner);
            }
          }
          sizes = current;
          if (
            !job.stalled &&
            now - lastGrowth >= (job.stallTimeoutMin ?? DEFAULT_STALL_TIMEOUT_MIN) * 60000
          ) {
            job.stalled = true;
            job.stalledSince = lastGrowth;
            // The stop must not depend on the save: later samples skip this branch once stalled is set.
            try {
              this.store.save(job, this.owner);
            } finally {
              if (job.onStall === 'kill') {
                stalledKill = true;
                void process.stop();
              }
            }
          }
        },
      };
      this.active.set(job.id, entry);
    } catch (error) {
      this.store.save(
        {
          ...job,
          state: 'failed',
          reserved: false,
          reason: 'spawn_error',
          error: String(error),
          finishedAt: Date.now(),
        },
        this.owner
      );
    }
  }

  private async settle(
    job: JobMeta,
    outcome: ProcessOutcome,
    event: JobEvent,
    stalledKill = false,
    hookInactive = false,
    sampleFailed = false
  ): Promise<void> {
    this.sweepControl(job.id);
    job.reserved = outcome.killFailed ?? false;
    job.exitCode = outcome.code;
    job.finishedAt = Date.now();
    job.error = (outcome.error ?? event.error)?.slice(0, 20000);
    if (outcome.killFailed) {
      job.state = 'failed';
      job.reason = 'kill-failed';
      job.awaitingInput = undefined; // A failed record cannot be answered; agent_message must stay usable.
    } else if (sampleFailed) {
      // The mailbox could not be read at exit, so a question may have gone unseen: not a success.
      job.state = 'failed';
      job.reason = 'sample_error';
      // An already-observed expired question must not linger: agent_message would demand an answer that a failed record rejects.
      job.awaitingInput = undefined;
      job.error =
        'The job mailbox could not be read when the worker exited; resume the session to continue';
    } else if (job.reason === 'question_expired') {
      job.state = 'paused';
      job.resetAt = undefined;
      job.pauseModel = undefined;
      job.error = undefined;
    } else if (hookInactive) {
      job.state = 'failed';
      job.reason = 'approval_hook_inactive';
      job.error =
        'The agy approval hook did not run for this approvals: on-request job, so the job was stopped after a tool call may already have run. Run bash scripts/install-agy-hooks.sh, then retry.';
    } else if (outcome.kind === 'cancel') {
      job.state = 'killed';
      job.reason = stalledKill ? 'stalled' : 'cancelled';
    } else if (outcome.kind === 'timeout') {
      job.state = 'failed';
      job.reason = 'timeout';
    } else if (event.usageLimit) {
      job.state = 'paused';
      job.reason = 'usage_limit';
      job.resetAt = event.usageLimit.resetAt;
      job.pauseModel =
        event.usageLimit.model ?? (this.connector.quotaPauseScope ? job.model : undefined);
      await this.recordQuota(job, event.usageLimit);
    } else if (outcome.kind === 'error' || outcome.code !== 0 || event.error) {
      job.state = 'failed';
      job.reason = job.approvalReason ?? (outcome.kind === 'error' ? 'spawn_error' : 'cli_error');
    } else if (this.connector.requiresResult && event.final === undefined) {
      job.state = 'failed';
      job.reason = 'no_result';
      job.error = 'Claude exited without a final result; resume the session to continue';
    } else {
      job.state = 'completed';
      job.reason = job.approvalReason;
      await this.recordQuota(job);
    }
    // A cancel that landed while the pause was being recorded saw a running record; honour it
    // instead of publishing a pause that would retry.
    if (job.state === 'paused' && this.active.get(job.id)?.cancelled) {
      job.state = 'killed';
      job.reason = 'cancelled';
      job.awaitingInput = undefined; // The expired question died with the pause it belonged to.
      job.resetAt = undefined;
      job.pauseModel = undefined;
    }
    if (job.state !== 'paused') await this.checkEscape(job);
    if (
      !outcome.killFailed &&
      (job.state === 'completed' || job.state === 'failed' || job.state === 'killed')
    )
      this.store.writeExit(job.id, {
        outcome: outcome.kind,
        code: outcome.code ?? null,
        signal: outcome.signal ?? null,
        finishedAt: job.finishedAt!,
        state: job.state,
        ...(job.reason ? { reason: job.reason } : {}),
        ...(job.verify ? { verify: job.verify } : {}),
        ...(job.error ? { error: job.error } : {}),
        ...(job.worktreeEscape ? { worktreeEscape: job.worktreeEscape } : {}),
      });
    this.store.save(job, this.owner);
    this.sweepControl(job.id, true);
    await this.releaseUsage(job);
  }

  /** Release the job from advisory active counts; failures are logged only. */
  private async releaseUsage(job: JobMeta): Promise<void> {
    if (!job.usage) return;
    try {
      await this.refreshUsage();
      await withLock(this.config.home, () => {
        // A different server can resume a pause while the edge probe is in flight.
        // Re-read under the lock so releasing usage cannot undo its superseded record.
        const current = this.store.get(job.id);
        const usage = finishUsage(current);
        if (usage && usage !== current.usage) {
          // Save the re-read record itself: assigning onto the stale in-memory job would restore keys
          // the serialized record omits, such as a cleared resetAt.
          Object.assign(job, current, { usage });
          this.store.save({ ...current, usage }, this.owner);
        }
      });
    } catch (error) {
      this.logger.warn(`Job ${job.id} usage release failed`, error);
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
  private async recordBaseline(job: JobMeta): Promise<void> {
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
  private async checkEscape(job: JobMeta): Promise<void> {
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

  /**
   * A job that stops and starts again from its prompt (an automatic retry after a quota pause, or agent_retry)
   * never saw the steers it was sent while running, or it saw them in a run that is gone. Append the ones in
   * steer.log to the prompt as follow-up instructions. `consume` moves the log aside (steer.delivered.log) after
   * writing them into the job's own prompt, so a later restart does not repeat them.
   */
  private withSteers(id: string, prompt: string, consume = false): string {
    const log = join(this.store.dir(id), 'steer.log');
    let raw: Buffer,
      messages: string[] = [];
    try {
      raw = readFileSync(log);
    } catch {
      return prompt;
    }
    // A crash can leave one truncated line; the others still count.
    for (const line of raw.toString('utf8').split('\n').filter(Boolean)) {
      try {
        const text = String(JSON.parse(line).message ?? '');
        if (text.trim()) messages.push(text);
      } catch {
        /* Corrupt line. */
      }
    }
    if (!messages.length) return prompt;
    const joined = `${prompt}\n\nFollow-up instructions from the orchestrator:\n${messages.map(text => `- ${text}`).join('\n')}`;
    if (consume) {
      try {
        appendFileSync(join(this.store.dir(id), 'steer.delivered.log'), raw, {
          mode: PRIVATE_FILE,
        });
        // Remove the log before the prompt carries the steers: a log that outlives the rewrite would repeat them.
        for (let attempt = 0; ; attempt++) {
          try {
            unlinkSync(log);
            break;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code ?? '';
            if (code === 'ENOENT') break;
            if (
              process.platform !== 'win32' ||
              !['EPERM', 'EACCES', 'EBUSY'].includes(code) ||
              attempt >= 20
            )
              throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
          }
        }
        atomicWrite(this.store.path(id, 'prompt'), joined);
      } catch (error) {
        this.logger.warn(`Job ${id} steer log not consumed`, error);
      }
    }
    return joined;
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
  async assertCancellable(jobId: string): Promise<boolean> {
    await this.initialize();
    const job = this.store.get(jobId);
    if (terminal(job) && !job.reserved) return true;
    if (this.owns(job)) return false;
    if (!terminal(job) && job.owner && (await ownerAlive(job.owner))) return false;
    throw new Error(
      'Only the owning server can cancel this job, and it is gone; recovery will mark it lost and end its process tree'
    );
  }

  async cancel(jobId: string) {
    await this.initialize();
    const current = this.store.get(jobId);
    if (
      !this.owns(current) &&
      !terminal(current) &&
      current.owner &&
      (await ownerAlive(current.owner))
    ) {
      // A queued or paused job has no process yet: any server may end it under the shared lock.
      const ended = await withLock(this.config.home, () => {
        const job = this.store.get(jobId);
        if (!((job.state === 'queued' && !job.reserved) || job.state === 'paused')) return false;
        this.store.write({
          ...job,
          state: 'killed',
          reserved: false,
          reason: 'cancelled',
          awaitingInput: undefined,
          resetAt: undefined,
          pauseModel: undefined,
          finishedAt: Date.now(),
        });
        return true;
      });
      if (ended) return this.status(jobId);
      // Another live server runs it: ask that server to stop it and wait for the stop.
      const ack = await this.requestControl(
        jobId,
        { kind: 'stop' },
        CONTROL_STOP_WAIT_MS,
        'The owning server did not stop this job in time; check agent_status'
      );
      if (ack.status !== 'applied')
        throw new Error('The owning server did not stop this job in time; check agent_status');
      return this.status(jobId);
    }
    let active:
      | { process: RunningProcess; finished: Promise<void>; cancelled: boolean }
      | undefined;
    let retry: JobMeta | undefined;
    await withLock(this.config.home, () => {
      const job = this.store.get(jobId);
      if (!this.owns(job)) throw new Error('Only the owning server can cancel this job');
      // A paused (or unreserved queued) record has no live worker, even while a settling attempt's
      // active entry lingers through its usage refresh; end the record itself so it cannot retry.
      if (job.state === 'paused' || (job.state === 'queued' && !job.reserved)) {
        this.store.save(
          {
            ...job,
            state: 'killed',
            reserved: false,
            reason: 'cancelled',
            awaitingInput: undefined,
            resetAt: undefined,
            pauseModel: undefined,
            finishedAt: Date.now(),
          },
          this.owner
        );
        return;
      }
      if ((job.reason === 'kill-failed' || job.state === 'lost') && job.reserved) retry = job;
      else {
        active = this.active.get(jobId);
        if (active) active.cancelled = true;
      }
      if (!active && !retry && !terminal(job)) {
        this.store.save(
          { ...job, state: 'killed', reserved: false, reason: 'cancelled', finishedAt: Date.now() },
          this.owner
        );
      }
    });
    if (retry) {
      let deadline: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.kill(retry.process, retry.descendants),
          new Promise<never>((_, reject) => {
            deadline = setTimeout(
              () =>
                reject(
                  new Error(
                    `kill-failed: termination did not complete within ${KILL_TIMEOUT_MS / 1000} seconds`
                  )
                ),
              KILL_TIMEOUT_MS
            );
          }),
        ]);
        await withLock(this.config.home, () => {
          const current = this.store.get(jobId);
          this.store.save(
            {
              ...current,
              state: 'killed',
              reserved: false,
              reason: 'cancelled',
              finishedAt: Date.now(),
            },
            this.owner
          );
          this.active.delete(jobId);
          if (!this.active.size) this.hold.stop();
        });
      } finally {
        clearTimeout(deadline);
      }
    } else if (active) {
      await active.process.stop();
      await active.finished;
    }
    return this.status(jobId);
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
      if (original.worktree) this.assertWorktreeFree(original.worktree.path, original);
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
          this.withSteers(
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

  // The shared lock is held only to claim and to record. The claim writes a per-worktree marker that
  // promotion, follow-ups, requeue and other collects treat as busy, so the git calls (10 minute
  // timeout each) run without stalling every server's queue.
  async collect(jobId: string, remove: 'none' | 'worktree' | 'worktree+branch' = 'none') {
    await this.initialize();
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
      if ((await this.liveCollects(true)).has(job.worktree.path))
        throw new Error('This worktree is already being collected');
      mark.path = job.worktree.path;
      mark.file = this.collectMark(mark.path);
      mkdirPrivate(dirname(mark.file));
      atomicWrite(
        mark.file,
        JSON.stringify({
          path: mark.path,
          jobId,
          owner: this.owner,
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
    await Promise.all(
      [...this.active.values()].map(async active => {
        await active.process.stop();
        await active.finished;
      })
    );
    this.hold.stop();
  }
}
