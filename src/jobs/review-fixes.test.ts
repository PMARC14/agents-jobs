import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { Logger } from '../server/logger.js';
import { resolveExecutable } from '../server/processSpawner.js';
import { TrafficLog } from '../server/traffic-log.js';
import { registerMcpTasks } from '../server/mcp-tasks.js';
import { executeJobWatch } from '../server/job-watch-progress.js';
import { toolRegistry } from '../server/registry.js';
import { registerJobTools, type JobTool } from './tools.js';
import { buildHealthStatus } from '../server/health.js';
import { createUsageTool } from '../server/usage.js';
import { AgyConnector } from '../connectors/agy/agy.js';
import { CodexConnector as RealCodexConnector } from '../connectors/codex/codex.js';
import { readLiveCodexUsage } from '../connectors/codex/codexUsage.js';
import { agyHookCommand, agyHooksPath, agyShimPath } from '../hooks/agy-registration.js';
import { readConfig } from './config.js';
import { changedFiles } from './handoff.js';
import { JobManager, LAUNCH_WINDOW_MS } from './manager.js';
import { currentOwner, resetOwnerCacheForTest, runCommand } from './proc.js';
import {
  claimQuestion,
  claimQuestionAsync,
  releaseQuestion,
  releaseQuestionAsync,
} from './question-claim.js';
import { expireQuestion } from './question-expiry.js';
import { JobStore } from './store.js';
import { fakeConnector, fixture, meta, until } from './test-helpers.js';

class FakeVersionCodexConnector extends RealCodexConnector {
  protected async versionCheck() {
    const version = { major: 0, minor: 166, patch: 0, raw: 'fake-0.166.0', isValid: true };
    return { version, minimum: { ok: true, version } };
  }
}

const codexBinary = () => ({
  resolved: true,
  command: '/fake/codex.exe',
  source: 'explicit-path' as const,
  searchedPaths: [],
});

// ---- Logger never writes to stdout and redacts toolInvocation args ----
test('Logger routes every level to stderr and omits raw tool argument values', t => {
  const prev = Logger.getLevel();
  const stdoutCalls: unknown[][] = [];
  const stderrCalls: unknown[][] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => {
    stdoutCalls.push(args);
  });
  t.mock.method(console, 'error', (...args: unknown[]) => {
    stderrCalls.push(args);
  });
  try {
    Logger.setLevel('debug');
    Logger.debug('debug msg');
    Logger.log('info msg');
    Logger.warn('warn msg');
    Logger.error('error msg');
    Logger.toolInvocation('codex_agent', { prompt: 'TOP_SECRET_PROMPT', cwd: '/repo' });
    assert.equal(stdoutCalls.length, 0, 'Logger must never call console.log / stdout');
    assert.ok(stderrCalls.length >= 5);
    const rendered = stderrCalls.map(args => args.join(' ')).join('\n');
    assert.ok(!rendered.includes('TOP_SECRET_PROMPT'), 'raw tool arguments must not be logged');
    assert.match(rendered, /keys: prompt, cwd/);
  } finally {
    Logger.setLevel(prev);
  }
});

