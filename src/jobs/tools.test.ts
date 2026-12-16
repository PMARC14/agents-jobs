import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toJSONSchema } from 'zod';
import { registerJobTools, type JobTool } from './tools.js';
import { JobManager } from './manager.js';
import { fixture, fakeConnector } from './test-helpers.js';

test('claude registers claude_agent and claude_usage with a capitalized title', async () => {
  const { connectors, validateOptions } = await import('../connectors/index.js');
  const { createUsageTool } = await import('../server/usage.js');
  const entry = connectors.find(candidate => candidate.id === 'claude');
  assert.ok(entry, 'claude is registered');
  const f = fixture();
  const manager = new JobManager(entry.connector, f.config);
  try {
    const tools: JobTool[] = [];
    registerJobTools(tools, 'claude', manager);
    assert.equal(tools[0].name, 'claude_agent');
    assert.equal(tools[0].title, 'Claude agent');
    assert.match(tools[0].description, /^Launch a background Claude agent/);
    assert.ok(tools.every(tool => !tool.description.includes('codex_')));
    assert.equal(entry.prefix, 'claude');
    assert.equal(createUsageTool(entry).name, 'claude_usage');
    validateOptions(entry, { approvals: 'on-request' });
    assert.throws(
      () => validateOptions(entry, { transport: 'app-server' }),
      /claude does not support transport/
    );
    assert.throws(
      () => validateOptions(entry, { effort: 'ultra' }),
      /claude does not support effort/
    );
    assert.throws(
      () => validateOptions(entry, { transport: 'app-server' }),
      /claude does not support transport/
    );
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a connector without an OS sandbox says so in its write mode text and launch warning', async () => {
  const f = fixture();
  const unsandboxed = new JobManager(
    { ...fakeConnector(f.script, 'claude'), unsandboxedWrite: true },
    f.config
  );
  const sandboxed = new JobManager(fakeConnector(f.script), f.config);
  try {
    const modeText = async (manager: JobManager, prefix: string) => {
      const tools: JobTool[] = [];
      registerJobTools(tools, prefix, manager);
      return String(
        (toJSONSchema(tools[0].zodSchema, { io: 'input' }) as any).properties.mode.description
      );
    };
    assert.match(
      await modeText(unsandboxed, 'claude'),
      /write: edit and run commands with no sandbox/
    );
    assert.doesNotMatch(await modeText(unsandboxed, 'claude'), /workspace sandbox/);
    assert.match(await modeText(sandboxed, 'codex'), /write: edit in workspace sandbox/);
    const write = await unsandboxed.start({
      prompt: JSON.stringify({ text: 'x' }),
      cwd: f.home,
      mode: 'write',
    });
    assert.match(
      String(write.warning),
      /no OS sandbox.*write mode runs shell commands unsandboxed/
    );
    const read = await unsandboxed.start({ prompt: JSON.stringify({ text: 'x' }), cwd: f.home });
    assert.equal(read.warning, undefined, 'only write mode warns');
    const other = await sandboxed.start({
      prompt: JSON.stringify({ text: 'x' }),
      cwd: f.home,
      mode: 'write',
    });
    assert.equal(other.warning, undefined);
  } finally {
    await unsandboxed.dispose();
    await sandboxed.dispose();
    f.cleanup();
  }
});

test('portable registration exposes prefixed tools with bounded schemas and explicit full mode', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  const agyManager = new JobManager(fakeConnector(f.script, 'agy'), f.config);
  try {
    const tools: JobTool[] = [];
    registerJobTools(tools, 'codex', manager);
    assert.deepEqual(
      tools.map(tool => tool.name),
      [
        'codex_agent',
        'agent_status',
        'agent_result',
        'agent_follow',
        'agent_message',
        'agent_answer',
        'agent_stop',
        'agent_list',
        'agent_read',
        'agent_retry',
        'agent_collect',
        'agent_pr_feedback',
      ]
    );
    assert.equal(tools[0].title, 'Codex agent');
    assert.match(tools[0].description, /^Launch a background Codex agent/);
    for (const tool of tools)
      assert.ok(JSON.stringify(toJSONSchema(tool.zodSchema, { io: 'input' })).includes('object'));
    for (const tool of tools.slice(1))
      assert.equal(tool.title, `Agent: ${tool.name.slice('agent_'.length)}`);
    const agy: JobTool[] = [];
    registerJobTools(agy, 'agy', agyManager);
    assert.deepEqual(
      agy.map(t => t.name),
      tools.map(t => t.name.replace('codex_', 'agy_'))
    );
    assert.match(agy[0].description, /^Launch a background agy agent/);
    assert.ok(agy.every(t => !t.description.includes('codex_')));
    const start = tools[0];
    assert.equal(start.zodSchema.parse({ prompt: 'p', cwd: f.home }).mode, 'read');
    assert.equal(start.zodSchema.parse({ prompt: 'p', cwd: f.home, mode: 'full' }).mode, 'full');
    assert.throws(() => tools[2].zodSchema.parse({ jobId: 'a', waitSec: 11 }));
    const watch = tools.find(tool => tool.name === 'agent_follow')!;
    assert.equal(watch.zodSchema.parse({ jobId: 'a' }).maxWaitSec, 1800);
    assert.throws(() => watch.zodSchema.parse({ jobId: 'a', maxWaitSec: 7201 }));
    const read = tools.find(tool => tool.name === 'agent_read')!;
    assert.throws(() => read.zodSchema.parse({ jobId: 'a', name: 'stdout', limit: 20001 }));
    await assert.rejects(() => start.execute({ cwd: f.home }), /exactly one/);
    await assert.rejects(
      () => start.execute({ cwd: f.home, prompt: 'a', promptFile: 'b' }),
      /exactly one/
    );
  } finally {
    await agyManager.dispose();
    await manager.dispose();
    f.cleanup();
  }
});

