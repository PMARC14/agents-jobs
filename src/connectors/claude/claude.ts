import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Connector, JobEvent, JobSpec } from '../../jobs/connector.js';
import { JobError } from '../../jobs/errors.js';
import { startupUsageIntervals } from '../../jobs/config.js';
import { atomicWrite } from '../../jobs/store.js';
import { mkdirPrivate } from '../../jobs/private-fs.js';
import { usageWindow, type UsageWindow } from '../../jobs/usage.js';
import type { UsageCacheOptions } from '../../jobs/usage-cache.js';
import { workerEnv } from '../../jobs/worker-env.js';
import { executeCommand } from '../../server/commandExecutor.js';
import { BRIDGE_PREAMBLE } from '../codex/codexBridge.js';
import { readJobPreamble } from '../../jobs/job-view.js';
import {
  buildClaudeArgs,
  bridgeMcpConfig,
  claudeUserLine,
  createClaudeStdinPlan,
} from './claudeCommandBuilder.js';
import { isClaudeNoise, parseClaudeLine } from './claudeParse.js';
import {
  claudeUsageEnv,
  getClaudeUsage,
  homeOf,
  recordRateLimit,
  type UsageRunner,
} from './claudeUsage.js';
import {
  CLAUDE_ENV_PASSTHROUGH,
  CLAUDE_EXE,
  DEFAULT_MODEL,
  FOREIGN_MODEL_PATTERN,
  MODEL_ALIASES,
  MODEL_PATTERN,
} from './constants.js';

/** Probe text from a signed-out CLI. Narrow on purpose: an unrelated failure must not read as signed out. */
const UNAUTHENTICATED =
  /\bnot logged in\b|\bnot signed in\b|\binvalid api key\b|\bplease run \/login\b/i;
export const isClaudeUnauthenticated = (text: string): boolean => UNAUTHENTICATED.test(text);

export interface ClaudeConnectorOptions {
  executeCmd?: typeof executeCommand;
  runUsage?: UsageRunner;
  now?: () => number;
  usageCache?: UsageCacheOptions;
  /** The bridge entry point the worker's MCP config launches; defaults to this package's build. */
  bridgeEntry?: string;
}

export class ClaudeConnector implements Connector {
  readonly id = 'claude';
  readonly label = 'Claude';
  readonly loginHint =
    'Run `claude` once interactively and sign in with /login, then call health again.';
  readonly usagePools = { claude: { cache: 'claude', models: ['*'], windows: ['5h', 'weekly'] } };
  /** An exit 0 without a `result` event is a truncated run, not a completion. */
  readonly requiresResult = true;
  readonly capabilities = { steering: 'next-turn', approvals: 'native', resume: true } as const;
  /** on-request permission prompts reach the bridge's `approve` tool, which writes the mailbox. */
  readonly approvalMailbox = true;
  readonly defaultTransport = 'exec' as const;
  readonly unsandboxedWrite = true;
  readonly unsupportedOptions = {
    transport: ['app-server'],
    effort: ['ultra'],
  };
  readonly defaultModel = DEFAULT_MODEL;
  private readonly executeCmd: NonNullable<ClaudeConnectorOptions['executeCmd']>;
  private readonly runUsage?: UsageRunner;
  private readonly now: () => number;
  private readonly usageCache: UsageCacheOptions;
  private readonly bridgeEntry: string;
  private cachedVersion?: string;
  private versionTimestamp = 0;

  constructor(options: ClaudeConnectorOptions = {}) {
    this.executeCmd = options.executeCmd ?? executeCommand;
    this.runUsage = options.runUsage;
    this.now = options.now ?? Date.now;
    this.usageCache = options.usageCache ?? {};
    this.bridgeEntry =
      options.bridgeEntry ??
      fileURLToPath(new URL('../../bridge/agent-bridge.js', import.meta.url));
  }

