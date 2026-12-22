import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgyConnector } from '../connectors/agy/agy.js';
import { ClaudeConnector } from '../connectors/claude/claude.js';
import { connectors } from '../connectors/index.js';
import { readConfig } from '../jobs/config.js';
import { JobManager } from '../jobs/manager.js';
import { JobError } from '../jobs/errors.js';
import { CONNECTOR_IDS, loadPresets } from '../jobs/presets.js';
import { fakeConnector, fixture } from '../jobs/test-helpers.js';
import { registerJobTools } from '../jobs/tools.js';
import { buildHealthStatus } from './health.js';
import { registerMcpTasks } from './mcp-tasks.js';
import { executeTool, toolRegistry } from './registry.js';

test('the registry path and the Tasks path store identical JobMeta and prompt for one preset launch', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script, 'codex'), {
    ...f.config,
    ...loadPresets({
      implement: { mode: 'trusted', verify: 'true', timeoutMin: 90, promptPrefix: 'Build it.' },
    }),
  });
  (manager as any).scheduler.tick = async () => {}; // Jobs stay queued: only the stored record matters.
  registerJobTools(toolRegistry, 'codex', manager);
  const server = { setRequestHandler() {}, async notification() {} };
  const tasks = registerMcpTasks(
    server as any,
    'codex',
    manager,
    { capabilities: {} },
    executeTool,
    toolRegistry
  );
  const args = () => ({
    cwd: f.home,
    prompt: 'Task',
    preset: 'implement',
    timeoutMin: 45,
    handoff: { summary: 'Context so far.' },
  });
  try {
    const direct = JSON.parse((await executeTool('codex_agent', args() as any)) as string);
    const viaTask = await tasks.call('codex_agent', args());
    const stored = (jobId: string) => {
      const {
        id: _id,
        createdAt: _created,
        updatedAt: _updated,
        finalPath: _final,
        usage,
        ...rest
      } = manager.store.get(jobId);
      return { ...rest, category: usage?.category };
    };
    const taskJobId = manager.store.list().find(job => job.id !== direct.jobId)!.id;
    assert.ok(viaTask.task);
    // Both launch responses show the preset and the resolved settings.
    assert.equal(direct.preset, 'implement');
    assert.equal(direct.settings.mode, 'trusted');
    assert.equal((viaTask as any).preset, 'implement');
    assert.deepEqual(JSON.parse(JSON.stringify((viaTask as any).settings)), direct.settings);
    assert.deepEqual(stored(taskJobId), stored(direct.jobId));
    assert.equal(stored(direct.jobId).preset, 'implement');
    assert.equal(stored(direct.jobId).timeoutMin, 45);
    assert.equal(
      manager.store.read(taskJobId, 'prompt'),
      manager.store.read(direct.jobId, 'prompt')
    );
    assert.equal(manager.store.read(direct.jobId, 'prompt').split('Build it.').length, 2);
  } finally {
    tasks.close();
    f.cleanup();
  }
});

test('health reports each dropped preset once in issues without changing status', async t => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({ presets: { ok: { mode: 'read' }, yolo: { mode: 'full' } } })
    );
    const connector = new AgyConnector();
    t.mock.method(connector, 'detect', async () => ({ available: true, exe: 'fake-agy' }));
    t.mock.method(connector, 'models', async () => []);
    const entry = { ...connectors.find(entry => entry.id === 'agy')!, connector };
    const health = await buildHealthStatus(
      [entry, entry],
      readConfig({ AGENTS_JOBS_HOME: f.home })
    );
    assert.equal(health.status, 'healthy');
    assert.equal(health.issues.length, 1);
    assert.match(health.issues[0], /^preset yolo: .*full/);
  } finally {
    f.cleanup();
  }
});

test('a preset model the connector cannot run is invalid_arguments on the registry and Tasks paths', async () => {
  const f = fixture();
  const connector = fakeConnector(f.script, 'claude');
  const claude = new ClaudeConnector();
  Object.assign(connector, { normalizeOptions: claude.normalizeOptions.bind(claude) });
  const manager = new JobManager(connector, {
    ...f.config,
    ...loadPresets({ foreign: { model: 'gpt-5' } }),
  });
  (manager as any).scheduler.tick = async () => {};
  registerJobTools(toolRegistry, 'claude', manager);
  const server = { setRequestHandler() {}, async notification() {} };
  const tasks = registerMcpTasks(
    server as any,
    'claude',
    manager,
    { capabilities: {} },
    executeTool,
    toolRegistry
  );
  const refused = (error: unknown) => {
    assert.ok(error instanceof JobError);
    assert.equal(error.reason, 'invalid_arguments');
    assert.equal(error.code, -32602);
    assert.match(error.message, /^preset foreign: claude cannot run gpt-5;/);
    return true;
  };
  try {
    const args = () => ({ cwd: f.home, prompt: 'Task', preset: 'foreign' });
    await assert.rejects(executeTool('claude_agent', args() as any), refused);
    await assert.rejects(tasks.call('claude_agent', args()), refused);
    assert.equal(manager.store.list().length, 0);
  } finally {
    tasks.close();
    f.cleanup();
  }
});

test('preset model maps accept exactly the registered connector IDs', () => {
  assert.deepEqual([...CONNECTOR_IDS].sort(), connectors.map(entry => entry.id).sort());
});