test('registered tools execute the manager and return JSON results', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const tools: JobTool[] = [];
    registerJobTools(tools, 'codex', manager);
    const start = tools[0];
    const job = JSON.parse(await start.execute({ prompt: 'tool prompt', cwd: f.home }));
    const result = JSON.parse(await tools[2].execute({ jobId: job.jobId, waitSec: 10 }));
    assert.equal(result.final, 'tool prompt');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('each connector gets a launch schema without the options it does not support', async () => {
  const f = fixture();
  const { CodexConnector } = await import('../connectors/codex/codex.js');
  const { AgyConnector } = await import('../connectors/agy/agy.js');
  const { ClaudeConnector } = await import('../connectors/claude/claude.js');
  const managers = [new CodexConnector(), new AgyConnector(), new ClaudeConnector()].map(
    connector => new JobManager(connector, f.config)
  );
  try {
    const launch: Record<string, JobTool> = {};
    const all: Record<string, JobTool[]> = {};
    for (const manager of managers) {
      const prefix = manager.connector.id;
      all[prefix] = [];
      registerJobTools(all[prefix], prefix, manager);
      launch[prefix] = all[prefix][0];
    }
    const props = (prefix: string) =>
      (toJSONSchema(launch[prefix].zodSchema, { io: 'input' }) as any).properties;
    const codex = props('codex');
    const agy = props('agy');
    const claude = props('claude');
    assert.deepEqual(codex.effort.enum, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    assert.deepEqual(codex.transport.enum, ['exec', 'app-server']);
    assert.deepEqual(codex.approvals.enum, ['never', 'on-request']);
    assert.match(codex.transport.description, /default.*app-server/);
    assert.match(codex.approvals.description, /Codex native approvals/);
    assert.deepEqual(agy.effort.enum, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(agy.transport, undefined, 'one transport: no option');
    assert.deepEqual(agy.approvals.enum, ['never', 'on-request']);
    assert.match(agy.approvals.description, /experimental/);
    assert.deepEqual(claude.effort.enum, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(claude.transport, undefined);
    assert.deepEqual(claude.approvals.enum, ['never', 'on-request']);
    assert.match(claude.approvals.description, /Claude native approvals\./);
    assert.doesNotMatch(JSON.stringify(claude.approvals), /app-server|Codex|agy/);
    for (const prefix of ['codex', 'agy', 'claude'])
      assert.ok(props(prefix).wait, `${prefix} keeps wait`);
    // The schema is enforced, not only advertised.
    assert.throws(() => launch.agy.zodSchema.parse({ prompt: 'p', cwd: f.home, effort: 'ultra' }));
    // One transport: the option is gone from the schema, and the tool still refuses another value.
    await assert.rejects(
      () => launch.agy.execute({ prompt: 'p', cwd: f.home, transport: 'app-server' }),
      (error: any) =>
        error.reason === 'invalid_arguments' &&
        /does not support transport: app-server/.test(error.message)
    );
    await assert.rejects(
      () => launch.claude.execute({ prompt: 'p', cwd: f.home, transport: 'app-server' }),
      /does not support transport: app-server/
    );
    assert.equal(
      launch.claude.zodSchema.parse({ prompt: 'p', cwd: f.home, approvals: 'on-request' })
        .approvals,
      'on-request'
    );
    assert.equal(
      launch.codex.zodSchema.parse({
        prompt: 'p',
        cwd: f.home,
        effort: 'ultra',
        transport: 'app-server',
        approvals: 'on-request',
      }).effort,
      'ultra'
    );
    // Only the launch tool differs; shared tools keep one schema and the broad, connector-dependent effort.
    const shared = (prefix: string) =>
      all[prefix]
        .slice(1)
        .map(tool => JSON.stringify(toJSONSchema(tool.zodSchema, { io: 'input' })));
    assert.deepEqual(shared('agy'), shared('codex'));
    assert.deepEqual(shared('claude'), shared('codex'));
    for (const name of ['agent_message']) {
      const tool = all.codex.find(t => t.name === name)!;
      const effort = (toJSONSchema(tool.zodSchema, { io: 'input' }) as any).properties.effort;
      assert.ok(effort.enum.includes('ultra'));
      assert.match(effort.description, /connector/i);
    }
    // No tool text names Claude Code as the only orchestrator.
    for (const tool of all.codex)
      assert.doesNotMatch(
        `${tool.description} ${JSON.stringify(toJSONSchema(tool.zodSchema, { io: 'input' }))}`,
        /Claude Code/
      );
    assert.match(JSON.stringify(props('codex').handoff), /orchestrator/);
    assert.doesNotMatch(JSON.stringify(props('codex').handoff), /handoffFrom: claude/);
  } finally {
    await Promise.all(managers.map(manager => manager.dispose()));
    f.cleanup();
  }
});

test('agent_retry keeps its connector enum even after a registration without connector IDs', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const plain: JobTool[] = [];
    const withIds: JobTool[] = [];
    registerJobTools(plain, 'retry-plain', manager);
    registerJobTools(withIds, 'retry-ids', manager, { connectorIds: ['codex', 'agy'] });
    const retry = withIds.find(tool => tool.name === 'agent_retry')!;
    const schema: any = toJSONSchema(retry.zodSchema as any, { io: 'input' });
    assert.deepEqual(schema.properties.connector.enum, ['codex', 'agy']);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('agent_message resuming an unsandboxed write job carries the launch warning', async () => {
  const f = fixture();
  const manager = new JobManager(
    { ...fakeConnector(f.script, 'claude'), unsandboxedWrite: true },
    f.config
  );
  try {
    const first = await manager.start({
      prompt: JSON.stringify({ text: 'x' }),
      cwd: f.home,
      mode: 'write',
    });
    await manager.result(first.jobId, 10);
    const resumed = await manager.message(first.jobId, 'again');
    assert.equal(resumed.delivered, 'resumed');
    assert.match(
      String((resumed as { warning?: string }).warning),
      /no OS sandbox.*write mode runs shell commands unsandboxed/
    );
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});
