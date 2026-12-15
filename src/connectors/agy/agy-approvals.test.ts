import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  mkdirSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import spawn from 'cross-spawn';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { AgyConnector } from './agy.js';
import { JobManager } from '../../jobs/manager.js';
import { JobStore } from '../../jobs/store.js';
import { fixture, meta, until } from '../../jobs/test-helpers.js';
import {
  agyHookCommand,
  agyShimPath,
  AGY_HOOK_TIMEOUT_SEC,
  requireAgyHook,
} from '../../hooks/agy-registration.js';
import { classifyAgyCall } from '../../hooks/agy-policy.js';
import { registerMcpTasks } from '../../server/mcp-tasks.js';
import { registerJobTools, type JobTool } from '../../jobs/tools.js';
import {
  answerApproval,
  hookAcknowledged,
  readApproval,
  sampleApproval,
} from '../../jobs/approvals.js';

// The registered hook command points at a stable shim; tests keep it under the test home, never ~/.agents-jobs.
process.env.AGY_HOOKS_SHIM_PATH = join(
  process.env.AGENTS_JOBS_TEST_HOME ?? tmpdir(),
  'shim',
  'agy-pretool.mjs'
);
const entry = fileURLToPath(new URL('../../index.js', import.meta.url));
const hookInput = readFileSync(
  resolve('src/connectors/agy/fixtures/pretool-run-command.json'),
  'utf8'
);
const installer = resolve('scripts/install-agy-hooks.sh').replace(/\\/g, '/');
const bash =
  process.env.AGENTS_JOBS_BASH ??
  process.env.CLAUDE_CODE_GIT_BASH_PATH ??
  (process.platform === 'win32'
    ? join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/bin/bash.exe')
    : 'bash');

// Write and trusted jobs run commands unprompted, so the approval flow is driven by an edit outside the job folder.
const outsideEdit = (home: string) =>
  JSON.stringify({
    toolCall: { name: 'edit_file', args: { Path: join(home, '..', 'outside.txt') } },
  });

function setup() {
  const f = fixture();
  const hooksConfigPath = join(f.home, 'hooks.json');
  const shimPath = agyShimPath();
  mkdirSync(dirname(shimPath), { recursive: true });
  writeFileSync(shimPath, '// test shim\n');
  if (process.platform === 'win32')
    writeFileSync(shimPath.replace(/\.mjs$/, '.cmd'), '@echo off\r\n');
  writeFileSync(
    hooksConfigPath,
    JSON.stringify({
      'agents-jobs-approvals': {
        enabled: true,
        PreToolUse: [
          {
            matcher: '*',
            hooks: [
              {
                type: 'command',
                command: agyHookCommand(hooksConfigPath),
                timeout: AGY_HOOK_TIMEOUT_SEC,
              },
            ],
          },
        ],
      },
    })
  );
  const connector = new AgyConnector({
    hooksConfigPath,
    mcpConfigPath: join(f.home, 'absent-mcp.json'),
  });
  connector.detect = async () => ({ available: true });
  connector.refreshUsage = async () => {};
  const build = connector.build.bind(connector);
  connector.build = job => ({
    ...build(job),
    exe: process.execPath,
    args: [f.script, entry, outsideEdit(f.home)],
  });
  writeFileSync(
    f.script,
    String.raw`
    const { spawn } = require('node:child_process');
    let started = false;
    require('node:readline').createInterface({ input: process.stdin }).on('line', () => {
      if (started) {
        console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '' } }));
        return;
      }
      started = true;
      const hook = spawn(process.execPath, [process.argv[2], 'hook', 'agy-pretool'], { windowsHide: true });
      let output = '';
      hook.stdout.on('data', data => output += data);
      hook.stderr.pipe(process.stderr);
      hook.on('close', code => {
        if (code !== 0) process.exit(code || 1);
        console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: output.trim() } }));
      });
      hook.stdin.end(process.argv[3]);
    });
  `
  );
  const manager = new JobManager(connector, f.config);
  return {
    ...f,
    hooksConfigPath,
    connector,
    manager,
    async cleanup() {
      await manager.dispose();
      f.cleanup();
    },
  };
}

test('hook installer preserves named hooks, backs up, is idempotent and uninstalls only its entry', () => {
  const f = fixture();
  const config = join(f.home, 'hooks with spaces.json');
  const original = JSON.stringify({
    other: {
      enabled: false,
      PreToolUse: [{ matcher: 'run_command', hooks: [{ command: 'user-hook' }] }],
    },
  });
  const run = (...args: string[]) =>
    spawn.sync(bash, [installer, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        AGY_HOOKS_CONFIG_PATH: config,
        AGENTS_JOBS_AGY_HOOK_TIMEOUT_SEC: '86400',
      },
    });
  try {
    writeFileSync(config, original);
    assert.equal(run().status, 0);
    requireAgyHook(config, 1440);
    const installed = readFileSync(config, 'utf8');
    assert.deepEqual(JSON.parse(installed).other, JSON.parse(original).other);
    assert.equal(
      JSON.parse(installed)['agents-jobs-approvals'].PreToolUse[0].hooks[0].command,
      agyHookCommand(config)
    );
    const noJobEnv = { ...process.env };
    delete noJobEnv.AGENT_JOB_ID;
    delete noJobEnv.AGENTS_JOBS_HOME;
    const invoked = spawn.sync(agyHookCommand(config), [], {
      cwd: dirname(config),
      shell: true,
      env: noJobEnv,
      input: hookInput,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(invoked.status, 0, invoked.stderr);
    assert.equal(invoked.stdout, '');
    assert.equal(existsSync(process.env.AGY_HOOKS_SHIM_PATH!), true);
    assert.equal(readdirSync(f.home).filter(name => name.includes('.backup-')).length, 1);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(config, 'utf8'), installed);
    assert.equal(readdirSync(f.home).filter(name => name.includes('.backup-')).length, 1);
    assert.equal(run('--uninstall').status, 0);
    assert.equal(existsSync(process.env.AGY_HOOKS_SHIM_PATH!), false);
    assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), JSON.parse(original));
    assert.equal(run('--uninstall').status, 0);
    writeFileSync(config, 'invalid JSON');
    assert.notEqual(run().status, 0);
    assert.equal(readFileSync(config, 'utf8'), 'invalid JSON');
  } finally {
    f.cleanup();
  }
});

