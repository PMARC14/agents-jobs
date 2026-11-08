import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JobMeta } from './connector.js';
import type { ApprovalDecision } from './stdin.js';
import { publishAnswer } from './bridge.js';
import { readAnswerFile, TRANSIENT_FS_CODES } from './question-claim.js';

/**
 * Whether the hook acknowledged a step: true or false when hook-seen could be read (a missing file
 * is false), undefined when it stayed locked, which says nothing about the hook.
 */
export function hookAcknowledged(path: string, key: string, read: (file: string) => string = file => readFileSync(file, 'utf8')): boolean | undefined {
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

export function sampleApproval(dir: string, job: JobMeta): boolean {
  let approval: ApprovalMailbox | undefined;
  try {
    approval = readApproval(dir);
  } catch (error) {
    // A transient read or half-written file means no change this tick; the next sample retries.
    if (
      error instanceof SyntaxError ||
      TRANSIENT_FS_CODES.includes((error as NodeJS.ErrnoException).code ?? '')
    )
      return false;
    throw error;
  }
  const previous = JSON.stringify([job.pendingApproval, job.approvalReason]);
  const answered = approval && readAnswerFile(approvalAnswerPath(dir, approval.id)) !== undefined;
  if (answered) {
    job.pendingApproval = undefined;
  } else if (
    approval &&
    (approval.timedOut || Date.now() >= approval.requestedAt + approval.timeoutMs)
  ) {
    job.pendingApproval = undefined;
    job.approvalReason = 'approval_timeout';
    job.reason = 'approval_timeout';
  } else if (approval) {
    const { id, kind, summary, requestedAt } = approval;
    job.pendingApproval = { id, kind, summary, requestedAt };
    job.stalled = false;
    job.stalledSince = undefined;
  } else {
    job.pendingApproval = undefined;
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
