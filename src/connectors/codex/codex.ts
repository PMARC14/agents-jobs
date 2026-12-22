import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { codexBridge } from './codexBridge.js';
import type { Connector, JobEvent, JobSpec } from '../../jobs/connector.js';
import {
  describeUnresolvedBinary,
  CODEX_PATH_ENV,
  type BinaryResolution,
} from './binaryResolver.js';
import { CODEX_ENV_PASSTHROUGH, MODELS } from './constants.js';
import {
  getCodexVersion,
  checkMinimumCodexVersion,
  resolveCodexBinary,
} from './versionDetection.js';
import { executeCommand, executeCommandDetailed } from '../../server/commandExecutor.js';
import {
  isCodexUnauthenticated,
  codexUsageEnv,
  mergeCodexSessionLog,
  readCodexUsage,
  readLiveCodexUsage,
  type CodexUsage,
  recordCodexRateLimits,
} from './codexUsage.js';
import { usageLimit } from '../../jobs/usage-reset.js';
import { buildAppServer, parseAppServer } from './codexAppServer.js';
import { getUsage, type UsageCacheOptions } from '../../jobs/usage-cache.js';
import { workerEnv } from '../../jobs/worker-env.js';
import { runCommandSync } from '../../jobs/proc.js';

/** stdout of `codex mcp list --json`; null when there is no program to ask (a missing binary); undefined on failure. */
export type McpListRunner = (
  exe: string,
  cwd: string,
  env: NodeJS.ProcessEnv
) => string | null | undefined;
export type AsyncMcpListRunner = (
  exe: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
) => string | null | undefined | Promise<string | null | undefined>;
const runMcpList: McpListRunner = (exe, cwd, env) => {
  // Whatever CODEX_CLI_PATH resolves to is asked, whatever its file name; tests inject a fake runner.
  // A missing binary cannot run a worker either; the launch reports that error itself.
  if (isAbsolute(exe) && !existsSync(exe)) return null;
  return runCommandSync(exe, ['mcp', 'list', '--json'], { cwd, env, timeoutMs: 15000 });
};
const runMcpListAsync: AsyncMcpListRunner = async (exe, cwd, env, signal) => {
  if (isAbsolute(exe) && !existsSync(exe)) return null;
  const result = await executeCommandDetailed(exe, ['mcp', 'list', '--json'], {
    cwd,
    env,
    timeoutMs: 15000,
    signal,
  });
  return result.ok ? result.stdout : undefined;
};
/** build() is synchronous on the server's thread, so a listing is reused for a few minutes. */
export const MCP_LIST_TTL_MS = 5 * 60_000;
/** Upper bound on cached MCP listings; expired entries are swept before oldest entries are evicted. */
export const MCP_LIST_MAX_ENTRIES = 64;
type ListedServer = {
  name: string;
  enabled?: boolean;
  transport?: { type?: string; command?: string; args?: unknown };
};
const listed = new Map<string, { at: number; servers: ListedServer[] }>();
const inflight = new Map<string, Promise<ListedServer[] | null>>();
export const clearMcpListCache = () => {
  listed.clear();
  inflight.clear();
};
export const mcpListCacheSize = () => listed.size;

const normalizeConfigPath = (file: string) =>
  process.platform === 'win32' ? file.toLowerCase() : file;

function getMcpListCache(key: string, now: number): ListedServer[] | undefined {
  const hit = listed.get(key);
  if (!hit) return undefined;
  if (now - hit.at < 0 || now - hit.at >= MCP_LIST_TTL_MS) {
    listed.delete(key);
    return undefined;
  }
  listed.delete(key);
  listed.set(key, hit);
  return hit.servers;
}

function setMcpListCache(key: string, at: number, servers: ListedServer[]): void {
  for (const [existingKey, entry] of listed) {
    if (at - entry.at < 0 || at - entry.at >= MCP_LIST_TTL_MS) listed.delete(existingKey);
  }
  listed.delete(key);
  listed.set(key, { at, servers });
  while (listed.size > MCP_LIST_MAX_ENTRIES) {
    const oldest = listed.keys().next().value;
    if (oldest === undefined) break;
    listed.delete(oldest);
  }
}