test('hook installer removes legacy hook entry on install and uninstall', () => {
  const f = fixture();
  const config = join(f.home, 'hooks-legacy.json');
  const legacyKey = ['agent', 'jobs', 'approvals'].join('-');
  const run = (...args: string[]) =>
    spawn.sync(bash, [installer, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        AGY_HOOKS_CONFIG_PATH: config,
        AGENTS_JOBS_AGY_HOOK_TIMEOUT_SEC: '86400',
      },
    });
  try {
    writeFileSync(
      config,
      JSON.stringify({ other: { enabled: false }, [legacyKey]: { enabled: true, PreToolUse: [] } })
    );
    assert.equal(run().status, 0);
    const installed = JSON.parse(readFileSync(config, 'utf8'));
    assert.equal(Object.hasOwn(installed, legacyKey), false);
    assert.equal(Object.hasOwn(installed, 'agents-jobs-approvals'), true);
    assert.deepEqual(installed.other, { enabled: false });
    // Even if only the legacy entry exists, --uninstall removes it.
    writeFileSync(
      config,
      JSON.stringify({ other: { enabled: false }, [legacyKey]: { enabled: true, PreToolUse: [] } })
    );
    assert.equal(run('--uninstall').status, 0);
    assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), { other: { enabled: false } });
  } finally {
    f.cleanup();
  }
});

test('on-request requires an enabled, current hook with enough timeout; never requires no registration', async () => {
  const f = setup();
  try {
    const launch = {
      prompt: 'fake',
      cwd: f.home,
      mode: 'write' as const,
      approvals: 'on-request' as const,
    };
    for (const config of [
      {},
      { 'agents-jobs-approvals': { enabled: false, PreToolUse: [] } },
      {
        'agents-jobs-approvals': {
          PreToolUse: [{ matcher: '*', hooks: [{ command: agyHookCommand(), timeout: 30 }] }],
        },
      },
    ]) {
      writeFileSync(f.hooksConfigPath, JSON.stringify(config));
      await assert.rejects(f.manager.start(launch), /install-agy-hooks.sh/);
      assert.equal(f.manager.store.list().length, 0);
    }
    const { jobId } = await f.manager.start({ ...launch, approvals: 'never' });
    await until(() => f.manager.store.get(jobId).state === 'completed');
    assert.equal((await f.manager.result(jobId)).final, '');
  } finally {
    await f.cleanup();
  }
});

test('hook returns an immediate no-op without either job environment variable and for never jobs', () => {
  const f = fixture();
  const store = new JobStore(f.home);
  store.create(meta(f.home, { connector: 'agy', approvals: 'never', state: 'running' }), 'fake');
  try {
    for (const identity of [
      {},
      { AGENT_JOB_ID: 'test-job' },
      { AGENTS_JOBS_HOME: f.home },
      { AGENT_JOB_ID: 'test-job', AGENTS_JOBS_HOME: f.home },
    ]) {
      const env = { ...process.env };
      delete env.AGENT_JOB_ID;
      delete env.AGENTS_JOBS_HOME;
      const result = spawn.sync(process.execPath, [entry, 'hook', 'agy-pretool'], {
        env: { ...env, ...identity },
        input: hookInput,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
      assert.equal(
        readdirSync(store.dir('test-job')).some(name => /approval|lock/.test(name)),
        false
      );
    }
  } finally {
    f.cleanup();
  }
});

test('real hook hard-denies commands and edits for read jobs even with on-request approvals', () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const job = meta(f.home, {
    connector: 'agy',
    mode: 'read',
    approvals: 'on-request',
    state: 'running',
  });
  store.create(job, 'fake');
  try {
    const run = (toolCall: object) =>
      spawn.sync(process.execPath, [entry, 'hook', 'agy-pretool'], {
        env: { ...process.env, AGENT_JOB_ID: job.id, AGENTS_JOBS_HOME: f.home },
        input: JSON.stringify({ toolCall }),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      });
    for (const toolCall of [
      { name: 'run_command', args: { CommandLine: 'npm test' } },
      { name: 'edit_file', args: { Path: join(f.home, 'file.txt') } },
      { name: 'delete_file', args: { Path: join(f.home, 'file.txt') } },
      { name: 'call_mcp_tool', args: { ServerName: 'agent_bridge', ToolName: 'something_else' } },
    ]) {
      const result = run(toolCall);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).decision, 'deny');
    }
    assert.equal(readdirSync(store.dir(job.id)).includes('approval.json'), false);
    assert.deepEqual(JSON.parse(run({ name: 'view_file', args: { Path: 'x' } }).stdout), {
      decision: 'allow',
    });
    assert.deepEqual(
      JSON.parse(
        run({
          name: 'call_mcp_tool',
          args: { ServerName: 'agent_bridge', ToolName: 'report_progress' },
        }).stdout
      ),
      { decision: 'allow' }
    );
  } finally {
    f.cleanup();
  }
});

test('real hook allows in-mode calls without creating approval state and denies malformed input', () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const job = meta(f.home, { connector: 'agy', approvals: 'on-request', state: 'running' });
  store.create(job, 'fake');
  const run = (input: string) =>
    spawn.sync(process.execPath, [entry, 'hook', 'agy-pretool'], {
      env: { ...process.env, AGENT_JOB_ID: job.id, AGENTS_JOBS_HOME: f.home },
      input,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
  try {
    for (const mode of ['read', 'write', 'trusted', 'full'] as const) {
      store.write({ ...job, mode });
      const input = JSON.stringify({
        toolCall: {
          name: mode === 'read' ? 'view_file' : 'edit_file',
          args: { Path: join(f.home, 'file.txt') },
        },
      });
      const result = run(input);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { decision: 'allow' });
      assert.equal(readdirSync(store.dir(job.id)).includes('approval.json'), false);
    }
    assert.equal(JSON.parse(run('{"toolCall":{}}').stdout).decision, 'deny');
  } finally {
    f.cleanup();
  }
});

