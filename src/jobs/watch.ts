import type { JobMeta } from './connector.js';
import type { JobManager } from './manager.js';
import { stdoutActivity } from './activity.js';
import { pauseNote } from './store.js';

export type JobEvent = 'stopped' | 'paused' | 'question' | 'approval';
export interface AnsweredInput {
  qid?: string;
  approvalId?: string | number;
}
// Shared by every manager in this process; independent processes read the same persisted seq.
const deliveries = new Map<string, Set<number>>();
// Events a direct agent_follow call has returned. Separate from claims: a task's claim must not hide a pending question from a poller.
const followed = new Map<string, Set<number>>();
const inputKey = (job: JobMeta) =>
  JSON.stringify([
    job.awaitingInput?.qid,
    job.pendingApproval?.id,
    job.pendingApproval?.requestedAt,
  ]);

/** The input a tool call actually answered; an expired or refused answer answered nothing, so the next watch still sees it. */
export function answeredInput(
  name: string,
  args: { answer?: unknown },
  response: { responded?: boolean; expired?: boolean; qid?: string },
  previous?: JobMeta
): AnsweredInput {
  if (!name.endsWith('agent_answer')) return { qid: response.qid };
  if (response.expired || response.responded === false) return {};
  if (args.answer !== undefined) return { qid: response.qid ?? previous?.awaitingInput?.qid };
  return { qid: response.qid, approvalId: previous?.pendingApproval?.id };
}

export function nextJobEvent(job: JobMeta, answered: AnsweredInput = {}): JobEvent | undefined {
  if (job.state === 'paused') return 'paused';
  if (job.state !== 'queued' && job.state !== 'running') return 'stopped';
  if (job.awaitingInput && job.awaitingInput.qid !== answered.qid) return 'question';
  if (job.pendingApproval && job.pendingApproval.id !== answered.approvalId)
    return job.pendingApproval.kind === 'userInput' ? 'question' : 'approval';
  return undefined;
}

export interface WatchOptions {
  /** Implicit waits have no deadline; explicit follow keeps its bounded maxWaitSec. */
  unlimited?: boolean;
  /** Internal lifecycle synchronization does not deliver an event to the client. */
  observeOnly?: boolean;
  /** Return on pauses or input, ignoring only the question/approval just answered. */
  untilNextEvent?: AnsweredInput;
  /** Explicit follow tool collection; internal waits leave wake markers untouched. */
  markCollected?: boolean;
  /** Direct agent_follow: when it starts or times out, also return, once, a pause or input event another watch claimed. */
  surfaceClaimed?: boolean;
  onProgress?: (message: string) => void;
  /** Internal task reconciliation: this watch reserved an event and is assembling its result. */
  onEvent?: () => void;
  /** Internal task reconciliation: expose a sampler after observation is initialized. */
  onReady?: (sample: () => void) => void;
  signal?: AbortSignal;
  showReasoning?: boolean;
  /** Injectable for tests; production heartbeats never exceed 20 seconds. */
  heartbeatMs?: number;
}

/** A paused job whose quota reset time is known is retried by the queue without any action. */
export const autoRetries = (job: JobMeta) =>
  job.state === 'paused' && job.reason !== 'question_expired' && !job.pauseCleared && !!job.resetAt;

