import { JobManager } from '../jobs/manager.js';
import { JobError } from '../jobs/errors.js';
import { startupConfig } from '../jobs/config.js';
import type { Connector, UsagePoolLookup } from '../jobs/connector.js';
import { Logger } from '../server/logger.js';
import { CodexConnector } from './codex/codex.js';
import { isCodexUnauthenticated } from './codex/codexUsage.js';
import { resolveCodexBinary } from './codex/versionDetection.js';
import { AgyConnector } from './agy/agy.js';
import { ClaudeConnector, isClaudeUnauthenticated } from './claude/claude.js';
import { fetchAgyQuota, computeAgyUsage, isUnauthenticated } from './agy/agyUsage.js';

export interface ConnectorEntry {
  id: string;
  prefix: string;
  connector: Connector;
  unsupported: Record<string, readonly unknown[]>;
  usage(args: {
    refresh: boolean;
    tallies: boolean;
    automatic?: boolean;
    force?: boolean;
  }): Promise<unknown>;
  isInstalled?: () => boolean;
  isSignedOut?: (text: string) => boolean;
}
const codex = new CodexConnector();
const agy = new AgyConnector();
const claude = new ClaudeConnector();
export const connectors: ConnectorEntry[] = [
  {
    id: 'codex',
    prefix: 'codex',
    connector: codex,
    unsupported: {},
    usage: args => codex.usage({ explicit: !args.automatic, force: args.force }),
    isInstalled: () => resolveCodexBinary().resolved,
    isSignedOut: isCodexUnauthenticated,
  },
  {
    id: 'agy',
    prefix: 'agy',
    connector: agy,
    unsupported: agy.unsupportedOptions,
    async usage(args) {
      const quota = await fetchAgyQuota({
        refresh: args.refresh,
        explicit: !args.automatic,
        automatic: args.automatic,
        ...(args.force ? { usageCache: { force: true } } : {}),
      });
      return args.tallies ? { ...quota, tallies: computeAgyUsage() } : quota;
    },
    isSignedOut: isUnauthenticated,
  },
  // `refresh` is a compatibility flag: the shared cache and failure backoff always apply.
  {
    id: 'claude',
    prefix: 'claude',
    connector: claude,
    unsupported: claude.unsupportedOptions,
    usage: args => claude.usage({ explicit: !args.automatic, force: args.force }),
    isSignedOut: isClaudeUnauthenticated,
  },
];
export function createUsagePoolLookup(entries: readonly ConnectorEntry[]): UsagePoolLookup {
  return new Map(
    entries.flatMap(({ id, connector }) =>
      Object.entries(connector.usagePools ?? {}).map(
        ([pool, source]) => [pool, { ...source, connectorId: id }] as const
      )
    )
  );
}
export const usagePools = createUsagePoolLookup(connectors);
export const jobManagers = Object.fromEntries(
  connectors.map(entry => [
    entry.id,
    new JobManager(entry.connector, startupConfig(), Logger, {
      connectorFor: id => connectors.find(candidate => candidate.id === id)?.connector,
      usagePools,
    }),
  ])
);
export function validateOptions(entry: ConnectorEntry, args: Record<string, unknown>) {
  for (const [option, values] of Object.entries(entry.unsupported)) {
    if (values.includes(args[option]))
      throw new JobError(
        'invalid_arguments',
        `${entry.id} does not support ${option}: ${String(args[option])}`
      );
  }
}
export function managerForJob(jobId?: string) {
  if (!jobId) return Object.values(jobManagers)[0];
  // The store throws JobError unknown_job or invalid_arguments; other failures stay internal.
  const connector = Object.values(jobManagers)[0].store.get(jobId).connector;
  if (!Object.hasOwn(jobManagers, connector))
    throw new JobError('unknown_connector', `Unknown connector ${connector} for job ${jobId}`);
  return jobManagers[connector];
}
export function managerForTool(name: string, args?: { jobId?: string }) {
  if (name.startsWith('agent_')) return managerForJob(args?.jobId);
  const entry = connectors.find(entry => name.startsWith(`${entry.prefix}_`));
  return entry ? jobManagers[entry.id] : undefined;
}
