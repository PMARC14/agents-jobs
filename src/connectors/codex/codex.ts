import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { codexBridge } from './codexBridge.js';
import type { Connector, JobEvent, JobSpec } from '../../jobs/connector.js';
import { describeUnresolvedBinary, CODEX_PATH_ENV, type BinaryResolution } from './binaryResolver.js';
import { CODEX_ENV_PASSTHROUGH, MODELS } from './constants.js';
import { getCodexVersion, checkMinimumCodexVersion, resolveCodexBinary } from './versionDetection.js';
import { executeCommand } from '../../server/commandExecutor.js';
import {
  isCodexUnauthenticated,
  codexUsageEnv,
  readCodexUsage,
  readLiveCodexUsage,
  type CodexUsage,
} from './codexUsage.js';
import { usageLimit } from '../../jobs/usage-reset.js';
import { buildAppServer, parseAppServer } from './codexAppServer.js';
import { getUsage, type UsageCacheOptions } from '../../jobs/usage-cache.js';
import { workerEnv } from '../../jobs/worker-env.js';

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
  readonly usagePools = { codex: { cache: 'codex' } };
  readonly capabilities = { steering: 'mid-turn', approvals: 'native', resume: true } as const;

  capabilitiesFor(job: Pick<JobSpec, 'transport'>) {
    return job.transport === 'exec'
      ? { steering: 'none', approvals: 'none', resume: true } as const
      : this.capabilities;
  }
  readonly reviewModel = 'gpt-6-astra';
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
    private usageOptions: CodexUsageOptions = {}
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
  async usage(options: { explicit?: boolean } = {}): Promise<CodexUsage> {
    const snapshot = await this.usageSnapshot(undefined, { explicit: options.explicit });
    if (snapshot?.ok && snapshot.parsed) return snapshot.parsed;
    const local = (this.usageOptions.local ?? readCodexUsage)();
    return local.available ? local : (snapshot?.parsed ?? local);
  }

  async usagePercent(_model?: string): Promise<number | undefined> {
    const usage = await this.usage();
    const values = [usage.fiveHour?.usedPercent, usage.weekly?.usedPercent].filter(
      (value): value is number => typeof value === 'number'
    );
    return values.length ? Math.max(...values) : undefined;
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

  bridgeConfig(job: JobSpec) {
    return codexBridge(job);
  }

  resumeCommand(sessionId: string) {
    return `codex resume ${sessionId}`;
  }

  build(job: JobSpec) {
    // AGENTS_JOBS_HOME lets workerEnv read the configured extra names.
    // AGENT_JOB_ID marks agy and Claude workers; Codex drops it for MCP servers (see orchestratorServers).
    const env = workerEnv(
      process.env,
      { AGENTS_JOBS_HOME: dirname(dirname(dirname(job.finalPath))), AGENT_JOB_ID: job.id },
      undefined,
      CODEX_ENV_PASSTHROUGH
    );
    if (job.transport === 'app-server')
      return { ...buildAppServer(job, this.resolve().command, this.bridgeConfig(job)), env };
    const bridge = this.bridgeConfig(job);
    const args: string[] = [...bridge.args];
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
    return { exe: this.resolve().command, args, stdin: bridge.prompt, env };
  }

  activity(event: unknown): string | undefined {
    type Item = { type?: unknown; text?: unknown; summary?: unknown };
    const data = event as {
      type?: unknown;
      method?: unknown;
      item?: Item;
      params?: { item?: Item; error?: { message?: unknown }; turn?: { error?: { message?: unknown } } };
      summary?: unknown;
      message?: unknown;
    } | null;
    const item = data?.method === 'item/completed' || data?.method === 'item/started' ? data.params?.item : data?.item;
    if (item?.type === 'reasoning') return 'reasoning';
    const fields = [item?.text, item?.summary, data?.summary, data?.message, data?.params?.error?.message, data?.params?.turn?.error?.message];
    return fields.find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  }

  parse(line: string, _stream: 'stdout' | 'stderr'): JobEvent | null {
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
