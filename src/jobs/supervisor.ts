import { bridgeSampler, answerBridge } from './bridge.js';
import { answerApproval, hookAcknowledged, sampleApproval } from './approvals.js';
import { HOOK_MARKER } from '../hooks/agy-pretool.js';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import type {
  Connector,
  ConnectorCapabilities,
  JobEvent,
  JobLogger,
  JobMeta,
  Owner,
} from './connector.js';
import type { JobsConfig } from './config.js';
import { workerEnv } from './worker-env.js';
import { JobError } from './errors.js';
import { atomicWrite, ReasoningWriter, sameOwner, terminal, type JobStore } from './store.js';
import { withLock } from './lock.js';
import { mkdirPrivate, PRIVATE_FILE } from './private-fs.js';
import {
  JobInputClosedError,
  KILL_TIMEOUT_MS,
  ownerAlive,
  processTreeAlive,
  killTree,
  sameOwnerSet,
  startProcess,
  type ProcessOutcome,
  type RunningProcess,
  runCommand,
} from './proc.js';
import { sharedWakeHold, type WakeHoldHandle } from './wakehold.js';
import type { ApprovalDecision, SteerResult } from './stdin.js';
import { finishUsage } from './scheduling.js';
import { expiredQuestion } from './question-expiry.js';
import { createPosixShellResolver } from './shell.js';
import { readAnswerFile } from './question-claim.js';
import type { WatchOptions } from './watch.js';

/** Above agy's own 10-minute silent-thinking window (agy 1.5.10+), so a long think is not reported or killed as a stall first. */
export const DEFAULT_STALL_TIMEOUT_MIN = 15;

/** `verify` runs on the host with no sandbox, so only modes that already run unsandboxed may carry it. */
export const VERIFY_MODES: readonly string[] = ['trusted', 'full'];
export const VERIFY_MODE_ERROR =
  'verify runs unsandboxed on the host, so it requires mode trusted or full';

let gitBash: Promise<string | undefined> | undefined;
const posixShell = createPosixShellResolver();
/** An agy read job may approve nothing (plan mode, read-only rules), so on-request is meaningless there and treated as never. */
export const agyReadOnly = (job: Pick<JobMeta, 'connector' | 'mode'>) =>
  job.connector === 'agy' && job.mode === 'read';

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

/** Tries for the final mailbox sample at worker exit; a transient file lock usually clears at once. */
const FINAL_SAMPLE_TRIES = 3;
/** After a tool step starts, how long the approval hook's marker may take to appear (checked again after). */
// Backstop for a step that never finishes; a finished step is checked at once.
const HOOK_GRACE_MS = 30_000;
type ActiveJob = {
  job: JobMeta;
  process: RunningProcess;
  finished: Promise<void>;
  sample?: () => void;
  cancelled: boolean;
};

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
/** Safety-net full scan interval when a folder's mtimeNs appears unchanged. */
const CONTROL_FULL_CHECK_MS = 5000;
const STEER_CHECK =
  'check agent_status (verbose: true, for the steer count), agent_read or the job folder steer.log before resending';
/** A foreign answer returns once the owner's sampler (500 ms) cleared the input, so a follow cannot re-deliver it. */
const FOREIGN_ANSWER_CLEAR_WAIT_MS = 2000;

export interface SupervisorProcessOverrides {
  killTree?: typeof killTree;
  verifyShell?: typeof verifyShell;
  processTreeAlive?: typeof processTreeAlive;
  sleep?: (ms: number) => Promise<void>;
  wakeHold?: WakeHoldHandle;
}

type InputResponse = { responded: boolean; qid?: string; expired?: boolean; resumedJobId?: string };

