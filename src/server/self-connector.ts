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

/** Tools that change a job; hidden from `readOnlyClients` along with every connector's launch tool. */
export const CONTROL_TOOLS = [
  'agent_message',
  'agent_answer',
  'agent_retry',
  'agent_stop',
  'agent_pr_feedback',
] as const;

/** A client named in `readOnlyClients` (case-insensitive) may view jobs but not launch, steer or stop them. */
export function isReadOnlyClient(
  clientName: string | undefined,
  readOnly: readonly string[] = startupConfig().readOnlyClients ?? []
): boolean {
  const name = clientName?.trim().toLowerCase();
  return !!name && readOnly.some(entry => entry.trim().toLowerCase() === name);
}

/** Tool names hidden from this client: its own connector's launch and usage tools, and for a read-only client every launch and control tool. */
export function hiddenToolsFor(
  clientName: string | undefined,
  prefixOf: (connector: string) => string | undefined,
  show = startupConfig().showSelfConnector,
  readOnly?: readonly string[],
  prefixes: readonly string[] = launchPrefixes
): Set<string> {
  const self = selfConnectorOf(clientName);
  const prefix = self && prefixOf(self);
  const hidden = new Set<string>(show || !prefix ? [] : [`${prefix}_agent`, `${prefix}_usage`]);
  if (isReadOnlyClient(clientName, readOnly))
    for (const name of [...prefixes.map(p => `${p}_agent`), ...CONTROL_TOOLS]) hidden.add(name);
  return hidden;
}

let clientName: string | undefined;
let launchPrefixes: readonly string[] = [];
/** The initialize name as the transport knows it, before `notifications/initialized` arrives. */
let initializeSource: () => string | undefined = () => undefined;
/** Recorded at initialize; health reports it so the detection can be checked per client. */
export function setClientName(name: string | undefined) {
  clientName = name;
}
/** Set once at startup: every connector's launch prefix, and where to read the initialize name. */
export function configureClients(options: {
  prefixes: readonly string[];
  initializeName?: () => string | undefined;
}) {
  launchPrefixes = options.prefixes;
  if (options.initializeName) initializeSource = options.initializeName;
}
const initializeName = () => clientName ?? initializeSource();
/** Why a hidden tool is refused for this client. */
export function hiddenReason(toolName: string, name: string | undefined): string {
  return isReadOnlyClient(name) && !toolName.endsWith('_usage')
    ? `${toolName} is not available to this client: it is listed in readOnlyClients and may only view jobs`
    : `${toolName} is hidden from this client, which has its own native subagents; set showSelfConnector (or AGENTS_JOBS_SHOW_SELF_CONNECTOR=1) to use it`;
}
type RequestParams = { arguments?: Record<string, unknown>; _meta?: Record<string, unknown> };
/**
 * The client a request comes from, by the request's own dialect. A 2026-07-28 request names it
 * only in `_meta["io.modelcontextprotocol/clientInfo"]` (there is no initialize, and no fallback);
 * a 2025 request is the client that initialized, whatever its `_meta` says.
 * `initializeName` overrides the name recorded at initialize (for a server other than this one).
 */
export function clientNameForRequest(
  meta?: Record<string, unknown>,
  initialized: string | undefined = initializeName()
): string | undefined {
  if (meta?.['io.modelcontextprotocol/protocolVersion'] !== MODERN_PROTOCOL) return initialized;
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
  return hiddenToolsFor(initializeName(), prefixOf);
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
/** The refusal for a restricted call on this request, or undefined when the request may call it. */
export function refusalForRequest(
  toolName: string,
  prefixOf: (connector: string) => string | undefined,
  params?: RequestParams
): string | undefined {
  const name = clientNameForRequest(params?._meta);
  const remove = params?.arguments?.remove;
  if (
    toolName === 'agent_collect' &&
    remove !== undefined &&
    remove !== 'none' &&
    isReadOnlyClient(name)
  )
    return 'Clients listed in readOnlyClients cannot remove a worktree or branch with agent_collect. Omit remove or set it to "none".';
  return hiddenToolsFor(name, prefixOf).has(toolName) ? hiddenReason(toolName, name) : undefined;
}