  normalizeOptions({ model = this.defaultModel, effort }: Pick<JobSpec, 'model' | 'effort'>) {
    // The CLI owns the alias list (opusplan, sonnet[1m], new aliases, provider IDs); this only keeps the value one plain token that cannot be read as a flag.
    if (!MODEL_PATTERN.test(model))
      throw new JobError(
        'invalid_arguments',
        `claude does not support model: ${model}. Use an alias such as ${MODEL_ALIASES.join(', ')} (optionally with a suffix like [1m]) or a full model ID.`
      );
    if (FOREIGN_MODEL_PATTERN.test(model))
      throw new JobError(
        'invalid_arguments',
        `claude cannot run ${model}; omit model or use opus/sonnet/haiku or a claude-* id`
      );
    if (effort === 'ultra')
      throw new JobError('invalid_arguments', 'claude does not support effort: ultra');
    return { model, effort };
  }

  /** One plan-wide quota, so every model shares one pause. */
  quotaPauseScope(_model?: string): string {
    return 'claude';
  }

  validateLaunch(job: Pick<JobSpec, 'approvals' | 'approvalTimeoutMin'>) {
    if (
      job.approvals === 'on-request' &&
      !(Number.isFinite(job.approvalTimeoutMin ?? 30) && (job.approvalTimeoutMin ?? 30) > 0)
    )
      throw new JobError(
        'invalid_arguments',
        'approvalTimeoutMin must be a positive number of minutes'
      );
  }

  isNoise(line: string): boolean {
    return isClaudeNoise(line);
  }

