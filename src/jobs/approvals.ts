import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from './store.js';
import { tryAcquireMutex, tryAcquireMutexSync } from './lock.js';
import type { JobMeta } from './connector.js';
import type { ApprovalDecision } from './stdin.js';
import { publishAnswer } from './bridge.js';
import { readAnswerFile, TRANSIENT_FS_CODES } from './question-claim.js';

/**
 * Whether the hook acknowledged a step: true or false when hook-seen could be read (a missing file
 * is false), undefined when it stayed locked, which says nothing about the hook.
 */
export function hookAcknowledged(
  path: string,
  key: string,
  read: (file: string) => string = file => readFileSync(file, 'utf8')
): boolean | undefined {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return read(path).split(/\r?\n/).includes(key);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (code === 'ENOENT') return false;
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(code)) return undefined;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  return undefined;
}

export interface ApprovalMailbox {
  id: string;
  kind: string;
  summary: string;
  requestedAt: number;
  timeoutMs: number;
  timedOut?: boolean;
}

export const approvalAnswerPath = (dir: string, id: string) =>
  join(dir, `answer-approval-${id}.json`);
export function readApproval(dir: string): ApprovalMailbox | undefined {
  try {
    const value = JSON.parse(readFileSync(join(dir, 'approval.json'), 'utf8'));
    if (
      typeof value.id !== 'string' ||
      !/^[a-zA-Z0-9-]+$/.test(value.id) ||
      !['commandExecution', 'fileChange', 'permissions'].includes(value.kind) ||
      typeof value.summary !== 'string' ||
      !Number.isFinite(value.requestedAt) ||
      !Number.isFinite(value.timeoutMs) ||
      value.timeoutMs <= 0
    )
      throw new Error('Invalid approval mailbox');
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function readApprovalSafe(
  dir: string
): { ok: true; value: ApprovalMailbox | undefined } | { ok: false } {
  try {
    return { ok: true, value: readApproval(dir) };
  } catch (error) {
    // A transient read or half-written file means no change this tick; the next sample retries.
    if (
      error instanceof SyntaxError ||
      TRANSIENT_FS_CODES.includes((error as NodeJS.ErrnoException).code ?? '')
    )
      return { ok: false };
    throw error;
  }
}

/**
 * Approvals this process already withdrew, per job folder. Releasing the sampler's own probe of
 * `approval.lock` closes asynchronously, so an immediate second sample can see the lock as held by
 * the dead publisher; this keeps a withdrawn approval from being revived if its removal failed.
 */
const withdrawn = new Map<string, Set<string>>();
const withdrawnKey = (approval: ApprovalMailbox) => `${approval.id}@${approval.requestedAt}`;

export function sampleApproval(dir: string, job: JobMeta): boolean {
  const first = readApprovalSafe(dir);
  if (!first.ok) return false;
  const approval = first.value;
  const previous = JSON.stringify([job.pendingApproval, job.approvalReason]);
  const cleared = withdrawn.get(dir);
  if (cleared && !approval) withdrawn.delete(dir);
  if (approval && cleared?.has(withdrawnKey(approval))) {
    try {
      rmSync(join(dir, 'approval.json'), { force: true });
    } catch {
      /* A later sample retries removal while pendingApproval stays cleared. */
    }
    job.pendingApproval = undefined;
    return previous !== JSON.stringify([job.pendingApproval, job.approvalReason]);
  }
  const apply = (current: ApprovalMailbox | undefined, held: boolean) => {
    const answered = current && readAnswerFile(approvalAnswerPath(dir, current.id)) !== undefined;
    if (answered) {
      job.pendingApproval = undefined;
    } else if (
      current?.timedOut ||
      (held && current && Date.now() >= current.requestedAt + current.timeoutMs)
    ) {
      job.pendingApproval = undefined;
      job.approvalReason = 'approval_timeout';
      job.reason = 'approval_timeout';
    } else if (current && held) {
      const { id, kind, summary, requestedAt } = current;
      job.pendingApproval = { id, kind, summary, requestedAt };
      job.stalled = false;
      job.stalledSince = undefined;
    } else {
      if (current) {
        // Publisher released the mutex without answering or timing out: withdraw the dead prompt.
        const key = withdrawnKey(current);
        withdrawn.set(dir, (withdrawn.get(dir) ?? new Set<string>()).add(key));
        try {
          rmSync(join(dir, 'approval.json'), { force: true });
        } catch {
          /* A later sample retries removal while pendingApproval stays cleared. */
        }
      }
      job.pendingApproval = undefined;
    }
  };
  const answered = approval && readAnswerFile(approvalAnswerPath(dir, approval.id)) !== undefined;
  if (!approval || answered || approval.timedOut) {
    apply(approval, false);
  } else {
    const mutex = tryAcquireMutexSync(join(dir, 'approval.lock'), dir);
    if (!mutex) apply(approval, true);
    else {
      try {
        const current = readApprovalSafe(dir);
        if (!current.ok) return false;
        apply(current.value, false);
      } finally {
        void mutex.release();
      }
    }
  }
  return previous !== JSON.stringify([job.pendingApproval, job.approvalReason]);
}

export function answerApproval(dir: string, id: string | number, decision: ApprovalDecision) {
  const approval = readApproval(dir);
  if (
    !approval ||
    approval.id !== id ||
    approval.timedOut ||
    Date.now() >= approval.requestedAt + approval.timeoutMs
  )
    throw new Error('Approval expired; no decision delivered');
  publishAnswer(dir, `approval-${id}`, decision);
}

/** Quick while an answer may come at once, then slower: a person or a busy orchestrator can take many minutes. */
const QUICK_POLL_MS = 100;
const SLOW_POLL_MS = 500;
const QUICK_POLL_FOR_MS = 10_000;

export type ApprovalKind = 'commandExecution' | 'fileChange' | 'permissions';
export type ApprovalResult = { allow: true } | { allow: false; reason: string };

/**
 * Worker side of the approval mailbox: queue behind other approvals of this job, publish
 * `approval.json`, and wait for the orchestrator's committed decision, the deadline, or the job
 * stopping. Used by the agy hook and the Claude bridge's permission-prompt tool.
 */
export async function requestApproval(
  dir: string,
  call: { kind: ApprovalKind; summary: string },
  timeoutMs: number,
  stillRunning: () => boolean,
  sleepMs: (ms: number) => Promise<unknown> = ms => new Promise(done => setTimeout(done, ms)),
  signal?: AbortSignal
): Promise<ApprovalResult> {
  const cancelled: ApprovalResult = { allow: false, reason: 'Permission prompt cancelled' };
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid approval timeout');
  let deadline = Date.now() + timeoutMs; // bounds only the wait for the lock until it is held
  let waitingSince = Date.now();
  const sleep = () => {
    const poll = Date.now() - waitingSince < QUICK_POLL_FOR_MS ? QUICK_POLL_MS : SLOW_POLL_MS;
    return sleepMs(Math.min(poll, Math.max(1, deadline - Date.now())));
  };
  let mutex;
  while (!(mutex = await tryAcquireMutex(join(dir, 'approval.lock'), dir))) {
    if (signal?.aborted) return cancelled;
    if (Date.now() >= deadline)
      return { allow: false, reason: 'Approval timed out waiting for another approval' };
    if (!stillRunning()) return { allow: false, reason: 'Job is no longer running' };
    await sleep();
  }
  try {
    // The approval's own deadline starts once it holds the lock, not while it queued.
    waitingSince = Date.now();
    deadline = waitingSince + timeoutMs;
    const approval = {
      id: randomUUID(),
      kind: call.kind,
      summary: call.summary,
      requestedAt: Date.now(),
      timeoutMs: Math.max(1, deadline - Date.now()),
    };
    atomicWrite(join(dir, 'approval.json'), JSON.stringify(approval));
    const answerPath = approvalAnswerPath(dir, approval.id);
    const result = (decision: string): ApprovalResult =>
      decision === 'accept' || decision === 'acceptForSession'
        ? { allow: true }
        : { allow: false, reason: `Orchestrator decision: ${decision}` };
    while (true) {
      const decision = readAnswerFile(answerPath);
      if (decision !== undefined) return result(decision);
      if (signal?.aborted) {
        // The caller gave up: withdraw the request so the job stops reporting it as pending.
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            if (readApproval(dir)?.id === approval.id)
              rmSync(join(dir, 'approval.json'), { force: true });
            break;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code ?? '';
            if (!['EBUSY', 'EPERM', 'EACCES'].includes(code) || attempt === 4) break;
            await sleepMs(50 * (attempt + 1));
          }
        }
        return cancelled;
      }
      if (!stillRunning()) return { allow: false, reason: 'Job is no longer running' };
      if (Date.now() >= deadline) {
        // An answer accepted at the last moment still wins.
        const last = readAnswerFile(answerPath);
        if (last !== undefined) return result(last);
        atomicWrite(join(dir, 'approval.json'), JSON.stringify({ ...approval, timedOut: true }));
        return { allow: false, reason: 'Approval timed out' };
      }
      await sleep();
    }
  } finally {
    await mutex.release();
  }
}
