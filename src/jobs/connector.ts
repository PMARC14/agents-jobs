import type { StdinPlan } from './stdin.js';
import type { JobUsage } from './scheduling.js';

export interface JobLogger {
  warn(message: string, ...details: unknown[]): void;
}

export interface Owner {
  pid: number;
  startTime: string;
}

export type JobState = 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'killed' | 'lost';
export interface Worktree {
  root: string;
  path: string;
  gitDir: string;
  branch: string;
  baseSha: string;
  warning?: string;
  removed?: boolean;
}

export interface JobSpec {
  id: string;
  connector: string;
  prompt: string;
  cwd: string;
  // trusted: no sandbox but the CLI's normal approval rules. Windows CLI
  // sandboxes break Git Bash/MSYS2 (CreateFileMapping error 5), so jobs that
  // run bash or npm tests need it. full also bypasses approvals.
  mode: 'read' | 'write' | 'trusted' | 'full';
  model?: string;
  effort?: string;
  label?: string;
  resumeSession?: string;
  transport?: 'exec' | 'app-server';
  approvalTimeoutMin?: number;
  /** Interactive approval policy; never preserves the connector's headless behavior. */
  approvals?: 'never' | 'on-request';
  timeoutMin: number;
  stallTimeoutMin?: number;
  onStall?: 'report' | 'kill';
  verifyCommand?: string;
  verifyTimeoutMin?: number;
  finalPath: string;
  worktree?: Worktree;
  /** Worktree job whose brief asks it to commit: the server omits its do-not-commit line. */
  commits?: boolean;
  /** Maximum distinct tool calls per attempt; exceeding it stops the job with reason `limit_reached`. */
  maxToolCalls?: number;
  /** Jobs this worker may read through the bridge's `read_job` (at most 10); none means no `read_job`. */
  readableJobs?: string[];
}

export type FailureReason =
  | 'quota_exhausted'
  | 'timeout'
  | 'cancelled'
  | 'stalled'
  | 'limit_reached'
  | 'auth'
  | 'cli_error'
  | 'kill_failed'
  | 'lost'
  | 'superseded'
  | 'verify_failed'
  | 'approval_hook_inactive';

export interface ConnectorCapabilities {
  steering: 'mid-turn' | 'next-turn' | 'none';
  approvals: 'native' | 'experimental' | 'none';
  resume: boolean;
}

export interface JobMeta extends Omit<JobSpec, 'prompt'> {
  /** Monotonic event counter, persisted in meta.json. */
  seq?: number;
  steers?: number;
  /** A worker kept alive after its server died while it awaited an answer; recovery leaves it until it exits. */
  orphanPreserved?: boolean;
  awaitingInput?: { qid: string; question: string; options?: string[]; askedAt: number };
  progressNote?: string;
  pendingApproval?: { id: string | number; kind: string; summary: string; requestedAt: number };
  approvalReason?: 'approval_timeout';
  verify?: {
    command: string;
    exitCode: number | null;
    passed: boolean;
    durationSec: number;
    timedOut: boolean;
  };
  state: JobState;
  stalled?: boolean;
  stalledSince?: number;
  /** The native session started in a job (not a user's own session); only these are deleted with their records. */
  ownSession?: boolean;
  owner?: Owner;
  managerId?: string;
  reserved?: boolean;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
  process?: Owner;
  descendants?: Owner[];
  sessionId?: string;
  reason?: string;
  failureReason?: FailureReason;
  partial?: boolean;
  idempotencyKey?: string;
  error?: string;
  resetAt?: number;
  pauseModel?: string;
  exitCode?: number | null;
  pauseCleared?: boolean;
  manualRequeue?: boolean;
  requeuedFrom?: string;
  followUpOf?: string;
  supersededBy?: string;
  /** Working directory supplied before creating an isolated worktree. */
  originalCwd?: string;
  /** Advisory scheduling record: category, model, pools, commitments and snapshot references. */
  usage?: JobUsage;
  /** Job this one continues from another connector, or `orchestrator` for a hand-off from the launching client (records before the claude connector used `claude`; read both through `handoffSource`). */
  handoffFrom?: string;
  /** The worker job whose nested `agents` server launched this one. */
  parentJobId?: string;
  /** Distinct tool calls counted in this attempt when `maxToolCalls` is set. */
  toolCalls?: number;
  /** Launch preset the job started from; follow-ups and retries keep the name but never reapply it. */
  preset?: string;
  /** Repo-relative paths this job intends to edit (coordination declaration, not a sandbox). */
  ownedPaths?: string[];
  /** Canonical git common directory for `ownedPaths` coordination across worktrees. */
  ownedPathsRepo?: string;
  /** Set at settle when a worktree job changed the main checkout; a warning, not a failure. */
  worktreeEscape?: { changed: string[]; headMoved: boolean };
}

