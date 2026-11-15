import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { JobSpec } from '../jobs/connector.js';
import { TRANSIENT_FS_CODES } from '../jobs/question-claim.js';

const MAX_INPUT = 1024 * 1024;
const META_RETRY_MS = 1000;
const RUNNING_CHECK_MS = 2000;
/**
 * One `<conversationId>:<stepIdx>` line per handled on-request call, appended in the job folder
 * before the decision; the connector fails a job whose tool step has no matching line.
 */
export const HOOK_MARKER = 'hook-seen';

/** Reads stdin to EOF. Keeps at most MAX_INPUT + 1 characters but always keeps draining. */
async function readStdin(): Promise<string> {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) if (raw.length <= MAX_INPUT) raw += chunk;
  return raw;
}

type Meta = JobSpec & { state: string; reserved?: boolean };
const sleepMs = (ms: number) => new Promise(done => setTimeout(done, ms));
const isRunning = (job: Meta) => job.state === 'running' || (job.state === 'queued' && !!job.reserved);

/** Reads meta.json, retrying transient errors (Windows scanners, partial writes) for about a second. */
async function readMeta(path: string): Promise<{ job?: Meta; error?: unknown }> {
  const until = Date.now() + META_RETRY_MS;
  while (true) {
    try {
      return { job: JSON.parse(readFileSync(path, 'utf8')) as Meta };
    } catch (error) {
      const transient =
        error instanceof SyntaxError ||
        TRANSIENT_FS_CODES.includes((error as NodeJS.ErrnoException).code ?? '');
      if (!transient || Date.now() >= until) return { error };
      await sleepMs(50);
    }
  }
}

/**
 * PreToolUse handler. `input` is the already-read stdin when a shim read it; otherwise it is read
 * here. Every path reads stdin to EOF first, so the writer never sees EPIPE.
 */
export async function main(input?: string) {
  // agy reads empty output as "no opinion" but an empty object as a deny.
  const print = (value: object) => {
    if (Object.keys(value).length) process.stdout.write(JSON.stringify(value) + '\n');
  };
  const raw = input ?? (await readStdin());
  const { AGENT_JOB_ID: id, AGENTS_JOBS_HOME: home } = process.env;
  // Machine-wide fast path: no mailbox locks, process probes or server imports.
  if (!id || !home) {
    print({});
    return;
  }
  // Deny only once the job is known to be an on-request job; before that every failure is no opinion.
  let owned = false;
  try {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) return;
    const dir = join(resolve(home), 'jobs', id);
    const metaPath = join(dir, 'meta.json');
    const marker = join(dir, HOOK_MARKER);
    const read = await readMeta(metaPath);
    if (!read.job) {
      // Deny only a job already confirmed on-request by an earlier handled call; otherwise no-op.
      if (existsSync(marker))
        print({ decision: 'deny', reason: `agents-jobs hook: cannot read job metadata: ${String(read.error)}` });
      else print({});
      return;
    }
    const job = read.job;
    if (job.approvals !== 'on-request') {
      print({});
      return;
    }
    owned = job.id === id && job.connector === 'agy';
    if (!owned) return;
    // Acknowledge this exact step before deciding, so a slow or denied approval still counts.
    let key = ':';
    try {
      const payload = JSON.parse(raw) as { conversationId?: unknown; stepIdx?: unknown };
      key = `${typeof payload.conversationId === 'string' ? payload.conversationId : ''}:${typeof payload.stepIdx === 'number' ? payload.stepIdx : -1}`;
    } catch { /* malformed input is denied below; the step key stays blank */ }
    appendFileSync(marker, `${key}\n`);
    // The child can call a hook before asynchronous process identity capture marks it running.
    if (!isRunning(job)) throw new Error('Job is not running');
    if (raw.length > MAX_INPUT) throw new Error('Hook input exceeds 1 MiB');
    const { classifyAgyCall } = await import('./agy-policy.js');
    const call = classifyAgyCall(job, JSON.parse(raw));
    if (call.allowed) {
      print({ decision: 'allow' });
      return;
    }
    const { randomUUID } = await import('node:crypto');
    const { atomicWrite } = await import('../jobs/store.js');
    const { tryAcquireMutexSync } = await import('../jobs/lock.js');
    const { readAnswerFile } = await import('../jobs/question-claim.js');
    const { approvalAnswerPath } = await import('../jobs/approvals.js');
    const timeoutMs = (job.approvalTimeoutMin ?? 30) * 60000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid approval timeout');
    // Cheap liveness check, at most every RUNNING_CHECK_MS; read errors count as still running.
    let lastCheck = Date.now();
    const stillRunning = () => {
      if (Date.now() - lastCheck < RUNNING_CHECK_MS) return true;
      lastCheck = Date.now();
      try {
        return isRunning(JSON.parse(readFileSync(metaPath, 'utf8')) as Meta);
      } catch {
        return true;
      }
    };
    let deadline = Date.now() + timeoutMs; // bounds only the wait for the lock until it is held
    const sleep = () =>
      sleepMs(Math.min(100, Math.max(1, deadline - Date.now())));
    let mutex;
    while (!(mutex = tryAcquireMutexSync(join(dir, 'approval.lock'), dir))) {
      if (Date.now() >= deadline) {
        print({ decision: 'deny', reason: 'Approval timed out waiting for another approval' });
        return;
      }
      if (!stillRunning()) {
        print({ decision: 'deny', reason: 'Job is no longer running' });
        return;
      }
      await sleep();
    }
    try {
      // The approval's own deadline starts once it holds the lock, not while it queued.
      deadline = Date.now() + timeoutMs;
      const approval = {
        id: randomUUID(),
        kind: call.kind,
        summary: call.summary,
        requestedAt: Date.now(),
        timeoutMs: Math.max(1, deadline - Date.now()),
      };
      atomicWrite(join(dir, 'approval.json'), JSON.stringify(approval));
      const answerPath = approvalAnswerPath(dir, approval.id);
      const respond = (decision: string) => {
        if (decision === 'accept' || decision === 'acceptForSession') print({ decision: 'allow' });
        else print({ decision: 'deny', reason: `Orchestrator decision: ${decision}` });
      };
      while (true) {
        const decision = readAnswerFile(answerPath);
        if (decision !== undefined) {
          respond(decision);
          return;
        }
        if (!stillRunning()) {
          print({ decision: 'deny', reason: 'Job is no longer running' });
          return;
        }
        if (Date.now() >= deadline) {
          // An answer accepted at the last moment still wins.
          const last = readAnswerFile(answerPath);
          if (last !== undefined) {
            respond(last);
            return;
          }
          atomicWrite(join(dir, 'approval.json'), JSON.stringify({ ...approval, timedOut: true }));
          print({ decision: 'deny', reason: 'Approval timed out' });
          return;
        }
        await sleep();
      }
    } finally {
      await mutex.release();
    }
  } catch (error) {
    if (owned) print({ decision: 'deny', reason: `agents-jobs hook: ${String(error)}` });
  }
}
