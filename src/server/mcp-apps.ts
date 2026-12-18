import type { ClientCapabilities, Tool } from '@modelcontextprotocol/sdk/types.js';
import { VIEWER_HTML } from '../jobs/viewer-page.js';
import { APPS_EXTENSION } from './discover.js';
import { modern } from './mcp-tasks.js';

/** MCP Apps (SEP-1865, stable 2026-01-26): the read-only job viewer behind `agent_list`. */

export const VIEWER_URI = 'ui://agents/viewer.html';
export const APP_MIME = 'text/html;profile=mcp-app';
/** Empty lists allow no origin at all; the page is self-contained and asks for no permissions. */
const uiMeta = {
  ui: {
    csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
    prefersBorder: true,
  },
};

export const viewerResource = {
  uri: VIEWER_URI,
  name: 'job-viewer',
  description: 'Read-only job viewer (MCP App).',
  mimeType: APP_MIME,
  _meta: uiMeta,
};
export const viewerContents = {
  uri: VIEWER_URI,
  mimeType: APP_MIME,
  text: VIEWER_HTML,
  _meta: uiMeta,
};

/**
 * Whether this request's client renders MCP Apps. A 2026-07-28 request declares it in its own
 * `_meta`; a 2025 client declared it at initialize.
 */
export function supportsApps(params: any, initialized?: ClientCapabilities): boolean {
  const capabilities = modern(params)
    ? params._meta['io.modelcontextprotocol/clientCapabilities']
    : initialized;
  const mimeTypes = capabilities?.extensions?.[APPS_EXTENSION]?.mimeTypes;
  return Array.isArray(mimeTypes) && mimeTypes.includes(APP_MIME);
}

/** Links `agent_list` to the viewer; only for clients that support it. */
export const linkViewer = (tools: Tool[]): Tool[] =>
  tools.map(tool =>
    tool.name === 'agent_list' ? { ...tool, _meta: { ui: { resourceUri: VIEWER_URI } } } : tool
  );
