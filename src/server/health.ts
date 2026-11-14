import { z } from 'zod';
import { connectors, type ConnectorEntry } from '../connectors/index.js';
import { readConfig } from '../jobs/config.js';
import type { Connector } from '../jobs/connector.js';
import type { UnifiedTool } from './registry.js';

export async function buildHealthStatus(
  entries: readonly ConnectorEntry[] = connectors,
  config = readConfig()
) {
  const issues: string[] = [];
  const checks = await Promise.all(
    entries.map(async entry => {
      const settings = config.connectors[entry.id];
      const connector = entry.connector as Connector & {
        defaultModel?: string;
        reviewModel?: string;
      };
      const capabilities = connector.capabilitiesFor?.({ transport: settings?.defaultTransport ?? connector.defaultTransport }) ?? connector.capabilities;
      try {
        const detected = await connector.detect();
        if (!detected.available)
          issues.push(`${entry.id}: ${detected.reason ?? 'CLI unavailable'}`);
        return [
          entry.id,
          {
            ...detected,
            capabilities,
            installed: detected.available,
            authenticated: detected.available,
            models: await connector.models(),
            reviewModel: settings?.reviewModel ?? connector.reviewModel,
            defaultModel: settings?.defaultModel ?? connector.defaultModel ?? null,
            jobsEnabled: settings?.enabled !== false,
          },
        ] as const;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        issues.push(`${entry.id}: ${reason}`);
        return [
          entry.id,
          {
            capabilities,
            available: false,
            installed: false,
            authenticated: false,
            reason,
            jobsEnabled: settings?.enabled !== false,
          },
        ] as const;
      }
    })
  );
  const reports = Object.fromEntries(checks);
  return {
    status: issues.length ? 'unhealthy' : 'healthy',
    connectors: reports,
    codexCli: reports.codex,
    agyCli: reports.agy,
    issues,
  };
}

export const healthTool: UnifiedTool = {
  name: 'health',
  description: 'Check CLI detection, model IDs and effective job configuration for all connectors.',
  zodSchema: z.object({ verbose: z.boolean().default(false) }),
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  execute: async () => {
    try {
      const health = await buildHealthStatus();
      return { text: JSON.stringify(health), structuredContent: health };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const health = { status: 'unhealthy', connectors: {}, issues: [message], error: message };
      return { text: JSON.stringify(health), structuredContent: health };
    }
  },
};
