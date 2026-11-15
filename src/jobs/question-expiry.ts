import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from './store.js';
import { readAnswerFile } from './question-claim.js';

export const QUESTION_EXPIRED_INSTRUCTION = 'The question expired without an answer. End the turn now with a summary of what is done and the open question. Do not guess. Wait for the orchestrator to answer before continuing.';

/** Retained separately from the live mailbox so interrupt/disposal cannot erase the question. */
export function expireQuestion(dir: string, qid: string): boolean {
  const question = JSON.parse(readFileSync(join(dir, 'question.json'), 'utf8'));
  if (question.id !== qid) return false;
  if (readAnswerFile(join(dir, `answer-${qid}.json`)) !== undefined) return false;
  atomicWrite(join(dir, 'question-expired.json'), JSON.stringify({ ...question, expiredAt: Date.now() }));
  return true;
}

export function expiredQuestion(dir: string) {
  try {
    const question = JSON.parse(readFileSync(join(dir, 'question-expired.json'), 'utf8'));
    if (typeof question.id !== 'string' || !/^[a-zA-Z0-9-]+$/.test(question.id) ||
      typeof question.question !== 'string' || !Number.isFinite(question.askedAt)) return undefined;
    return { qid: question.id as string, question: question.question as string,
      options: Array.isArray(question.options) ? question.options.filter((o: unknown) => typeof o === 'string') as string[] : undefined,
      askedAt: question.askedAt as number };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