export function mcpListKey(exe: string, cwd: string, env: NodeJS.ProcessEnv): string {
  // An edited user or project config invalidates the listing at once. Worktrees and directories
  // with no project `.codex/config.toml` anywhere in their ancestor chain share one cache entry;
  // when a project config exists, keep `cwd` and every ancestor config mtime so project trust and
  // layered config scoping stay exact.
  const userConfig = resolve(env.CODEX_HOME ?? join(homedir(), '.codex'), 'config.toml');
  const defaultUserConfig = resolve(homedir(), '.codex', 'config.toml');
  let userStamp = '-';
  try {
    userStamp = String(statSync(userConfig).mtimeMs);
  } catch {
    /* Absent user config. */
  }
  const ignored = new Set([
    normalizeConfigPath(userConfig),
    normalizeConfigPath(defaultUserConfig),
  ]);
  const projectConfigs: string[] = [];
  const resolvedCwd = resolve(cwd);
  let dir = resolvedCwd;
  for (;;) {
    const candidate = join(dir, '.codex', 'config.toml');
    if (!ignored.has(normalizeConfigPath(candidate))) {
      try {
        const stat = statSync(candidate);
        if (stat.isFile()) projectConfigs.push(`${candidate}=${stat.mtimeMs}`);
      } catch {
        /* No project config at this level. */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const scope = projectConfigs.length ? resolvedCwd : '';
  return [exe, scope, env.CODEX_HOME ?? '', userStamp, ...projectConfigs].join('\u0000');
}

function parseMcpList(output: string | null | undefined): ListedServer[] | null {
  if (output === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output ?? '');
  } catch {
    parsed = undefined;
  }
  if (!Array.isArray(parsed))
    throw new Error(
      'Could not list Codex MCP servers (`codex mcp list --json` failed); a Codex worker is not started without knowing which servers to disable'
    );
  return parsed.filter(
    server =>
      server &&
      typeof server.name === 'string' &&
      server.enabled !== false &&
      server.name !== 'agent_bridge'
  );
}

function filterMcpServers(servers: ListedServer[], all: boolean): string[] {
  return servers
    .filter(
      server =>
        all ||
        server.name === 'agents' ||
        (server.transport?.type === 'stdio' &&
          /agents-jobs/i.test(
            [
              server.transport.command,
              ...(Array.isArray(server.transport.args) ? server.transport.args : []),
            ].join(' ')
          ))
    )
    .map(server => server.name);
}

/**
 * Enabled MCP servers Codex would load for this job that run the `agents` server: named `agents`,
 * or a stdio command or argument naming `agents-jobs`. Codex starts MCP servers without the
 * worker's environment, so `AGENT_JOB_ID` cannot make them the stub; workers disable them instead.
 * Codex itself lists them (`codex mcp list --json`, user and project config): an override for an
 * undefined server stops Codex from starting. A failed listing throws, so the job fails
 * (`spawn_error`) instead of running unguarded. With `all` (read jobs), every enabled server but the
 * worker's own bridge is disabled, because no Codex mode limits what MCP tools do.
 */
export function orchestratorServers(
  exe: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  run: McpListRunner = runMcpList,
  now = Date.now(),
  all = false
): string[] {
  const key = mcpListKey(exe, cwd, env);
  let servers = getMcpListCache(key, now);
  if (!servers) {
    const parsed = parseMcpList(run(exe, cwd, env));
    if (parsed === null) return [];
    servers = parsed;
    setMcpListCache(key, now, servers);
  }
  return filterMcpServers(servers, all);
}

/** Populates the MCP listing cache asynchronously so `build()` never blocks the lock or event loop. */
async function warmOrchestratorServers(
  exe: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  run: AsyncMcpListRunner = runMcpListAsync,
  now = Date.now(),
  cacheNull = false,
  signal?: AbortSignal
): Promise<void> {
  const key = mcpListKey(exe, cwd, env);
  if (getMcpListCache(key, now)) return;
  let pending = inflight.get(key);
  if (!pending) {
    pending = (async () => {
      const parsed = parseMcpList(await run(exe, cwd, env, signal));
      if (parsed !== null || cacheNull) setMcpListCache(key, now, parsed ?? []);
      return parsed;
    })().finally(() => {
      if (inflight.get(key) === pending) inflight.delete(key);
    });
    inflight.set(key, pending);
  }
  if (!signal) return void (await pending);
  // Stop waiting at abort; the process that this call started is killed through the signal.
  await new Promise<void>((resolveWait, rejectWait) => {
    const aborted = () => rejectWait(new Error('Codex MCP listing aborted'));
    if (signal.aborted) return aborted();
    signal.addEventListener('abort', aborted, { once: true });
    pending!
      .then(() => resolveWait(), rejectWait)
      .finally(() => signal.removeEventListener('abort', aborted));
  });
}

/**
 * `-c` overrides that disable the named Codex MCP servers. Codex splits `-c` keys on every dot and
 * keeps quotes as part of the name, so names go in raw and a dotted name cannot be disabled: the
 * job fails rather than run unguarded.
 */
export function disableServerArgs(names: string[]): string[] {
  const dotted = names.find(name => name.includes('.'));
  if (dotted)
    throw new Error(
      `Codex MCP server "${dotted}" must be disabled for this job (it runs the agents server, or the job is read-only), and Codex cannot disable a server whose name contains a dot for one job. Rename it in your Codex config.`
    );
  return names.flatMap(name => ['-c', `mcp_servers.${name}.enabled=false`]);
}

export { usageReset } from '../../jobs/usage-reset.js';

const NOT_SIGNED_IN_REASON = 'Codex is not signed in: run codex login';

interface CodexUsageOptions extends UsageCacheOptions {
  live?: typeof readLiveCodexUsage;
  local?: typeof readCodexUsage;
}

export class CodexConnector implements Connector {
  readonly id = 'codex';
  readonly label = 'Codex';
  readonly loginHint = 'Run `codex login`, then call health again.';
  readonly usagePools = { codex: { cache: 'codex', models: ['gpt-*'], windows: ['5h', 'weekly'] } };
  readonly capabilities = { steering: 'mid-turn', approvals: 'native', resume: true } as const;

  capabilitiesFor(job: Pick<JobSpec, 'transport'>) {
    return job.transport === 'exec'
      ? ({ steering: 'none', approvals: 'none', resume: true } as const)
      : this.capabilities;
  }
  unsupportedOptionsFor(job: Pick<JobSpec, 'transport'>): Record<string, readonly unknown[]> {
    // codex exec tool-call events are not parsed or verified against live logs.
    return job.transport === 'exec' ? { maxToolCalls: ['*'] } : {};
  }
  /** Fallback; health reports the registry's frontier-review model when there is one. */
  readonly reviewModel = MODELS.GPT6_3_ASTRA;
  readonly defaultTransport = 'app-server' as const;

  normalizeOptions(options: Pick<JobSpec, 'model' | 'effort'>) {
    return { ...options };
  }

  isNoise(line: string): boolean {
    try {
      const event = JSON.parse(line);
      return (
        event?.id === undefined &&
        [
          'skills/changed',
          'account/rateLimits/updated',
          'mcpServer/startupStatus/updated',
        ].includes(event?.method)
      );
    } catch {
      return false;
    }
  }

  constructor(
    private run = executeCommand,
    private resolve = resolveCodexBinary,
    private now = () => Date.now(),
    private usageOptions: CodexUsageOptions = {},
    private mcpList?: AsyncMcpListRunner,
    /** Tests that replace listServers() set this so prepare() does not run a real listing. */
    private options: { skipMcpPreparation?: boolean } = {}
  ) {}

  private snapshotReason(snapshot: { raw?: unknown } | undefined): string {
    const raw = snapshot?.raw;
    return typeof raw === 'string'
      ? raw
      : raw && typeof raw === 'object' && 'reason' in raw
        ? String((raw as { reason?: unknown }).reason ?? '')
        : '';
  }

  private usageSnapshot(
    command = this.resolve().command,
    options: { force?: boolean; explicit?: boolean } = {}
  ) {
    const home = resolve(
      this.usageOptions.home ?? process.env.AGENTS_JOBS_HOME ?? join(homedir(), '.agents-jobs')
    );
    const now = this.now();
    let force = options.force;
    for (const cacheFile of [
      join(home, 'cache', 'codex-usage.failure.json'),
      join(home, 'cache', 'codex-usage.json'),
    ]) {
      if (!existsSync(cacheFile)) continue;
      try {
        const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
        if (cached?.ok === false && isCodexUnauthenticated(this.snapshotReason(cached))) {
          if (options.explicit) {
            try {
              unlinkSync(cacheFile);
            } catch {
              /* ignore */
            }
            force = true;
          } else if (now - cached.takenAt >= 60000) {
            force = true;
          }
        }
      } catch {
        /* ignore */
      }
    }
    return getUsage<CodexUsage>(
      this.id,
      async () => {
        const usage = await (this.usageOptions.live ?? readLiveCodexUsage)(command);
        return { ok: usage?.available === true, raw: usage ?? null, parsed: usage ?? null };
      },
      { ...this.usageOptions, now: this.now, ...(force ? { force: true } : {}) }
    );
  }

  /** Job edge: one probe (at most one per 60 s) that also restarts the interval timer. */
  async refreshUsage(): Promise<void> {
    const resolution = this.resolve();
    if (!resolution.resolved) return;
    await this.usageSnapshot(resolution.command, { force: true });
  }

  /** All live usage consumers, including auth detection, share the disk snapshot. */
  async usage(options: { explicit?: boolean; force?: boolean } = {}): Promise<CodexUsage> {
    const home = resolve(
      this.usageOptions.home ?? process.env.AGENTS_JOBS_HOME ?? join(homedir(), '.agents-jobs')
    );
    if (!this.usageOptions.local) {
      mergeCodexSessionLog(home, process.env, this.now());
    }
    const snapshot = await this.usageSnapshot(undefined, {
      explicit: options.explicit,
      force: options.force,
    });
    if (snapshot?.ok && snapshot.parsed) return snapshot.parsed;
    const local = (this.usageOptions.local ?? readCodexUsage)();
    return local.available ? local : (snapshot?.parsed ?? local);
  }

  private async checkLogin(
    command: string,
    explicit = false
  ): Promise<{ available: boolean; reason?: string }> {
    const snapshot = await this.usageSnapshot(command, { explicit });
    const reason = this.snapshotReason(snapshot);
    // Usage success implies auth. An unavailable/unknown probe fails open; never
    // launch a separate login-status CLI just to disambiguate it.
    const denied = snapshot?.ok !== true && isCodexUnauthenticated(reason);
    return { available: !denied, ...(denied ? { reason: NOT_SIGNED_IN_REASON } : {}) };
  }

  protected async versionCheck(resolution: BinaryResolution) {
    const version = await getCodexVersion(resolution);
    return { version, minimum: checkMinimumCodexVersion(version) };
  }

  async detect(options?: { explicit?: boolean }) {
    const resolution = this.resolve();
    if (!resolution.resolved)
      return {
        available: false,
        state: 'cli_missing' as const,
        reason: describeUnresolvedBinary('codex', resolution, CODEX_PATH_ENV),
      };
    const { version, minimum } = await this.versionCheck(resolution);
    if (!version.isValid || !minimum.ok)
      return {
        available: false,
        state: 'cli_unusable' as const,
        exe: resolution.command,
        version: version.raw,
        reason:
          minimum.message ||
          'Codex CLI could not start. Install a supported CLI, run codex login, and reconnect this MCP server.',
      };
    const login = await this.checkLogin(resolution.command, options?.explicit);
    if (!login.available)
      return {
        available: false,
        state: 'needs_login' as const,
        exe: resolution.command,
        version: version.raw,
        reason: login.reason,
      };
    return { available: true, exe: resolution.command, version: version.raw };
  }

  async models(): Promise<string[]> {
    try {
      const resolution = this.resolve();
      if (resolution.resolved) {
        const catalog = JSON.parse(
          await this.run(resolution.command, ['debug', 'models'], undefined, 10000, codexUsageEnv())
        );
        const entries = Array.isArray(catalog) ? catalog : catalog.models;
        if (Array.isArray(entries)) {
          const models = entries
            .map(item => (typeof item === 'string' ? item : (item.slug ?? item.id ?? item.model)))
            .filter((id): id is string => typeof id === 'string');
          if (models.length) return models;
        }
      }
    } catch {
      /* Older/offline CLIs still have a useful known-model list. */
    }
    return Object.values(MODELS);
  }

  async health() {
    const detection = await this.detect({ explicit: true });
    return {
      ...detection,
      models: await this.models(),
      reviewModel: this.reviewModel,
    };
  }

  sandboxDirs(job: JobSpec): string[] {
    return job.worktree ? [job.worktree.gitDir] : [];
  }

  private jobWorkerEnv(job: Pick<JobSpec, 'id' | 'finalPath'>): NodeJS.ProcessEnv {
    // AGENTS_JOBS_HOME lets workerEnv read the configured extra names.
    // AGENT_JOB_ID marks agy and Claude workers; Codex drops it for MCP servers (see orchestratorServers).
    return workerEnv(
      process.env,
      { AGENTS_JOBS_HOME: dirname(dirname(dirname(job.finalPath))), AGENT_JOB_ID: job.id },
      undefined,
      CODEX_ENV_PASSTHROUGH
    );
  }

  /** Production asks the Codex CLI; tests inject `mcpList` or override this. */
  listServers(exe: string, cwd: string, env: NodeJS.ProcessEnv, all = false): string[] {
    const runner: McpListRunner = (e, c, v) => {
      const out = this.mcpList ? this.mcpList(e, c, v) : runMcpList(e, c, v);
      if (out && typeof (out as PromiseLike<unknown>).then === 'function')
        throw new Error('Async Codex MCP listing was not prepared before build');
      return out as string | null | undefined;
    };
    return orchestratorServers(exe, cwd, env, runner, this.now(), all);
  }

  async prepare(job: Omit<JobSpec, 'prompt'>, signal?: AbortSignal): Promise<void> {
    if (this.options.skipMcpPreparation) return;
    const env = this.jobWorkerEnv(job);
    const exe = this.resolve().command;
    await warmOrchestratorServers(
      exe,
      job.cwd,
      env,
      this.mcpList ?? runMcpListAsync,
      this.now(),
      !!this.mcpList,
      signal
    );
  }

  bridgeConfig(job: JobSpec) {
    return codexBridge(job);
  }

  resumeCommand(sessionId: string) {
    return `codex resume ${sessionId}`;
  }

  build(job: JobSpec) {
    const env = this.jobWorkerEnv(job);
    const exe = this.resolve().command;
    // Read jobs get no user MCP servers: no Codex mode limits what their tools do.
    const guard = disableServerArgs(this.listServers(exe, job.cwd, env, job.mode === 'read'));
    if (job.transport === 'app-server') {
      const app = buildAppServer(job, exe, this.bridgeConfig(job));
      return { ...app, args: [...guard, ...app.args], env };
    }
    const bridge = this.bridgeConfig(job);
    const args: string[] = [...guard, ...bridge.args];
    // Sandbox flags are global; exec resume accepts only a subset of exec flags.
    if (job.mode === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
    else
      args.push(
        '-s',
        { read: 'read-only', write: 'workspace-write', trusted: 'danger-full-access' }[job.mode]
      );
    if (job.model) args.push('-m', job.model);
    if (job.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(job.effort)}`);
    for (const dir of this.sandboxDirs(job)) args.push('--add-dir', dir);
    args.push('exec');
    if (job.resumeSession) args.push('resume', job.resumeSession);
    // Advice and debate jobs run outside any repo; Codex refuses those without this.
    args.push('--skip-git-repo-check', '--json', '-o', job.finalPath, '-');
    return { exe, args, stdin: bridge.prompt, env };
  }

  activity(event: unknown): string | undefined {
    type Item = { type?: unknown; text?: unknown; summary?: unknown };
    const data = event as {
      type?: unknown;
      method?: unknown;
      item?: Item;
      params?: {
        item?: Item;
        error?: { message?: unknown };
        turn?: { error?: { message?: unknown } };
      };
      summary?: unknown;
      message?: unknown;
    } | null;
    const item =
      data?.method === 'item/completed' || data?.method === 'item/started'
        ? data.params?.item
        : data?.item;
    if (item?.type === 'reasoning') return 'reasoning';
    const fields = [
      item?.text,
      item?.summary,
      data?.summary,
      data?.message,
      data?.params?.error?.message,
      data?.params?.turn?.error?.message,
    ];
    return fields.find(
      (value): value is string => typeof value === 'string' && value.trim().length > 0
    );
  }

  parse(line: string, _stream: 'stdout' | 'stderr'): JobEvent | null {
    // Rolling rate-limit updates from app-server jobs refresh the shared usage cache for free.
    if (line.includes('"account/rateLimits/updated"')) {
      try {
        const note = JSON.parse(line);
        if (note?.method === 'account/rateLimits/updated') {
          const home = resolve(
            this.usageOptions.home ??
              process.env.AGENTS_JOBS_HOME ??
              join(homedir(), '.agents-jobs')
          );
          recordCodexRateLimits(home, note.params, this.now());
          return null;
        }
      } catch {
        /* Not JSON: fall through. */
      }
    }
    const appEvent = parseAppServer(line, _stream);
    if (appEvent) return appEvent;
    let event: Record<string, any>;
    try {
      event = JSON.parse(line);
    } catch {
      if (!/usage limit/i.test(line)) return null;
      event = { type: 'error', message: line };
    }
    if (!event || typeof event !== 'object') return null;
    if (
      event.type === 'item.completed' &&
      event.item?.type === 'reasoning' &&
      typeof event.item.text === 'string'
    )
      return { reasoning: event.item.text };
    if (event.type === 'thread.started' && typeof event.thread_id === 'string')
      return { sessionId: event.thread_id };
    if (
      event.type === 'item.completed' &&
      event.item?.type === 'agent_message' &&
      typeof event.item.text === 'string'
    )
      return { final: event.item.text };
    if (event.type === 'error' || event.type === 'turn.failed') {
      const message =
        event.message ??
        event.error?.message ??
        (typeof event.error === 'string' ? event.error : JSON.stringify(event.error ?? event));
      const error = String(message);
      return {
        error,
        usageLimit: /(?:hit your|reached|exceeded|hit the)?\s*usage limit/i.test(error)
          ? usageLimit(error)
          : undefined,
      };
    }
    return null;
  }
}
