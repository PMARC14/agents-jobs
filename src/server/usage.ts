import type { ConnectorEntry } from '../connectors/index.js';
import { readConfig } from '../jobs/config.js';
import { usageSchema } from './schemas.js';
import type { UnifiedTool } from './registry.js';

export function createUsageTool(entry: ConnectorEntry): UnifiedTool {
  return {
    name: `${entry.prefix}_usage`,
    description: `Read ${entry.id} quota and reset times through its shared usage cache.`,
    zodSchema: usageSchema,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    execute: async args => {
      if (readConfig().connectors[entry.id]?.enabled === false)
        throw new Error(`${entry.id} is disabled in agent-jobs config`);
      return JSON.stringify(await entry.usage(usageSchema.parse(args)), null, 2);
    },
  };
}
