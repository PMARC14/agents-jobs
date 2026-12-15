import { linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export type QuestionDecision =
  | { kind: 'answer'; answer: string; answeredAt: number }
  | {
      kind: 'expired';
      id: string;
      question: string;
      askedAt: number;
      options?: string[];
      expiredAt: number;
    };

export const decisionPath = (dir: string, qid: string) =>
  join(dir, `question-decision-${qid}.json`);

export function readDecision(dir: string, qid: string): QuestionDecision | undefined {
  try {
    const decision = JSON.parse(readFileSync(decisionPath(dir, qid), 'utf8'));
    if (decision.kind === 'answer' && typeof decision.answer === 'string') return decision;
    if (
      decision.kind === 'expired' &&
      decision.id === qid &&
      typeof decision.question === 'string' &&
      Number.isFinite(decision.askedAt)
    )
      return decision;
    throw new Error('Invalid question decision');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The complete winning answer or expiry is immutable, including across processes and crashes. */
export function decideQuestion(
  dir: string,
  qid: string,
  proposed: QuestionDecision
): QuestionDecision {
  const final = decisionPath(dir, qid);
  const temp = `${final}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(proposed), { flag: 'wx', mode: 0o600 });
  try {
    try {
      linkSync(temp, final);
      return proposed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const winner = readDecision(dir, qid);
      if (!winner) throw new Error('Question decision disappeared');
      return winner;
    }
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      /* A leftover temporary file is not a decision. */
    }
  }
}
