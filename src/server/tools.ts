import { toolRegistry } from './registry.js';
import { registerJobTools } from '../jobs/tools.js';
import { connectors, jobManagers, validateOptions } from '../connectors/index.js';
import { createUsageTool } from './usage.js';
import { healthTool } from './health.js';
import { selftestTool, debugLogTool } from './debug-tools.js';

for (const entry of connectors) {
  const manager = jobManagers[entry.id];
  registerJobTools(toolRegistry, entry.prefix, manager, {
    validate: args => validateOptions(entry, args),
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
