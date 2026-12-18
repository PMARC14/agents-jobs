import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, meta } from '../jobs/test-helpers.js';
import { JobStore } from '../jobs/store.js';
import { VIEWER_HTML } from '../jobs/viewer-page.js';
import { APPS_EXTENSION, discoverResult } from './discover.js';
import { APP_MIME, supportsApps, VIEWER_URI } from './mcp-apps.js';
import { MODERN_PROTOCOL } from './mcp-tasks.js';

const APPS = { extensions: { [APPS_EXTENSION]: { mimeTypes: [APP_MIME] } } };
const CSP = { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] };
type Era = 'legacy' | 'modern';

/** The real server over stdio, as one client in one protocol dialect. */
async function connect(
  home: string,
  era: Era,
  capabilities: object,
  name = 'apps-test',
  extraEnv: Record<string, string> = {}
) {
  const env: NodeJS.ProcessEnv = { ...process.env, AGENTS_JOBS_HOME: home, ...extraEnv };
  for (const marker of ['AGENT_JOB_ID', 'AGENTS_JOBS_PROBE', 'AGENTS_JOBS_ALLOW_NESTED'])
    if (!(marker in extraEnv)) delete env[marker];
  const child = spawn(process.execPath, [fileURLToPath(new URL('../index.js', import.meta.url))], {
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
  const waiting = new Map<number, (message: any) => void>();
  let buffer = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\n')) >= 0; ) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      waiting.get(message.id)?.(message);
    }
  });
  let nextId = 0;
  const metaFor = (caps: object) => ({
    'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL,
    'io.modelcontextprotocol/clientInfo': { name, version: '1' },
    'io.modelcontextprotocol/clientCapabilities': caps,
  });
  const request = (method: string, params: object = {}, overrideCapabilities?: object) =>
    new Promise<any>((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => reject(new Error(`Timed out: ${method}`)), 30000);
      waiting.set(id, message => {
        clearTimeout(timer);
        resolve(message);
      });
      const sent =
        era === 'modern'
          ? { ...params, _meta: metaFor(overrideCapabilities ?? capabilities) }
          : params;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: sent }) + '\n');
    });
  const hello =
    era === 'modern'
      ? await request('server/discover')
      : await request('initialize', {
          protocolVersion: '2025-11-25',
          capabilities,
          clientInfo: { name, version: '1' },
        });
  return {
    hello: hello.result,
    request,
    close: async () => {
      child.stdin.end();
      await exited;
    },
  };
}

