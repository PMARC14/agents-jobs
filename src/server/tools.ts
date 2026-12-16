import { toolRegistry } from './registry.js';
import { registerJobTools } from '../jobs/tools.js';
import { connectors, jobManagers, managerForJob, validateOptions } from '../connectors/index.js';
import { createUsageTool } from './usage.js';
import { JobError } from '../jobs/errors.js';
import { healthTool } from './health.js';
import { selftestTool, debugLogTool } from './debug-tools.js';

for (const entry of connectors) {
  const manager = jobManagers[entry.id];
  registerJobTools(toolRegistry, entry.prefix, manager, {
    validate: args => validateOptions(entry, args),
    managerForJob,
    connectorIds: connectors.map(candidate => candidate.id) as [string, ...string[]],
    // Set only in a nested server (AGENTS_JOBS_ALLOW_NESTED=1) running inside a worker job.
    parentJobId: process.env.AGENT_JOB_ID || undefined,
    managerForConnector: id => (Object.hasOwn(jobManagers, id) ? jobManagers[id] : undefined),
    validateRetry: (source, args) => {
      const job = source.store.get(args.jobId);
      const target = connectors.find(
        candidate => candidate.id === (args.connector ?? job.connector)
      );
      if (!target) throw new JobError('unknown_connector', `Unknown connector: ${args.connector}`);
      validateOptions(target, {
        ...job,
        model: args.model ?? job.model,
        transport: target.id === job.connector ? job.transport : undefined,
      });
    },
  });
  toolRegistry.push(createUsageTool(entry));
}
export const codexJobManager = jobManagers.codex;
export function registerStandaloneTools(registry: typeof toolRegistry) {
  registry.push(healthTool, selftestTool, debugLogTool);
}
registerStandaloneTools(toolRegistry);
export { jobManagers, connectors, managerForTool } from '../connectors/index.js';
export * from './registry.js';
