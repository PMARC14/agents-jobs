import { JobManager } from '../jobs/manager.js';
import { JobError } from '../jobs/errors.js';
import type { Connector } from '../jobs/connector.js';
import { Logger } from '../server/logger.js';
import { CodexConnector } from './codex/codex.js';
import { AgyConnector } from './agy/agy.js';
import { ClaudeConnector } from './claude/claude.js';
import { fetchAgyQuota, computeAgyUsage } from './agy/agyUsage.js';

export interface ConnectorEntry {
  id: string;
  prefix: string;
  connector: Connector;
  unsupported: Record<string, readonly unknown[]>;
  usage(args: { refresh: boolean; tallies: boolean; automatic?: boolean }): Promise<unknown>;
}
const codex = new CodexConnector();
const agy = new AgyConnector();
const claude = new ClaudeConnector();
export const connectors: ConnectorEntry[] = [
  { id: 'codex', prefix: 'codex', connector: codex, unsupported: {}, usage: args => codex.usage({ explicit: !args.automatic }) },
  {
    id: 'agy',
    prefix: 'agy',
    connector: agy,
    unsupported: agy.unsupportedOptions,
    async usage(args) {
      const quota = await fetchAgyQuota({ refresh: args.refresh, explicit: !args.automatic, automatic: args.automatic });
      return args.tallies ? { ...quota, tallies: computeAgyUsage() } : quota;
    },
  },
  // `refresh` is a compatibility flag: the shared cache and failure backoff always apply.
  { id: 'claude', prefix: 'claude', connector: claude, unsupported: claude.unsupportedOptions, usage: args => claude.usage({ explicit: !args.automatic }) },
];
export const jobManagers = Object.fromEntries(
  connectors.map(entry => [entry.id, new JobManager(entry.connector, undefined, Logger, {
    connectorFor: id => connectors.find(candidate => candidate.id === id)?.connector,
  })])
);
export function validateOptions(entry: ConnectorEntry, args: Record<string, unknown>) {
  for (const [option, values] of Object.entries(entry.unsupported)) {
    if (values.includes(args[option]))
      throw new Error(`${entry.id} does not support ${option}: ${String(args[option])}`);
  }
}
export function managerForJob(jobId?: string) {
  if (!jobId) return Object.values(jobManagers)[0];
  let connector: string;
  try { connector = Object.values(jobManagers)[0].store.get(jobId).connector; }
  catch (error) { throw error instanceof JobError ? error : new JobError('unknown_job', `Unknown jobId: ${jobId}`); }
  const manager = jobManagers[connector];
  if (!manager) throw new JobError('unknown_connector', `Unknown connector ${connector} for job ${jobId}`);
  return manager;
}
export function managerForTool(name: string, args?: { jobId?: string }) {
  if (name.startsWith('agent_')) return managerForJob(args?.jobId);
  const entry = connectors.find(entry => name.startsWith(`${entry.prefix}_`));
  return entry ? jobManagers[entry.id] : undefined;
}
