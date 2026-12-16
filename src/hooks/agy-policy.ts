import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import type { JobSpec } from '../jobs/connector.js';
import { READ_ONLY_COMMANDS } from '../connectors/agy/agyCommandBuilder.js';

export interface PreToolUse {
  toolCall: { name: string; args: Record<string, unknown> };
  stepIdx?: number;
  conversationId?: string;
  workspacePaths?: string[];
}

function canonical(path: string): string {
  let ancestor = resolve(path);
  const parts: string[] = [];
  let links = 0;
  while (true) {
    try {
      return resolve(realpathSync.native(ancestor), ...[...parts].reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // A dangling symlink: canonicalize its target, since a write would create it there.
      let target: string | undefined;
      try {
        if (lstatSync(ancestor).isSymbolicLink())
          target = resolve(dirname(ancestor), readlinkSync(ancestor));
      } catch {
        /* not a link: walk up */
      }
      if (target) {
        if (++links > 40) throw error;
        ancestor = target;
        continue;
      }
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      parts.push(basename(ancestor));
      ancestor = parent;
    }
  }
}

function isAgentsMcpCall(name: string, args: Record<string, unknown>): boolean {
  if (name === 'call_mcp_tool' || name === 'list_resources' || name === 'read_resource') {
    const server = args.ServerName ?? args.serverName;
    if (typeof server === 'string' && server.toLowerCase() === 'agents') return true;
  }
  return /^mcp_{1,2}agents_{1,2}/i.test(name);
}

const READ_TOOLS =
  /^(?:read_file|view_file|sed_file|list_dir|find_by_name|grep_search|finish|wait|wait_5_seconds|command_status)$/;
const BRIDGE_TOOLS = ['ask_orchestrator', 'report_progress', 'search_files'];
/** The worker-bridge tools a job may call: `read_job` only with a grant. */
const bridgeTools = (readJob: boolean) => [...BRIDGE_TOOLS, ...(readJob ? ['read_job'] : [])];

function isBridgeCall(name: string, args: Record<string, unknown>, readJob = false): boolean {
  const tools = bridgeTools(readJob);
  if (name === 'call_mcp_tool')
    return (
      (args.ServerName ?? args.serverName) === 'agent_bridge' &&
      tools.includes(String(args.ToolName ?? args.toolName))
    );
  return new RegExp(`^mcp_{1,2}agent_bridge_{1,2}(?:${tools.join('|')})$`, 'i').test(name);
}

/** An MCP call to any server but the worker's own bridge. Read jobs deny these (no mode limits MCP tools). */
export function isOtherMcpCall(
  name: string,
  args: Record<string, unknown>,
  readJob = false
): boolean {
  // A bridge tool the job may not call (read_job without a grant) counts as another MCP call.
  if (name === 'call_mcp_tool') return !isBridgeCall(name, args, readJob);
  if (name === 'list_resources' || name === 'read_resource')
    return (args.ServerName ?? args.serverName) !== 'agent_bridge';
  return /^mcp_{1,2}/i.test(name) && !isBridgeCall(name, args, readJob);
}

/** A read job may use only the read tools, the worker-bridge tools and listed read-only commands. Anything else is hard-denied, never approved. */
export function isReadModeForbidden(
  name: string,
  args: Record<string, unknown>,
  readJob = false
): boolean {
  if (READ_TOOLS.test(name) || isBridgeCall(name, args, readJob)) return false;
  const command = args.CommandLine ?? args.command;
  return !(
    name === 'run_command' &&
    typeof command === 'string' &&
    READ_ONLY_COMMANDS.includes(`command(${command})`)
  );
}

export function classifyAgyCall(job: JobSpec, payload: PreToolUse) {
  const { name, args } = payload.toolCall;
  if (typeof name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args))
    throw new Error('toolCall requires name and args');
  const command = args.CommandLine ?? args.command;
  const kind =
    name === 'run_command' || name === 'send_command_input'
      ? 'commandExecution'
      : /^(?:write_to_file|write_file|edit_file|replace_file_content|multi_replace_file_content|notebook_edit)$/.test(
            name
          )
        ? 'fileChange'
        : 'permissions';
  const summary = `${name}: ${typeof command === 'string' ? command : JSON.stringify(args)}`.slice(
    0,
    300
  );
  // Orchestrator MCP calls always require explicit approval in every mode, including full.
  if (isAgentsMcpCall(name, args)) return { allowed: false, kind, summary };
  if (job.mode === 'full') return { allowed: true, kind, summary };
  if (READ_TOOLS.test(name)) return { allowed: true, kind, summary };
  // The bridge is part of the job control plane, including in read mode.
  if (name === 'call_mcp_tool' && isBridgeCall(name, args, !!job.readableJobs?.length))
    return { allowed: true, kind, summary };
  if (kind === 'commandExecution') {
    const allowed =
      job.mode !== 'read' ||
      (typeof command === 'string' && READ_ONLY_COMMANDS.includes(`command(${command})`));
    return { allowed, kind, summary };
  }
  if (kind === 'fileChange' && job.mode !== 'read') {
    const path =
      args.Path ?? args.TargetFile ?? args.AbsolutePath ?? args.FilePath ?? args.NotebookPath;
    if (typeof path === 'string') {
      const target = canonical(resolve(job.cwd, path));
      const roots = [job.cwd, ...(job.worktree ? [job.worktree.gitDir] : [])];
      const allowed = roots.some(root => {
        const child = relative(canonical(root), target);
        return (
          child !== '..' &&
          !child.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) &&
          !isAbsolute(child)
        );
      });
      return { allowed, kind, summary };
    }
  }
  return { allowed: false, kind, summary };
}
