import { readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'path';
import type { Connector, JobEvent, JobSpec, UsagePoolSource } from '../../jobs/connector.js';
import { AgyCommandBuilder, AgyEffort } from './agyCommandBuilder.js';
import { executeCommand } from '../../server/commandExecutor.js';
import { fetchModels } from './modelList.js';
import type { UsageCacheOptions } from '../../jobs/usage-cache.js';
import {
  AGY_ENV_PASSTHROUGH,
  AGY_NO_AUTO_UPDATE,
  CLI,
  DEFAULT_MODEL,
  MODELS,
  REVIEW_MODEL,
} from './constants.js';
import { startupUsageIntervals } from '../../jobs/config.js';
import { workerEnv } from '../../jobs/worker-env.js';
import { agyHooksPath, requireAgyHook } from '../../hooks/agy-registration.js';
import {
  fetchAgyQuota,
  agyUsageEnv,
  getAgyUsage,
  isUnauthenticated,
  type UsageGroup,
  type UsageRunner,
} from './agyUsage.js';

const QUOTA_PATTERN =
  /\b(?:resource[ _]exhausted|resource has been exhausted|quota(?:\s+for\b[^.\n]{0,80})?\s+(?:exceeded|exhausted|reached|depleted|limit)|(?:individual|model|api|daily|hourly|weekly)\s+quota|rate[ _-]?limit(?:ed|s|\s+(?:exceeded|reached|hit))?|usage\s+limit|too\s+many\s+requests|(?:error|code|status|http)[\s:=]+429|429\s+(?:too\s+many\s+requests|rate[ _-]?limit|resource[ _]exhausted|quota))\b/i;
const DENIED_PATTERN = /no output produced.*auto-denied/i;
function usagePool(short: string, models: string[]): UsagePoolSource {
  return {
    cache: 'agy',
    models,
    windows: ['5h', 'weekly'],
    window: (parsed, key) =>
      Array.isArray(parsed.groups)
        ? parsed.groups.find((group: UsageGroup | null) => group?.short === short)?.[key]
        : undefined,
  };
}

// Vendor-neutral reset formats, including minute-precision local clocks.
export { usageReset as agyUsageReset } from '../../jobs/usage-reset.js';
export { isUnauthenticated } from './agyUsage.js';
import { usageLimit } from '../../jobs/usage-reset.js';
import { readJobPreamble } from '../../jobs/job-view.js';

function quotaEvent(message: string, now?: Date): JobEvent {
  return {
    error: message,
    usageLimit: usageLimit(message, now),
  };
}

export interface AgyConnectorOptions {
  runUsage?: UsageRunner;
  executeCommand?: typeof executeCommand;
  now?: () => number;
  usageCache?: UsageCacheOptions;
  /** Global config override for isolated tests; agy itself always reads the global path. */
  mcpConfigPath?: string;
  hooksConfigPath?: string;
  /** agy's data folder (`~/.gemini/antigravity-cli`); tests isolate it. */
  dataDir?: string;
  defaultModel?: string;
}

export class AgyConnector implements Connector {
  readonly id = 'agy';
  readonly label = 'agy';
  readonly loginHint = 'Run `agy` once interactively to sign in, then call health again.';
  readonly usagePools = {
    'agy-gemini': usagePool('gem', ['gemini-*']),
    'agy-claude-gpt': usagePool('3p', ['claude-*', 'gpt-*']),
  };
  readonly capabilities = {
    steering: 'next-turn',
    approvals: 'experimental',
    resume: true,
  } as const;
  /** The approval hook writes the mailbox. */
  readonly approvalMailbox = true;
  readonly defaultTransport = 'exec' as const;
  readonly unsupportedOptions = {
    transport: ['app-server'],
    effort: ['ultra'],
  };
  readonly defaultModel: string;
  readonly reviewModel = REVIEW_MODEL;
  private readonly mcpConfigPath: string;
  private readonly hooksConfigPath?: string;
  private readonly dataDir: string;
  private cachedVersion?: string;
  private versionTimestamp = 0;
  bridgeInstalled(): boolean {
    try {
      const entry = JSON.parse(readFileSync(this.mcpConfigPath, 'utf8')).mcpServers?.agent_bridge;
      return (
        typeof entry?.command === 'string' && Array.isArray(entry.args) && entry.args.length > 0
      );
    } catch {
      return false;
    }
  }
  private readonly builder = new AgyCommandBuilder();
  private readonly runUsage?: UsageRunner;
  private readonly executeCmd: typeof executeCommand;
  private readonly now: () => number;
  private readonly usageCache: UsageCacheOptions;

  constructor(options: AgyConnectorOptions = {}) {
    this.defaultModel = options.defaultModel ?? DEFAULT_MODEL;
    this.runUsage = options.runUsage;
    this.executeCmd = options.executeCommand ?? executeCommand;
    this.now = options.now ?? Date.now;
    this.usageCache = options.usageCache ?? {};
    this.mcpConfigPath =
      options.mcpConfigPath ?? join(homedir(), '.gemini', 'config', 'mcp_config.json');
    this.hooksConfigPath = options.hooksConfigPath;
    this.dataDir = options.dataDir ?? join(homedir(), '.gemini', 'antigravity-cli');
  }

  /** agy 1.5.15+ keeps every conversation, so a pruned job's conversation and brain go with it. */
  forgetSession(sessionId: string): void {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)) return;
    for (const path of [
      ...['', '-wal', '-shm', '-journal'].map(suffix =>
        join(this.dataDir, 'conversations', `${sessionId}.db${suffix}`)
      ),
      join(this.dataDir, 'brain', sessionId),
    ]) {
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        /* In use or gone: best effort. */
      }
    }
  }

  normalizeOptions({ model = this.defaultModel, effort }: Pick<JobSpec, 'model' | 'effort'>) {
    return {
      model: effort ? model.replace(/-(?:low|medium|high|xhigh|max)$/i, '') : model,
      effort,
    };
  }

  quotaPauseScope(model = this.defaultModel): string {
    return /claude|gpt/i.test(model) ? '3p' : 'gem';
  }

  quotaPausePools(scope: string): readonly string[] {
    return [scope === '3p' ? 'agy-claude-gpt' : 'agy-gemini'];
  }

  /** The hook enforces approvals, and keeps read jobs off the user's other MCP servers. */
  validateLaunch(
    job: Pick<JobSpec, 'approvals' | 'approvalTimeoutMin'> & Partial<Pick<JobSpec, 'mode'>>
  ) {
    if (job.approvals === 'on-request' || (job.mode === 'read' && this.hasUserMcpServers()))
      requireAgyHook(this.hooksConfigPath ?? agyHooksPath(), job.approvalTimeoutMin ?? 30);
  }

  /** Servers in agy's global MCP config besides `agents` and the worker bridge. */
  private hasUserMcpServers(): boolean {
    try {
      const config = JSON.parse(readFileSync(this.mcpConfigPath, 'utf8').replace(/^﻿/, ''));
      return Object.keys(config?.mcpServers ?? {}).some(
        name => name !== 'agents' && name !== 'agent_bridge'
      );
    } catch (error) {
      // Only a missing config means no servers; one agy reads but JSON.parse rejects still counts.
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }

  async refreshUsage(): Promise<void> {
    await getAgyUsage({
      run: this.runUsage,
      now: this.now(),
      usageCache: { ...this.usageCache, force: true },
    });
  }

  async detect(options?: { explicit?: boolean }): ReturnType<Connector['detect']> {
    const now = this.now();
    const ttl = startupUsageIntervals().intervalMs;
    let version = this.cachedVersion;
    if (!version || now - this.versionTimestamp >= ttl) {
      try {
        version = (
          await this.executeCmd(CLI.COMMANDS.AGY, ['--version'], undefined, 5000, agyUsageEnv())
        ).trim();
        this.cachedVersion = version;
        this.versionTimestamp = now;
      } catch {
        /* fall through */
      }
    }
    if (!version) {
      return {
        available: false,
        state: 'cli_missing',
        reason:
          'Antigravity CLI not found or not runnable - install `agy` and run it once interactively to sign in',
      };
    }

    const usage = await getAgyUsage({
      run: this.runUsage,
      now: this.now(),
      explicit: options?.explicit,
      usageCache: this.usageCache,
    });
    if (usage && !usage.ok && isUnauthenticated(typeof usage.raw === 'string' ? usage.raw : '')) {
      return {
        available: false,
        state: 'needs_login',
        reason: 'agy is not signed in: run agy once interactively',
      };
    }
    return { available: true, version, exe: CLI.COMMANDS.AGY };
  }

  async models(): Promise<string[]> {
    try {
      const ids = (await fetchModels()).map(m => m.id).filter(Boolean);
      if (ids.length) return ids;
    } catch {
      /* offline: use known list */
    }
    return Object.values(MODELS);
  }

  async health() {
    return {
      ...(await this.detect({ explicit: true })),
      models: await this.models(),
      reviewModel: this.reviewModel,
    };
  }

  sandboxDirs(job: JobSpec): string[] {
    return job.worktree ? [job.worktree.gitDir] : [];
  }

  resumeCommand(sessionId: string) {
    return `agy --conversation ${sessionId}`;
  }

  build(job: JobSpec): ReturnType<Connector['build']> & { env: NodeJS.ProcessEnv } {
    this.validateLaunch(job);
    // The bridge offers search_files to read jobs only.
    const search =
      job.mode === 'read'
        ? ' To search file contents, call `search_files` on the `agent_bridge` server (a regular expression, with optional `path` and `glob`).'
        : '';
    const review = job.readableJobs?.length ? ` ${readJobPreamble(job.readableJobs)}` : '';
    const prompt = this.bridgeInstalled()
      ? `If you need a decision or information from the orchestrator, call \`ask_orchestrator\`; use \`report_progress\` for milestone notes.${search}${review}\n\n${job.prompt}`
      : job.prompt;
    const built = this.builder.buildSync(prompt, {
      model: job.model ?? this.defaultModel,
      mode: job.mode,
      effort: job.effort as AgyEffort | undefined,
      approvals: job.approvals,
      conversationId: job.resumeSession,
      addDirs: this.sandboxDirs(job),
      workingDir: job.cwd,
      logFile: join(dirname(job.finalPath), 'agy.log'),
    });
    return {
      exe: CLI.COMMANDS.AGY,
      args: built.args,
      stdin: built.stdin,
      stdinPlan: built.stdinPlan,
      env: workerEnv(
        process.env,
        {
          ...AGY_NO_AUTO_UPDATE,
          AGENT_JOB_ID: job.id,
          AGENTS_JOBS_HOME: dirname(dirname(dirname(job.finalPath))),
        },
        undefined,
        AGY_ENV_PASSTHROUGH
      ),
    };
  }

  activity(event: unknown): string | undefined {
    const data = event as {
      event?: unknown;
      step_update?: { tool_name?: unknown };
      result?: { response?: unknown };
    } | null;
    const tool = data?.step_update?.tool_name;
    if (data?.event === 'step_update' && typeof tool === 'string' && tool) return `tool: ${tool}`;
    const response = data?.result?.response;
    if (data?.event === 'result' && typeof response === 'string')
      return response.trim() || undefined;
  }

  parse(line: string, stream: 'stdout' | 'stderr'): JobEvent | null {
    if (stream === 'stderr') {
      const trimmed = line.trim();
      if (trimmed.startsWith('AGY_ERROR:')) {
        try {
          const payload = trimmed.slice('AGY_ERROR:'.length).trim();
          const data = JSON.parse(payload);
          const shortError =
            typeof data?.short_error === 'string'
              ? data.short_error
              : typeof data?.error === 'string'
                ? data.error
                : payload;
          const combinedText =
            [data?.short_error, data?.error, data?.message]
              .filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
              .join(' ') || shortError;
          if (
            String(data?.status).toUpperCase() === 'RESOURCE_EXHAUSTED' ||
            data?.error_code === 429 ||
            data?.error_code === '429'
          ) {
            return {
              error: shortError,
              usageLimit: usageLimit(combinedText, new Date(this.now())),
            };
          }
          const isRetryable = Boolean(data?.retryable === true || data?.retryable === 'true');
          return {
            error: isRetryable ? `${shortError} (retryable)` : shortError,
          };
        } catch {
          /* malformed AGY_ERROR json: fall through to regex */
        }
      }
      if (DENIED_PATTERN.test(line)) return { error: line.trim() };
      return QUOTA_PATTERN.test(line) ? quotaEvent(line.trim(), new Date(this.now())) : null;
    }
    let data: Record<string, any>;
    try {
      data = JSON.parse(line);
    } catch {
      return null;
    }
    if (!data || typeof data.event !== 'string') return null;
    if (data.event === 'init') {
      const id = data.init?.conversation_id || data.conversation_id;
      return typeof id === 'string' ? { sessionId: id } : null;
    }
    if (data.event === 'step_update') {
      const message = data.step_update?.tool_info?.error?.message;
      if (typeof message === 'string' && QUOTA_PATTERN.test(message))
        return quotaEvent(message, new Date(this.now()));
      if (data.step_update?.step_type !== 'tool') return null;
      const step = data.step_update;
      const conversationId =
        typeof step.conversation_id === 'string'
          ? step.conversation_id
          : typeof data.conversation_id === 'string'
            ? data.conversation_id
            : '';
      return {
        toolStep: {
          conversationId,
          stepIdx: typeof step.step_index === 'number' ? step.step_index : -1,
          state: typeof step.state === 'string' ? step.state : undefined,
        },
      };
    }
    if (data.event !== 'result' || !data.result) return null;
    const result = data.result;
    const event: JobEvent = {};
    if (typeof result.conversation_id === 'string') event.sessionId = result.conversation_id;
    const response = typeof result.response === 'string' ? result.response.trim() : '';
    const failed = typeof result.status === 'string' && result.status.toUpperCase() !== 'SUCCESS';
    const errorText =
      typeof result.error === 'string'
        ? result.error
        : typeof result.error?.message === 'string'
          ? result.error.message
          : undefined;
    if (errorText && QUOTA_PATTERN.test(errorText))
      return { ...event, ...quotaEvent(errorText, new Date(this.now())) };
    if (failed || errorText) {
      event.error = errorText ?? (response || `agy status ${result.status}`);
    } else if (response) {
      event.final = result.response;
    } else if (Array.isArray(result.denied_actions) && result.denied_actions.length) {
      const names = result.denied_actions
        .map((a: any) => a?.action ?? a?.display_name)
        .filter(Boolean)
        .join(', ');
      event.error = `agy produced no response; auto-denied actions: ${names}`;
    }
    return event;
  }
}
