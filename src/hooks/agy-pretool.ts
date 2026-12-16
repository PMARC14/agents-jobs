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
const isRunning = (job: Meta) =>
  job.state === 'running' || (job.state === 'queued' && !!job.reserved);

/** Reads meta.json, retrying transient errors (Windows scanners, partial writes) for about a second. */
async function readMeta(path: string, id: string): Promise<{ job?: Meta; error?: unknown }> {
  const until = Date.now() + META_RETRY_MS;
  while (true) {
    try {
      const job = JSON.parse(readFileSync(path, 'utf8')) as Meta | null;
      // Any other shape cannot be evaluated, so the caller denies. The installed shim applies the same rule.
      const valid =
        !!job &&
        typeof job === 'object' &&
        !Array.isArray(job) &&
        job.id === id &&
        [job.connector, job.mode, job.approvals].every(field => typeof field === 'string');
      return valid
        ? { job: job as Meta }
        : { error: new Error('job metadata is not a valid record') };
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
  // The job is identified by its environment. Once its record exists, any failure to evaluate the
  // policy is a deny (fail closed); only a malformed ID or an absent record is no opinion.
  try {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) return;
    const dir = join(resolve(home), 'jobs', id);
    const metaPath = join(dir, 'meta.json');
    const marker = join(dir, HOOK_MARKER);
    const read = await readMeta(metaPath, id);
    if (!read.job) {
      // No record and no marker: a stale ID or a pruned job, so no opinion. Anything else is a deny.
      const absent =
        (read.error as NodeJS.ErrnoException)?.code === 'ENOENT' && !existsSync(marker);
      if (!absent)
        print({
          decision: 'deny',
          reason: `agents-jobs hook: cannot read job metadata: ${String(read.error)}`,
        });
      return;
    }
    const job = read.job;
    // Read jobs never reach other MCP servers, whatever their approval setting. A call that cannot
    // be classified (oversized or malformed) is denied rather than allowed.
    const readDenied = async (alsoShellEdit = false) => {
      if (job.mode !== 'read' || job.connector !== 'agy' || job.id !== id) return false;
      let call: { name?: unknown; args?: unknown } | undefined;
      try {
        call = (JSON.parse(raw) as { toolCall?: typeof call }).toolCall;
      } catch {
        /* unclassifiable */
      }
      const { isOtherMcpCall, isReadModeForbidden } = await import('./agy-policy.js');
      const readJob = !!job.readableJobs?.length;
      if (!call || typeof call.name !== 'string') return true;
      const args = (call.args && typeof call.args === 'object' ? call.args : {}) as Record<
        string,
        unknown
      >;
      return (
        isOtherMcpCall(call.name, args, readJob) ||
        (alsoShellEdit && isReadModeForbidden(call.name, args, readJob))
      );
    };
    const READ_DENY = {
      decision: 'deny',
      reason:
        'agents-jobs: read jobs cannot run commands or edit files, and can call only the worker bridge, not other MCP servers',
    };
    if (job.approvals !== 'on-request') {
      print((await readDenied()) ? READ_DENY : {});
      return;
    }
    if (job.id !== id || job.connector !== 'agy') return;
    // Acknowledge this exact step before deciding, so a slow or denied approval still counts.
    let key = ':';
    try {
      const payload = JSON.parse(raw) as { conversationId?: unknown; stepIdx?: unknown };
      key = `${typeof payload.conversationId === 'string' ? payload.conversationId : ''}:${typeof payload.stepIdx === 'number' ? payload.stepIdx : -1}`;
    } catch {
      /* malformed input is denied below; the step key stays blank */
    }
    appendFileSync(marker, `${key}\n`, { mode: 0o600 });
    // On-request approvals can never grant a read job a shell or an edit.
    if (await readDenied(true)) {
      print(READ_DENY);
      return;
    }
    // The child can call a hook before asynchronous process identity capture marks it running.
    if (!isRunning(job)) throw new Error('Job is not running');
    if (raw.length > MAX_INPUT) throw new Error('Hook input exceeds 1 MiB');
    const { classifyAgyCall } = await import('./agy-policy.js');
    const call = classifyAgyCall(job, JSON.parse(raw));
    if (call.allowed) {
      print({ decision: 'allow' });
      return;
    }
    const { requestApproval } = await import('../jobs/approvals.js');
    type ApprovalKind = import('../jobs/approvals.js').ApprovalKind;
    const timeoutMs = (job.approvalTimeoutMin ?? 30) * 60000;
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
    const outcome = await requestApproval(
      dir,
      call as { kind: ApprovalKind; summary: string },
      timeoutMs,
      stillRunning,
      sleepMs
    );
    print(outcome.allow ? { decision: 'allow' } : { decision: 'deny', reason: outcome.reason });
  } catch (error) {
    print({ decision: 'deny', reason: `agents-jobs hook: ${String(error)}` });
  }
}
