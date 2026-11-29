import type { ConnectorEntry } from '../connectors/index.js';
import { readConfig } from '../jobs/config.js';
import { advisory, readPools } from '../jobs/scheduling.js';
import { JobStore } from '../jobs/store.js';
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
        throw new Error(`${entry.id} is disabled in agents-jobs config`);
      const usage: any = await entry.usage(usageSchema.parse(args));
      let scheduling: unknown;
      try {
        const home = readConfig().home;
        // A connector's pools are named after it (`claude`, `codex`) or prefixed with it (`agy-gemini`).
        const pools = readPools(home).filter(pool => pool.name === entry.id || pool.name.startsWith(`${entry.id}-`)).map(pool => pool.name);
        scheduling = advisory(home, new JobStore(home).list(), pools);
      } catch { /* Advisory only; the raw usage still returns. */ }
      return JSON.stringify(scheduling && usage && typeof usage === 'object' && !Array.isArray(usage) ? { ...usage, scheduling } : usage, null, 2);
    },
  };
}
