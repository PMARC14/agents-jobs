import { startupConfig } from '../jobs/config.js';

/**
 * Which connector the connected MCP client itself is, from the name it sends at initialize. A client
 * uses its own native subagents, so its own connector's tools are hidden unless `showSelfConnector`
 * (or AGENTS_JOBS_SHOW_SELF_CONNECTOR=1) asks for them, for example when testing.
 */
const CLIENTS: ReadonlyArray<readonly [connector: string, pattern: RegExp]> = [
  ['claude', /^claude[-_ ]?code/i],
  ['codex', /^codex/i],
  ['agy', /^(antigravity|agy)\b/i],
];

export function selfConnectorOf(clientName: string | undefined): string | undefined {
  if (!clientName) return undefined;
  return CLIENTS.find(([, pattern]) => pattern.test(clientName))?.[0];
}

/** Tool names hidden from this client: its own connector's launch and usage tools. */
export function hiddenToolsFor(
  clientName: string | undefined,
  prefixOf: (connector: string) => string | undefined,
  show = startupConfig().showSelfConnector
): Set<string> {
  const self = selfConnectorOf(clientName);
  const prefix = self && prefixOf(self);
  return show || !prefix ? new Set() : new Set([`${prefix}_agent`, `${prefix}_usage`]);
}

let clientName: string | undefined;
/** Recorded at initialize; health reports it so the detection can be checked per client. */
export function setClientName(name: string | undefined) {
  clientName = name;
}
export function clientInfo(prefixOf: (connector: string) => string | undefined) {
  return {
    name: clientName ?? null,
    connector: selfConnectorOf(clientName) ?? null,
    hiddenTools: [...hiddenToolsFor(clientName, prefixOf)],
  };
}
export function hiddenForCurrentClient(prefixOf: (connector: string) => string | undefined) {
  return hiddenToolsFor(clientName, prefixOf);
}
