import type { StdinAction, StdinHandler, StdinPlan, SteerResult } from '../../jobs/stdin.js';
import { BRIDGE_TOOLS } from './constants.js';

export type ClaudeMode = 'read' | 'write' | 'trusted' | 'full';

export interface ClaudeArgsOptions {
  mode: ClaudeMode;
  model?: string;
  effort?: string;
  mcpConfigPath: string;
  addDirs?: string[];
  resumeSession?: string;
}

/** One stream-json user message, newline terminated. */
export const claudeUserLine = (text: string): string =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n';

const SHELL_TOOLS = ['Bash', 'PowerShell'];
const READ_DENIED_TOOLS = ['Edit', 'Write', 'NotebookEdit', ...SHELL_TOOLS];

/** Arguments after the executable. The prompt goes on stdin, not argv. */
export function buildClaudeArgs(opts: ClaudeArgsOptions): string[] {
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--settings', JSON.stringify({ disableAllHooks: true }),
    '--permission-prompts', 'none',
    '--mcp-config', opts.mcpConfigPath,
    '--strict-mcp-config',
  ];
  if (opts.model) args.push('--model', opts.model);
  if (opts.effort) args.push('--effort', opts.effort);
  switch (opts.mode) {
    case 'read':
      // Not plan mode: plan mode denies the bridge tools even when allowed. dontAsk allows Read, Glob, Grep and
      // the allowed bridge tools and denies the rest; the explicit deny list (which beats allow) keeps edits and
      // shell out of read mode, matching agy.
      args.push(
        '--permission-mode', 'dontAsk',
        '--disallowedTools', ...READ_DENIED_TOOLS,
        '--allowedTools', ...BRIDGE_TOOLS
      );
      break;
    case 'write':
      args.push(
        '--permission-mode', 'acceptEdits',
        '--disallowedTools', ...SHELL_TOOLS,
        '--allowedTools', ...BRIDGE_TOOLS
      );
      break;
    case 'trusted':
      args.push('--permission-mode', 'acceptEdits', '--allowedTools', ...SHELL_TOOLS, ...BRIDGE_TOOLS);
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
}): string {
  return JSON.stringify({
    mcpServers: {
      agent_bridge: {
        command: opts.nodePath,
        args: [opts.bridgeEntry],
        env: { AGENTS_JOBS_HOME: opts.home, AGENT_JOB_ID: opts.jobId },
      },
    },
  });
}

/**
 * Stdin plan: stdin stays open while a turn runs. A steer is queued and written
 * as the next user turn after the running turn's result; stdin closes once a
 * result arrives with nothing queued. One handler per process.
 */
export function createClaudeStdinPlan(): StdinPlan {
  return () => {
    const queued: string[] = [];

    const handler: StdinHandler = (line, stream): StdinAction | void => {
      if (stream !== 'stdout') return;
      let data: any;
      try {
        data = JSON.parse(line);
      } catch {
        return;
      }
      if (data?.type !== 'result') return;
      const next = queued.shift();
      if (next !== undefined) return { write: claudeUserLine(next) };
      return { close: true, done: true };
    };

    handler.onSteer = (message: string): SteerResult => {
      queued.push(message);
      return { delivered: 'queued' };
    };

    return handler;
  };
}
