import { statSync } from 'node:fs';
import type { JobMeta } from './connector.js';
import { readConfig } from './config.js';
import { gitGroup } from './worktree.js';

/** Hand-off summaries between connectors and between the orchestrator (any MCP client driving the jobs) and a worker. */

/** `handoffFrom` value of a hand-off from the orchestrator (the client launching the job). */
export const ORCHESTRATOR = 'orchestrator';

/**
 * Where a job's `handoffFrom` points. Failover records hold a job ID (a UUID). Records written before the
 * claude connector existed hold the literal `claude` for a Claude Code hand-off; that is never a job ID,
 * so it is read as the orchestrator, not as the claude connector.
 */
export function handoffSource(
  handoffFrom?: string
): { kind: 'orchestrator' } | { kind: 'job'; jobId: string } | undefined {
  if (!handoffFrom) return undefined;
  return handoffFrom === ORCHESTRATOR || handoffFrom === 'claude'
    ? { kind: 'orchestrator' }
    : { kind: 'job', jobId: handoffFrom };
}

export const FAILOVER_LIMIT = 4096;
export const CLAUDE_LIMIT = 2048;

const clip = (text: string, max: number, fromEnd = false) => {
  const value = text.trim();
  if (value.length <= max) return value;
  return fromEnd ? `…${value.slice(value.length - max + 1)}` : `${value.slice(0, max - 1)}…`;
};

/** Changed files in the job's directory from `git status` and, for worktrees, commits since the base. Never throws. */
export async function changedFiles(
  job: Pick<JobMeta, 'cwd' | 'worktree'>,
  home = readConfig().home
): Promise<string[]> {
  const files = new Set<string>();
  try {
    const group = await gitGroup(job.cwd, home, { timeoutMs: 15000 });
    const status = await group.text(job.cwd, 'status', '--porcelain', '-uall');
    for (const line of status.split(/\r?\n/)) if (line.trim()) files.add(line.trim());
    if (job.worktree?.baseSha) {
      const committed = await group.text(
        job.cwd,
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--name-status',
        job.worktree.baseSha,
        'HEAD'
      );
      for (const line of committed.split(/\r?\n/))
        if (line.trim()) files.add(line.trim().replace(/\s+/g, ' '));
    }
  } catch {
    /* Not a repository, or git unavailable: no file list. */
  }
  return [...files];
}

const fileLines = (files: string[], max: number) => {
  let out = '';
  let shown = 0;
  for (const file of files) {
    if (out.length + file.length + 1 > max) break;
    out += `${file}\n`;
    shown++;
  }
  return `${out.trimEnd()}${shown < files.length ? `\n… ${files.length - shown} more` : ''}`;
};

export interface JobHandoffInput {
  job: JobMeta;
  prompt: string;
  final: string;
  notes: string;
  files: string[];
  /** Native resume command when the job's connector can produce one. */
  resumeCommand?: string;
}

const resumeText = ({ job, resumeCommand }: JobHandoffInput) =>
  job.sessionId
    ? resumeCommand
      ? `${resumeCommand} (cwd ${job.cwd})`
      : `${job.connector} session ${job.sessionId} (cwd ${job.cwd})`
    : 'none (no native session recorded)';

const stateText = (job: JobMeta) =>
  `${job.state}${job.reason ? ` (${job.reason})` : ''}${job.error ? `: ${clip(job.error, 200)}` : ''}`;

/** Compact hand-off that opens the prompt of a job continuing another connector's work; about 4 KB at most. */
export function failoverHandoff(input: JobHandoffInput): string {
  const { job } = input;
  const text = [
    `## Hand-off from job ${job.id} (${job.connector}${job.model ? `, ${job.model}` : ''})`,
    `Another agent started this work and stopped. Continue it; do not redo finished work. State: ${stateText(job)}.`,
    '',
    '### Original task',
    clip(input.prompt, 1000),
    '',
    '### Done so far',
    clip(input.final, 1000, true) || 'No final message was recorded.',
    ...(input.notes.trim() ? ['', '### Progress notes', clip(input.notes, 400, true)] : []),
    '',
    `### Files changed (git status in the old job's directory ${job.cwd}; this job may run elsewhere)`,
    input.files.length ? fileLines(input.files, 600) : 'none detected',
    '',
    '### Remaining',
    'Not recorded. Compare the original task with the work above and the files in the working directory, then finish what is missing.',
    '',
    `### Old job's resume line`,
    resumeText(input),
    '',
    '## Task',
  ].join('\n');
  return clip(text, FAILOVER_LIMIT - 1) + '\n';
}

/** The task text of a prompt, without a hand-off section that opens it (so hand-offs never nest). */
export function stripHandoff(prompt: string): string {
  if (!prompt.startsWith('## Hand-off from')) return prompt;
  const marker = '\n## Task\n';
  const at = prompt.indexOf(marker);
  return at < 0 ? prompt : prompt.slice(at + marker.length);
}

export function validateTranscript(path: string): void {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    throw new Error(`handoff.transcriptPath does not exist: ${path}`);
  }
  if (!stat.isFile()) throw new Error(`handoff.transcriptPath is not a file: ${path}`);
}

/** Section prepended to a worker prompt for an orchestrator hand-off. The transcript is referenced, never copied. */
export function orchestratorToWorkerHandoff(handoff: {
  summary: string;
  transcriptPath?: string;
}): string {
  if (handoff.transcriptPath) validateTranscript(handoff.transcriptPath);
  return [
    '## Hand-off from the orchestrator',
    handoff.summary.trim(),
    ...(handoff.transcriptPath
      ? ['', `Read the transcript at ${handoff.transcriptPath} for detail; it is read-only.`]
      : []),
    '',
    '## Task',
    '',
  ].join('\n');
}

/** Compact hand-off for the orchestrator to continue a worker's job; about 2 KB at most. */
export function workerToOrchestratorHandoff(
  input: JobHandoffInput & { question?: string }
): string {
  const { job } = input;
  const open = [
    input.question ? `Waiting on: ${clip(input.question, 300)}` : '',
    job.pendingApproval ? `Approval pending: ${clip(job.pendingApproval.summary, 200)}` : '',
    job.error ? `Error: ${clip(job.error, 300)}` : '',
    job.worktreeEscape
      ? `Main checkout changed during this worktree job (may be unrelated): ${job.worktreeEscape.changed.slice(0, 3).join(', ')}`
      : '',
  ].filter(Boolean);
  const text = [
    `Hand-off from ${job.connector} job ${job.id}${job.model ? ` (${job.model})` : ''}`,
    `State: ${stateText(job)}`,
    '',
    'Done:',
    clip(input.final, 900, true) || 'No final message recorded.',
    '',
    `Files changed (git status in ${job.cwd}):`,
    input.files.length ? fileLines(input.files, 400) : 'none detected',
    '',
    'Open questions:',
    open.length ? open.join('\n') : 'none recorded',
    '',
    `Resume: ${resumeText(input)}`,
  ].join('\n');
  return clip(text, CLAUDE_LIMIT);
}
