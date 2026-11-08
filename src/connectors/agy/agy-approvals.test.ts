import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import spawn from 'cross-spawn';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { AgyConnector } from './agy.js';
import { JobManager } from '../../jobs/manager.js';
import { JobStore } from '../../jobs/store.js';
import { fixture, meta, until } from '../../jobs/test-helpers.js';
import {
  agyHookCommand,
  AGY_HOOK_TIMEOUT_SEC,
  requireAgyHook,
} from '../../hooks/agy-registration.js';
import { classifyAgyCall } from '../../hooks/agy-policy.js';
import { registerMcpTasks } from '../../server/mcp-tasks.js';
import { registerJobTools, type JobTool } from '../../jobs/tools.js';
import { answerApproval, readApproval } from '../../jobs/approvals.js';

const entry = fileURLToPath(new URL('../../index.js', import.meta.url));
const hookInput = readFileSync(
  resolve('src/connectors/agy/fixtures/pretool-run-command.json'),
  'utf8'
);
const installer = resolve('scripts/install-agy-hooks.sh').replace(/\\/g, '/');
const bash =
  process.env.AGENT_JOBS_BASH ??
  process.env.CLAUDE_CODE_GIT_BASH_PATH ??
  (process.platform === 'win32'
    ? join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/bin/bash.exe')
    : 'bash');

function setup() {
  const f = fixture();
  const hooksConfigPath = join(f.home, 'hooks.json');
  writeFileSync(
    hooksConfigPath,
    JSON.stringify({
      'agent-jobs-approvals': {
        enabled: true,
        PreToolUse: [
          {
            matcher: '*',
            hooks: [{ type: 'command', command: agyHookCommand(), timeout: AGY_HOOK_TIMEOUT_SEC }],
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
    args: [f.script, entry, hookInput],
  });
  writeFileSync(
    f.script,
    String.raw`
    const { spawn } = require('node:child_process');
    let started = false;
    require('node:readline').createInterface({ input: process.stdin }).on('line', () => {
      if (started) return;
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
        AGENT_JOBS_AGY_HOOK_TIMEOUT_SEC: '86400',
      },
    });
  try {
    writeFileSync(config, original);
    assert.equal(run().status, 0);
    requireAgyHook(config, 1440);
    const installed = readFileSync(config, 'utf8');
    assert.deepEqual(JSON.parse(installed).other, JSON.parse(original).other);
    assert.equal(
      JSON.parse(installed)['agent-jobs-approvals'].PreToolUse[0].hooks[0].command,
      agyHookCommand()
    );
    const noJobEnv = { ...process.env };
    delete noJobEnv.AGENT_JOB_ID;
    delete noJobEnv.AGENT_JOBS_HOME;
    const invoked = spawn.sync(agyHookCommand(), [], {
      shell: true,
      env: noJobEnv,
      input: hookInput,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(invoked.status, 0, invoked.stderr);
    assert.equal(invoked.stdout, '{}\n');
    assert.equal(readdirSync(f.home).filter(name => name.includes('.backup-')).length, 1);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(config, 'utf8'), installed);
    assert.equal(readdirSync(f.home).filter(name => name.includes('.backup-')).length, 1);
    assert.equal(run('--uninstall').status, 0);
    assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), JSON.parse(original));
    assert.equal(run('--uninstall').status, 0);
    writeFileSync(config, 'invalid JSON');
    assert.notEqual(run().status, 0);
    assert.equal(readFileSync(config, 'utf8'), 'invalid JSON');
  } finally {
    f.cleanup();
  }
});

test('on-request requires an enabled, current hook with enough timeout; never requires no registration', async () => {
  const f = setup();
  try {
    const launch = { prompt: 'fake', cwd: f.home, approvals: 'on-request' as const };
    for (const config of [
      {},
      { 'agent-jobs-approvals': { enabled: false, PreToolUse: [] } },
      {
        'agent-jobs-approvals': {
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
    assert.deepEqual(JSON.parse((await f.manager.result(jobId)).final), {});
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
      { AGENT_JOBS_HOME: f.home },
      { AGENT_JOB_ID: 'test-job', AGENT_JOBS_HOME: f.home },
    ]) {
      const env = { ...process.env };
      delete env.AGENT_JOB_ID;
      delete env.AGENT_JOBS_HOME;
      const result = spawn.sync(process.execPath, [entry, 'hook', 'agy-pretool'], {
        env: { ...env, ...identity },
        input: hookInput,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '{}\n');
      assert.equal(
        readdirSync(store.dir('test-job')).some(name => /approval|lock/.test(name)),
        false
      );
    }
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
      env: { ...process.env, AGENT_JOB_ID: job.id, AGENT_JOBS_HOME: f.home },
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
        approvalTimeoutMin: decision === 'timeout' ? 0.1 : 1,
      });
      const event = await taskResult(launched);
      assert.equal(event.event, 'approval', JSON.stringify(event));
      assert.equal(event.pendingApproval.kind, 'commandExecution');
      assert.equal(event.pendingApproval.summary, 'run_command: npm test');
      assert.ok(event.pendingApproval.requestedAt > 0);
      let final;
      if (decision === 'timeout') {
        const followed = await tasks.call('agy_agent_follow', { jobId: event.jobId });
        // A follow on the same pending approval can finish immediately; wait for worker settlement.
        await taskResult(followed);
        await until(() => f.manager.store.get(event.jobId).state === 'completed');
        final = await f.manager.result(event.jobId);
        assert.equal(final.reason, 'approval_timeout');
      } else {
        const answered = await tasks.call('agy_agent_answer', { jobId: event.jobId, decision });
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
    state: 'running',
    approvalTimeoutMin: 0.5,
  });
  store.create(job, 'fake');
  const children: ReturnType<typeof spawn>[] = [];
  const start = () => {
    const child = spawn(process.execPath, [entry, 'hook', 'agy-pretool'], {
      env: { ...process.env, AGENT_JOB_ID: job.id, AGENT_JOBS_HOME: f.home },
      windowsHide: true,
    });
    children.push(child);
    let output = '';
    child.stdout!.on('data', data => (output += data));
    child.stdin!.end(hookInput);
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
      assert.ok(settings.permissions.allow.includes('command(*)'));
      assert.ok(settings.permissions.allow.includes('write_file(*)'));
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