for (const decision of ['accept', 'acceptForSession', 'decline', 'cancel', 'timeout'] as const) {
  test(`fake agy and real hook produce an approval task and ${decision === 'accept' || decision === 'acceptForSession' ? 'allow' : 'deny'} for ${decision}`, async () => {
    const f = setup();
    const handlers = new Map<string, any>();
    const registry: JobTool[] = [];
    registerJobTools(registry, 'agy', f.manager);
    const tasks = registerMcpTasks(
      {
        setRequestHandler(schema: any, handler: any) {
          handlers.set(schema.shape.method.value, handler);
        },
        async notification() {},
      } as unknown as Server,
      'agy',
      f.manager,
      { capabilities: {} },
      async (name, args) => registry.find(tool => tool.name === name)!.execute(args),
      registry
    );
    const taskResult = async (response: any) => {
      const result = await handlers.get('tasks/result')(
        { params: { taskId: response.task.taskId } },
        { signal: new AbortController().signal }
      );
      return JSON.parse(result.content[0].text);
    };
    try {
      const launched = await tasks.call('agy_agent', {
        prompt: 'fake',
        cwd: f.home,
        approvals: 'on-request',
        mode: 'write',
        approvalTimeoutMin: decision === 'timeout' ? 0.1 : 1,
      });
      const event = await taskResult(launched);
      assert.equal(event.event, 'approval', JSON.stringify(event));
      assert.equal(event.pendingApproval.kind, 'fileChange');
      assert.match(event.pendingApproval.summary, /^edit_file: .*outside\.txt/);
      assert.ok(event.pendingApproval.requestedAt > 0);
      let final;
      if (decision === 'timeout') {
        const followed = await tasks.call('agent_follow', { jobId: event.jobId });
        // A follow on the same pending approval can finish immediately; wait for worker settlement.
        await taskResult(followed);
        await until(() => f.manager.store.get(event.jobId).state === 'completed');
        final = await f.manager.result(event.jobId);
        assert.equal(final.reason, 'approval_timeout');
      } else {
        const answered = await tasks.call('agent_answer', {
          jobId: event.jobId,
          decision,
          approvalId: event.pendingApproval.id,
        });
        final = await taskResult(answered);
        assert.equal(final.event, 'stopped');
      }
      const result = JSON.parse(final.final);
      assert.equal(
        result.decision,
        decision === 'accept' || decision === 'acceptForSession' ? 'allow' : 'deny'
      );
      if (result.decision === 'deny')
        assert.match(result.reason, decision === 'timeout' ? /timed out/ : new RegExp(decision));
      assert.equal(f.manager.store.get(event.jobId).pendingApproval, undefined);
    } finally {
      tasks.close();
      await f.cleanup();
    }
  });
}