  activity(event: unknown): string | undefined {
    const data = event as {
      type?: unknown;
      subtype?: unknown;
      result?: unknown;
      message?: { content?: unknown };
    } | null;
    if (data?.type === 'system' && data.subtype === 'thinking_tokens') return 'thinking';
    if (data?.type === 'result' && typeof data.result === 'string')
      return data.result.trim() || undefined;
    const content = data?.message?.content;
    if (data?.type !== 'assistant' || !Array.isArray(content)) return undefined;
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim())
        return block.text;
      if (block?.type === 'tool_use' && typeof block.name === 'string')
        return `tool: ${block.name}`;
      if (block?.type === 'thinking') return 'thinking';
    }
  }

  private snapshot(explicit?: boolean, force?: boolean) {
    return getClaudeUsage({
      run: this.runUsage,
      now: this.now(),
      explicit,
      usageCache: force ? { ...this.usageCache, force: true } : this.usageCache,
    });
  }

  async refreshUsage(): Promise<void> {
    await this.snapshot(false, true);
  }

  /** Both quota windows from the shared cache, for the usage tool. */
  async usage(options: { explicit?: boolean; force?: boolean } = {}) {
    const snapshot = await this.snapshot(options.explicit, options.force);
    const now = this.now();
    const fresh = (window?: UsageWindow) =>
      window && usageWindow(window.usedPercent, window.resetsAt, now, window.windowMinutes);
    const fiveHour = fresh(snapshot?.parsed?.fiveHour);
    const weekly = fresh(snapshot?.parsed?.weekly);
    const available = Boolean(fiveHour || weekly);
    return {
      available,
      ok: snapshot?.ok ?? false,
      ...(snapshot
        ? {
            takenAt: Math.floor(snapshot.takenAt / 1000),
            snapshotAgeSec: Math.max(0, Math.round((now - snapshot.takenAt) / 1000)),
          }
        : {}),
      ...(fiveHour ? { fiveHour } : {}),
      ...(weekly ? { weekly } : {}),
      ...(available
        ? {}
        : {
            reason: isClaudeUnauthenticated(typeof snapshot?.raw === 'string' ? snapshot.raw : '')
              ? 'claude is not signed in: run claude once interactively and use /login'
              : 'No Claude usage snapshot available',
          }),
    };
  }

  async detect(options?: { explicit?: boolean }): ReturnType<Connector['detect']> {
    const now = this.now();
    let version = this.cachedVersion;
    if (!version || now - this.versionTimestamp >= startupUsageIntervals().intervalMs) {
      try {
        version =
          (
            await this.executeCmd(CLAUDE_EXE, ['--version'], undefined, 5000, claudeUsageEnv())
          ).trim() || undefined;
        if (version) {
          this.cachedVersion = version;
          this.versionTimestamp = now;
        }
      } catch {
        /* fall through */
      }
    }
    if (!version)
      return {
        available: false,
        state: 'cli_missing',
        reason:
          'Claude Code CLI not found or not runnable - install `claude` and run it once interactively to sign in',
      };
    const usage = await this.snapshot(options?.explicit);
    if (
      usage &&
      !usage.ok &&
      isClaudeUnauthenticated(typeof usage.raw === 'string' ? usage.raw : '')
    )
      return {
        available: false,
        state: 'needs_login',
        reason: 'claude is not signed in: run claude once interactively and use /login',
      };
    return { available: true, version, exe: CLAUDE_EXE };
  }

  async models(): Promise<string[]> {
    return [...MODEL_ALIASES];
  }

  async health() {
    return { ...(await this.detect({ explicit: true })), models: await this.models() };
  }

  sandboxDirs(job: JobSpec): string[] {
    return job.worktree ? [job.worktree.gitDir] : [];
  }

  resumeCommand(sessionId: string) {
    return `${CLAUDE_EXE} --resume ${sessionId}`;
  }

  build(job: JobSpec): ReturnType<Connector['build']> & { env: NodeJS.ProcessEnv } {
    this.validateLaunch(job);
    if (!existsSync(this.bridgeEntry))
      throw new Error(
        `claude cannot start without its agent bridge (${this.bridgeEntry} is missing). Run \`npm run build\` in the agents-jobs repository.`
      );
    const home = dirname(dirname(dirname(job.finalPath)));
    // Written on every build: a resumed job's directory may have lost the file with old job state.
    const mcpConfigPath = join(dirname(job.finalPath), 'claude-mcp.json');
    mkdirPrivate(dirname(mcpConfigPath));
    atomicWrite(
      mcpConfigPath,
      bridgeMcpConfig({
        nodePath: process.execPath,
        bridgeEntry: this.bridgeEntry,
        home,
        jobId: job.id,
        approvals: job.approvals === 'on-request',
      })
    );
    return {
      exe: CLAUDE_EXE,
      args: buildClaudeArgs({
        mode: job.mode,
        model: job.model ?? this.defaultModel,
        effort: job.effort,
        mcpConfigPath,
        addDirs: this.sandboxDirs(job),
        resumeSession: job.resumeSession,
        approvals: job.approvals,
        readJob: !!job.readableJobs?.length,
      }),
      stdin: claudeUserLine(
        `${BRIDGE_PREAMBLE}${job.readableJobs?.length ? ` ${readJobPreamble(job.readableJobs)}` : ''}\n\n${job.prompt}`
      ),
      stdinPlan: createClaudeStdinPlan(),
      // MCP_TOOL_TIMEOUT outlasts the longest bridge wait (ask_orchestrator allows 24 hours).
      env: workerEnv(
        process.env,
        { AGENT_JOB_ID: job.id, AGENTS_JOBS_HOME: home, MCP_TOOL_TIMEOUT: '90000000' },
        undefined,
        CLAUDE_ENV_PASSTHROUGH
      ),
    };
  }

  parse(line: string, stream: 'stdout' | 'stderr'): JobEvent | null {
    const event = parseClaudeLine(line, stream, info => {
      try {
        recordRateLimit(homeOf(this.usageCache), info, this.now());
      } catch {
        /* The cache is advisory; a failed write must not drop the event. */
      }
    });
    if (!event?.usageLimit || event.usageLimit.resetAt !== undefined) return event;
    // A limit without a reset time would pause the whole connector until an explicit retry, and the
    // manager lets this `{}` replace an exact reset from an earlier rejected event. Recover the reset
    // from the usage cache; with no exhausted window the error was transient, so it fails the job.
    const resetAt = this.exhaustedReset();
    const { usageLimit: _unknown, ...rest } = event;
    return resetAt === undefined ? rest : { ...rest, usageLimit: { ...event.usageLimit, resetAt } };
  }

  /** Latest future reset (epoch ms) among cached windows at 100% used, or undefined. */
  private exhaustedReset(): number | undefined {
    try {
      const cached = JSON.parse(
        readFileSync(join(homeOf(this.usageCache), 'cache', 'claude-usage.json'), 'utf8')
      );
      const now = this.now();
      const resets = [cached?.parsed?.fiveHour, cached?.parsed?.weekly]
        .filter(
          window =>
            Number.isFinite(window?.usedPercent) &&
            window.usedPercent >= 100 &&
            Number.isFinite(window?.resetsAt)
        )
        .map(window => window.resetsAt * 1000)
        .filter(reset => reset > now);
      return resets.length ? Math.max(...resets) : undefined;
    } catch {
      return undefined;
    }
  }
}
