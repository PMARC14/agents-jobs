import type { StdinAction, StdinHandler, StdinPlan, SteerResult } from '../../jobs/stdin.js';
import { APPROVAL_TOOL, BRIDGE_TOOLS, READ_JOB_TOOL } from './constants.js';

export type ClaudeMode = 'read' | 'write' | 'trusted' | 'full';

export interface ClaudeArgsOptions {
  mode: ClaudeMode;
  model?: string;
  effort?: string;
  mcpConfigPath: string;
  addDirs?: string[];
  resumeSession?: string;
  /** on-request sends every permission prompt to the orchestrator through the bridge. */
  approvals?: 'never' | 'on-request';
  /** The job has a `read_job` grant: allow that bridge tool too. */
  readJob?: boolean;
}

/** One stream-json user message, newline terminated. */
export const claudeUserLine = (text: string): string =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n';

const SHELL_TOOLS = ['Bash', 'PowerShell'];
// Agent (formerly Task) starts subagents, which read workers must not do.
const READ_DENIED_TOOLS = [
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  'Agent',
  'Task',
  ...SHELL_TOOLS,
];

/**
 * Arguments after the executable. The prompt goes on stdin, not argv. With on-request approvals,
 * read mode still never edits, runs shell or starts subagents; anything else that would prompt goes
 * to the orchestrator. Claude has no OS sandbox, so `write` and `trusted` are the same: edits and shell.
 */
export function buildClaudeArgs(opts: ClaudeArgsOptions): string[] {
  const ask = opts.approvals === 'on-request' && opts.mode !== 'full';
  const bridgeTools = [...BRIDGE_TOOLS, ...(opts.readJob ? [READ_JOB_TOOL] : [])];
  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--settings',
    JSON.stringify({ disableAllHooks: true }),
    ...(ask
      ? ['--permission-prompts', 'host', '--permission-prompt-tool', APPROVAL_TOOL]
      : ['--permission-prompts', 'none']),
    '--mcp-config',
    opts.mcpConfigPath,
    '--strict-mcp-config',
  ];
  if (opts.model) args.push('--model', opts.model);
  if (opts.effort) args.push('--effort', opts.effort);
  switch (opts.mode) {
    case 'read':
      // Not plan mode: plan mode denies the bridge tools even when allowed. dontAsk allows Read, Glob, Grep and
      // the allowed bridge tools and denies the rest; the explicit deny list (which beats allow) keeps edits and
      // shell out of read mode, matching agy. With on-request, default mode sends other prompts to the orchestrator.
      args.push(
        '--permission-mode',
        ask ? 'default' : 'dontAsk',
        '--disallowedTools',
        ...READ_DENIED_TOOLS,
        '--allowedTools',
        ...bridgeTools
      );
      break;
    case 'write':
    case 'trusted':
      args.push(
        '--permission-mode',
        'acceptEdits',
        '--allowedTools',
        ...SHELL_TOOLS,
        ...bridgeTools
      );
      break;
    case 'full':
      args.push('--dangerously-skip-permissions');
      break;
    default:
      throw new Error(`Invalid mode: ${String(opts.mode)}. Expected read, write, trusted or full.`);
  }
  for (const dir of opts.addDirs ?? []) args.push('--add-dir', dir);
  if (opts.resumeSession) args.push('--resume', opts.resumeSession);
  return args;
}

/** MCP config holding only the agent bridge; paired with --strict-mcp-config. */
export function bridgeMcpConfig(opts: {
  nodePath: string;
  bridgeEntry: string;
  home: string;
  jobId: string;
  approvals?: boolean;
}): string {
  return JSON.stringify({
    mcpServers: {
      agent_bridge: {
        command: opts.nodePath,
        args: [opts.bridgeEntry],
        env: {
          AGENTS_JOBS_HOME: opts.home,
          AGENT_JOB_ID: opts.jobId,
          ...(opts.approvals ? { AGENTS_JOBS_APPROVALS: '1' } : {}),
        },
      },
    },
  });
}

/**
 * The synthetic `result` the CLI emits for a background-task notification (for example `unfinished_at_resume`
 * on a resumed session). It ends no turn of ours; treating it as the answer closed stdin before the prompt ran.
 */
export function isNotificationResult(
  data: { origin?: { kind?: unknown } } | null | undefined
): boolean {
  return data?.origin?.kind === 'task-notification';
}

/**
 * Stdin plan: stdin stays open while a turn runs. A steer is queued and written
 * as the next user turn after the running turn's result; stdin closes once a
 * result arrives with nothing queued. One handler per process.
 */
export function createClaudeStdinPlan(): StdinPlan {
  return context => {
    const queued: string[] = [];

    const handler: StdinHandler = (line, stream): StdinAction | void => {
      if (stream !== 'stdout') return;
      let data: any;
      try {
        data = JSON.parse(line);
      } catch {
        return;
      }
      if (data?.type !== 'result' || isNotificationResult(data)) return;
      const next = queued.shift();
      // The parser records this turn's result as the job's final after the handler returns; clear it then, so a
      // later turn that exits without a result is not completed with this one's answer.
      if (next !== undefined) {
        queueMicrotask(() => context.emit({ final: undefined }));
        return { write: claudeUserLine(next) };
      }
      return { close: true, done: true };
    };

    handler.onSteer = (message: string): SteerResult => {
      queued.push(message);
      return { delivered: 'queued' };
    };

    return handler;
  };
}