test('contract fixture and mode classifier gate edits outside the workspace and unknown permissions', () => {
  const f = fixture();
  try {
    const job = { ...meta(f.home), prompt: 'fake' };
    const payload = JSON.parse(hookInput);
    assert.equal(payload.stepIdx, 19);
    assert.equal(payload.toolCall.args.CommandLine, 'npm test');
    assert.equal(classifyAgyCall(job, payload).allowed, false);
    assert.equal(classifyAgyCall({ ...job, mode: 'trusted' }, payload).allowed, true);
    assert.equal(
      classifyAgyCall(job, {
        toolCall: { name: 'view_file', args: { AbsolutePath: join(f.home, 'file') } },
      }).allowed,
      true
    );
    for (const mode of ['read', 'write', 'trusted', 'full'] as const) {
      const call = (name: string, Path: string) =>
        classifyAgyCall({ ...job, mode }, { toolCall: { name, args: { Path } } });
      assert.equal(call('write_to_file', join(f.home, 'new')).allowed, mode !== 'read');
      assert.equal(call('write_to_file', join(f.home, 'new')).kind, 'fileChange');
      assert.equal(call('edit_file', resolve(f.home, '..', 'outside')).allowed, mode === 'full');
      assert.equal(call('unknown_tool', '').allowed, mode === 'full');
      assert.equal(call('unknown_tool', '').kind, 'permissions');
    }
    const outside = join(f.home, 'outside');
    const workspace = join(f.home, 'workspace');
    mkdirSync(outside);
    mkdirSync(workspace);
    symlinkSync(
      outside,
      join(workspace, 'escape'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    assert.equal(
      classifyAgyCall(
        { ...job, cwd: workspace, mode: 'write' },
        { toolCall: { name: 'edit_file', args: { Path: join(workspace, 'escape', 'file') } } }
      ).allowed,
      false
    );
    // A dangling link inside the workspace pointing outside: a write would create the outside target.
    let dangling = true;
    try {
      symlinkSync(
        join(outside, 'not-yet-created'),
        join(workspace, 'dangling'),
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    } catch {
      dangling = false; // The platform denied link creation; nothing to assert.
    }
    if (dangling)
      for (const sub of ['', 'child']) {
        assert.equal(
          classifyAgyCall(
            { ...job, cwd: workspace, mode: 'write' },
            { toolCall: { name: 'edit_file', args: { Path: join(workspace, 'dangling', sub) } } }
          ).allowed,
          false,
          `dangling link ${sub}`
        );
      }
  } finally {
    f.cleanup();
  }
});

test('concurrent real hooks serialize approvals and consume only their own decisions', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const job = meta(f.home, {
    connector: 'agy',
    approvals: 'on-request',
    mode: 'write',
    state: 'running',
    approvalTimeoutMin: 0.5,
  });
  store.create(job, 'fake');
  const children: ReturnType<typeof spawn>[] = [];
  const start = () => {
    const child = spawn(process.execPath, [entry, 'hook', 'agy-pretool'], {
      env: { ...process.env, AGENT_JOB_ID: job.id, AGENTS_JOBS_HOME: f.home },
      windowsHide: true,
    });
    children.push(child);
    let output = '';
    child.stdout!.on('data', data => (output += data));
    child.stdin!.end(outsideEdit(f.home));
    return new Promise<any>((resolveResult, reject) => {
      child.on('error', reject);
      child.on('close', code => {
        try {
          assert.equal(code, 0);
          resolveResult(JSON.parse(output));
        } catch (error) {
          reject(error);
        }
      });
    });
  };
  try {
    const first = start();
    await until(() => !!readApproval(store.dir(job.id)));
    const firstId = readApproval(store.dir(job.id))!.id;
    const second = start();
    answerApproval(store.dir(job.id), firstId, 'accept');
    assert.equal((await first).decision, 'allow');
    await until(() => readApproval(store.dir(job.id))?.id !== firstId);
    const secondId = readApproval(store.dir(job.id))!.id;
    assert.throws(() => answerApproval(store.dir(job.id), firstId, 'accept'), /expired/);
    answerApproval(store.dir(job.id), secondId, 'decline');
    assert.equal((await second).decision, 'deny');
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    f.cleanup();
  }
});

test('on-request session permissions allow commands and edits so hook deny remains the gate', async () => {
  const f = setup();
  try {
    const job = { ...meta(f.home, { connector: 'agy', approvals: 'on-request' }), prompt: 'fake' };
    // Use the real build, not the fake executable override.
    const connector = new AgyConnector({
      hooksConfigPath: f.hooksConfigPath,
      mcpConfigPath: join(f.home, 'absent'),
    });
    for (const mode of ['read', 'write', 'trusted'] as const) {
      const built = connector.build({ ...job, mode });
      const settings = JSON.parse(built.args[built.args.indexOf('--settings') + 1]);
      const allow: string[] = settings.permissions.allow;
      // Read never gets command or edit permissions, whatever the approval setting.
      for (const rule of ['command(*)', 'write_file(*)', 'edit_file(*)'])
        assert.equal(allow.includes(rule), mode !== 'read', `${mode} ${rule}`);
      if (mode === 'read') {
        assert.equal(built.args[built.args.indexOf('--mode') + 1], 'plan');
        assert.equal(allow.includes('mcp(*)'), false);
      }
      assert.equal(built.args.includes('--dangerously-skip-permissions'), false);
      assert.equal(built.args.includes('--sandbox'), mode === 'write');
    }
    assert.throws(
      () => connector.build({ ...job, approvalTimeoutMin: 1441 }),
      /install-agy-hooks.sh/
    );
  } finally {
    await f.cleanup();
  }
});

// A fake agy that starts tool steps, each optionally followed (after hookDelayMs) by one real hook call
// carrying that step's conversation ID and index, then ends the job after endMs.
interface FakeStep {
  idx: number;
  hookDelayMs?: number;
  hookStepIdx?: number;
  finalState?: string;
}
function toolFake(script: string, steps: FakeStep[], endMs = 3500) {
  writeFileSync(
    script,
    String.raw`
    const { spawn } = require('node:child_process');
    const steps = ${JSON.stringify(steps)};
    let started = false;
    require('node:readline').createInterface({ input: process.stdin }).on('line', () => {
      if (started) {
        console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '' } }));
        return;
      }
      started = true;
      for (const step of steps) {
        console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: step.idx, state: 'ACTIVE', step_type: 'tool', tool_name: 'view_file', tool_info: { name: 'view_file', parameters: {} } } }));
        const done = () => console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: step.idx, state: step.finalState ?? 'DONE', step_type: 'tool', tool_name: 'view_file' } }));
        if (step.hookDelayMs === undefined) setTimeout(done, 300);
        else setTimeout(() => {
          const hook = spawn(process.execPath, [process.argv[2], 'hook', 'agy-pretool'], { windowsHide: true });
          hook.on('exit', done);
          hook.stdin.end(JSON.stringify({ conversationId: 'conv-1', stepIdx: step.hookStepIdx ?? step.idx, toolCall: { name: 'view_file', args: { AbsolutePath: process.argv[2] } } }));
        }, step.hookDelayMs);
      }
      setTimeout(() => console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } })), ${endMs});
    });
  `
  );
}

async function runToolFake(steps: FakeStep[], endMs?: number) {
  const f = setup();
  try {
    toolFake(f.script, steps, endMs);
    const { jobId } = await f.manager.start({
      prompt: 'fake',
      cwd: f.home,
      mode: 'write',
      approvals: 'on-request',
    });
    await until(
      () => ['failed', 'completed'].includes(f.manager.store.get(jobId).state),
      'job ends',
      20000
    );
    const marker = join(f.manager.store.dir(jobId), 'hook-seen');
    const lines = existsSync(marker)
      ? readFileSync(marker, 'utf8').split('\n').filter(Boolean)
      : [];
    return { job: f.manager.store.get(jobId), lines };
  } finally {
    await f.cleanup();
  }
}

function assertFailsClosed(job: {
  state: string;
  reason?: string;
  failureReason?: string;
  error?: string;
}) {
  assert.equal(job.state, 'failed');
  assert.equal(job.reason, 'approval_hook_inactive');
  assert.equal(job.failureReason, 'approval_hook_inactive');
  assert.match(job.error!, /scripts\/install-agy-hooks\.sh/);
}

test('on-request agy job detects a missing hook when a tool step has no hook call', async () => {
  const { job, lines } = await runToolFake([{ idx: 2 }]);
  assertFailsClosed(job);
  assert.deepEqual(lines, []);
});

test('on-request agy job passes when every tool step is acknowledged, whenever its hook call lands', async () => {
  const { job, lines } = await runToolFake([
    { idx: 2, hookDelayMs: 0 },
    { idx: 4, hookDelayMs: 1000 },
  ]);
  assert.equal(job.state, 'completed');
  assert.equal(job.reason, undefined);
  assert.deepEqual([...lines].sort(), ['conv-1:2', 'conv-1:4']);
});

test('a slow hook does not kill a healthy step: only a finished unacknowledged step is proof', async () => {
  const { job, lines } = await runToolFake([{ idx: 2, hookDelayMs: 3000 }], 5000);
  assert.equal(job.state, 'completed');
  assert.deepEqual(lines, ['conv-1:2']);
});

test('a step cancelled before its hook runs does not fail the job', async () => {
  const { job } = await runToolFake([{ idx: 2, finalState: 'CANCELLED' }]);
  assert.equal(job.state, 'completed');
});

test('hook acknowledgement separates proven missing from unreadable', () => {
  const locked = () => {
    throw Object.assign(new Error('locked'), { code: 'EBUSY' });
  };
  assert.equal(
    hookAcknowledged('x', 'a:1', () => 'a:1\n'),
    true
  );
  assert.equal(
    hookAcknowledged('x', 'a:2', () => 'a:1\n'),
    false
  );
  assert.equal(
    hookAcknowledged('x', 'a:1', () => {
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    }),
    false
  );
  assert.equal(hookAcknowledged('x', 'a:1', locked), undefined);
  let first = true;
  assert.equal(
    hookAcknowledged('x', 'a:1', () => {
      if (first) {
        first = false;
        locked();
      }
      return 'a:1\n';
    }),
    true
  );
});

test('cancelling a job in the middle of a step is not reported as a missing hook', async () => {
  const f = setup();
  try {
    toolFake(f.script, [{ idx: 2, finalState: 'ACTIVE' }], 30000);
    const { jobId } = await f.manager.start({
      prompt: 'fake',
      cwd: f.home,
      approvals: 'on-request',
    });
    await until(() => f.manager.store.get(jobId).state === 'running', 'running', 15000);
    await new Promise(done => setTimeout(done, 800));
    await f.manager.cancel(jobId);
    await until(() => f.manager.store.get(jobId).state !== 'running', 'stopped', 15000);
    const job = f.manager.store.get(jobId);
    assert.equal(job.state, 'killed');
    assert.notEqual(job.reason, 'approval_hook_inactive');
  } finally {
    await f.cleanup();
  }
});

test('a first acknowledged step does not excuse a later unacknowledged step', async () => {
  const { job } = await runToolFake([{ idx: 2, hookDelayMs: 0 }, { idx: 4 }]);
  assertFailsClosed(job);
});

test('a hook call for another step index does not acknowledge a step', async () => {
  const { job } = await runToolFake([{ idx: 4, hookDelayMs: 0, hookStepIdx: 2 }]);
  assertFailsClosed(job);
});

test('an unacknowledged final step that ends the job inside the grace period detects a missing hook', async () => {
  const { job } = await runToolFake([{ idx: 2, hookDelayMs: 0 }, { idx: 4 }], 600);
  assertFailsClosed(job);
});

test('a read job with on-request is recorded as never: no approvals and no hook watch', async () => {
  const f = setup();
  try {
    toolFake(f.script, [{ idx: 2 }]);
    const { jobId } = await f.manager.start({
      prompt: 'fake',
      cwd: f.home,
      mode: 'read',
      approvals: 'on-request',
    });
    await until(() => f.manager.store.get(jobId).state === 'completed', 'completed', 15000);
    const job = f.manager.store.get(jobId);
    assert.equal(job.approvals, 'never');
    assert.equal(job.reason, undefined);
    assert.equal(job.pendingApproval, undefined);
  } finally {
    await f.cleanup();
  }
});

test('jobs with approvals never are not subject to the hook check', async () => {
  const f = setup();
  try {
    toolFake(f.script, [{ idx: 2 }]);
    const { jobId } = await f.manager.start({ prompt: 'fake', cwd: f.home, approvals: 'never' });
    await until(() => f.manager.store.get(jobId).state === 'completed', 'completed', 15000);
  } finally {
    await f.cleanup();
  }
});

function runHook(env: NodeJS.ProcessEnv, input: string | Buffer) {
  const child = spawn(process.execPath, [entry, 'hook', 'agy-pretool'], {
    env: { ...process.env, ...env },
    windowsHide: true,
  });
  let output = '';
  let writeError: unknown;
  child.stdout!.on('data', data => (output += data));
  child.stdin!.on('error', error => (writeError = error));
  child.stdin!.end(input);
  const done = new Promise<{ code: number | null; output: string; writeError: unknown }>(
    resolveResult => child.on('close', code => resolveResult({ code, output, writeError }))
  );
  return { child, done };
}

test('hook no-op paths drain a large stdin payload instead of exiting early', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  store.create(
    meta(f.home, { connector: 'agy', mode: 'write', approvals: 'never', state: 'running' }),
    'fake'
  );
  try {
    const big = Buffer.alloc(8 * 1024 * 1024, 'a');
    const env = { AGENT_JOB_ID: 'test-job', AGENTS_JOBS_HOME: f.home };
    const noEnv = runHook({ AGENT_JOB_ID: '', AGENTS_JOBS_HOME: '' }, big);
    const never = runHook(env, big);
    for (const run of [await noEnv.done, await never.done]) {
      assert.equal(run.code, 0);
      assert.equal(run.output, '');
      assert.equal(run.writeError, undefined);
    }
  } finally {
    f.cleanup();
  }
});

test('hook retries an unreadable meta.json, then denies an identified job; an absent record is a no-op', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const job = meta(f.home, { connector: 'agy', approvals: 'on-request', state: 'running' });
  store.create(job, 'fake');
  const metaPath = join(store.dir(job.id), 'meta.json');
  const marker = join(store.dir(job.id), 'hook-seen');
  const good = readFileSync(metaPath, 'utf8');
  const env = { AGENT_JOB_ID: job.id, AGENTS_JOBS_HOME: f.home };
  const input = JSON.stringify({
    toolCall: { name: 'view_file', args: { AbsolutePath: join(f.home, 'x') } },
  });
  try {
    // Transient: a partial write that is repaired within the retry window.
    writeFileSync(metaPath, '{"id":');
    const recovered = runHook(env, input);
    setTimeout(() => writeFileSync(metaPath, good), 400);
    assert.deepEqual(JSON.parse((await recovered.done).output), { decision: 'allow' });
    assert.equal(existsSync(marker), true);
    // Persistent, job confirmed on-request by the marker: deny.
    writeFileSync(metaPath, '{"id":');
    assert.equal(JSON.parse((await runHook(env, input).done).output).decision, 'deny');
    // Persistent, never confirmed: still an identified job whose policy cannot be read, so deny.
    unlinkSync(marker);
    assert.equal(JSON.parse((await runHook(env, input).done).output).decision, 'deny');
    // Absent record and no marker: a stale ID, so no opinion.
    unlinkSync(metaPath);
    assert.equal((await runHook(env, input).done).output, '');
  } finally {
    f.cleanup();
  }
});