interface SupervisorCallbacks {
  getConnector: () => Connector;
  getOwner: () => Owner;
  owns: (job: JobMeta) => boolean;
  initialize: () => Promise<void>;
  connectorFor: (id: string) => Connector | undefined;
  capabilities: (job: JobMeta) => ConnectorCapabilities | undefined;
  watch: (jobId: string, maxWaitSec: number, options: WatchOptions) => Promise<unknown>;
  resumeAnswer: (jobId: string, answer: string) => Promise<{ jobId: string }>;
  status: (jobId: string) => Promise<unknown>;
  cancel: (jobId: string) => Promise<unknown>;
  steer: (
    jobId: string,
    message: string,
    fromForeign: boolean
  ) => Promise<{ delivered: SteerResult['delivered'] | 'answer'; message?: string }>;
  respond: (
    jobId: string,
    decision: ApprovalDecision | { answer: string; qid?: string }
  ) => Promise<InputResponse>;
  checkEscape: (job: JobMeta) => Promise<void>;
  recordQuota: (job: JobMeta, limit?: { resetAt?: number; model?: string }) => Promise<void>;
  refreshUsage: () => Promise<void>;
  pump: () => Promise<void>;
}

export class JobSupervisor {
  private readonly active = new Map<string, ActiveJob>();
  private readonly hold: WakeHoldHandle;
  private readonly cleanupTried = new Map<string, number>();
  private readonly kill: typeof killTree;
  private readonly treeAlive: typeof processTreeAlive;
  private readonly resolveVerifyShell: typeof verifyShell;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly config: JobsConfig,
    private readonly store: JobStore,
    private readonly logger: JobLogger,
    private readonly id: string,
    private readonly callbacks: SupervisorCallbacks,
    deps: SupervisorProcessOverrides
  ) {
    this.sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.kill = deps.killTree ?? killTree;
    this.treeAlive = deps.processTreeAlive ?? processTreeAlive;
    this.resolveVerifyShell = deps.verifyShell ?? verifyShell;
    this.hold = deps.wakeHold ?? sharedWakeHold(config.home, logger);
  }

  private get owner(): Owner {
    return this.callbacks.getOwner();
  }

  private get connector(): Connector {
    return this.callbacks.getConnector();
  }

  hasActive(jobId: string): boolean {
    return this.active.has(jobId);
  }

  activeFinished(jobId: string, sample = false): Promise<void> | undefined {
    const active = this.active.get(jobId);
    if (sample) active?.sample?.();
    return active?.finished;
  }

  sampleAndApplyControl(): void {
    // Sampling is synchronous, so a transient file error here would escape the pump promise's
    // catch and crash the server. Isolate each job.
    for (const active of [...this.active.values()]) {
      try {
        active.sample?.();
        this.applyControl(active.job.id);
      } catch (error) {
        this.logger.warn(`Job ${active.job.id} sampling failed`, error);
      }
    }
  }

  /** The caller has checked ownership and holds the shared lock. */
  async releaseTerminalReservationLocked(job: JobMeta, now: number): Promise<void> {
    if (job.state === 'lost') {
      await this.recoverOrphanLocked(job, now);
      return;
    }
    if (!(await this.treeAlive(job.process, job.descendants))) {
      job.reserved = false;
      this.store.save(job, this.owner);
      this.active.delete(job.id);
      if (!this.active.size) this.hold.stop();
    }
  }

  /** The caller holds the shared lock for this queued reservation. */
  cancelReservedIfRequestedLocked(job: JobMeta): boolean {
    if (!this.pendingStop(job.id)) return false;
    this.store.save(
      {
        ...job,
        state: 'killed',
        reserved: false,
        reason: 'cancelled',
        finishedAt: Date.now(),
      },
      this.owner
    );
    this.sweepControl(job.id, true);
    return true;
  }

  // Must run under the shared lock. The slot and the identities needed to retry the cleanup are
  // only dropped once the tree is confirmed dead; a later recovery pass retries the same record.
  async recoverOrphanLocked(job: JobMeta, now: number): Promise<void> {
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

  /** `fromForeign`: a steer another server sent; it never answers a question that caller did not see. */
  async steer(jobId: string, message: string, fromForeign = false) {
    await this.callbacks.initialize();
    const job = this.store.get(jobId);
    if (!message.trim()) throw new Error('Steer message must not be blank');
    if (job.state !== 'running') throw new JobInputClosedError('Only a running job can be steered');
    // A non-owner routes to the owner before anything else: it never answers a question it did not check.
    if (!this.callbacks.owns(job)) return this.steerForeign(jobId, message);
    if (fromForeign && (job.awaitingInput || job.pendingApproval))
      throw new Error(
        `Job needs input; the message was not delivered; use agent_answer (qid ${job.awaitingInput?.qid ?? job.pendingApproval!.id})`
      );
    if (job.awaitingInput) {
      if (!(await this.callbacks.respond(jobId, { answer: message })).responded)
        throw new Error('The question expired before the message answered it; check agent_status');
      return { delivered: 'answer' as const };
    }
    const active = this.active.get(jobId);
    const capabilities = this.callbacks.capabilities(job);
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
  ): Promise<InputResponse> {
    await this.callbacks.initialize();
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
        await this.callbacks.watch(jobId, 0, {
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
        const resumed = await this.callbacks.resumeAnswer(jobId, decision.answer);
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
            return await this.callbacks.respond(jobId, decision);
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
      if (!recovered && qid && !this.callbacks.owns(job)) {
        await this.awaitForeign(
          jobId,
          current => current.awaitingInput?.qid !== qid || current.state !== 'running',
          FOREIGN_ANSWER_CLEAR_WAIT_MS
        );
      }
      return { responded: true, qid };
    }
    const foreign = !this.callbacks.owns(job);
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
      return this.callbacks.respond(jobId, { answer: decision, qid });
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

  private controlDir(jobId: string): string {
    return join(this.store.dir(jobId), 'control');
  }
  /** Request ids this manager took, per job; a later tick must not apply one twice even if its file lingers. */
  private readonly handledControl = new Map<string, Set<string>>();
  /** Last observed control/ mtimeNs per job so idle ticks skip readdirSync. */
  private readonly controlStamps = new Map<string, { mtimeNs: bigint; checkedAt: number }>();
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
    const stat = statSync(dir, { bigint: true, throwIfNoEntry: false });
    if (!stat) {
      this.controlStamps.delete(jobId);
      return;
    }
    const now = Date.now();
    const cached = this.controlStamps.get(jobId);
    if (cached && cached.mtimeNs === stat.mtimeNs && now - cached.checkedAt < CONTROL_FULL_CHECK_MS)
      return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      this.controlStamps.delete(jobId);
      return;
    }
    let retry = false;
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
        retry = true;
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
          await this.callbacks.cancel(jobId);
          return { status: 'applied' };
        }
        if (request.kind === 'steer') {
          const steered = await this.callbacks.steer(jobId, request.message, true);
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
    if (retry) this.controlStamps.delete(jobId);
    else this.controlStamps.set(jobId, { mtimeNs: stat.mtimeNs, checkedAt: now });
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
    if (all) {
      this.handledControl.delete(jobId);
      this.controlStamps.delete(jobId);
    }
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
      !!this.callbacks.connectorFor(job.connector)?.approvalMailbox
    );
  }

  /** Registers the attempt before the caller releases the promotion lock. */
  launchReservedLocked(job: JobMeta): void {
    let event: JobEvent = {};
    let timer: NodeJS.Timeout | undefined;
    let killFailed = false;
    let stalledKill = false;
    let limitReached = false;
    const seenToolCalls = new Set<string>();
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
    let usageRefreshed = false;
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
      job.toolCalls = job.maxToolCalls !== undefined ? 0 : undefined;
      const command = this.connector.build({
        ...job,
        prompt:
          job.worktree && !job.commits
            ? `${prompt}\n\nDo not commit changes; the orchestrator will collect the patch.`
            : prompt,
      });
      const sampleBridge = bridgeSampler(this.store, job);
      const reasoning = new ReasoningWriter(this.store.path(job.id, 'reasoning'));
      let approvalStamp: bigint | undefined;
      let approvalCheckedAt = -Infinity;
      const settleWithReasoning = async (
        outcome: ProcessOutcome,
        settledEvent: JobEvent,
        ...flags: [
          stalledKill?: boolean,
          hookInactive?: boolean,
          sampleFailed?: boolean,
          limitReached?: boolean,
        ]
      ) => {
        try {
          reasoning.settle();
        } catch (error) {
          this.logger.warn(`Job ${job.id} reasoning compaction failed`, error);
        }
        usageRefreshed = await this.settle(job, outcome, settledEvent, ...flags);
      };
      const receive = (parsed: JobEvent | null) => {
        if (!parsed) return;
        const toolIds: string[] = [];
        if (parsed.toolStep) {
          const stepKey = `${parsed.toolStep.conversationId}:${parsed.toolStep.stepIdx}`;
          if (job.connector === 'agy' && job.approvals === 'on-request' && !agyReadOnly(job))
            watchHook(stepKey, parsed.toolStep.state);
          if (parsed.toolStep.stepIdx >= 0) toolIds.push(stepKey);
        }
        if (parsed.toolCalls?.length) toolIds.push(...parsed.toolCalls);
        if (toolIds.length && job.maxToolCalls !== undefined && !limitReached && !workerDone) {
          for (const id of toolIds) {
            if (!id || seenToolCalls.has(id)) continue;
            seenToolCalls.add(id);
            job.toolCalls = seenToolCalls.size;
            if (seenToolCalls.size > job.maxToolCalls) {
              limitReached = true;
              if (entry) entry.cancelled = true;
              void workerProcess?.stop();
              break;
            }
          }
        }
        if (parsed.toolStep) return;
        if (
          parsed.toolCalls &&
          !parsed.reasoning &&
          !parsed.sessionId &&
          !parsed.final &&
          !parsed.error &&
          !parsed.usageLimit &&
          !('pendingApproval' in parsed) &&
          !parsed.approvalReason
        )
          return;
        if (parsed.reasoning) reasoning.append(parsed.reasoning);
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
              !this.callbacks.owns(current) ||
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
          if (!this.connector.isNoise) {
            sizes = [
              statSync(this.store.path(job.id, 'stdout')).size,
              statSync(this.store.path(job.id, 'stderr')).size,
            ];
          }
          this.store.save(job, this.owner);
          if (this.config.wakeHold) void this.hold.start();
          timer = setTimeout(() => void process.stop('timeout'), job.timeoutMin * 60000);
        },
        onSnapshot: identities => {
          if (!terminal(job) && !sameOwnerSet(job.descendants, identities)) {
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
            !limitReached &&
            job.verifyCommand &&
            !verifyForbidden &&
            !(this.connector.requiresResult && event.final === undefined)
          ) {
            let shell: string;
            try {
              shell = await this.resolveVerifyShell();
            } catch (error) {
              if (this.active.get(job.id)?.cancelled) {
                await settleWithReasoning({ kind: 'cancel', code: null }, event);
                return;
              }
              throw error;
            }
            if (this.active.get(job.id)?.cancelled) {
              await settleWithReasoning({ kind: 'cancel', code: null }, event);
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
                if (!terminal(job) && !sameOwnerSet(job.descendants, identities)) {
                  job.descendants = identities;
                  this.store.save(job, this.owner);
                }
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
              await settleWithReasoning(checked, event);
              return;
            }
            if (checked.killFailed) {
              await settleWithReasoning(checked, event);
              return;
            }
          }
          await settleWithReasoning(
            outcome,
            event,
            stalledKill,
            hookInactive,
            sampleFailed,
            limitReached
          );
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
          reasoning.close();
          // Only this attempt's own entry: a replacement worker may already be registered.
          if (!killFailed && this.active.get(job.id) === entry) this.active.delete(job.id);
          if (!this.active.size) this.hold.stop();
          if (!usageRefreshed) void this.callbacks.refreshUsage(); // what the job spent; updates the cached snapshot timestamp
          void this.callbacks.pump().catch(error => this.logger.warn('Job queue error', error));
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
              const now = Date.now();
              let approvalChanged = false;
              if (this.mailbox(job)) {
                const dir = this.store.dir(job.id);
                const dirStamp = job.pendingApproval
                  ? undefined
                  : statSync(dir, { bigint: true, throwIfNoEntry: false })?.mtimeNs;
                const dueApproval =
                  !!job.pendingApproval ||
                  dirStamp === undefined ||
                  approvalStamp === undefined ||
                  dirStamp !== approvalStamp ||
                  now - approvalCheckedAt >= CONTROL_FULL_CHECK_MS;
                if (dueApproval) {
                  approvalChanged = sampleApproval(dir, job);
                  if (!job.pendingApproval && !approvalChanged) {
                    approvalStamp = dirStamp;
                    approvalCheckedAt = now;
                  } else {
                    approvalStamp = undefined;
                  }
                }
              }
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
          const now = Date.now();
          // Connectors that classify notifications track progress on complete, non-noise lines.
          if (!this.connector.isNoise) {
            const current = [
              statSync(this.store.path(job.id, 'stdout')).size,
              statSync(this.store.path(job.id, 'stderr')).size,
            ];
            if (current[0] > sizes[0] || current[1] > sizes[1]) {
              lastGrowth = now;
              if (job.stalled) {
                job.stalled = false;
                job.stalledSince = undefined;
                this.store.save(job, this.owner);
              }
            }
            sizes = current;
          }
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
      if (limitReached) {
        entry.cancelled = true;
        void process.stop();
      }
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
    sampleFailed = false,
    limitReached = false
  ): Promise<boolean> {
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
    } else if (limitReached) {
      job.state = 'killed';
      job.reason = 'limit_reached';
      job.error = `Tool call limit reached: ${job.toolCalls ?? 0} exceeded limit of ${job.maxToolCalls}`;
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
      await this.callbacks.recordQuota(job, event.usageLimit);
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
      await this.callbacks.recordQuota(job);
    }
    // A cancel that landed while the pause was being recorded saw a running record; honour it
    // instead of publishing a pause that would retry.
    if (job.state === 'paused' && this.active.get(job.id)?.cancelled) {
      job.state = 'killed';
      job.reason = limitReached ? 'limit_reached' : 'cancelled';
      if (limitReached)
        job.error = `Tool call limit reached: ${job.toolCalls ?? 0} exceeded limit of ${job.maxToolCalls}`;
      job.awaitingInput = undefined; // The expired question died with the pause it belonged to.
      job.resetAt = undefined;
      job.pauseModel = undefined;
    }
    if (job.state !== 'paused') await this.callbacks.checkEscape(job);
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
    return this.releaseUsage(job);
  }

  /** Release the job from advisory active counts; failures are logged only. */
  private async releaseUsage(job: JobMeta): Promise<boolean> {
    if (!job.usage) return false;
    let refreshed = false;
    try {
      refreshed = true;
      await this.callbacks.refreshUsage();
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
    return refreshed;
  }

  withSteers(id: string, prompt: string, consume = false): string {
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

  async assertCancellable(jobId: string): Promise<boolean> {
    await this.callbacks.initialize();
    const job = this.store.get(jobId);
    if (terminal(job) && !job.reserved) return true;
    if (this.callbacks.owns(job)) return false;
    if (!terminal(job) && job.owner && (await ownerAlive(job.owner))) return false;
    throw new Error(
      'Only the owning server can cancel this job, and it is gone; recovery will mark it lost and end its process tree'
    );
  }

  async cancel(jobId: string) {
    await this.callbacks.initialize();
    const current = this.store.get(jobId);
    if (
      !this.callbacks.owns(current) &&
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
      if (ended) return this.callbacks.status(jobId);
      // Another live server runs it: ask that server to stop it and wait for the stop.
      const ack = await this.requestControl(
        jobId,
        { kind: 'stop' },
        CONTROL_STOP_WAIT_MS,
        'The owning server did not stop this job in time; check agent_status'
      );
      if (ack.status !== 'applied')
        throw new Error('The owning server did not stop this job in time; check agent_status');
      return this.callbacks.status(jobId);
    }
    let active:
      | { process: RunningProcess; finished: Promise<void>; cancelled: boolean }
      | undefined;
    let retry: JobMeta | undefined;
    await withLock(this.config.home, () => {
      const job = this.store.get(jobId);
      if (!this.callbacks.owns(job)) throw new Error('Only the owning server can cancel this job');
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
    return this.callbacks.status(jobId);
  }

  async dispose(): Promise<void> {
    await Promise.all(
      [...this.active.values()].map(async active => {
        await active.process.stop();
        await active.finished;
      })
    );
    this.hold.dispose();
  }
}