export function progressMessage(
  manager: Pick<JobManager, 'store'> & Partial<Pick<JobManager, 'connectorFor'>>,
  job: JobMeta,
  showReasoning = false
): string {
  // Match agent_status's stdout window, without reading logs that a higher-priority summary replaces.
  let summary = '';
  if (job.reason === 'superseded') {
    summary = `Superseded by ${job.supersededBy ?? 'a replacement job'}`;
  } else if (job.state === 'paused') {
    summary =
      job.reason === 'question_expired'
        ? 'Question expired; use agent_answer or agent_message to resume'
        : (pauseNote(job) ??
          (job.resetAt
            ? `Paused until ${new Date(job.resetAt).toLocaleString()}`
            : 'Paused until the usage limit is reset; reset time unknown'));
  } else if (job.progressNote) {
    summary = job.progressNote;
  } else {
    if (showReasoning) {
      try {
        const reasoning = manager.store.tail(job.id, 'reasoning', 100).trim();
        if (reasoning)
          summary =
            reasoning
              .match(/[^.!?\n]+[.!?]?(?=\s|$)/g)
              ?.pop()
              ?.trim() ?? reasoning;
      } catch {
        /* Older jobs may not have a reasoning file. */
      }
    }
    if (!summary)
      summary = stdoutActivity(manager.connectorFor?.(job.connector), manager.store, job.id);
  }
  const elapsed = Math.max(
    0,
    Math.floor(((job.finishedAt ?? Date.now()) - (job.startedAt ?? job.createdAt)) / 1000)
  );
  const model = (job.model ?? 'default')
    .split('/')
    .pop()!
    .replace(/^gpt-[0-9.]+-/, '')
    .replace(/^gemini-(?:[0-9.]+-)?/, '');
  const identity = `${job.connector} ${job.id} ${model} \u00b7 ${job.label ?? 'job'}`;
  const state =
    job.state === 'paused'
      ? 'paused'
      : job.awaitingInput
        ? 'awaiting answer'
        : job.pendingApproval
          ? job.pendingApproval.kind === 'userInput'
            ? 'awaiting answer'
            : 'awaiting approval'
          : job.stalled && job.state === 'running'
            ? `stalled ${Math.floor((Date.now() - (job.stalledSince ?? Date.now())) / 60000)}m`
            : job.state;
  const suffix = ` | ${state} | ${elapsed}s`;
  const step = (
    summary ||
    (job.state === 'queued' ? 'waiting for slot' : job.state === 'running' ? 'working' : job.state)
  )
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Variation_Selector}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const reserveStep = Math.min(job.reason === 'superseded' ? 60 : 40, step.length) + 3;
  const head =
    identity
      .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Variation_Selector}]+/gu, ' ')
      .slice(0, Math.max(0, 120 - suffix.length - reserveStep)) + suffix;
  return head + ' | ' + step.slice(0, 120 - head.length - 3);
}

/** Who raised a question or approval: the job's label and, for a child job, its parent. */
function originOf(manager: Pick<JobManager, 'store'>, job: JobMeta) {
  let parentLabel: string | undefined;
  if (job.parentJobId)
    try {
      parentLabel = manager.store.get(job.parentJobId).label;
    } catch {
      /* A pruned parent still names its id. */
    }
  return {
    label: job.label,
    ...(job.parentJobId ? { parent: { jobId: job.parentJobId, label: parentLabel } } : {}),
  };
}