test('approval deadline starts after the lock is held, and a job that stops denies its pending approval', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const job = meta(f.home, {
    connector: 'agy',
    approvals: 'on-request',
    mode: 'write',
    state: 'running',
    approvalTimeoutMin: 0.05,
  });
  store.create(job, 'fake');
  const env = { AGENT_JOB_ID: job.id, AGENTS_JOBS_HOME: f.home };
  const dir = store.dir(job.id);
  const children: ReturnType<typeof spawn>[] = [];
  try {
    const first = runHook(env, outsideEdit(f.home));
    children.push(first.child);
    await until(() => !!readApproval(dir), 'first approval');
    const firstId = readApproval(dir)!.id;
    const second = runHook(env, outsideEdit(f.home));
    children.push(second.child);
    await new Promise(resolveResult => setTimeout(resolveResult, 1500));
    answerApproval(dir, firstId, 'accept');
    assert.equal(JSON.parse((await first.done).output).decision, 'allow');
    await until(
      () => readApproval(dir)?.id !== undefined && readApproval(dir)!.id !== firstId,
      'second approval'
    );
    // It queued for 1.5 s but still gets its full 3 s.
    assert.ok(readApproval(dir)!.timeoutMs >= 2500, String(readApproval(dir)!.timeoutMs));
    // The job stops while the approval is pending: the hook denies instead of waiting out the timeout.
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ ...job, state: 'killed' }));
    const result = JSON.parse((await second.done).output);
    assert.equal(result.decision, 'deny');
    assert.match(result.reason, /no longer running/);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    f.cleanup();
  }
});

