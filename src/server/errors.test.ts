import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toMcpError, toolErrorResult } from './errors.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { installRequestErrorReporting } from './traffic-log.js';
import { executeTool, toolRegistry } from './registry.js';
import { z } from 'zod';
import { JobError } from '../jobs/errors.js';
import { JobManager } from '../jobs/manager.js';
import { JobStore } from '../jobs/store.js';
import { fixture, fakeConnector, meta } from '../jobs/test-helpers.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const errorOf = (result: ReturnType<typeof toolErrorResult>) =>
  (result.structuredContent as any).error;

test('tool errors carry a JobError reason and its JSON-RPC code', () => {
  const unknown = errorOf(
    toolErrorResult('agent_status', new JobError('unknown_job', 'Unknown jobId: x'))
  );
  assert.deepEqual(unknown, {
    code: -32602,
    reason: 'unknown_job',
    message: 'tools/call agent_status: Unknown jobId: x',
    step: 'agent_status',
  });
  const busy = errorOf(toolErrorResult('agent_message', new JobError('still_reserved', 'busy')));
  assert.equal(busy.code, -32603);
  assert.equal(busy.reason, 'still_reserved');
  const conflict = new JobError('session_busy', 'wait for the session');
  const result = errorOf(toolErrorResult('codex_agent', conflict));
  assert.equal(result.code, -32603);
  assert.equal(result.reason, 'session_busy');
  const rpcError = toMcpError(conflict);
  assert.ok(rpcError instanceof McpError);
  assert.equal(rpcError.code, -32603);
  assert.deepEqual(rpcError.data, { reason: 'session_busy' });
  const plain = toolErrorResult('agent_stop', new Error('boom'));
  assert.equal(plain.isError, true);
  assert.deepEqual(errorOf(plain), {
    code: -32603,
    message: 'tools/call agent_stop: boom',
    step: 'agent_stop',
  });
  assert.equal((plain.content as any)[0].text, 'Error executing agent_stop: boom');
});

test('invalid tool arguments fail with reason invalid_arguments', async () => {
  const name = 'errors_test_tool';
  toolRegistry.push({
    name,
    description: 'test',
    zodSchema: z.object({ verbose: z.boolean() }) as any,
    execute: async () => 'ok',
  });
  try {
    await assert.rejects(
      executeTool(name, { verbose: 'yes' } as any),
      (error: unknown) =>
        error instanceof JobError && error.reason === 'invalid_arguments' && error.code === -32602
    );
    await assert.rejects(
      executeTool('no_such_tool', {}),
      (error: unknown) => error instanceof JobError && error.reason === 'unknown_tool'
    );
  } finally {
    toolRegistry.splice(
      toolRegistry.findIndex(tool => tool.name === name),
      1
    );
  }
});

test('an unknown jobId fails with reason unknown_job, not a file-system error', () => {
  const f = fixture();
  try {
    const store = new JobStore(f.home);
    assert.throws(
      () => store.get('no-such-job'),
      (error: unknown) =>
        error instanceof JobError &&
        error.reason === 'unknown_job' &&
        !/ENOENT|meta\.json/.test(error.message)
    );
    assert.throws(
      () => store.get('../escape'),
      (error: unknown) => error instanceof JobError && error.reason === 'invalid_arguments'
    );
  } finally {
    f.cleanup();
  }
});

test('agent_status and agent_list name the job jobId, never id', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    manager.store.create(
      meta(f.home, { id: 'named-job', state: 'completed', finishedAt: Date.now() }),
      'p'
    );
    const status = (await manager.status('named-job')) as Record<string, unknown>;
    assert.equal(status.jobId, 'named-job');
    assert.equal('id' in status, false);
    const [listed] = (await manager.list()) as Array<Record<string, unknown>>;
    assert.equal(listed.jobId, 'named-job');
    assert.equal('id' in listed, false);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('task calls turn a JobError into a JSON-RPC error with the reason in data', () => {
  const mapped = toMcpError(new JobError('unknown_job', 'Unknown jobId: x'));
  assert.ok(mapped instanceof McpError);
  assert.equal(mapped.code, -32602);
  assert.deepEqual(mapped.data, { reason: 'unknown_job' });
  const plain = new Error('boom');
  assert.equal(toMcpError(plain), plain);
});

test('the request wrapper keeps a JobError reason and McpError data on the wire', async () => {
  const handlers: Array<(request: any, extra: any) => Promise<unknown>> = [];
  const server = {
    setRequestHandler: (_schema: unknown, handler: any) => void handlers.push(handler),
  } as any;
  installRequestErrorReporting(server, { error: () => {} } as any);
  const failing = [
    new JobError('no_session', 'Job has no sessionId'),
    new McpError(-32602, 'Unknown jobId: x', { reason: 'unknown_job' }),
  ];
  for (const error of failing)
    server.setRequestHandler({}, async () => {
      throw error;
    });
  const [jobError, mcpError] = await Promise.all(
    handlers.map(handler =>
      handler({ method: 'tools/call' }, {}).then(
        () => undefined,
        (error: unknown) => error
      )
    )
  );
  assert.ok(jobError instanceof McpError && mcpError instanceof McpError);
  assert.equal(jobError.code, -32603);
  assert.deepEqual(jobError.data, { reason: 'no_session', step: 'tools/call' });
  assert.equal(mcpError.code, -32602);
  assert.deepEqual(mcpError.data, { reason: 'unknown_job', step: 'tools/call' });
});

test('corrupt job metadata is an internal error, not unknown_job', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    manager.store.create(meta(f.home, { id: 'corrupt-job', state: 'completed' }), 'p');
    writeFileSync(join(manager.store.dir('corrupt-job'), 'meta.json'), '{not json');
    await assert.rejects(
      manager.message('corrupt-job', 'hi'),
      (error: unknown) => !(error instanceof JobError) && error instanceof SyntaxError
    );
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('messaging a queued job fails with not_resumable; verbose status has jobId only', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    manager.store.create(meta(f.home, { id: 'queued-job', state: 'queued', sessionId: 's' }), 'p');
    await assert.rejects(
      manager.message('queued-job', 'hi'),
      (error: unknown) => error instanceof JobError && error.reason === 'not_resumable'
    );
    const verbose = (await manager.status('queued-job', true)) as Record<string, unknown>;
    assert.equal(verbose.jobId, 'queued-job');
    assert.equal('id' in verbose, false);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});
