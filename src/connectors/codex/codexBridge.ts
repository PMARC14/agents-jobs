import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JobSpec } from '../../jobs/connector.js';

export const BRIDGE_PREAMBLE =
  'If you need a decision or information from the orchestrator, call `ask_orchestrator`; use `report_progress` for milestone notes.';

/**
 * MCP servers in the user's Codex config (`$CODEX_HOME/config.toml`) that run this `agents` server:
 * named `agents`, or launched from an `agents-jobs` path. Codex starts MCP servers without the
 * worker's environment, so `AGENT_JOB_ID` cannot turn them into the stub; the worker disables them.
 * Only defined servers are listed: an override for an undefined server stops Codex from starting.
 */
export function orchestratorServers(env: NodeJS.ProcessEnv = process.env): string[] {
  let text: string;
  try { text = readFileSync(join(env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'), 'utf8'); }
  catch { return []; }
  const key = String.raw`(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))`;
  const section = new RegExp(String.raw`^\[\s*mcp_servers\s*\.\s*${key}\s*(?:\.[^\]]*)?\]`);
  const dotted = new RegExp(String.raw`^mcp_servers\s*\.\s*${key}\s*\.`);
  const inline = new RegExp(String.raw`^${key}\s*=\s*\{`);
  const bodies = new Map<string, string>();
  let table: string | undefined;
  let server: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      const match = section.exec(line);
      server = match ? (match[1] ?? match[2] ?? match[3]) : undefined;
      table = line.replace(/\s+/g, '');
    } else {
      const match = server ? undefined
        : table === undefined ? dotted.exec(line)
        : table === '[mcp_servers]' ? inline.exec(line) : undefined;
      const name = server ?? (match ? (match[1] ?? match[2] ?? match[3]) : undefined);
      if (name) bodies.set(name, `${bodies.get(name) ?? ''}\n${line}`);
      continue;
    }
    if (server) bodies.set(server, bodies.get(server) ?? '');
  }
  return [...bodies].filter(([name, body]) => name !== 'agent_bridge' && (name === 'agents' || /agents-jobs/i.test(body))).map(([name]) => name);
}

const tomlKey = (name: string) => /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);

/** Per-run dotted TOML overrides. Never change the user's Codex configuration. */
export function codexBridge(
  job: JobSpec,
  path = fileURLToPath(new URL('../../bridge/agent-bridge.js', import.meta.url))
): { config: Record<string, unknown>; args: string[]; prompt: string } {
  // A worker must never see the orchestrator tools, whether or not the bridge is installed.
  const guard = Object.fromEntries(orchestratorServers().map(name => [`mcp_servers.${tomlKey(name)}.enabled`, false]));
  const guardArgs = Object.entries(guard).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]);
  if (!existsSync(path)) return { config: guard, args: guardArgs, prompt: job.prompt };
  const base = 'mcp_servers.agent_bridge';
  const overrides: Record<string, unknown> = {
    ...guard,
    [`${base}.command`]: process.execPath,
    [`${base}.args`]: [path],
    [`${base}.env.AGENTS_JOBS_HOME`]: dirname(dirname(dirname(job.finalPath))),
    [`${base}.env.AGENT_JOB_ID`]: job.id,
    [`${base}.enabled`]: true,
    [`${base}.enabled_tools`]: ['ask_orchestrator', 'report_progress'],
    // Covers the bridge's maximum timeout, including process/transport overhead.
    [`${base}.tool_timeout_sec`]: 86500,
    [`${base}.tools.ask_orchestrator.approval_mode`]: 'approve',
    [`${base}.tools.report_progress.approval_mode`]: 'approve',
  };
  const config = {
    ...guard,
    mcp_servers: {
      agent_bridge: {
        command: process.execPath,
        args: [path],
        env: { AGENTS_JOBS_HOME: dirname(dirname(dirname(job.finalPath))), AGENT_JOB_ID: job.id },
        enabled: true,
        enabled_tools: ['ask_orchestrator', 'report_progress'],
        tool_timeout_sec: 86500,
        tools: {
          ask_orchestrator: { approval_mode: 'approve' },
          report_progress: { approval_mode: 'approve' },
        },
      },
    },
  };
  return {
    config,
    args: Object.entries(overrides).flatMap(([key, value]) => [
      '-c',
      `${key}=${JSON.stringify(value)}`,
    ]),
    prompt: `${BRIDGE_PREAMBLE}\n\n${job.prompt}`,
  };
}