test('sampleApproval treats an unreadable approval mailbox as no change', () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const job = meta(f.home, { connector: 'agy', approvals: 'on-request', state: 'running' });
  store.create(job, 'fake');
  try {
    writeFileSync(join(store.dir(job.id), 'approval.json'), '{"id":');
    assert.equal(sampleApproval(store.dir(job.id), job), false);
    assert.equal(job.pendingApproval, undefined);
  } finally {
    f.cleanup();
  }
});

test('policy marks agents MCP calls for approval in every mode, including full', () => {
  const f = fixture();
  try {
    const job = { ...meta(f.home, { connector: 'agy', approvals: 'on-request' }), prompt: 'fake' };
    const calls = [
      {
        name: 'call_mcp_tool',
        args: { ServerName: 'agents', ToolName: 'agy_agent', Arguments: {} },
      },
      {
        name: 'call_mcp_tool',
        args: { serverName: 'agents', toolName: 'codex_agent', arguments: {} },
      },
      { name: 'mcp_agents_agy_agent', args: { cwd: f.home, prompt: 'nested' } },
      { name: 'mcp__agents__codex_agent', args: { cwd: f.home, prompt: 'nested' } },
      { name: 'list_resources', args: { ServerName: 'agents' } },
      { name: 'read_resource', args: { ServerName: 'agents', Uri: 'agents://status' } },
    ];
    for (const mode of ['read', 'write', 'trusted', 'full'] as const) {
      for (const toolCall of calls) {
        const result = classifyAgyCall({ ...job, mode }, { toolCall });
        assert.equal(result.allowed, false, `${mode} ${toolCall.name}`);
        assert.equal(result.kind, 'permissions');
      }
      // Worker bridge remains allowed in every mode.
      for (const ToolName of ['ask_orchestrator', 'report_progress', 'search_files'])
        assert.equal(
          classifyAgyCall(
            { ...job, mode },
            { toolCall: { name: 'call_mcp_tool', args: { ServerName: 'agent_bridge', ToolName } } }
          ).allowed,
          true,
          `${mode} ${ToolName}`
        );
      // No other bridge tool is auto-allowed.
      assert.equal(
        classifyAgyCall(
          { ...job, mode },
          {
            toolCall: {
              name: 'call_mcp_tool',
              args: { ServerName: 'agent_bridge', ToolName: 'search_files_all' },
            },
          }
        ).allowed,
        mode === 'full'
      );
      // Unrelated MCP servers follow normal mode rules (only auto-allowed in full).
      assert.equal(
        classifyAgyCall(
          { ...job, mode },
          {
            toolCall: {
              name: 'call_mcp_tool',
              args: { ServerName: 'other_mcp', ToolName: 'ping' },
            },
          }
        ).allowed,
        mode === 'full'
      );
    }
  } finally {
    f.cleanup();
  }
});

if (process.platform === 'win32') {
  test('hook installer writes the stable nvm-windows Node path into the Windows launcher', () => {
    const f = fixture();
    const config = join(f.home, 'hooks.json');
    const shim = join(f.home, 'shim', 'agy-pretool.mjs');
    const launcher = join(f.home, 'shim', 'agy-pretool.cmd');
    const nvmVersionDir = join(f.home, 'nvm', 'v99.0.0');
    const plainNodeDir = join(f.home, 'plain-node');
    const symlinkDir = join(f.home, 'nvm-symlink');
    const dotNodejsDir = join(f.home, '.nodejs');
    const junctions: string[] = [];
    const runWith = (nodeDir: string, extra: Record<string, string | undefined>) => {
      const env: NodeJS.ProcessEnv = {};
      let currentPath = '';
      for (const [key, value] of Object.entries(process.env)) {
        if (value === undefined) continue;
        if (key.toLowerCase() === 'path') currentPath = value;
        else if (key.toLowerCase() !== 'nvm_symlink') env[key] = value;
      }
      env.PATH = currentPath ? `${nodeDir};${currentPath}` : nodeDir;
      env.AGY_HOOKS_CONFIG_PATH = config;
      env.AGY_HOOKS_SHIM_PATH = shim;
      env.AGENTS_JOBS_AGY_HOOK_TIMEOUT_SEC = '86400';
      for (const [key, value] of Object.entries(extra)) {
        if (value === undefined) delete env[key];
        else env[key] = value;
      }
      return spawn.sync(bash, [installer], {
        env,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
      });
    };
    try {
      mkdirSync(join(f.home, 'nvm'), { recursive: true });
      mkdirSync(symlinkDir, { recursive: true });
      mkdirSync(dotNodejsDir, { recursive: true });
      symlinkSync(dirname(process.execPath), nvmVersionDir, 'junction');
      junctions.push(nvmVersionDir);
      symlinkSync(dirname(process.execPath), plainNodeDir, 'junction');
      junctions.push(plainNodeDir);
      writeFileSync(join(symlinkDir, 'node.exe'), '');
      writeFileSync(join(dotNodejsDir, 'node.exe'), '');

      let result = runWith(nvmVersionDir, { NVM_SYMLINK: symlinkDir });
      assert.equal(result.status, 0, result.stderr);
      assert.match(
        readFileSync(launcher, 'utf8'),
        new RegExp(
          `set "AGENTS_JOBS_NODE=${join(symlinkDir, 'node.exe').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`
        )
      );

      result = runWith(nvmVersionDir, { NVM_SYMLINK: undefined });
      assert.equal(result.status, 0, result.stderr);
      assert.match(
        readFileSync(launcher, 'utf8'),
        new RegExp(
          `set "AGENTS_JOBS_NODE=${join(dotNodejsDir, 'node.exe').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`
        )
      );

      result = runWith(plainNodeDir, { NVM_SYMLINK: symlinkDir });
      assert.equal(result.status, 0, result.stderr);
      assert.match(
        readFileSync(launcher, 'utf8'),
        new RegExp(
          `set "AGENTS_JOBS_NODE=${join(plainNodeDir, 'node.exe').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`
        )
      );

      // Under fnm, the launcher uses FNM_DIR/aliases/default/node.exe.
      const fnmDir = join(f.home, 'fnm');
      const fnmVersionDir = join(fnmDir, 'node-versions', 'v99.0.0', 'installation');
      mkdirSync(dirname(fnmVersionDir), { recursive: true });
      mkdirSync(join(fnmDir, 'aliases', 'default'), { recursive: true });
      symlinkSync(dirname(process.execPath), fnmVersionDir, 'junction');
      junctions.push(fnmVersionDir);
      writeFileSync(join(fnmDir, 'aliases', 'default', 'node.exe'), '');
      result = runWith(fnmVersionDir, { NVM_SYMLINK: undefined, FNM_DIR: fnmDir });
      assert.equal(result.status, 0, result.stderr);
      assert.match(
        readFileSync(launcher, 'utf8'),
        new RegExp(
          `set "AGENTS_JOBS_NODE=${join(fnmDir, 'aliases', 'default', 'node.exe').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`
        )
      );
    } finally {
      for (const junction of junctions) {
        try {
          rmdirSync(junction);
        } catch {
          /* ignore */
        }
      }
      f.cleanup();
    }
  });
}