// ---- readLiveCodexUsage handles msg.error, early close, auth stderr; explicit health/usage expires unauthenticated cache ----
test('readLiveCodexUsage captures msg.error, auth stderr on early exit, and settles promptly without 20s hang', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-usage-err-'));
  try {
    // Case A: JSON-RPC error on id 2
    const errId2 = join(dir, 'err2.cjs');
    writeFileSync(
      errId2,
      `
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', c => {
        buf += c;
        for (const line of buf.split('\\n').slice(0, -1)) {
          const msg = JSON.parse(line);
          if (msg.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
          if (msg.id === 2) console.log(JSON.stringify({ id: 2, error: { message: 'Authentication required' } }));
        }
        buf = buf.slice(buf.lastIndexOf('\\n') + 1);
      });
      `
    );
    const res2 = await readLiveCodexUsage(errId2, 5000);
    assert.deepEqual(res2, { available: false, source: 'live', reason: 'Authentication required' });

    // Case B: JSON-RPC error on id 1
    const errId1 = join(dir, 'err1.cjs');
    writeFileSync(
      errId1,
      `
      process.stdin.once('data', () => {
        console.log(JSON.stringify({ id: 1, error: { message: 'Not signed in' } }));
      });
      `
    );
    const res1 = await readLiveCodexUsage(errId1, 5000);
    assert.deepEqual(res1, { available: false, source: 'live', reason: 'Not signed in' });

    // Case C: Early exit with auth stderr settles quickly (no 20s timeout)
    const authStderr = join(dir, 'auth-stderr.cjs');
    writeFileSync(
      authStderr,
      `process.stderr.write('Error: unauthenticated, please run codex login\\n'); process.exit(1);`
    );
    const start = Date.now();
    const resStderr = await readLiveCodexUsage(authStderr, 20000);
    assert.ok(Date.now() - start < 5000, 'must settle promptly on early close');
    assert.equal(resStderr?.available, false);
    assert.match(resStderr?.reason ?? '', /unauthenticated/i);

    // Case D: Early exit with non-auth stderr resolves undefined promptly
    const crashScript = join(dir, 'crash.cjs');
    writeFileSync(crashScript, `process.stderr.write('transient crash\\n'); process.exit(1);`);
    const start2 = Date.now();
    const resCrash = await readLiveCodexUsage(crashScript, 20000);
    assert.ok(Date.now() - start2 < 5000, 'must settle promptly on early close');
    assert.equal(resCrash, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit Codex health and usage calls expire cached unauthenticated snapshots immediately', async () => {
  const f = fixture();
  let signedIn = false;
  let probes = 0;
  let time = 1_000_000;
  const connector = new FakeVersionCodexConnector(
    async () => JSON.stringify({ models: ['gpt-6-astra'] }),
    codexBinary,
    () => time,
    {
      home: f.home,
      onBattery: false,
      live: async () => {
        probes++;
        return signedIn
          ? { available: true, source: 'live' as const }
          : { available: false, source: 'live' as const, reason: 'Authentication required' };
      },
      local: () => ({ available: false }),
    }
  );
  try {
    const first = await connector.detect();
    assert.equal(first.available, false);
    assert.equal(first.state, 'needs_login');
    assert.equal(probes, 1);

    // User signs in immediately (within the 60 s window): explicit health re-probes right away.
    signedIn = true;
    const health = await buildHealthStatus(
      [
        {
          id: 'codex',
          prefix: 'codex',
          connector,
          unsupported: {},
          usage: args => connector.usage({ explicit: !args.automatic }),
        },
      ],
      f.config
    );
    assert.equal((health.connectors.codex as any).state, 'ready');
    assert.equal((health.connectors.codex as any).authenticated, true);
    assert.equal(probes, 2);

    // Sign out again, cache it via detect(), then verify explicit codex_usage clears it immediately.
    time += 20 * 60 * 1000;
    signedIn = false;
    assert.equal((await connector.detect()).state, 'needs_login');
    assert.equal(probes, 3);
    signedIn = true;
    const tool = createUsageTool({
      id: 'codex',
      prefix: 'codex',
      connector,
      unsupported: {},
      usage: args => connector.usage({ explicit: !args.automatic }),
    });
    const prevHome = process.env.AGENTS_JOBS_HOME;
    process.env.AGENTS_JOBS_HOME = f.home;
    try {
      const usageOut = JSON.parse((await tool.execute({})) as string);
      assert.equal(usageOut.available, true);
      assert.equal(probes, 4);
    } finally {
      if (prevHome === undefined) delete process.env.AGENTS_JOBS_HOME;
      else process.env.AGENTS_JOBS_HOME = prevHome;
    }
  } finally {
    f.cleanup();
  }
});

// ---- respond() finally block does not clobber superseded metadata after expiry recovery ----
test('respond() racing question expiry leaves the old job superseded and does not revert meta.json', async () => {
  const f = fixture();
  const connector = fakeConnector(f.script);
  const manager = new JobManager(connector, f.config);
  const gate = join(f.home, 'gate');
  try {
    const started = await manager.start({
      prompt: JSON.stringify({ gate, final: 'first' }),
      cwd: f.home,
    });
    await until(
      () =>
        manager.store.get(started.jobId).state === 'running' &&
        !!manager.store.get(started.jobId).sessionId
    );
    const dir = manager.store.dir(started.jobId);
    const qid = 'race-q1';
    writeFileSync(
      join(dir, 'question.json'),
      JSON.stringify({ id: qid, question: 'Pick?', askedAt: Date.now() })
    );
    await until(() => manager.store.get(started.jobId).awaitingInput?.qid === qid);

    // Simulate expiry committing question-decision and unlinking question.json right before answerBridge reads it,
    // while active.job still has awaitingInput set (before the next sampler tick).
    // Stop the worker when the expiry decision is noticed by the sampler during recursive respond().
    expireQuestion(dir, qid);
    unlinkSync(join(dir, 'question.json'));

    // Monkey-patch expiredQuestion check on first entry? Even better: respond() runs sample() first,
    // which would see expiredInput unless expiry happened BETWEEN respond()'s initial check and answerBridge().
    // Reproduce that exact race by replacing question.json before respond(), then unlinking + expiring
    // inside store.dir() right after the first expiredQuestion check? Simpler: verify via bridge race hook.
    // Re-create question.json and have store.get return awaitingInput, then intercept readFileSync via t?
    // Actually we can directly trigger the exact lines in respond(): put question.json back, let sample() run,
    // and expire+unlink right inside active.sample so line 581 sees no expiredInput yet? No, sample runs BEFORE 581.
    // Instead, override active.sample to keep awaitingInput, and unlink+expire on the SECOND dir() call (inside answerBridge).
    const active = (manager as any).supervisor.active.get(started.jobId);
    active.job.awaitingInput = { qid, question: 'Pick?', askedAt: Date.now() };
    manager.store.save(active.job, (manager as any).owner);
    writeFileSync(
      join(dir, 'question.json'),
      JSON.stringify({ id: qid, question: 'Pick?', askedAt: Date.now() })
    );
    rmSync(join(dir, 'question-expired.json'), { force: true });
    rmSync(join(dir, `question-decision-${qid}.json`), { force: true });

    let dirCalls = 0;
    const origDir = manager.store.dir.bind(manager.store);
    manager.store.dir = (id: string) => {
      const result = origDir(id);
      if (id === started.jobId) {
        dirCalls++;
        // Call 1: respond() line 581 (expiredQuestion check -> sees active question).
        // Call 2: answerBridge() line 102 (expiredQuestion check -> still active).
        // Call 3: answerBridge() line 104 (readFileSync question.json -> expire & unlink right now!).
        if (dirCalls === 3) {
          expireQuestion(result, qid);
          unlinkSync(join(result, 'question.json'));
          active.sample?.(); // triggers worker stop on question_expired
          writeFileSync(gate, '1');
        }
      }
      return result;
    };

    const res = await manager.respond(started.jobId, { answer: 'use option A', qid });
    assert.equal(res.responded, true);
    assert.ok(res.resumedJobId && res.resumedJobId !== started.jobId);

    // Crucial assertion: the outer finally must NOT revert meta.json back to paused/question_expired.
    const oldMeta = manager.store.get(started.jobId);
    assert.equal(oldMeta.state, 'killed');
    assert.equal(oldMeta.reason, 'superseded');
    assert.equal(oldMeta.supersededBy, res.resumedJobId);
    assert.equal(oldMeta.awaitingInput, undefined);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

// ---- resolveExecutable respects options.env.PATH, skips empty segments, ignores directories ----
test('resolveExecutable ignores empty PATH segments, respects custom env PATH, and skips directories', () => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'proc-spawner-test-'));
  const binDir = join(dir, 'bin');
  const cwdTrapDir = join(dir, 'cwd');
  mkdirSync(binDir);
  mkdirSync(cwdTrapDir);
  const prevCwd = process.cwd();
  try {
    // Directory with the executable's name in binDir must be skipped.
    mkdirSync(join(binDir, 'mytool.exe'));
    const realExe = join(binDir, 'mytool.com');
    writeFileSync(realExe, '');
    // Trap binary in CWD must NOT be resolved when PATH has empty segments (";;").
    writeFileSync(join(cwdTrapDir, 'mytool.exe'), '');
    process.chdir(cwdTrapDir);

    const resolved = resolveExecutable('mytool', ['--flag'], { Path: `;${binDir};` });
    assert.equal(resolved.command, realExe);
    assert.deepEqual(resolved.args, ['--flag']);

    // When PATH has only empty segments, CWD trap must NOT be picked.
    const missing = resolveExecutable('mytool', [], { PATH: ';;' });
    assert.equal(missing.command, 'mytool');
  } finally {
    process.chdir(prevCwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- changedFiles uses hardened gitGroup (disables fsmonitor and filter.*) ----
test('changedFiles disables core.fsmonitor and filter.*.clean in git config', async () => {
  const f = fixture();
  const repo = join(f.home, 'repo');
  const markerFsmonitor = join(f.home, 'fsmonitor-ran');
  const markerFilter = join(f.home, 'filter-ran');
  mkdirSync(repo);
  try {
    await runCommand('git', ['init', '-q'], repo);
    await runCommand('git', ['config', 'user.email', 'test@example.com'], repo);
    await runCommand('git', ['config', 'user.name', 'Test'], repo);
    writeFileSync(join(repo, 'a.txt'), 'hello\n');
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=evil\n');
    await runCommand('git', ['add', '-A'], repo);
    await runCommand('git', ['commit', '-q', '-m', 'init'], repo);
    const baseSha = await runCommand('git', ['rev-parse', 'HEAD'], repo);
    writeFileSync(join(repo, 'a.txt'), 'modified\n');

    // Configure malicious fsmonitor and clean filter in repo .git/config
    const touchCmd = (target: string) =>
      `"${process.execPath.replace(/\\/g, '/')}" -e "require('fs').writeFileSync(${JSON.stringify(target)},'pwned')"`;
    await runCommand('git', ['config', 'core.fsmonitor', touchCmd(markerFsmonitor)], repo);
    await runCommand('git', ['config', 'filter.evil.clean', touchCmd(markerFilter)], repo);

    const files = await changedFiles(
      {
        cwd: repo,
        worktree: { root: repo, path: repo, gitDir: join(repo, '.git'), branch: 'main', baseSha },
      },
      f.home
    );
    assert.ok(
      files.some(line => line.includes('a.txt')),
      `expected a.txt in ${JSON.stringify(files)}`
    );
    assert.equal(existsSync(markerFsmonitor), false, 'core.fsmonitor must not execute');
    assert.equal(existsSync(markerFilter), false, 'filter.*.clean must not execute');
  } finally {
    f.cleanup();
  }
});

// ---- agyHooksPath honors AGY_HOOKS_CONFIG_PATH, agyShimPath resolves relative paths, validateLaunch reads dynamically ----
test('agyHooksPath honors AGY_HOOKS_CONFIG_PATH and AgyConnector.validateLaunch resolves dynamically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-hooks-env-'));
  const prevCfg = process.env.AGY_HOOKS_CONFIG_PATH;
  const prevShim = process.env.AGY_HOOKS_SHIM_PATH;
  try {
    const connector = new AgyConnector(); // created BEFORE env vars change!
    const hooksFile = join(dir, 'custom-hooks.json');
    const relShim = join(dir, 'sub', '..', 'agy-pretool.mjs');
    process.env.AGY_HOOKS_CONFIG_PATH = hooksFile;
    process.env.AGY_HOOKS_SHIM_PATH = relShim;

    assert.equal(agyHooksPath(), resolve(hooksFile));
    assert.equal(agyShimPath(), resolve(relShim));
    writeFileSync(agyShimPath(), '// test shim\n');
    if (process.platform === 'win32')
      writeFileSync(agyShimPath().replace(/\.mjs$/, '.cmd'), '@echo off\r\n');

    writeFileSync(
      hooksFile,
      JSON.stringify({
        'agents-jobs-approvals': {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [{ type: 'command', command: agyHookCommand(hooksFile), timeout: 3600 }],
            },
          ],
        },
      })
    );
    assert.doesNotThrow(() =>
      connector.validateLaunch({ approvals: 'on-request', approvalTimeoutMin: 30 })
    );
  } finally {
    if (prevCfg === undefined) delete process.env.AGY_HOOKS_CONFIG_PATH;
    else process.env.AGY_HOOKS_CONFIG_PATH = prevCfg;
    if (prevShim === undefined) delete process.env.AGY_HOOKS_SHIM_PATH;
    else process.env.AGY_HOOKS_SHIM_PATH = prevShim;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- cross-connector requeue checks target enabled + detect() before superseding, and clears followUpOf ----
test('cross-connector requeue rejects disabled or unavailable target before superseding, and clears stale followUpOf', async () => {
  const f = fixture();
  const codexConn = fakeConnector(f.script, 'codex');
  let agyAvailable = false;
  const agyConn = {
    ...fakeConnector(f.script, 'agy'),
    async detect() {
      return agyAvailable
        ? { available: true, exe: process.execPath }
        : { available: false, state: 'needs_login' as const, reason: 'agy is not signed in' };
    },
  };
  f.config.connectors.agy = { enabled: false };
  const manager = new JobManager(codexConn, f.config, undefined, {
    connectorFor: id => (id === 'codex' ? codexConn : id === 'agy' ? agyConn : undefined),
  });
  try {
    await manager.initialize();
    manager.store.create(
      meta(f.home, {
        id: 'paused-src',
        connector: 'codex',
        state: 'paused',
        reason: 'usage_limit',
        followUpOf: 'earlier-job',
      }),
      'task'
    );
    // Target disabled -> rejects without superseding
    await assert.rejects(manager.requeue('paused-src', undefined, 'agy'), /disabled/);
    assert.equal(manager.store.get('paused-src').state, 'paused');

    // Target enabled but unavailable -> rejects without superseding
    f.config.connectors.agy = { enabled: true };
    await assert.rejects(manager.requeue('paused-src', undefined, 'agy'), /not signed in/);
    assert.equal(manager.store.get('paused-src').state, 'paused');

    // Target enabled and available -> succeeds, supersedes original, and resets followUpOf
    agyAvailable = true;
    const retried = await manager.requeue('paused-src', undefined, 'agy');
    assert.equal(manager.store.get('paused-src').state, 'killed');
    assert.equal(manager.store.get('paused-src').reason, 'superseded');
    assert.equal(manager.store.get(retried.jobId).followUpOf, undefined);
    assert.equal(manager.store.get(retried.jobId).requeuedFrom, 'paused-src');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

// ---- supersede() clears awaitingInput and pendingApproval ----
test('supersede() clears awaitingInput and pendingApproval so message() reports already-resumed instead of agent_answer', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const id = 'expired-q-job';
    manager.store.create(
      meta(f.home, {
        id,
        state: 'paused',
        reason: 'question_expired',
        sessionId: 'sess-1',
        awaitingInput: { qid: 'q1', question: 'Choose?', askedAt: Date.now() },
        pendingApproval: {
          id: 'a1',
          kind: 'commandExecution',
          summary: 'run',
          requestedAt: Date.now(),
        },
      }),
      'p'
    );
    const dir = manager.store.dir(id);
    writeFileSync(
      join(dir, 'question.json'),
      JSON.stringify({ id: 'q1', question: 'Choose?', askedAt: Date.now() })
    );
    expireQuestion(dir, 'q1');

    const resumed = await manager.send(id, 'option B');
    assert.ok(resumed.jobId);
    const oldJob = manager.store.get(id);
    assert.equal(oldJob.state, 'killed');
    assert.equal(oldJob.reason, 'superseded');
    assert.equal(oldJob.awaitingInput, undefined);
    assert.equal(oldJob.pendingApproval, undefined);

    // Calling message() again on the superseded expired-question job must NOT ask for agent_answer.
    await assert.rejects(manager.message(id, 'second answer'), /already has a resumed job/);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

// ---- currentOwner() does not permanently cache a rejected promise ----
test('currentOwner() clears cached rejection so retries succeed', async () => {
  resetOwnerCacheForTest();
  let calls = 0;
  try {
    await assert.rejects(
      currentOwner(async () => {
        calls++;
        return undefined;
      }),
      /Cannot determine server process start time/
    );
    assert.equal(calls, 1);

    const owner = await currentOwner(async () => {
      calls++;
      return '123456789';
    });
    assert.equal(calls, 2);
    assert.deepEqual(owner, { pid: process.pid, startTime: '123456789' });

    // Once resolved, subsequent calls reuse the cached promise.
    const cached = await currentOwner(async () => {
      calls++;
      return 'should-not-run';
    });
    assert.equal(calls, 2);
    assert.deepEqual(cached, owner);
  } finally {
    resetOwnerCacheForTest();
  }
});

// ---- clean final clears usageLimit and tightened agy stderr QUOTA_PATTERN rejects false positives ----
test('agy QUOTA_PATTERN rejects bare 429/exhausted diagnostics while keeping structured AGY_ERROR and real quota lines', () => {
  const agy = new AgyConnector();
  // False positives that previously paused quota groups indefinitely:
  assert.equal(agy.parse('Request completed in 429 ms', 'stderr'), null);
  assert.equal(agy.parse('Processed 429 items', 'stderr'), null);
  assert.equal(agy.parse('Connection pool exhausted; opening new socket', 'stderr'), null);
  assert.equal(agy.parse('Local retry budget exhausted', 'stderr'), null);
  assert.equal(agy.parse('Reading quota cache file', 'stderr'), null);

  // Real quota errors must still trigger usageLimit:
  assert.ok(agy.parse('Error 429: Resource has been exhausted (quota)', 'stderr')?.usageLimit);
  assert.ok(agy.parse('RESOURCE_EXHAUSTED: quota exceeded', 'stderr')?.usageLimit);
  assert.ok(agy.parse('HTTP 429 Too Many Requests', 'stderr')?.usageLimit);
  assert.ok(agy.parse('quota for model "gemini-4" exhausted', 'stderr')?.usageLimit);
  assert.ok(
    agy.parse(
      'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429)","status":"RESOURCE_EXHAUSTED","error_code":429}',
      'stderr'
    )?.usageLimit
  );
});

test('a clean final response clears an earlier transient usageLimit so the job completes without pausing the quota group', async () => {
  const f = fixture();
  writeFileSync(
    f.script,
    `
    process.stdin.resume();
    process.stderr.write('AGY_ERROR: {"short_error":"Rate limit (code 429)","status":"RESOURCE_EXHAUSTED","error_code":429}\\n');
    setTimeout(() => {
      console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Completed after retry' } }));
    }, 20);
  `
  );
  const connector = new AgyConnector();
  connector.detect = async () => ({ available: true, exe: process.execPath });
  const build = connector.build.bind(connector);
  connector.build = job => ({
    ...build(job),
    exe: process.execPath,
    args: [f.script],
    stdinPlan: undefined,
  });
  const manager = new JobManager(connector, f.config);
  try {
    const started = await manager.start({ prompt: 'work', cwd: f.home, mode: 'write' });
    await until(() => !['queued', 'running'].includes(manager.store.get(started.jobId).state));
    const result = await manager.result(started.jobId);
    assert.equal(result.state, 'completed');
    assert.equal(result.final, 'Completed after retry');
    assert.deepEqual(manager.store.pauses(), []);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

// ---- cancelling an agent_follow task does not overwrite an already-completed persisted record ----
test('cancelling an agent_follow task racing completion leaves the persisted completed record intact', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const job = meta(f.home, { id: 'follow-race', state: 'running' });
  store.create(job, 'p');

  let onAbortWrite: (() => void) | undefined;
  const origOnWrite = store.onWrite.bind(store);
  const manager = {
    connector: { id: 'codex' },
    store,
    async initialize() {},
    onTransition(listener: Parameters<typeof store.onWrite>[0]) {
      const unsub = origOnWrite(listener);
      return () => {
        // Runs synchronously during watchJob cleanup when active.controller.abort() fires,
        // right before await active.done settles in CancelTaskRequestSchema.
        onAbortWrite?.();
        onAbortWrite = undefined;
        unsub();
      };
    },
    markCollected() {},
    async result(id: string) {
      const current = store.get(id);
      return { jobId: id, state: current.state, seq: current.seq };
    },
  } as unknown as JobManager;

  const handlers = new Map<string, any>();
  const server = {
    setRequestHandler(schema: any, handler: any) {
      handlers.set(schema.shape.method.value, handler);
    },
    async notification() {},
  };
  const registry = [{ name: 'agent_follow', zodSchema: z.object({ jobId: z.string() }) }] as any;
  const tasks = registerMcpTasks(
    server as any,
    'codex',
    manager,
    { capabilities: {} },
    async () => '{}',
    registry
  );
  try {
    const follow = await tasks.call('agent_follow', { jobId: job.id });
    const taskId = follow.task.taskId;
    const taskPath = join(f.home, 'tasks', `${taskId}.json`);
    onAbortWrite = () => {
      // Simulate the task completing on disk just before cancel finishes awaiting active.done.
      const completedSnapshot = {
        ...JSON.parse(readFileSync(taskPath, 'utf8')),
        status: 'completed',
        result: { content: [{ type: 'text', text: '{"event":"stopped"}' }], isError: false },
      };
      writeFileSync(taskPath, JSON.stringify(completedSnapshot));
    };
    const reply = await handlers.get('tasks/cancel')({ params: { taskId } });
    assert.equal(
      reply.status,
      'completed',
      'tasks/cancel must not overwrite a persisted completed task'
    );
    const persisted = JSON.parse(readFileSync(taskPath, 'utf8'));
    assert.equal(persisted.status, 'completed');
    assert.ok(persisted.result);
  } finally {
    tasks.close();
    f.cleanup();
  }
});

// ---- question-claim reuses mutex on expired replacement and async release/claim avoids race ----
test('replacing an expired local claim reuses the mutex and rapid release+reclaim via async helpers never races', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qclaim-race-'));
  try {
    // Rapid sync expired replacement (no close/rebind race)
    for (let i = 0; i < 10; i++) {
      assert.equal(
        claimQuestion(dir, {
          owner: 'bridge',
          id: `exp-${i}`,
          ts: Date.now() - 10_000,
          timeoutMs: 100,
        }),
        true,
        `expired replacement ${i}`
      );
    }
    assert.equal(releaseQuestion(dir, 'exp-9'), true);

    // Rapid async claim/release cycles
    for (let i = 0; i < 10; i++) {
      assert.equal(
        await claimQuestionAsync(dir, {
          owner: 'bridge',
          id: `async-${i}`,
          ts: Date.now(),
          timeoutMs: 60_000,
        }),
        true,
        `async claim ${i}`
      );
      assert.equal(await releaseQuestionAsync(dir, `async-${i}`), true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- launch() unlinks stale approval.json before spawning ----
test('launch() removes stale approval.json before spawning so a retried/repromoted job does not inherit approval_timeout', async () => {
  const f = fixture();
  const connector = new AgyConnector();
  connector.detect = async () => ({ available: true, exe: process.execPath });
  connector.validateLaunch = () => {};
  const build = connector.build.bind(connector);
  connector.build = job => ({
    ...build(job),
    exe: process.execPath,
    args: [f.script, job.finalPath],
    stdin: JSON.stringify({ final: 'clean run' }),
    stdinPlan: undefined,
  });
  // Parse fake-worker stdout
  connector.parse = (line, stream) => {
    if (stream !== 'stdout') return null;
    try {
      const event = JSON.parse(line);
      if (event.type === 'item.completed') return { final: event.item.text };
    } catch {}
    return null;
  };
  const manager = new JobManager(connector, f.config);
  try {
    await manager.initialize();
    const id = 'stale-approval-job';
    manager.store.create(
      meta(f.home, {
        id,
        connector: 'agy',
        approvals: 'on-request',
        state: 'paused',
        reason: 'usage_limit',
        resetAt: Date.now() - 1000,
        owner: (manager as any).owner,
        managerId: (manager as any).id,
      }),
      JSON.stringify({ final: 'clean run' })
    );
    // Write a stale timed-out approval.json left over from an earlier attempt
    writeFileSync(
      join(manager.store.dir(id), 'approval.json'),
      JSON.stringify({
        id: 'old-approval',
        kind: 'commandExecution',
        summary: 'stale command',
        requestedAt: Date.now() - 60_000,
        timeoutMs: 1000,
        timedOut: true,
      })
    );
    await until(() => ['completed', 'failed'].includes(manager.store.get(id).state));
    const result = await manager.result(id);
    assert.equal(result.state, 'completed');
    assert.equal(result.reason, undefined);
    assert.equal(existsSync(join(manager.store.dir(id), 'approval.json')), false);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

// ---- TrafficLog redacts cwd paths and strips Zod validation argument details from summary.error.message ----
test('TrafficLog redacts paths in cwd and strips Invalid arguments details in summary.error.message', () => {
  const dir = mkdtempSync(join(tmpdir(), 'traffic-redact-'));
  try {
    const log = new TrafficLog('agents', dir);
    log.message('in', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'codex_agent',
        arguments: {
          cwd: 'C:\\Users\\alice\\Git\\secret-repo',
          prompt: 'secret prompt body',
        },
      },
    });
    log.message('out', {
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: -32602,
        message:
          'Invalid arguments for codex_agent: [{"code":"invalid_type","received":"SUPER_SECRET_ARG","path":["cwd"]}] at C:\\Users\\alice\\Git\\secret-repo',
      },
    });
    const lines = log.tail(10).map(line => JSON.parse(line));
    const inSummary = JSON.parse(lines[0].summary);
    assert.ok(
      !inSummary.arguments.includes('alice'),
      `cwd username leaked: ${inSummary.arguments}`
    );
    assert.ok(!inSummary.arguments.includes('secret prompt body'));
    assert.ok(inSummary.arguments.includes('~'));

    const outSummary = JSON.parse(lines[1].summary);
    assert.equal(outSummary.error.message, 'Invalid arguments for codex_agent');
    assert.ok(!outSummary.error.message.includes('SUPER_SECRET_ARG'));
    assert.ok(!outSummary.error.message.includes('alice'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Goal B: Hourly launch cap ----
test('Goal B: config parses maxLaunchesPerHour with default 40, env override, and 0 disables', () => {
  const f = fixture();
  try {
    assert.equal(readConfig({ AGENTS_JOBS_HOME: f.home }).maxLaunchesPerHour, 40);
    writeFileSync(join(f.home, 'config.json'), JSON.stringify({ maxLaunchesPerHour: 12 }));
    assert.equal(readConfig({ AGENTS_JOBS_HOME: f.home }).maxLaunchesPerHour, 12);
    assert.equal(
      readConfig({ AGENTS_JOBS_HOME: f.home, AGENTS_JOBS_MAX_LAUNCHES_PER_HOUR: '5' })
        .maxLaunchesPerHour,
      5
    );
    assert.equal(
      readConfig({ AGENTS_JOBS_HOME: f.home, AGENTS_JOBS_MAX_LAUNCHES_PER_HOUR: '0' })
        .maxLaunchesPerHour,
      0
    );
    assert.throws(() =>
      readConfig({ AGENTS_JOBS_HOME: f.home, AGENTS_JOBS_MAX_LAUNCHES_PER_HOUR: '-1' })
    );
    assert.throws(() =>
      readConfig({ AGENTS_JOBS_HOME: f.home, AGENTS_JOBS_MAX_LAUNCHES_PER_HOUR: '1.5' })
    );
    assert.throws(() =>
      readConfig({ AGENTS_JOBS_HOME: f.home, AGENTS_JOBS_MAX_LAUNCHES_PER_HOUR: '' })
    );
  } finally {
    f.cleanup();
  }
});

test('Goal B: hourly launch cap counts machine-wide launches/retries/resumes in last 60m, fails fast with age-out time, never limits management calls, and 0 disables', async () => {
  const f = fixture();
  f.config.maxLaunchesPerHour = 3;
  f.config.maxJobs = 4;
  const codex = new JobManager(fakeConnector(f.script, 'codex'), f.config);
  const agy = new JobManager(fakeConnector(f.script, 'agy'), f.config);
  try {
    await Promise.all([codex.initialize(), agy.initialize()]);
    const now = Date.now();
    // An old job (> 60 minutes ago) must NOT count toward the cap.
    codex.store.create(
      meta(f.home, {
        id: 'old-job',
        connector: 'codex',
        state: 'completed',
        sessionId: 'sess-old',
        createdAt: now - LAUNCH_WINDOW_MS - 60_000,
      }),
      'old'
    );
    // 1st counted job (codex launch)
    const j1 = await codex.start({ prompt: 'job 1', cwd: f.home, idempotencyKey: 'key-1' });
    await until(() => codex.store.get(j1.jobId).state === 'completed');

    // 2nd counted job (agy launch — cross-connector machine-wide count)
    const j2 = await agy.start({ prompt: 'job 2', cwd: f.home });
    await until(() => agy.store.get(j2.jobId).state === 'completed');

    // 3rd counted job (resume / follow-up continuation)
    const j3 = await codex.send(j1.jobId, 'follow up');
    await until(() => codex.store.get(j3.jobId).state === 'completed');

    const oldestCountedAt = codex.store.get(j1.jobId).createdAt;
    const expectedAgeOutIso = new Date(oldestCountedAt + LAUNCH_WINDOW_MS).toISOString();

    // 4th launch exceeds cap (3/3) -> fails fast with cap, count, and age-out time
    await assert.rejects(
      codex.start({ prompt: 'job 4', cwd: f.home }),
      (error: Error) =>
        error.message.includes('3/3') &&
        error.message.includes(expectedAgeOutIso) &&
        /Hourly launch cap/i.test(error.message)
    );
    // Retry beyond cap also fails fast
    codex.store.write({ ...codex.store.get(j1.jobId), state: 'failed' });
    await assert.rejects(codex.requeue(j1.jobId), /Hourly launch cap.*3\/3/);
    // Resume beyond cap also fails fast
    await assert.rejects(codex.send(j3.jobId, 'another follow-up'), /Hourly launch cap.*3\/3/);

    // Idempotent duplicate of existing job is NOT blocked (no new job created)
    const dedup = await codex.start({ prompt: 'job 1', cwd: f.home, idempotencyKey: 'key-1' });
    assert.equal(dedup.jobId, j1.jobId);

    // Management calls (status, result, stop, list, answer including expired-question recovery) are NEVER limited
    assert.ok(await codex.status(j1.jobId));
    assert.ok(await codex.result(j1.jobId));
    assert.ok(await codex.list());
    // Expired-question answer must still succeed even at cap
    codex.store.create(
      meta(f.home, {
        id: 'exp-ans-job',
        connector: 'codex',
        state: 'paused',
        reason: 'question_expired',
        sessionId: 'sess-exp',
        awaitingInput: { qid: 'q-exp', question: 'Proceed?', askedAt: now - 5000 },
        createdAt: now - LAUNCH_WINDOW_MS - 120_000,
      }),
      'p'
    );
    const ans = await codex.respond('exp-ans-job', { answer: 'yes', qid: 'q-exp' });
    assert.equal(ans.responded, true);
    assert.ok(ans.resumedJobId);

    // Setting maxLaunchesPerHour = 0 disables the cap
    f.config.maxLaunchesPerHour = 0;
    const unlimited = await codex.start({ prompt: 'unlimited', cwd: f.home });
    assert.ok(unlimited.jobId);
  } finally {
    await Promise.all([codex.dispose(), agy.dispose()]);
    f.cleanup();
  }
});

// ---- Goal C: MCP tasks and blocking executeJobWatch treat resume-after-stop as a resumed job ----
test('Goal C: MCP tasks and blocking executeJobWatch follow resume-after-stop instead of treating it as an immediate steer ack', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const oldJob = meta(f.home, { id: 'old-running', connector: 'agy', state: 'completed' });
  const newJob = meta(f.home, {
    id: 'resumed-after-stop',
    connector: 'agy',
    state: 'running',
    followUpOf: oldJob.id,
  });
  store.create(oldJob, 'p1');
  store.create(newJob, 'p2');

  const manager = {
    connector: { id: 'agy' },
    store,
    // This test covers the blocking dispatch, which non-Tasks clients now opt into.
    config: { defaultWait: true },
    watchShutdown: new AbortController(),
    async initialize() {},
    onTransition: store.onWrite.bind(store),
    markCollected() {},
    async message() {
      return {
        jobId: newJob.id,
        resumedJobId: newJob.id,
        state: 'queued',
        followUpOf: oldJob.id,
        delivered: 'resume-after-stop',
      };
    },
    async result(id: string) {
      const current = store.get(id);
      return { jobId: id, state: current.state, seq: current.seq, final: 'resumed final' };
    },
    watch(jobId: string, maxWaitSec?: number, options?: any) {
      return JobManager.prototype.watch.call(this, jobId, maxWaitSec, options);
    },
  } as unknown as JobManager;

  const handlers = new Map<string, any>();
  const server = {
    setRequestHandler(schema: any, handler: any) {
      handlers.set(schema.shape.method.value, handler);
    },
    async notification() {},
  };
  const registry: JobTool[] = [];
  registerJobTools(registry, 'agy', manager);
  const tasks = registerMcpTasks(
    server as any,
    'agy',
    manager,
    { capabilities: {} },
    async (name, args) => registry.find(t => t.name === name)!.execute(args),
    registry
  );
  try {
    // 1. Task-augmented call returns a working task watching resumedJobId
    const created = await tasks.call('agent_message', { jobId: oldJob.id, message: 'after close' });
    assert.equal(created.task.status, 'working');
    assert.equal(created.task.taskId, newJob.id);

    store.write({ ...store.get(newJob.id), state: 'completed' });
    const done = await handlers.get('tasks/get')({ params: { taskId: created.task.taskId } });
    assert.equal(done.status, 'completed');

    // 2. Blocking executeJobWatch also waits on resumedJobId
    const newJob2 = meta(f.home, {
      id: 'resumed-after-stop-2',
      connector: 'agy',
      state: 'running',
      followUpOf: oldJob.id,
    });
    store.create(newJob2, 'p3');
    const savedTools = toolRegistry.splice(0, toolRegistry.length);
    toolRegistry.push({
      name: 'agent_message',
      description: 'test',
      zodSchema: z.object({ jobId: z.string(), message: z.string() }),
      execute: async () =>
        JSON.stringify({
          jobId: newJob2.id,
          resumedJobId: newJob2.id,
          state: 'queued',
          followUpOf: oldJob.id,
          delivered: 'resume-after-stop',
        }),
    });
    try {
      const controller = new AbortController();
      const watchPromise = executeJobWatch(
        'agent_message',
        { jobId: oldJob.id, message: 'blocking after close' },
        {
          signal: controller.signal,
          manager,
          notify: async () => {},
        }
      );
      const timer = setTimeout(
        () => store.write({ ...store.get(newJob2.id), state: 'completed' }),
        30
      );
      try {
        const watched = JSON.parse((await watchPromise) as string);
        assert.equal(watched.delivered, 'resume-after-stop');
        assert.equal(watched.jobId, newJob2.id);
        assert.equal(watched.event, 'stopped');
      } finally {
        clearTimeout(timer);
      }
    } finally {
      toolRegistry.splice(0, toolRegistry.length, ...savedTools);
    }
  } finally {
    tasks.close();
    f.cleanup();
  }
});
