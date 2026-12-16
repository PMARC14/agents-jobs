import { startupConfig } from '../jobs/config.js';
import { MODERN_PROTOCOL } from './discover.js';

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
type RequestParams = { _meta?: Record<string, unknown> };
/**
 * The client a request comes from, by the request's own dialect. A 2026-07-28 request names it
 * only in `_meta["io.modelcontextprotocol/clientInfo"]` (there is no initialize, and no fallback);
 * a 2025 request is the client that initialized, whatever its `_meta` says.
 * `initializeName` overrides the name recorded at initialize (for a server other than this one).
 */
export function clientNameForRequest(
  meta?: Record<string, unknown>,
  initializeName: string | undefined = clientName
): string | undefined {
  if (meta?.['io.modelcontextprotocol/protocolVersion'] !== MODERN_PROTOCOL) return initializeName;
  const info = meta['io.modelcontextprotocol/clientInfo'] as { name?: unknown } | undefined;
  return typeof info?.name === 'string' ? info.name : undefined;
}
/** What health reports about the requesting client. */
export function clientInfo(
  prefixOf: (connector: string) => string | undefined,
  params?: RequestParams
) {
  const name = clientNameForRequest(params?._meta);
  return {
    name: name ?? null,
    connector: selfConnectorOf(name) ?? null,
    hiddenTools: [...hiddenToolsFor(name, prefixOf)],
  };
}
export function hiddenForCurrentClient(prefixOf: (connector: string) => string | undefined) {
  return hiddenToolsFor(clientName, prefixOf);
}
/**
 * Tool names hidden for one request. The spec says servers SHOULD NOT change behavior on
 * clientInfo; hiding a client's own connector is an owner preference that `showSelfConnector` undoes.
 */
export function hiddenForRequest(
  prefixOf: (connector: string) => string | undefined,
  params?: RequestParams
) {
  return hiddenToolsFor(clientNameForRequest(params?._meta), prefixOf);
}
