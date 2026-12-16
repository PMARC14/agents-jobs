import { z } from 'zod';
import { connectors, type ConnectorEntry } from '../connectors/index.js';
import { startupConfig } from '../jobs/config.js';
import { clientInfo } from './self-connector.js';
import type { Connector, ConnectorDetectState } from '../jobs/connector.js';
import { registryReviewModel } from '../jobs/scheduling.js';
import { jobWrapper, jobWrapperIssue } from '../jobs/jobobject.js';
import type { UnifiedTool } from './registry.js';

export type ConnectorState = 'ready' | 'needs_login' | 'cli_missing' | 'cli_unusable' | 'error';

/** Turns a detection result into one explicit state with the next step for the user. */
export function describeState(
  { id, loginHint }: Pick<Connector, 'id' | 'loginHint'>,
  available: boolean,
  detected: ConnectorDetectState | undefined,
  reason?: string
) {
  const state: ConnectorState = available ? 'ready' : (detected ?? 'error');
  const nextStep =
    state === 'ready'
      ? undefined
      : state === 'needs_login'
        ? (loginHint ?? 'Sign in to the CLI, then call health again.')
        : state === 'cli_missing'
          ? `Install the ${id} CLI and restart this MCP server; ${id} jobs are off until then.`
          : state === 'cli_unusable'
            ? `Update or reinstall the ${id} CLI so it starts, then restart this MCP server.`
            : 'Check the reason and the server log (debug_log), then call health again.';
  const message = state === 'ready' ? `${id} is ready` : (reason ?? `${id} is unavailable`);
  return { state, message, ...(nextStep ? { nextStep } : {}) };
}

export async function buildHealthStatus(
  entries: readonly ConnectorEntry[] = connectors,
  config = startupConfig()
) {
  const issues: string[] = [];
  const checks = await Promise.all(
    entries.map(async entry => {
      const settings = config.connectors[entry.id];
      const connector = entry.connector as Connector & {
        defaultModel?: string;
        reviewModel?: string;
      };
      const capabilities =
        connector.capabilitiesFor?.({
          transport: settings?.defaultTransport ?? connector.defaultTransport,
        }) ?? connector.capabilities;
      try {
        const detected = await connector.detect({ explicit: true });
        const jobsEnabled = settings?.enabled !== false;
        if (!detected.available && jobsEnabled)
          issues.push(`${entry.id}: ${detected.reason ?? 'CLI unavailable'}`);
        const described = describeState(
          connector,
          detected.available,
          detected.state,
          detected.reason
        );
        return [
          entry.id,
          {
            ...detected,
            ...described,
            capabilities,
            installed: described.state !== 'cli_missing',
            authenticated:
              described.state === 'ready' ? true : described.state === 'needs_login' ? false : null,
            launchable: detected.available && jobsEnabled,
            models: await connector.models(),
            reviewModel:
              settings?.reviewModel ??
              registryReviewModel(config.home, entry.id) ??
              connector.reviewModel,
            defaultModel: settings?.defaultModel ?? connector.defaultModel ?? null,
            jobsEnabled: settings?.enabled !== false,
          },
        ] as const;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (settings?.enabled !== false) issues.push(`${entry.id}: ${reason}`);
        return [
          entry.id,
          {
            capabilities,
            available: false,
            ...describeState(connector, false, undefined, reason),
            installed: false,
            authenticated: null,
            launchable: false,
            reason,
            jobsEnabled: settings?.enabled !== false,
          },
        ] as const;
      }
    })
  );
  const reports = Object.fromEntries(checks);
  const enabled = checks.map(([, report]) => report).filter(report => report.jobsEnabled);
  if (!enabled.length) issues.push('no connector enabled');
  // Cached after the first call; makes the launcher verdict current even before any spawn.
  jobWrapper();
  const launcher = jobWrapperIssue();
  if (launcher) issues.push(launcher);
  const launchable = enabled.filter(report => report.launchable).length;
  // An enabled connector whose CLI is missing counts as not in use. Any other non-ready enabled connector degrades.
  const broken = enabled.some(report => report.state !== 'ready' && report.state !== 'cli_missing');
  const status = launchable === 0 ? 'unhealthy' : broken ? 'degraded' : 'healthy';
  return {
    status,
    summary: Object.entries(reports).map(([id, report]) => {
      const r = report as { state: string; message: string; nextStep?: string };
      return r.state === 'ready'
        ? `${id}: ready`
        : `${id}: ${r.state}: ${r.message}${r.nextStep ? ` ${r.nextStep}` : ''}`;
    }),
    connectors: reports,
    issues,
  };
}

export const healthTool: UnifiedTool = {
  name: 'health',
  description:
    'Check each enabled connector: ready, needs_login, cli_missing (connector off) or cli_unusable, with the next step, plus model IDs and job configuration. status is healthy (something is launchable and every installed enabled connector is ready; missing CLIs do not count), degraded (something is launchable but an installed enabled connector needs login, is unusable or errored) or unhealthy (none launchable).',
  zodSchema: z.object({ verbose: z.boolean().default(false) }),
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  execute: async (_args, _onProgress, _signal, meta) => {
    try {
      const health = {
        ...(await buildHealthStatus()),
        client: clientInfo(id => connectors.find(entry => entry.id === id)?.prefix, {
          _meta: meta,
        }),
      };
      return { text: JSON.stringify(health), structuredContent: health };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const health = { status: 'unhealthy', connectors: {}, issues: [message], error: message };
      return { text: JSON.stringify(health), structuredContent: health };
    }
  },
};