export interface JobEvent {
  pendingApproval?: JobMeta['pendingApproval'] | null;
  approvalReason?: 'approval_timeout';
  reasoning?: string;
  sessionId?: string;
  final?: string;
  error?: string;
  usageLimit?: { resetAt?: number; model?: string };
  /** A tool step began; the manager checks that the approval hook acknowledged this exact step. */
  toolStep?: { conversationId: string; stepIdx: number; state?: string };
  /** Distinct tool call IDs seen in this event (deduplicated per attempt by the supervisor). */
  toolCalls?: string[];
}

export type ConnectorDetectState = 'cli_missing' | 'cli_unusable' | 'needs_login';

export interface UsagePoolSource {
  /** Cache name before the `-usage.json` suffix. */
  readonly cache: string;
  /** Model patterns and windows of the default pool; a `models.json` pool of the same name replaces it. */
  readonly models?: readonly string[];
  readonly windows?: readonly string[];
  /** Flat snapshots need no selector. */
  window?(
    parsed: any,
    key: 'fiveHour' | 'weekly'
  ): { usedPercent: number; resetsAt: number } | undefined;
}

export type UsagePoolLookup = ReadonlyMap<
  string,
  UsagePoolSource & { readonly connectorId: string }
>;

export interface Connector {
  id: string;
  readonly label: string;
  readonly loginHint?: string;
  readonly usagePools?: Readonly<Record<string, UsagePoolSource>>;
  readonly capabilities: ConnectorCapabilities;
  /** A clean exit with no final event fails the job as `no_result` (the CLI died mid-run). */
  readonly requiresResult?: boolean;
  capabilitiesFor?(job: Pick<JobSpec, 'transport'>): ConnectorCapabilities;
  normalizeOptions?(options: Pick<JobSpec, 'model' | 'effort'>): Pick<JobSpec, 'model' | 'effort'>;
  validateLaunch?(
    job: Pick<JobSpec, 'approvals' | 'approvalTimeoutMin'> & Partial<Pick<JobSpec, 'mode'>>
  ): void;
  readonly unsupportedOptions?: Record<string, readonly unknown[]>;
  /** Options unsupported for a specific transport; `['*']` rejects the option regardless of value. */
  unsupportedOptionsFor?(job: Pick<JobSpec, 'transport'>): Record<string, readonly unknown[]>;
  /** The connector has no OS sandbox, so `write` runs shell commands unsandboxed (like `trusted`). */
  readonly unsandboxedWrite?: boolean;
  /** Transport used when neither the call, the environment nor config.json names one. */
  readonly defaultTransport?: 'exec' | 'app-server';
  /**
   * Refresh the usage snapshot at a job edge (about to start / just stopped). Must throttle to one
   * probe per connector per 60 s and reset the normal interval timer. Optional.
   */
  refreshUsage?(): Promise<void>;
  /** `state` explains an unavailable connector: CLI missing, CLI present but unusable, or signed out. */
  detect(options?: { explicit?: boolean }): Promise<{
    available: boolean;
    reason?: string;
    version?: string;
    exe?: string;
    state?: ConnectorDetectState;
  }>;
  models(): Promise<string[]>;
  /** Shared quota scope for a model (omission uses the connector default). Without this hook,
   * model-less quota errors pause the connector and named errors pause that model. */
  quotaPauseScope?(model?: string): string;
  /** Names of the usage pools a pause of this scope covers; absent means all of the connector's pools. */
  quotaPausePools?(scope: string): readonly string[];
  /** Background notifications that do not count as worker progress for stall detection. */
  isNoise?(line: string): boolean;
  /** One-line activity summary for a parsed stdout event. Undefined skips the event. */
  activity?(event: unknown): string | undefined;
  /** Asynchronous preflight run after reserving the job and releasing the machine lock. */
  prepare?(job: Omit<JobSpec, 'prompt'>, signal?: AbortSignal): Promise<void>;
  build(job: JobSpec): {
    exe: string;
    args: string[];
    stdin: string;
    stdinPlan?: StdinPlan;
    env?: NodeJS.ProcessEnv;
  };
  parse(line: string, stream: 'stdout' | 'stderr'): JobEvent | null;
  sandboxDirs(job: JobSpec): string[];
  /** Interactive CLI command that continues a native session; run it in the job's cwd. */
  resumeCommand?(sessionId: string): string;
  /**
   * Delete the CLI's stored conversation for a session that no job record references any more
   * (retention just removed the last one). Best effort; must never throw.
   */
  forgetSession?(sessionId: string): void;
  /**
   * `on-request` approvals arrive through the job folder's approval mailbox (`approval.json`,
   * answered by a committed decision) rather than the worker process (`RunningProcess.respond`).
   */
  readonly approvalMailbox?: boolean;
}
