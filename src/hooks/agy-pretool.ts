import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { JobSpec } from '../jobs/connector.js';

export async function main() {
  const print = (value: object) => process.stdout.write(JSON.stringify(value) + '\n');
  const { AGENT_JOB_ID: id, AGENT_JOBS_HOME: home } = process.env;
  // Machine-wide fast path: no mailbox locks, process probes or server imports.
  if (!id || !home) {
    print({});
    return;
  }
  try {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error('Invalid AGENT_JOB_ID');
    const dir = join(resolve(home), 'jobs', id);
    const job = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as JobSpec & {
      state: string;
      reserved?: boolean;
    };
    if (job.approvals !== 'on-request') {
      print({});
      return;
    }
    // The child can call a hook before asynchronous process identity capture marks it running.
    if (
      job.id !== id ||
      job.connector !== 'agy' ||
      !(job.state === 'running' || (job.state === 'queued' && job.reserved))
    )
      throw new Error('Job is not running');
    let raw = '';
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (raw.length > 1024 * 1024) throw new Error('Hook input exceeds 1 MiB');
    }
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
    const deadline = Date.now() + timeoutMs;
    const sleep = () =>
      new Promise(done => setTimeout(done, Math.min(100, Math.max(1, deadline - Date.now()))));
    let mutex;
    while (!(mutex = tryAcquireMutexSync(join(dir, 'approval.lock'), dir))) {
      if (Date.now() >= deadline) {
        print({ decision: 'deny', reason: 'Approval timed out waiting for another approval' });
        return;
      }
      await sleep();
    }
    try {
      const approval = {
        id: randomUUID(),
        kind: call.kind,
        summary: call.summary,
        requestedAt: Date.now(),
        timeoutMs: Math.max(1, deadline - Date.now()),
      };
      atomicWrite(join(dir, 'approval.json'), JSON.stringify(approval));
      while (true) {
        const decision = readAnswerFile(approvalAnswerPath(dir, approval.id));
        if (decision !== undefined) {
          if (decision === 'accept' || decision === 'acceptForSession')
            print({ decision: 'allow' });
          else print({ decision: 'deny', reason: `Orchestrator decision: ${decision}` });
          return;
        }
        if (Date.now() >= deadline) {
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
    print({ decision: 'deny', reason: `agent-jobs hook: ${String(error)}` });
  }
}
