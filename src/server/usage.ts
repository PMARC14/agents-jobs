import { usagePools, type ConnectorEntry } from '../connectors/index.js';
import { startupConfig } from '../jobs/config.js';
import type { UsagePoolLookup } from '../jobs/connector.js';
import { advisory, poolNamesFor } from '../jobs/scheduling.js';
import { JobStore } from '../jobs/store.js';
import { talliesUsageSchema, usageSchema } from './schemas.js';
import type { UnifiedTool } from './registry.js';

export function createUsageTool(
  entry: ConnectorEntry,
  pools: UsagePoolLookup = usagePools,
  config = startupConfig()
): UnifiedTool {
  const schema = entry.id === 'agy' ? talliesUsageSchema : usageSchema;
  return {
    name: `${entry.prefix}_usage`,
    description: `Read ${entry.id} quota and reset times through its shared usage cache.`,
    zodSchema: schema,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    execute: async args => {
      if (config.connectors[entry.id]?.enabled === false)
        throw new Error(`${entry.id} is disabled in agents-jobs config`);
      const usage: any = await entry.usage({
        refresh: false,
        tallies: (schema.parse(args) as { tallies?: boolean }).tallies ?? false,
      });
      let scheduling: unknown;
      try {
        const home = config.home;
        const names = poolNamesFor(home, pools, entry.id);
        scheduling = advisory(home, pools, new JobStore(home).list(), names);
      } catch {
        /* Advisory only; the raw usage still returns. */
      }
      return JSON.stringify(
        scheduling && usage && typeof usage === 'object' && !Array.isArray(usage)
          ? { ...usage, scheduling }
          : usage,
        null,
        2
      );
    },
  };
}