for (const era of ['legacy', 'modern'] as const) {
  test(`the viewer is offered only to hosts with MCP Apps (${era})`, async () => {
    const f = fixture();
    const store = new JobStore(f.home);
    const now = Date.now(); // Recent, or retention prunes it at startup.
    const ended = { state: 'completed', createdAt: now, finishedAt: now, label: 'one' } as const;
    store.create(meta(f.home, { id: 'job-a', ...ended }), 'p');
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({ wakeHold: false, readOnlyClients: ['viewer-only'] })
    );
    const clients = [];
    try {
      const host = await connect(f.home, era, APPS);
      clients.push(host);
      const plain = await connect(f.home, era, {});
      clients.push(plain);
      const viewer = await connect(f.home, era, APPS, 'viewer-only');
      clients.push(viewer);
      assert.deepEqual(host.hello.capabilities.extensions[APPS_EXTENSION], {});

      const tools = async (client: typeof host) =>
        (await client.request('tools/list')).result.tools as any[];
      const linked = await tools(host);
      const list = linked.find(tool => tool.name === 'agent_list');
      assert.deepEqual(list._meta, { ui: { resourceUri: VIEWER_URI } });
      assert.deepEqual(
        linked.filter(tool => tool._meta).map(tool => tool.name),
        ['agent_list']
      );
      // Without the extension: the same tools, minus only the link.
      const { _meta: _link, ...unlinked } = list;
      assert.deepEqual(
        await tools(plain),
        linked.map(tool => (tool === list ? unlinked : tool))
      );

      const called = async (client: typeof host) =>
        (await client.request('tools/call', { name: 'agent_list', arguments: {} })).result;
      const result = await called(plain);
      assert.deepEqual(await called(host), result);
      assert.equal(result.content.length, 1);
      assert.equal(JSON.parse(result.content[0].text)[0].jobId, 'job-a');

      const uris = async (client: typeof host) =>
        (await client.request('resources/list')).result.resources as any[];
      const entry = (await uris(host)).find(resource => resource.uri === VIEWER_URI);
      assert.equal(entry.mimeType, 'text/html;profile=mcp-app');
      assert.deepEqual(entry._meta.ui.csp, CSP);
      assert.ok(!(await uris(plain)).some(resource => resource.uri.startsWith('ui:')));

      const read = (await host.request('resources/read', { uri: VIEWER_URI })).result;
      assert.deepEqual([read.ttlMs, read.cacheScope], [0, 'private']);
      if (era === 'modern') assert.equal(read.resultType, 'complete');
      assert.deepEqual(read.contents, [
        {
          uri: VIEWER_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: VIEWER_HTML,
          _meta: { ui: { csp: CSP, prefersBorder: true } },
        },
      ]);
      for (const uri of ['ui://agents/other.html', `${VIEWER_URI}?x=1`, 'ui://agents/../x'])
        assert.equal((await host.request('resources/read', { uri })).error.code, -32602);
      const missing = await host.request('resources/read', { uri: 'agents://jobs/nope/status' });
      assert.equal(missing.error.code, era === 'legacy' ? -32002 : -32602);
      // Non-Apps clients may still read VIEWER_URI directly.
      const plainRead = (await plain.request('resources/read', { uri: VIEWER_URI })).result;
      assert.equal(plainRead.contents[0].text, VIEWER_HTML);

      // On 2026-07-28, toggling the extension per request on one connection adds/drops the viewer.
      if (era === 'modern') {
        const droppedTools = (await host.request('tools/list', {}, {})).result.tools as any[];
        assert.equal(droppedTools.find(tool => tool.name === 'agent_list')._meta, undefined);
        const droppedResources = (await host.request('resources/list', {}, {})).result
          .resources as any[];
        assert.ok(!droppedResources.some(resource => resource.uri.startsWith('ui:')));
      }

      // A read-only client keeps the viewer and every tool the page calls.
      const allowed = await tools(viewer);
      assert.ok(!allowed.some(tool => tool.name === 'agent_collect'));
      assert.deepEqual(allowed.find(tool => tool.name === 'agent_list')._meta, list._meta);
      for (const name of ['agent_status', 'agent_read'])
        assert.ok(allowed.some(tool => tool.name === name));
      assert.ok((await uris(viewer)).some(resource => resource.uri === VIEWER_URI));
      assert.ok((await viewer.request('resources/read', { uri: VIEWER_URI })).result);
    } finally {
      await Promise.all(clients.map(client => client.close()));
      f.cleanup();
    }
  });
}

test('nested worker server exposes no ui extension or viewer', async () => {
  const f = fixture();
  const clients = [];
  try {
    for (const era of ['legacy', 'modern'] as const) {
      const client = await connect(f.home, era, APPS, 'nested-test', {
        AGENT_JOB_ID: 'parent-job',
      });
      clients.push(client);
      assert.equal(client.hello?.capabilities?.extensions?.[APPS_EXTENSION], undefined);
      const tools = (await client.request('tools/list')).result.tools as any[];
      assert.equal(tools.find(tool => tool.name === 'agent_list')?._meta, undefined);
      const resources = await client.request('resources/list');
      assert.ok(
        resources.error || !resources.result.resources?.some((r: any) => r.uri === VIEWER_URI)
      );
    }
  } finally {
    await Promise.all(clients.map(client => client.close()));
    f.cleanup();
  }
});

test('MCP Apps support is read from the request dialect and needs the HTML MIME type', () => {
  const request = (capabilities?: object) => ({
    _meta: {
      'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL,
      'io.modelcontextprotocol/clientCapabilities': capabilities,
    },
  });
  assert.equal(supportsApps({}, APPS), true);
  assert.equal(supportsApps(undefined, undefined), false);
  assert.equal(supportsApps(request(APPS)), true);
  assert.equal(supportsApps(request({}), APPS), false, 'no fallback to initialize');
  assert.equal(supportsApps(request(undefined), APPS), false);
  for (const settings of [{}, { mimeTypes: ['text/html'] }, { mimeTypes: APP_MIME }])
    assert.equal(supportsApps({}, { extensions: { [APPS_EXTENSION]: settings } }), false);
  const { extensions } = discoverResult().capabilities;
  assert.deepEqual((extensions as Record<string, object>)[APPS_EXTENSION], {});
});
