import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import {
  discoverResult,
  KNOWN_PROTOCOLS,
  startEarlyDiscover,
  takeEarlyInput,
  TASK_EXTENSION,
} from './discover.js';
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

const entry = fileURLToPath(new URL('../index.js', import.meta.url));
/** The entry as a client starts it, without this test process's worker or probe markers. */
function spawnEntry() {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENTS_JOBS_HOME: mkdtempSync(join(process.env.AGENTS_JOBS_TEST_HOME!, 'discover-')),
    AGENTS_JOBS_SHOW_SELF_CONNECTOR: '0',
  };
  for (const marker of ['AGENT_JOB_ID', 'AGENTS_JOBS_PROBE', 'AGENTS_JOBS_ALLOW_NESTED'])
    delete env[marker];
  const child = spawn(process.execPath, [entry], {
    env,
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
  const exited = new Promise<number | null>(resolve => child.once('close', resolve));
  /** Resolves with the reply to `id`; `send` false waits for a request written some other way. */
  const reply = (id: string | number, method: string, params?: object, send = true) =>
    new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), 30000);
      waiting.set(id, message => {
        clearTimeout(timer);
        resolve(message);
      });
      if (send) child.stdin.write(line({ id, method, params }));
    });
  return { child, exited, rpc: reply };
}

test('the entry answers discover early, then the server serves both dialects and hides per request', async () => {
  const { child, exited, rpc } = spawnEntry();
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
    // health reports the requesting client from its _meta, not only from initialize.
    const health = await rpc('h1', 'tools/call', {
      name: 'health',
      arguments: {},
      _meta: modernMeta('claude-code'),
    });
    const client = health.result.structuredContent.client;
    assert.equal(client.name, 'claude-code');
    assert.equal(client.connector, 'claude');
    assert.ok(client.hiddenTools.includes('claude_agent'));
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

test('the entry exits cleanly when its input closes at once', async () => {
  const { child, exited } = spawnEntry();
  child.stdin.end();
  assert.equal(await exited, 0);
});

test('two 5 MiB requests and a ping sent before the server loads all get replies', async () => {
  const { child, exited, rpc } = spawnEntry();
  try {
    const big = (id: number) =>
      line({
        id,
        method: 'tools/call',
        params: {
          name: 'no_such_tool',
          arguments: { blob: 'a'.repeat(5 << 20) },
          _meta: modernMeta(),
        },
      });
    const replies = [
      rpc(1, 'tools/call', {}, false),
      rpc(2, 'tools/call', {}, false),
      rpc(3, 'ping', {}, false),
    ];
    child.stdin.write(
      big(1) + big(2) + line({ id: 3, method: 'ping', params: { _meta: modernMeta() } })
    );
    for (const reply of await Promise.all(replies))
      assert.ok('result' in reply || 'error' in reply);
  } finally {
    child.stdin.end();
    await exited;
  }
});

test('the early reader replays large input in order, byte for byte, with backpressure', async () => {
  const input = new PassThrough();
  const ready = startEarlyDiscover(input, new PassThrough(), 60000);
  const big = (id: number) =>
    line({
      id,
      method: 'tools/call',
      params: { name: 'x', arguments: { blob: 'a'.repeat(5 << 20) } },
    });
  // A CRLF line and an unterminated last line pass through as sent.
  const sent = big(1) + big(2).replace(/\n$/, '\r\n') + line({ id: 3, method: 'ping' }) + '{"tail"';
  // Uneven chunks, as a pipe delivers them.
  for (let at = 0; at < sent.length; at += 65521) input.write(sent.slice(at, at + 65521));
  await ready;
  await new Promise(resolve => setImmediate(resolve));
  const early = takeEarlyInput()!;
  const received: Buffer[] = [];
  early.input.on('data', chunk => received.push(chunk));
  input.end(':1}\n');
  await new Promise(resolve => early.input.once('end', resolve));
  assert.equal(Buffer.concat(received).toString(), sent + ':1}\n');
});

test('only string or number discover ids are answered early, and unknown versions get -32022', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies: any[] = [];
  output.setEncoding('utf8');
  output.on('data', chunk =>
    replies.push(
      ...String(chunk)
        .trim()
        .split('\n')
        .map(text => JSON.parse(text))
    )
  );
  const ready = startEarlyDiscover(input, output, 60000);
  const nullId = line({ id: null, method: 'server/discover', params: {} });
  input.write(
    nullId +
      line({
        id: 7,
        method: 'server/discover',
        params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } },
      }) +
      line({ id: 8, method: 'server/discover', params: {} })
  );
  await ready;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(
    replies.map(reply => reply.id),
    [7, 8]
  );
  assert.equal(replies[0].error.code, -32022);
  assert.deepEqual(replies[0].error.data, { supported: ['2026-07-28'], requested: '2099-01-01' });
  const early = takeEarlyInput()!;
  let forwarded = '';
  early.input.on('data', chunk => (forwarded += chunk));
  input.end();
  await new Promise(resolve => early.input.once('end', resolve));
  assert.equal(forwarded, nullId, 'the null-id discover is left to the server');
});

test('the accepted legacy versions are the SDK versions', () => {
  assert.deepEqual(KNOWN_PROTOCOLS.slice(1), SUPPORTED_PROTOCOL_VERSIONS);
});

test('input that closes without an end, or fails, still reaches the handed-over stream', async () => {
  for (const how of ['close', 'error'] as const) {
    const input = new PassThrough();
    startEarlyDiscover(input, new PassThrough(), 10);
    input.write(line({ id: 1, method: 'ping' }));
    await new Promise(resolve => setImmediate(resolve));
    const early = takeEarlyInput()!;
    let forwarded = '';
    early.input.on('data', chunk => (forwarded += chunk));
    const errors: Error[] = [];
    early.input.on('error', error => errors.push(error));
    const closed = new Promise(resolve => early.input.once('close', resolve));
    await new Promise(resolve => setImmediate(resolve));
    if (how === 'close') input.destroy();
    else input.destroy(new Error('read failed'));
    await closed;
    if (how === 'close') assert.match(forwarded, /"ping"/);
    else assert.equal(errors[0]?.message, 'read failed');
  }
});

test('a broken output during the early phase does not crash the reader', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const ready = startEarlyDiscover(input, output, 60000);
  output.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  await new Promise(resolve => setImmediate(resolve));
  input.write(line({ id: 'd', method: 'server/discover', params: {} }));
  await ready;
  const early = takeEarlyInput()!;
  early.input.resume();
  await new Promise(resolve => early.input.once('end', resolve));
});