test('read launches need the hook only when agy loads other MCP servers', () => {
  const f = fixture();
  try {
    const hooksConfigPath = join(f.home, 'missing-hooks.json');
    const mcpConfigPath = join(f.home, 'mcp.json');
    const agy = new AgyConnector({ hooksConfigPath, mcpConfigPath });
    writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { agents: {}, agent_bridge: {} } }));
    agy.validateLaunch({ mode: 'read', approvals: 'never' });
    writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { agents: {}, docs: {} } }));
    assert.throws(
      () => agy.validateLaunch({ mode: 'read', approvals: 'never' }),
      /install-agy-hooks.sh/
    );
    agy.validateLaunch({ mode: 'write', approvals: 'never' });
    writeFileSync(mcpConfigPath, '{ "mcpServers": { "docs": {}, } }');
    assert.throws(
      () => agy.validateLaunch({ mode: 'read', approvals: 'never' }),
      /install-agy-hooks.sh/,
      'an unparseable config counts as having servers'
    );
  } finally {
    f.cleanup();
  }
});

test('read launches with user MCP servers fail before spawn if the hook shim or launcher is missing or not a file', async () => {
  const f = fixture();
  const prevShim = process.env.AGY_HOOKS_SHIM_PATH;
  const shim = join(f.home, 'h1-shim', 'agy-pretool.mjs');
  const launcher = shim.replace(/\.mjs$/, '.cmd');
  const hooksConfigPath = join(f.home, 'hooks.json');
  const mcpConfigPath = join(f.home, 'mcp.json');
  const ranMarker = join(f.home, 'worker-ran');
  process.env.AGY_HOOKS_SHIM_PATH = shim;
  try {
    mkdirSync(dirname(shim), { recursive: true });
    writeFileSync(shim, '// shim\n');
    if (process.platform === 'win32') writeFileSync(launcher, '@echo off\r\n');
    writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { agents: {}, docs: {} } }));
    writeFileSync(
      hooksConfigPath,
      JSON.stringify({
        'agents-jobs-approvals': {
          enabled: true,
          PreToolUse: [
            {
              matcher: '*',
              hooks: [
                {
                  type: 'command',
                  command: agyHookCommand(hooksConfigPath),
                  timeout: AGY_HOOK_TIMEOUT_SEC,
                },
              ],
            },
          ],
        },
      })
    );

    const agy = new AgyConnector({ hooksConfigPath, mcpConfigPath });
    agy.detect = async () => ({ available: true, exe: process.execPath });
    const realBuild = agy.build.bind(agy);
    agy.build = job => ({
      ...realBuild(job),
      exe: process.execPath,
      args: [f.script, ranMarker],
    });
    writeFileSync(
      f.script,
      `require('node:fs').writeFileSync(process.argv[2], 'ran'); console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }));`
    );

    // Deleting the shim refuses launch at validation time.
    unlinkSync(shim);
    assert.throws(
      () => agy.validateLaunch({ mode: 'read', approvals: 'never' }),
      /install-agy-hooks.sh/
    );

    // A directory in place of the shim also fails.
    mkdirSync(shim);
    assert.throws(
      () => agy.validateLaunch({ mode: 'read', approvals: 'never' }),
      /install-agy-hooks.sh/
    );
    rmdirSync(shim);
    writeFileSync(shim, '// shim\n');

    if (process.platform === 'win32') {
      unlinkSync(launcher);
      assert.throws(
        () => agy.validateLaunch({ mode: 'read', approvals: 'never' }),
        /install-agy-hooks.sh/
      );
      writeFileSync(launcher, '@echo off\r\n');
    }

    // Deleting the shim after queuing refuses before spawn in launch().
    const manager = new JobManager(agy, f.config);
    try {
      await manager.initialize();
      const job = meta(f.home, {
        id: 'queued-read',
        connector: 'agy',
        mode: 'read',
        approvals: 'never',
        state: 'queued',
      });
      manager.store.create(job, 'inspect');
      unlinkSync(shim);
      await (manager as unknown as { pump(): Promise<void> }).pump();
      const saved = manager.store.get(job.id);
      assert.equal(saved.state, 'failed');
      assert.equal(saved.reason, 'spawn_error');
      assert.match(saved.error ?? '', /install-agy-hooks.sh/);
      assert.equal(existsSync(ranMarker), false);
    } finally {
      await manager.dispose();
    }
  } finally {
    if (prevShim === undefined) delete process.env.AGY_HOOKS_SHIM_PATH;
    else process.env.AGY_HOOKS_SHIM_PATH = prevShim;
    f.cleanup();
  }
});