/** Wait using store transitions and a heartbeat only; never start or inspect a process here. */
export async function watchJob(
  manager: JobManager,
  jobId: string,
  maxWaitSec = 1800,
  options: WatchOptions = {},
  shutdown?: AbortSignal
) {
  if (!Number.isFinite(maxWaitSec) || maxWaitSec < 0 || maxWaitSec > 7200)
    throw new Error('maxWaitSec must be between 0 and 7200');
  const started = Date.now();
  const signals = [options.signal, shutdown].filter((signal): signal is AbortSignal => !!signal);
  const checkAbort = () => {
    if (signals.some(signal => signal.aborted)) {
      const error = new Error('Job watch cancelled; the job keeps running');
      error.name = 'AbortError';
      throw error;
    }
  };
  checkAbort();
  await manager.initialize();
  checkAbort();
  let unsubscribe = () => {};
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let abort = () => {};
  let approvalKey: string | undefined;
  let input: Pick<JobMeta, 'awaitingInput' | 'pendingApproval'> | undefined;
  let origin: ReturnType<typeof originOf> | undefined;
  let event: JobEvent | undefined;
  let eventState: JobMeta['state'] | undefined;
  let ended = false;
  const deliveryKey = `${manager.store.home}\0${jobId}`;
  const claimed = deliveries.get(deliveryKey) ?? new Set<number>();
  deliveries.set(deliveryKey, claimed);
  const shown = followed.get(deliveryKey) ?? new Set<number>();
  if (options.surfaceClaimed) followed.set(deliveryKey, shown);
  let claimedHere = false;
  let starting = true;
  let seq: number | undefined;
  let alreadyDelivered = false;
  const alreadyFinal = nextJobEvent(manager.store.get(jobId)) === 'stopped';
  const cleanup = () => {
    if (ended) return;
    ended = true;
    unsubscribe();
    clearInterval(heartbeat);
    clearTimeout(deadline);
    for (const signal of signals) signal.removeEventListener('abort', abort);
  };
  let timedOut: boolean;
  try {
    timedOut = await new Promise<boolean>((resolve, reject) => {
      const finish = (timeout: boolean) => {
        cleanup();
        resolve(timeout);
      };
      const sample = (timeout = false) => {
        if (ended) return;
        try {
          checkAbort();
          const job = manager.store.get(jobId);
          approvalKey = inputKey(job);
          options.onProgress?.(progressMessage(manager, job, options.showReasoning));
          if (ended) return; // The callback may cancel the request.
          // Event waits return on every pause; other internal watches may follow automatic retries.
          const nextEvent = options.untilNextEvent;
          const candidate = nextEvent
            ? nextJobEvent(job, nextEvent)
            : !autoRetries(job) && job.state !== 'queued' && job.state !== 'running'
              ? nextJobEvent(job)
              : undefined;
          const currentSeq = job.seq ?? 0;
          // Not in between: one event wakes one of several waiting calls.
          const surfaced =
            !!options.surfaceClaimed &&
            (starting || timeout) &&
            candidate !== 'stopped' &&
            !shown.has(currentSeq);
          if (candidate && (options.observeOnly || !claimed.has(currentSeq) || surfaced)) {
            seq = currentSeq;
            if (!options.observeOnly && !claimed.has(seq)) {
              claimed.add(seq); // Reserve before result assembly yields.
              claimedHere = true;
            }
            if (options.surfaceClaimed) shown.add(seq);
            options.onEvent?.();
            event = candidate;
            eventState = job.state;
            input = { awaitingInput: job.awaitingInput, pendingApproval: job.pendingApproval };
            if (candidate === 'question' || candidate === 'approval')
              origin = originOf(manager, job);
            finish(false);
          } else if (candidate === 'stopped') {
            alreadyDelivered = true;
            finish(false);
          } else if (timeout) finish(true);
          starting = false;
        } catch (error) {
          cleanup();
          reject(error);
        }
      };
      abort = () => {
        try {
          checkAbort();
        } catch (error) {
          cleanup();
          reject(error);
        }
      };
      unsubscribe = manager.onTransition((job, previous) => {
        const nextApproval = inputKey(job);
        if (job.id === jobId && (job.state !== previous || nextApproval !== approvalKey)) sample();
      });
      for (const signal of signals) signal.addEventListener('abort', abort, { once: true });
      heartbeat = setInterval(
        () => sample(),
        Math.min(20000, Math.max(1, options.heartbeatMs ?? 20000))
      );
      if (!options.unlimited) deadline = setTimeout(() => sample(true), maxWaitSec * 1000);
      options.onReady?.(() => sample());
      sample(!options.unlimited && maxWaitSec === 0);
    });
  } finally {
    cleanup();
  }
  let result: Awaited<ReturnType<JobManager['result']>>;
  try {
    result = await manager.result(jobId);
    checkAbort();
  } catch (error) {
    if (seq !== undefined) {
      if (claimedHere) claimed.delete(seq);
      if (options.surfaceClaimed) shown.delete(seq);
    }
    throw error;
  }
  const response = {
    ...result,
    ...input,
    ...origin,
    ...(event ? { event, seq: seq!, state: eventState! } : {}),
    ...(alreadyFinal ? { alreadyFinal: true } : {}),
    ...(alreadyDelivered ? { alreadyDelivered: true } : {}),
    watchedSec: (Date.now() - started) / 1000,
    timedOut,
  };
  if (options.markCollected && !['queued', 'running'].includes(response.state))
    manager.markCollected(jobId);
  return response;
}
