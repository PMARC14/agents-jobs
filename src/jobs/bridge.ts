import { linkSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { JobMeta } from './connector.js';
import type { JobStore } from './store.js';
import { expireQuestion, expiredQuestion } from './question-expiry.js';
import { decideQuestion, decisionPath } from './question-decision.js';
import { readAnswerFile } from './question-claim.js';

/** Default wait of a question whose claim file is missing (matches the bridge's default timeout). */
export const LEGACY_QUESTION_MS = 1_800_000;
/** Safety-net full scan interval when the job folder's mtimeNs appears unchanged. */
export const BRIDGE_FULL_CHECK_MS = 5000;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** One sampler per worker. Unchanged folders skip question and expiry reads until the 5 s fallback. */
export function bridgeSampler(
  store: JobStore,
  job: JobMeta,
  recoverExpired = false,
  now: () => number = Date.now
) {
  let questionStamp = '';
  let noteStamp = '';
  let recoveryStamp: bigint | undefined;
  let lastFullCheck = -Infinity;
  // When the observed question's claim runs out; an abandoned mailbox must not advertise forever.
  let deadline = Infinity;
  return () => {
    let changed = false;
    const dir = store.dir(job.id);
    const currentNow = now();
    // A question can appear, expire and disappear between samples. Recover on directory
    // changes, including before the first observation, without rescanning idle jobs.
    const stamp = statSync(dir, { bigint: true, throwIfNoEntry: false })?.mtimeNs;
    const dirChanged =
      recoveryStamp === undefined || stamp === undefined || stamp !== recoveryStamp;
    const dueFullCheck =
      recoverExpired || dirChanged || currentNow - lastFullCheck >= BRIDGE_FULL_CHECK_MS;
    if (dueFullCheck) {
      const expired = expiredQuestion(dir, true, job.awaitingInput?.qid);
      if (expired) {
        recoveryStamp = stamp;
        lastFullCheck = currentNow;
        const expiredChanged =
          job.reason !== 'question_expired' || job.awaitingInput?.qid !== expired.qid;
        job.reason = 'question_expired';
        job.awaitingInput = expired;
        job.resetAt = undefined;
        return expiredChanged;
      }
      const questionPath = join(dir, 'question.json');
      try {
        const info = statSync(questionPath);
        const qStamp = `${info.mtimeMs}:${info.size}`;
        if (qStamp !== questionStamp) {
          const question = JSON.parse(readFileSync(questionPath, 'utf8'));
          if (
            typeof question.id !== 'string' ||
            !/^[a-zA-Z0-9-]+$/.test(question.id) ||
            typeof question.question !== 'string' ||
            !Number.isFinite(question.askedAt)
          )
            throw new Error('question.json requires id, question and askedAt');
          questionStamp = qStamp;
          deadline = question.askedAt + LEGACY_QUESTION_MS;
          try {
            const claim = JSON.parse(readFileSync(join(dir, 'question.lock'), 'utf8'));
            if (
              claim.id === question.id &&
              Number.isFinite(claim.ts) &&
              Number.isFinite(claim.timeoutMs)
            )
              deadline = claim.ts + claim.timeoutMs;
          } catch {
            /* A mailbox without a claim uses the default timeout. */
          }
          if (question.timeoutAction === 'decline') deadline = Infinity;
          if (readAnswerFile(join(dir, `answer-${question.id}.json`)) === undefined) {
            job.stalled = false;
            job.stalledSince = undefined;
            job.awaitingInput = {
              qid: question.id,
              question: question.question.slice(0, 500),
              options: Array.isArray(question.options)
                ? question.options
                    .filter((option: unknown) => typeof option === 'string')
                    .slice(0, 50)
                    .map((option: string) => option.slice(0, 500))
                : undefined,
              askedAt: question.askedAt,
            };
            changed = true;
          }
        }
        if (job.awaitingInput) {
          if (readAnswerFile(join(dir, `answer-${job.awaitingInput.qid}.json`)) !== undefined) {
            job.awaitingInput = undefined;
            changed = true;
          } else if (currentNow >= deadline && expireQuestion(dir, job.awaitingInput.qid)) {
            job.awaitingInput = expiredQuestion(dir);
            job.reason = 'question_expired';
            job.resetAt = undefined;
            changed = true;
          }
        }
      } catch (error) {
        if (!missing(error)) throw error;
        questionStamp = '';
        if (job.awaitingInput) {
          job.awaitingInput = undefined;
          changed = true;
        }
      }
      recoveryStamp = stamp;
      lastFullCheck = currentNow;
    } else if (
      job.awaitingInput &&
      currentNow >= deadline &&
      expireQuestion(dir, job.awaitingInput.qid)
    ) {
      job.awaitingInput = expiredQuestion(dir);
      job.reason = 'question_expired';
      job.resetAt = undefined;
      changed = true;
    }
    try {
      const info = statSync(store.path(job.id, 'notes'));
      const nStamp = `${info.mtimeMs}:${info.size}`;
      if (nStamp !== noteStamp) {
        noteStamp = nStamp;
        const line = store.tail(job.id, 'notes', 2).trim().split('\n').pop();
        if (line) {
          try {
            const note = JSON.parse(line).note;
            if (typeof note === 'string') {
              job.progressNote = note
                .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 80);
              changed = true;
            }
          } catch {
            /* An append in flight is retried on the next size change. */
          }
        }
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
    return changed;
  };
}

/** Optional expected qid prevents a delayed elicitation response answering a newer question. */
export function answerBridge(store: JobStore, job: JobMeta, answer: string, expectedQid?: string) {
  if (!answer.trim()) throw new Error('answer must not be blank');
  if (!job.awaitingInput) throw new Error('No pending question for this running job');
  const { qid } = job.awaitingInput;
  if (expectedQid !== undefined && expectedQid !== qid)
    throw new Error('inputResponses key does not match the pending question');
  if (expiredQuestion(store.dir(job.id))) throw new Error('Question expired; no answer delivered');
  let question;
  try {
    question = JSON.parse(readFileSync(join(store.dir(job.id), 'question.json'), 'utf8'));
  } catch (error) {
    if (!missing(error)) throw error;
    job.awaitingInput = undefined;
    throw new Error('Question expired; no answer delivered');
  }
  if (question.id !== qid) throw new Error('question changed before answer was delivered');
  publishAnswer(store.dir(job.id), qid, answer);
  job.awaitingInput = undefined;
}

/**
 * First writer wins: the complete answer is written to a temp file and hard-linked to its final
 * name, which fails with EEXIST if an answer is already there. An identical answer is an
 * idempotent retry; a different one is an error, so the worker never sees an answer that was
 * replaced after (or while) it was read.
 */
export function publishAnswer(dir: string, qid: string, answer: string): void {
  const existingAnswer = readAnswerFile(join(dir, `answer-${qid}.json`));
  if (existingAnswer !== undefined && existingAnswer !== answer)
    throw new Error('A different answer was already delivered for this question');
  const winner = decideQuestion(dir, qid, { kind: 'answer', answer, answeredAt: Date.now() });
  if (winner.kind === 'expired') throw new Error('Question expired; no answer delivered');
  if (winner.answer !== answer)
    throw new Error('A different answer was already delivered for this question');
  // Compatibility readers can use the old mailbox; the committed decision is authoritative.
  try {
    linkSync(decisionPath(dir, qid), join(dir, `answer-${qid}.json`));
  } catch {
    /* A committed answer remains readable even if the compatibility link cannot be made. */
  }
}
