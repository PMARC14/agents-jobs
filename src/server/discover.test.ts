import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverResult, startEarlyDiscover, takeEarlyInput, TASK_EXTENSION } from './discover.js';
import { specDiscoverResult } from './client-schemas.js';

const modernMeta = (client = 'discover-test') => ({
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: client, version: '1' },
  'io.modelcontextprotocol/clientCapabilities': { extensions: { [TASK_EXTENSION]: {} } },
});
const line = (message: object) => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n';

test('the early discover reply is spec-conformant and leaves the 2025 capabilities out', () => {
  const result = specDiscoverResult.parse(discoverResult());
  assert.deepEqual(result.capabilities, {
    tools: {},
    resources: {},
    extensions: { [TASK_EXTENSION]: {} },
  });
  assert.deepEqual(result._meta?.['io.modelcontextprotocol/serverInfo'], {
    name: 'agents',
    version: '3.0.0',
  });
});

test('early discover answers before the hand-over and passes everything else on in order', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies: string[] = [];
  output.on('data', chunk => replies.push(String(chunk)));
  const ready = startEarlyDiscover(input, output, 60000);
  const discover = line({ id: 'd1', method: 'server/discover', params: { _meta: modernMeta() } });
  const list = line({ id: 2, method: 'tools/list', params: { _meta: modernMeta() } });
  // One chunk with a discover, a request split across chunks, and a notification without an id.
  input.write(discover + list.slice(0, 10));
  await ready;
  input.write(list.slice(10) + line({ method: 'notifications/initialized' }) + '{"partial');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(replies.length, 1);
  const reply = JSON.parse(replies[0]);
  assert.equal(reply.id, 'd1');
  specDiscoverResult.parse(reply.result);
  const early = takeEarlyInput()!;
  assert.equal(takeEarlyInput(), undefined, 'the input is handed over once');
  assert.equal(early.answered.length, 1);
  let forwarded = '';
  early.input.on('data', chunk => (forwarded += chunk));
  input.end('":1}\n');
  await new Promise(resolve => early.input.once('end', resolve));
  assert.equal(forwarded, list + line({ method: 'notifications/initialized' }) + '{"partial":1}\n');
});

test('an input that ended before the hand-over ends the handed-over stream', async () => {
  const input = new PassThrough();
  startEarlyDiscover(input, new PassThrough(), 10);
  input.end(line({ id: 1, method: 'initialize', params: {} }));
  await new Promise(resolve => input.once('end', resolve));
  const early = takeEarlyInput()!;
  let forwarded = '';
  early.input.on('data', chunk => (forwarded += chunk));
  await new Promise(resolve => early.input.once('end', resolve));
  assert.match(forwarded, /"initialize"/);
});

test('the entry answers discover early, then the server serves both dialects and hides per request', async () => {
  const entry = fileURLToPath(new URL('../index.js', import.meta.url));
  const home = mkdtempSync(join(process.env.AGENTS_JOBS_TEST_HOME!, 'discover-'));
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, AGENTS_JOBS_HOME: home, AGENTS_JOBS_SHOW_SELF_CONNECTOR: '0' },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const waiting = new Map<string | number, (message: any) => void>();
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\n')) >= 0; ) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      waiting.get(message.id)?.(message);
    }
  });
  const exited = new Promise(resolve => child.once('close', resolve));
  const rpc = (id: string | number, method: string, params: object) =>
    new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), 30000);
      waiting.set(id, message => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(line({ id, method, params }));
    });
  try {
    const early = await rpc('d1', 'server/discover', { _meta: modernMeta() });
    specDiscoverResult.parse(early.result);
    const tools = async (client: string) =>
      (await rpc(`list-${client}`, 'tools/list', { _meta: modernMeta(client) })).result.tools.map(
        (tool: any) => tool.name
      );
    // 2026-07-28 has no initialize: the request's clientInfo names the client.
    assert.equal((await tools('claude-code')).includes('claude_agent'), false);
    assert.equal((await tools('other-client')).includes('claude_agent'), true);
    const late = await rpc('d2', 'server/discover', { _meta: modernMeta() });
    assert.deepEqual(late.result, early.result, 'the early and the server reply agree');
    const initialized = await rpc(1, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'legacy-client', version: '1' },
    });
    assert.deepEqual(initialized.result.capabilities.tasks.requests, { tools: { call: {} } });
    assert.equal(initialized.result.resultType, undefined);
  } finally {
    child.stdin.end();
    await exited;
  }
});
