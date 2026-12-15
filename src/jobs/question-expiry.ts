import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from './store.js';
import { readAnswerFile } from './question-claim.js';
import { decideQuestion, readDecision } from './question-decision.js';

export const QUESTION_EXPIRED_INSTRUCTION =
  'The question expired without an answer. End the turn now with a summary of what is done and the open question. Do not guess. Wait for the orchestrator to answer before continuing.';

/** Retained separately from the live mailbox so interrupt/disposal cannot erase the question. */
export function expireQuestion(dir: string, qid: string): boolean {
  const question = JSON.parse(readFileSync(join(dir, 'question.json'), 'utf8'));
  if (question.id !== qid) return false;
  if (readAnswerFile(join(dir, `answer-${qid}.json`)) !== undefined) return false;
  const winner = decideQuestion(dir, qid, { ...question, kind: 'expired', expiredAt: Date.now() });
  if (winner.kind !== 'expired') return false;
  try {
    atomicWrite(join(dir, 'question-expired.json'), JSON.stringify(winner));
  } catch {
    /* Recovery reads the immutable decision if this compatibility marker cannot be written. */
  }
  return true;
}

export function expiredQuestion(dir: string, recover = true, expectedQid?: string) {
  try {
    let question;
    try {
      question = JSON.parse(readFileSync(join(dir, 'question-expired.json'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Remembered questions survive compatibility-marker failure and mailbox cleanup.
      const remembered = expectedQid ? readDecision(dir, expectedQid) : undefined;
      if (remembered?.kind === 'expired') question = remembered;
      try {
        const current = JSON.parse(readFileSync(join(dir, 'question.json'), 'utf8'));
        const decision = typeof current.id === 'string' ? readDecision(dir, current.id) : undefined;
        if (decision?.kind === 'expired') question = decision;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      for (const file of !question && recover ? readdirSync(dir) : []) {
        const qid = /^question-decision-([a-zA-Z0-9-]+)\.json$/.exec(file)?.[1];
        const decision = qid ? readDecision(dir, qid) : undefined;
        if (decision?.kind === 'expired') {
          question = decision;
          break;
        }
      }
      if (!question) return undefined;
    }
    if (
      typeof question.id !== 'string' ||
      !/^[a-zA-Z0-9-]+$/.test(question.id) ||
      typeof question.question !== 'string' ||
      !Number.isFinite(question.askedAt)
    )
      return undefined;
    return {
      qid: question.id as string,
      question: question.question as string,
      options: Array.isArray(question.options)
        ? (question.options.filter((o: unknown) => typeof o === 'string') as string[])
        : undefined,
      askedAt: question.askedAt as number,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