test('POSIX hook validation accepts fnm and nvm Node aliases and rejects wrong shims or unrelated executables', () => {
  const f = fixture();
  const prevShim = process.env.AGY_HOOKS_SHIM_PATH;
  const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const junctions: string[] = [];
  try {
    const fnmDir = join(f.home, 'fnm');
    const v15Bin = join(fnmDir, 'node-versions', 'v26.15.0', 'installation', 'bin');
    const v14Bin = join(fnmDir, 'node-versions', 'v26.14.0', 'installation', 'bin');
    const otherDir = join(f.home, 'other');
    const shimDir = join(f.home, "it's a shim");
    const shim = join(shimDir, 'agy-pretool.mjs');
    const wrongShim = join(otherDir, 'agy-pretool.mjs');
    mkdirSync(v15Bin, { recursive: true });
    mkdirSync(v14Bin, { recursive: true });
    mkdirSync(join(fnmDir, 'aliases'), { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    mkdirSync(shimDir, { recursive: true });

    const v15Node = join(v15Bin, 'node');
    const v14Node = join(v14Bin, 'node');
    const otherNode = join(otherDir, 'node');
    for (const file of [v15Node, v14Node, otherNode])
      writeFileSync(file, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(shim, '// shim\n');
    writeFileSync(wrongShim, '// wrong\n');

    const aliasInstall = join(fnmDir, 'aliases', 'default');
    symlinkSync(join(fnmDir, 'node-versions', 'v26.15.0', 'installation'), aliasInstall, linkType);
    junctions.push(aliasInstall);
    const aliasNode = join(aliasInstall, 'bin', 'node');

    process.env.AGY_HOOKS_SHIM_PATH = shim;
    const hooksConfigPath = join(f.home, 'hooks.json');
    const writeConfig = (command: string) =>
      writeFileSync(
        hooksConfigPath,
        JSON.stringify({
          'agents-jobs-approvals': {
            enabled: true,
            PreToolUse: [
              {
                matcher: '*',
                hooks: [{ type: 'command', command, timeout: AGY_HOOK_TIMEOUT_SEC }],
              },
            ],
          },
        })
      );

    writeConfig(`${quote(aliasNode)} ${quote(shim)}`);
    // Same Node via aliases/default vs version dir passes (realpath matches).
    requireAgyHook(hooksConfigPath, 30, { platform: 'linux', execPath: v15Node, env: {} });
    // Different Node version or non-fnm execPath still accepts a valid fnm alias under FNM_DIR.
    const noHome = join(f.home, 'no-home');
    const fnmEnv = { HOME: noHome, FNM_DIR: fnmDir };
    requireAgyHook(hooksConfigPath, 30, { platform: 'linux', execPath: v14Node, env: fnmEnv });
    requireAgyHook(hooksConfigPath, 30, { platform: 'linux', execPath: otherNode, env: fnmEnv });
    // The same layout outside every fnm root is not a managed Node.
    assert.throws(
      () =>
        requireAgyHook(hooksConfigPath, 30, {
          platform: 'linux',
          execPath: otherNode,
          env: { HOME: noHome },
        }),
      /install-agy-hooks.sh/
    );

    // nvm alias/current path also passes when pointing to an nvm Node version.
    const nvmVerBin = join(f.home, '.nvm', 'versions', 'node', 'v26.15.0', 'bin');
    mkdirSync(nvmVerBin, { recursive: true });
    writeFileSync(join(nvmVerBin, 'node'), '#!/bin/sh\n', { mode: 0o755 });
    const nvmCurrent = join(f.home, '.nvm', 'current');
    symlinkSync(join(f.home, '.nvm', 'versions', 'node', 'v26.15.0'), nvmCurrent, linkType);
    junctions.push(nvmCurrent);
    writeConfig(`${quote(join(nvmCurrent, 'bin', 'node'))} ${quote(shim)}`);
    // The default nvm root is ~/.nvm; NVM_DIR names another.
    requireAgyHook(hooksConfigPath, 30, {
      platform: 'linux',
      execPath: otherNode,
      env: { HOME: f.home },
    });
    requireAgyHook(hooksConfigPath, 30, {
      platform: 'linux',
      execPath: otherNode,
      env: { HOME: noHome, NVM_DIR: join(f.home, '.nvm') },
    });
    assert.throws(
      () =>
        requireAgyHook(hooksConfigPath, 30, {
          platform: 'linux',
          execPath: otherNode,
          env: { HOME: noHome, NVM_DIR: otherDir },
        }),
      /install-agy-hooks.sh/
    );

    // Unrelated Node binary with a different realpath is rejected.
    writeConfig(`${quote(otherNode)} ${quote(shim)}`);
    assert.throws(
      () => requireAgyHook(hooksConfigPath, 30, { platform: 'linux', execPath: v15Node, env: {} }),
      /install-agy-hooks.sh/
    );
    // Wrong shim path is rejected even with a valid Node alias.
    writeConfig(`${quote(aliasNode)} ${quote(wrongShim)}`);
    assert.throws(
      () => requireAgyHook(hooksConfigPath, 30, { platform: 'linux', execPath: v15Node, env: {} }),
      /install-agy-hooks.sh/
    );
    // Shell metacharacters / extra args are rejected.
    writeConfig(`${quote(aliasNode)} ${quote(shim)}; echo injected`);
    assert.throws(
      () => requireAgyHook(hooksConfigPath, 30, { platform: 'linux', execPath: v15Node, env: {} }),
      /install-agy-hooks.sh/
    );
  } finally {
    for (const j of junctions) {
      try {
        rmdirSync(j);
      } catch {
        /* ignore */
      }
    }
    if (prevShim === undefined) delete process.env.AGY_HOOKS_SHIM_PATH;
    else process.env.AGY_HOOKS_SHIM_PATH = prevShim;
    f.cleanup();
  }
});

if (process.platform !== 'win32') {
  test('POSIX hook installer registers fnm aliases/default/bin/node and requireAgyHook accepts it from the version dir', () => {
    const f = fixture();
    const prevShim = process.env.AGY_HOOKS_SHIM_PATH;
    try {
      const fnmDir = join(f.home, 'fnm');
      const versionBin = join(fnmDir, 'node-versions', 'v99.0.0', 'installation', 'bin');
      const aliasDir = join(fnmDir, 'aliases', 'default');
      const shim = join(f.home, 'shim', 'agy-pretool.mjs');
      const config = join(f.home, 'hooks.json');
      mkdirSync(versionBin, { recursive: true });
      mkdirSync(join(fnmDir, 'aliases'), { recursive: true });
      const versionNode = join(versionBin, 'node');
      copyFileSync(process.execPath, versionNode);
      chmodSync(versionNode, 0o755);
      symlinkSync(join(fnmDir, 'node-versions', 'v99.0.0', 'installation'), aliasDir);
      process.env.AGY_HOOKS_SHIM_PATH = shim;
      const result = spawn.sync(bash, [installer], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${versionBin}:${process.env.PATH ?? ''}`,
          FNM_DIR: fnmDir,
          AGY_HOOKS_CONFIG_PATH: config,
          AGY_HOOKS_SHIM_PATH: shim,
          AGENTS_JOBS_AGY_HOOK_TIMEOUT_SEC: '86400',
        },
      });
      assert.equal(result.status, 0, result.stderr);
      const command: string = JSON.parse(readFileSync(config, 'utf8'))['agents-jobs-approvals']
        .PreToolUse[0].hooks[0].command;
      assert.ok(command.includes(join(aliasDir, 'bin', 'node')), command);
      requireAgyHook(config, 1440, { platform: process.platform, execPath: versionNode, env: {} });
    } finally {
      if (prevShim === undefined) delete process.env.AGY_HOOKS_SHIM_PATH;
      else process.env.AGY_HOOKS_SHIM_PATH = prevShim;
      f.cleanup();
    }
  });
}
