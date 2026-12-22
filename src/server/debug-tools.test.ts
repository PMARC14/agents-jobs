import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { runSelftest } from './debug-tools.js';
import { TrafficLog, installRequestErrorReporting } from './traffic-log.js';
import {
  clientTaskGet,
  clientInputRequests,
  clientAgentTaskMeta,
  clientTaskBase,
} from './client-schemas.js';
import { readConfig } from '../jobs/config.js';
import { CodexConnector } from '../connectors/codex/codex.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';

test('live selftest exercises the real adapter in-process without a CLI', async () => {
  const home = mkdtempSync(join(tmpdir(), 'task-selftest-log-'));
  try {
    const log = new TrafficLog('codex', home);
    const result = await runSelftest(log);
    assert.equal(result.pass, true, JSON.stringify(result.steps));
    assert.equal(result.steps.length, 15);
    assert.equal(result.logPath, log.path);
    const entries = log.tail(200).map(line => JSON.parse(line));
    assert.ok(entries.some(entry => entry.dir === 'in' && entry.method === 'tasks/get'));
    assert.ok(entries.some(entry => entry.dir === 'out' && entry.id));
    assert.ok(!readFileSync(log.path, 'utf8').includes('fake selftest result'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the old terminal envelope fails the exact client discriminator (invalid_union regression)', () => {
  const old = {
    resultType: 'complete',
    content: [{ type: 'text', text: 'result' }],
    isError: false,
  };
  assert.equal(clientTaskGet.safeParse(old).success, false);
  for (const status of ['working', 'input_required', 'completed', 'failed', 'cancelled']) {
    assert.ok(clientTaskGet.safeParse({ taskId: 'job-1', status }).success);
  }
  assert.equal(clientTaskBase.safeParse({ taskId: 'a b', status: 'working' }).success, false);
  assert.equal(
    clientTaskBase.safeParse({ taskId: 'x'.repeat(129), status: 'working' }).success,
    false
  );
  assert.equal(clientAgentTaskMeta.safeParse({ kind: 'codex agent' }).success, false);
  assert.equal(
    clientAgentTaskMeta.safeParse({ modelImmediateResponse: 'x'.repeat(20001) }).success,
    false
  );
  assert.ok(
    clientInputRequests.safeParse({
      q: { method: 'elicitation/create', params: { message: 'question' } },
    }).success
  );
});

test('traffic summaries redact content at both levels, bound arguments and bytes, and rotate three files', () => {
  const home = mkdtempSync(join(tmpdir(), 'task-traffic-'));
  try {
    for (const full of [false, true]) {
      const log = new TrafficLog(full ? 'full' : 'summary', home, 6000, full);
      for (let i = 0; i < 30; i++) {
        log.message('in', {
          id: i,
          method: 'tools/call',
          params: {
            name: 'codex_agent',
            arguments: {
              prompt: 'secret prompt',
              nested: { message: 'secret message' },
              label: 'x'.repeat(1000),
            },
          },
        });
        log.message('out', {
          id: i,
          result: {
            status: 'completed',
            content: [{ text: 'secret output' }],
            result: { reasoning: 'secret reasoning' },
            tools: Array.from({ length: 1000 }, () => ({ name: 'test' })),
          },
        });
      }
      const lines = log.tail(200);
      assert.ok(lines.length);
      for (const line of lines) {
        assert.doesNotMatch(line, /secret (prompt|message|output|reasoning)/);
        const entry = JSON.parse(line);
        assert.ok(Buffer.byteLength(entry.summary) <= (full ? 16384 : 2048));
        if (entry.method === 'tools/call')
          assert.ok(JSON.parse(entry.summary).arguments.length <= 200);
      }
      assert.equal(
        readdirSync(join(home, 'logs')).filter(name => name.startsWith(full ? 'full-' : 'summary-'))
          .length,
        3
      );
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('handler errors retain a structured code, failing step, field, and logged stack', async () => {
  const home = mkdtempSync(join(tmpdir(), 'task-handler-'));
  try {
    let handler: any;
    const server = {
      setRequestHandler(_schema: unknown, value: unknown) {
        handler = value;
      },
    } as unknown as Server;
    const log = new TrafficLog('codex', home);
    installRequestErrorReporting(server, log);
    server.setRequestHandler(z.object({ method: z.literal('tasks/get') }), async () => {
      throw new Error('taskId lookup failed');
    });
    await assert.rejects(
      handler({ method: 'tasks/get' }, {}),
      (error: any) =>
        error.code === -32603 &&
        error.message.includes('tasks/get handler: taskId lookup failed') &&
        error.data.step === 'tasks/get'
    );
    assert.match(log.tail(1)[0], /stack/);
    assert.match(log.tail(1)[0], /taskId lookup failed/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('Codex transport defaults: app-server fallback, config, environment override and invalid values', () => {
  const home = mkdtempSync(join(tmpdir(), 'task-config-'));
  try {
    assert.equal(
      readConfig({ AGENTS_JOBS_HOME: home }).connectors.codex?.defaultTransport,
      undefined
    );
    assert.equal(new CodexConnector().defaultTransport, 'app-server'); // the fallback when nothing is configured
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({ connectors: { codex: { defaultTransport: 'app-server' } } })
    );
    assert.equal(
      readConfig({ AGENTS_JOBS_HOME: home }).connectors.codex.defaultTransport,
      'app-server'
    );
    assert.equal(
      readConfig({ AGENTS_JOBS_HOME: home, AGENTS_JOBS_CODEX_TRANSPORT: 'exec' }).connectors.codex
        .defaultTransport,
      'exec'
    );
    assert.throws(
      () => readConfig({ AGENTS_JOBS_HOME: home, AGENTS_JOBS_CODEX_TRANSPORT: 'bad' }),
      /defaultTransport/
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('traffic log redacts task arrays and unknown string fields', () => {
  const home = mkdtempSync(join(tmpdir(), 'traffic-tasks-'));
  try {
    const log = new TrafficLog('codex', home);
    for (const args of [
      { task: 'secret task' },
      { tasks: ['secret batch', { future: 'secret future' }] },
    ])
      log.message('in', { method: 'tools/call', params: { name: 'fake', arguments: args } });
    assert.doesNotMatch(log.tail(10).join(' '), /secret/);
    assert.match(log.tail(10).join(' '), /redacted/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('traffic log prune removes only stale per-pid logs from other servers', () => {
  const home = mkdtempSync(join(tmpdir(), 'traffic-prune-'));
  try {
    const log = new TrafficLog('agents', home);
    log.error('start', new Error('x'));
    const dir = join(home, 'logs');
    const live = `other-${process.pid}.ndjson`; // A quiet server that is still running.
    for (const name of [
      'agents-99999999.ndjson',
      'agents-99999999.ndjson.1',
      'agents-2.ndjson',
      'notes.txt',
      live,
    ])
      writeFileSync(join(dir, name), '{}\n');
    const old = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
    for (const name of [
      'agents-99999999.ndjson',
      'agents-99999999.ndjson.1',
      'notes.txt',
      live,
      basename(log.path),
    ])
      utimesSync(join(dir, name), old, old);
    log.prune();
    const left = readdirSync(dir).sort();
    assert.deepEqual(
      left,
      ['agents-2.ndjson', `agents-${process.pid}.ndjson`, 'notes.txt', live].sort()
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('traffic log keeps fd open, rotates cleanly, preserves entries before close, and matches JSON byte size', () => {
  const home = mkdtempSync(join(tmpdir(), 'traffic-open-'));
  const log = new TrafficLog('open', home, 1200, false);
  try {
    const samples = [
      { id: 1, method: 'ping', params: { note: 'plain' } },
      {
        id: 2,
        method: 'tools/call',
        params: { name: 'x', arguments: { label: 'a"b\\c\n\t\x01' } },
      },
      {
        id: 3,
        method: 'test',
        params: {
          emoji: '🚀é中',
          undef: undefined,
          fn: () => {},
          arr: [1, undefined, NaN, Infinity],
        },
      },
      { id: 4, method: 'lone', params: { bad: '\ud800x\udc00', obj: { toJSON: () => 'ok' } } },
    ];
    for (const msg of samples) log.message('in', msg);
    // Readable straight from disk before close().
    const diskEntries = readFileSync(log.path, 'utf8')
      .trimEnd()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.equal(diskEntries.length, samples.length);
    for (let i = 0; i < samples.length; i++) {
      assert.equal(diskEntries[i].size, Buffer.byteLength(JSON.stringify(samples[i])));
    }
    if (process.platform !== 'win32') {
      assert.equal(statSync(log.path).mode & 0o777, 0o600);
    }
    // Force multiple rotations while keeping the fd open.
    for (let i = 0; i < 40; i++) {
      log.message('in', { id: 100 + i, method: 'tools/call', params: { name: `tool-${i}` } });
    }
    const dir = join(home, 'logs');
    const files = readdirSync(dir)
      .filter(name => name.startsWith('open-'))
      .sort();
    assert.equal(files.length, 3);
    const tail = log.tail(200).map(line => JSON.parse(line));
    assert.ok(tail.length > 0);
    assert.equal(tail[tail.length - 1].id, 139);
    // Closing and writing again reopens cleanly.
    log.close();
    log.message('in', { id: 999, method: 'after-close' });
    assert.equal(JSON.parse(log.tail(1)[0]).id, 999);
  } finally {
    log.close();
    rmSync(home, { recursive: true, force: true });
  }
});
