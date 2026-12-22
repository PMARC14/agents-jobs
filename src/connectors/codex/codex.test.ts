import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CodexConnector as RealCodexConnector,
  MCP_LIST_MAX_ENTRIES,
  MCP_LIST_TTL_MS,
  clearMcpListCache,
  disableServerArgs,
  mcpListCacheSize,
  mcpListKey,
  orchestratorServers,
  usageReset,
} from './codex.js';
import type { JobSpec } from '../../jobs/connector.js';
import { fixture, fakeConnector, until } from '../../jobs/test-helpers.js';
import { JobManager } from '../../jobs/manager.js';
import { withLock } from '../../jobs/lock.js';
import { createUsageTool } from '../../server/usage.js';
import { usageWindow } from '../../jobs/usage.js';
import { mkdirSync, writeFileSync, readFileSync, utimesSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

// Keep version discovery fake too; injecting only login probes previously leaked --version.
class CodexConnector extends RealCodexConnector {
  protected async versionCheck() {
    const version = { major: 0, minor: 166, patch: 0, raw: 'fake-0.166.0', isValid: true };
    return { version, minimum: { ok: true, version } };
  }
}

const binary = () => ({
  resolved: true,
  command: '/fake/codex.exe',
  source: 'explicit-path' as const,
  searchedPaths: [],
});
const connector = new CodexConnector(undefined, binary);
const spec: JobSpec = {
  id: 'job',
  connector: 'codex',
  prompt: 'hello\n$() & "quote"',
  cwd: '/repo',
  mode: 'read',
  timeoutMin: 120,
  finalPath: '/jobs/job/final.txt',
};

test('H3: MCP discovery runs for a CODEX_CLI_PATH executable whatever its file name', () => {
  const js = fixture();
  try {
    clearMcpListCache();
    const entry = join(js.home, 'renamed-cli.js');
    writeFileSync(
      entry,
      `if (process.argv.slice(2).join(' ') !== 'mcp list --json') process.exit(1); console.log(JSON.stringify(${JSON.stringify(
        [{ name: 'docs', enabled: true, transport: { type: 'stdio', command: 'docs-server' } }]
      )}));`
    );
    assert.deepEqual(
      orchestratorServers(entry, js.home, process.env, undefined, undefined, true),
      ['docs'],
      'a read job disables the listed server'
    );
    clearMcpListCache();
    writeFileSync(entry, 'process.exit(1)');
    assert.throws(
      () => orchestratorServers(entry, js.home, process.env, undefined, undefined, true),
      /Could not list Codex MCP servers/,
      'a failing listing fails closed'
    );
    const injected = new CodexConnector(
      undefined,
      () => ({
        resolved: true,
        command: entry,
        source: 'explicit-path' as const,
        searchedPaths: [],
      }),
      undefined,
      undefined,
      () => JSON.stringify([{ name: 'web', enabled: true }])
    );
    clearMcpListCache();
    assert.deepEqual(
      injected.listServers(entry, js.home, process.env, true),
      ['web'],
      'tests inject a runner instead of relying on the file name'
    );
  } finally {
    clearMcpListCache();
    js.cleanup();
  }
});

test('Codex detection, usage guard and usage tool share one disk probe across connector instances', async () => {
  const f = fixture();
  let probes = 0,
    commands = 0;
  const deps = {
    home: f.home,
    onBattery: false,
    live: async () => {
      probes++;
      return {
        available: true,
        source: 'live' as const,
        fiveHour: usageWindow(42, 2000000000, 1000000),
      };
    },
    local: () => ({ available: false }),
  };
  const make = () =>
    new CodexConnector(
      async () => {
        commands++;
        throw new Error('No independent auth probe');
      },
      binary,
      Date.now,
      deps
    );
  try {
    const a = make(),
      b = make();
    assert.equal((await a.detect()).available, true);
    assert.equal(commands, 0);
    const tool = createUsageTool({
      id: 'codex',
      prefix: 'codex',
      connector: b,
      unsupported: {},
      usage: () => b.usage(),
    });
    assert.equal(JSON.parse((await tool.execute({})) as string).fiveHour.usedPercent, 42);
    assert.equal(probes, 1);
  } finally {
    f.cleanup();
  }
});

test('explicit exec transport is identical to the default and app-server is opt-in', () => {
  assert.deepEqual(connector.build({ ...spec, transport: 'exec' }), connector.build(spec));
  const app = connector.build({ ...spec, transport: 'app-server' });
  assert.deepEqual(app.args, ['app-server']);
  assert.ok('stdinPlan' in app && typeof app.stdinPlan === 'function');
  assert.equal(JSON.parse(app.stdin).method, 'initialize');
});

for (const [mode, expected] of [
  ['read', 'read-only'],
  ['write', 'workspace-write'],
  ['trusted', 'danger-full-access'],
  ['full', '--dangerously-bypass-approvals-and-sandbox'],
] as const) {
  test(`Codex build ${mode} mode keeps prompt off argv and supports resume`, () => {
    for (const resumeSession of [undefined, 'session-id']) {
      const command = connector.build({
        ...spec,
        mode,
        resumeSession,
        model: 'gpt-6-astra',
        effort: 'high',
        worktree: {
          root: '/repo',
          path: '/worktree',
          gitDir: '/repo/.git/worktrees/job',
          branch: 'codex/job',
          baseSha: 'abc',
        },
      });
      assert.ok(command.stdin.endsWith(spec.prompt));
      assert.ok(command.stdin.startsWith('If you need a decision or information'));
      assert.equal('stdinPlan' in command, false, 'Codex still writes the prompt and closes stdin');
      assert.equal(command.args.includes(spec.prompt), false);
      assert.ok(command.args.includes(expected));
      assert.equal(
        command.args.includes('--dangerously-bypass-approvals-and-sandbox'),
        mode === 'full'
      );
      assert.deepEqual(command.args.slice(-3), ['-o', spec.finalPath, '-']);
      assert.ok(command.args.includes('model_reasoning_effort="high"'));
      assert.ok(command.args.includes('/repo/.git/worktrees/job'));
      assert.equal(command.args.includes('resume'), !!resumeSession);
      assert.equal(command.args.includes('-C'), false);
    }
  });
}

test('Codex parses real thread, agent message and limit events from this machine', () => {
  assert.deepEqual(
    connector.parse(
      '{"type":"thread.started","thread_id":"01900000-0000-7000-8000-000000000001"}',
      'stdout'
    ),
    { sessionId: '01900000-0000-7000-8000-000000000001' }
  );
  assert.deepEqual(
    connector.parse(
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"pong"}}',
      'stdout'
    ),
    { final: 'pong' }
  );
  const line = `{"type":"error","message":"You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 8:37 PM."}`;
  const event = connector.parse(line, 'stdout');
  assert.ok(event?.usageLimit?.resetAt);
  assert.match(event!.error!, /hit your usage limit/);
  assert.ok(Math.abs(event!.usageLimit!.resetAt! - usageReset(line)!) < 1000);
  assert.equal(connector.parse('not an event', 'stderr'), null);
  assert.equal(connector.parse('null', 'stdout'), null);
  assert.equal(
    connector.parse('{"type":"turn.failed","error":{"message":"bad flags"}}', 'stdout')?.error,
    'bad flags'
  );
});

test('Codex lists the live model catalog and falls back without running a real CLI', async () => {
  const live = new CodexConnector(async (_exe, args) => {
    assert.deepEqual(args, ['debug', 'models']);
    return JSON.stringify({ models: [{ slug: 'gpt-6-astra' }, { slug: 'new-model' }] });
  }, binary);
  assert.deepEqual(await live.models(), ['gpt-6-astra', 'new-model']);
  const offline = new CodexConnector(async () => {
    throw new Error('offline');
  }, binary);
  assert.ok((await offline.models()).includes('gpt-6-astra'));
  const missing = new CodexConnector(
    async () => {
      throw new Error('must not execute');
    },
    () => ({ ...binary(), resolved: false, source: 'unresolved' })
  );
  assert.match((await missing.detect()).reason!, /Install/);
});

test('usage reset uses local time and rolls over midnight', () => {
  const now = new Date(2026, 9, 29, 23, 0);
  assert.equal(usageReset('try again at 8:37 PM', now), new Date(2026, 9, 30, 20, 37).getTime());
  assert.equal(usageReset('try again at 12:01 AM', now), new Date(2026, 9, 30, 0, 1).getTime());
  assert.equal(usageReset('try again at 25:99 PM', now), undefined);
  assert.equal(usageReset('no reset'), undefined);
});

test('usage reset retries recently passed clock times in 60 seconds', () => {
  const now = new Date(2026, 9, 29, 17, 37, 20);
  const originalNow = now.getTime();
  for (const time of ['5:37 PM', '4:00 PM', '3:38 PM']) {
    assert.equal(usageReset(`try again at ${time}`, now), originalNow + 60000, time);
  }
  assert.equal(now.getTime(), originalNow, 'the supplied clock is not mutated');
  assert.equal(
    usageReset('try again at 5:37 PM', new Date(2026, 9, 29, 17, 37)),
    new Date(2026, 9, 29, 17, 38).getTime()
  );
});

test('usage reset rolls older clock times to tomorrow and keeps future times today', () => {
  const now = new Date(2026, 9, 29, 17, 37, 20);
  for (const [message, expected] of [
    ['try again at 9:00 AM', new Date(2026, 9, 30, 9)],
    ['try again at 3:00 PM', new Date(2026, 9, 30, 15)],
    ['try again at 6:00 PM', new Date(2026, 9, 29, 18)],
  ] as const) {
    assert.equal(usageReset(message, now), expected.getTime(), message);
  }
  assert.equal(
    usageReset('try again at 3:37 PM', new Date(2026, 9, 29, 17, 37)),
    new Date(2026, 9, 30, 15, 37).getTime(),
    'exactly two hours uses tomorrow'
  );
});

test('Codex jobs run outside git repos too (advice and debate need no repo)', () => {
  for (const resumeSession of [undefined, 'session-id']) {
    const { args } = connector.build({ ...spec, mode: 'read', resumeSession });
    assert.ok(args.includes('--skip-git-repo-check'), `missing for resume=${resumeSession}`);
    assert.ok(args.indexOf('--skip-git-repo-check') > args.indexOf('exec'));
  }
});

test('Codex detection derives authentication from cached usage without a login command', async () => {
  const f = fixture();
  let probes = 0,
    commands = 0;
  const cache = join(f.home, 'cache', 'codex-usage.json');
  mkdirSync(join(f.home, 'cache'), { recursive: true });
  try {
    for (const available of [true, false]) {
      writeFileSync(
        cache,
        JSON.stringify({
          takenAt: Date.now(),
          ok: available,
          raw: { available, reason: available ? undefined : 'Not logged in' },
          parsed: { available },
        })
      );
      const connector = new CodexConnector(
        async () => {
          commands++;
          throw new Error('No login command');
        },
        binary,
        Date.now,
        {
          home: f.home,
          onBattery: false,
          live: async () => {
            probes++;
            return undefined;
          },
        }
      );
      const result = await connector.detect();
      assert.equal(result.available, available);
      if (!available) assert.equal(result.reason, 'Codex is not signed in: run codex login');
    }
    assert.equal(commands, 0);
    assert.equal(probes, 0);
  } finally {
    f.cleanup();
  }
});

test('Codex detection fails open on unknown usage and backs off failed probes for five minutes', async () => {
  for (const failure of ['timeout', 'unknown']) {
    const f = fixture();
    let calls = 0,
      time = 1000000;
    const connector = new CodexConnector(
      async () => {
        throw new Error('No CLI command');
      },
      binary,
      () => time,
      {
        home: f.home,
        onBattery: false,
        live: async () => {
          calls++;
          if (failure === 'timeout') throw new Error('timeout');
          return undefined;
        },
      }
    );
    try {
      assert.equal((await connector.detect()).available, true);
      time += 4 * 60000;
      assert.equal((await connector.detect()).available, true);
      assert.equal(calls, 1);
      time += 60000;
      await connector.detect();
      assert.equal(calls, 2);
      assert.equal(
        JSON.parse(readFileSync(join(f.home, 'cache', 'codex-usage.json'), 'utf8')).ok,
        false
      );
    } finally {
      f.cleanup();
    }
  }
});

test('Codex detection refreshes shared successful usage after the configured interval (five minutes here)', async () => {
  const f = fixture();
  let calls = 0,
    time = 1000000;
  const live = async () => {
    calls++;
    return { available: true };
  };
  const a = new CodexConnector(undefined, binary, () => time, {
    home: f.home,
    onBattery: false,
    live,
    ttlMs: 300000,
  });
  const b = new CodexConnector(undefined, binary, () => time, {
    home: f.home,
    onBattery: false,
    live,
    ttlMs: 300000,
  });
  try {
    await a.detect();
    await b.detect();
    assert.equal(calls, 1);
    time += 299999;
    await b.detect();
    assert.equal(calls, 1);
    time++;
    await b.detect();
    assert.equal(calls, 2);
  } finally {
    f.cleanup();
  }
});

test('parses completed reasoning items', () => {
  assert.deepEqual(
    connector.parse(
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_1', type: 'reasoning', text: 'Inspecting the files.' },
      }),
      'stdout'
    ),
    { reasoning: 'Inspecting the files.' }
  );
});

test('Codex workers disable listed MCP servers that run the agents server, before exec and app-server', () => {
  const listed = JSON.stringify([
    {
      name: 'agents',
      enabled: true,
      transport: { type: 'stdio', command: 'node', args: ['x.js'] },
    },
    {
      name: 'my.jobs',
      enabled: true,
      transport: { type: 'stdio', command: 'node', args: ['C:/u/Git/agents-jobs/dist/index.js'] },
    },
    {
      name: 'off',
      enabled: false,
      transport: { type: 'stdio', command: 'node', args: ['/agents-jobs/dist/index.js'] },
    },
    {
      name: 'docs',
      enabled: true,
      transport: { type: 'stdio', command: 'docs', args: [], cwd: '/agents-jobs' },
    },
    {
      name: 'web',
      enabled: true,
      transport: { type: 'streamable_http', url: 'https://agents-jobs.example' },
    },
    {
      name: 'agent_bridge',
      enabled: true,
      transport: {
        type: 'stdio',
        command: 'node',
        args: ['/agents-jobs/dist/bridge/agent-bridge.js'],
      },
    },
  ]);
  const seen: string[] = [];
  clearMcpListCache();
  const list = (_exe: string, cwd: string) => {
    seen.push(cwd);
    return listed;
  };
  assert.deepEqual(orchestratorServers('codex', '/repo', {}, list, 1000), ['agents', 'my.jobs']);
  assert.deepEqual(seen, ['/repo'], 'listed from the job directory, so project config counts');
  orchestratorServers('codex', '/repo', {}, list, 2000);
  assert.equal(seen.length, 1, 'reused within the TTL');
  assert.deepEqual(
    orchestratorServers('codex', '/repo', {}, list, 2000, true),
    ['agents', 'my.jobs', 'docs', 'web'],
    'read jobs disable every enabled user server but the bridge'
  );
  assert.equal(seen.length, 1, 'one listing serves both filters');
  orchestratorServers('codex', '/repo', {}, list, 1000 + MCP_LIST_TTL_MS);
  assert.equal(seen.length, 2, 'listed again after the TTL');
  for (const output of [undefined, 'not json', '{}'])
    assert.throws(
      () => orchestratorServers('codex', `/fail-${output}`, {}, () => output),
      /Could not list Codex MCP servers/,
      'failures fail closed'
    );
  assert.deepEqual(
    orchestratorServers('codex', '/fake', {}, () => null),
    [],
    'not the Codex CLI: nothing to list'
  );
  clearMcpListCache();
  assert.deepEqual(disableServerArgs(['agents', 'my jobs']), [
    '-c',
    'mcp_servers.agents.enabled=false',
    '-c',
    'mcp_servers.my jobs.enabled=false',
  ]);
  assert.throws(() => disableServerArgs(['my.jobs']), /contains a dot/);
  const js = fixture();
  try {
    const entry = join(js.home, 'codex.js');
    writeFileSync(
      entry,
      `if (process.argv.slice(2).join(' ') !== 'mcp list --json') process.exit(1); console.log(${JSON.stringify(listed)});`
    );
    assert.deepEqual(
      orchestratorServers(entry, js.home, process.env),
      ['agents', 'my.jobs'],
      'a codex.js entry is listed through node'
    );
    writeFileSync(entry, 'process.exit(1)');
    clearMcpListCache();
    assert.throws(
      () => orchestratorServers(entry, js.home, process.env),
      /Could not list Codex MCP servers/
    );
  } finally {
    clearMcpListCache();
    js.cleanup();
  }
  class Guarded extends CodexConnector {
    listServers(_exe: string, _cwd: string, _env: NodeJS.ProcessEnv, all = false) {
      return all ? ['agents', 'docs'] : ['agents'];
    }
  }
  const guarded = new Guarded(undefined, binary, undefined, undefined, undefined, {
    skipMcpPreparation: true,
  });
  const exec = guarded.build({ ...spec, mode: 'write' });
  assert.deepEqual(exec.args.slice(0, 2), ['-c', 'mcp_servers.agents.enabled=false']);
  assert.ok(!exec.args.includes('mcp_servers.docs.enabled=false'), 'write jobs keep user servers');
  assert.ok(exec.args.indexOf('exec') > 1);
  const app = guarded.build({ ...spec, mode: 'write', transport: 'app-server' });
  assert.deepEqual(app.args, ['-c', 'mcp_servers.agents.enabled=false', 'app-server']);
  const read = guarded.build({ ...spec, mode: 'read' });
  assert.deepEqual(read.args.slice(0, 4), [
    '-c',
    'mcp_servers.agents.enabled=false',
    '-c',
    'mcp_servers.docs.enabled=false',
  ]);
  assert.ok(
    !connector.build(spec).args.some(arg => String(arg).includes('enabled=false')),
    'nothing listed, no overrides'
  );
});

test('promotion runs Codex MCP listing outside the machine lock and services control meanwhile', async () => {
  const f = fixture();
  f.config.maxJobs = 2;
  clearMcpListCache();
  const dir1 = join(f.home, 'cwd-1');
  const dir2 = join(f.home, 'cwd-2');
  const dir3 = join(f.home, 'cwd-3');
  const dir4 = join(f.home, 'cwd-4');
  for (const dir of [dir1, dir2, dir3, dir4]) {
    mkdirSync(join(dir, '.codex'), { recursive: true });
    writeFileSync(join(dir, '.codex', 'config.toml'), '');
  }
  const codexScript = join(f.home, 'fake-codex.cjs');
  const spawnLog = join(f.home, 'spawns.log');
  writeFileSync(
    codexScript,
    `
    const fs = require('node:fs');
    const readline = require('node:readline');
    fs.appendFileSync(${JSON.stringify(spawnLog)}, process.cwd() + '\\n');
    if (process.argv.includes('app-server')) {
      const send = m => console.log(JSON.stringify(m));
      readline.createInterface({ input: process.stdin }).on('line', line => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') send({ id: m.id, result: {} });
        else if (m.method === 'thread/start') send({ id: m.id, result: { thread: { id: 't1' } } });
        else if (m.method === 'turn/start') {
          send({ id: m.id, result: { turn: { id: 'turn-1' } } });
          send({ id: 'a1', method: 'item/commandExecution/requestApproval', params: { command: 'echo ok' } });
        } else if (m.id === 'a1') {
          send({ method: 'item/completed', params: { threadId: 't1', turnId: 'turn-1', item: { type: 'agentMessage', text: 'done' } } });
          send({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn-1', status: 'completed' } } });
        }
      });
    } else {
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 's1' }));
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }));
    }
  `
  );
  let enteredDir2!: () => void;
  let releaseDir2!: (value: string) => void;
  const dir2Started = new Promise<void>(resolve => {
    enteredDir2 = resolve;
  });
  const dir2Gate = new Promise<string>(resolve => {
    releaseDir2 = resolve;
  });
  const calls = new Map<string, number>();
  const codex = new CodexConnector(
    undefined,
    () => ({
      resolved: true,
      command: codexScript,
      source: 'explicit-path' as const,
      searchedPaths: [],
    }),
    undefined,
    undefined,
    async (_exe, cwd) => {
      calls.set(cwd, (calls.get(cwd) ?? 0) + 1);
      if (cwd === dir2) {
        enteredDir2();
        return dir2Gate;
      }
      if (cwd === dir3) return undefined;
      return JSON.stringify([
        {
          name: 'agents',
          enabled: true,
          transport: { type: 'stdio', command: 'node', args: ['agents-jobs'] },
        },
      ]);
    }
  );
  codex.detect = async () => ({ available: true, exe: codexScript, version: 'fake' });
  codex.refreshUsage = async () => {};
  const manager = new JobManager(codex, f.config);
  const other = new JobManager(fakeConnector(f.script, 'agy'), f.config);
  try {
    await manager.initialize();
    await other.initialize();

    const running = await manager.start({
      cwd: dir1,
      prompt: 'hold approval',
      transport: 'app-server',
      approvals: 'on-request',
    });
    await until(
      () =>
        manager.store.get(running.jobId).state === 'running' &&
        manager.store.get(running.jobId).pendingApproval?.id === 'a1',
      'running job approval'
    );

    const cancelledDuringPrep = await manager.start({
      cwd: dir2,
      prompt: 'blocked preflight',
      transport: 'exec',
    });
    await dir2Started;

    // Machine-wide lock is free while preflight runs, and the owning manager keeps servicing control.
    assert.equal(await withLock(f.home, () => 'unlocked', 1000), 'unlocked');
    assert.deepEqual(await other.respond(running.jobId, 'accept', 'a1'), { responded: true });
    assert.equal((await manager.watch(running.jobId, 20)).state, 'completed');

    // A cancellation landing during preflight revalidates under the lock and prevents spawning.
    await manager.cancel(cancelledDuringPrep.jobId);
    releaseDir2('[]');
    await until(() => manager.store.get(cancelledDuringPrep.jobId).state === 'killed');
    assert.equal(manager.store.get(cancelledDuringPrep.jobId).reason, 'cancelled');
    assert.equal(
      readFileSync(spawnLog, 'utf8').includes(dir2),
      false,
      'cancelled job never spawned'
    );

    // A failed listing fails the job as spawn_error without blocking or throwing from the pump.
    const failedPrep = await manager.start({ cwd: dir3, prompt: 'fail list', transport: 'exec' });
    await until(() => manager.store.get(failedPrep.jobId).state === 'failed');
    assert.equal(manager.store.get(failedPrep.jobId).reason, 'spawn_error');
    assert.equal(manager.store.get(failedPrep.jobId).reserved, false);

    // A successful preflight warms the cache so build() runs once and disables the agents server.
    const ok = await manager.start({ cwd: dir4, prompt: 'ok', transport: 'exec' });
    assert.equal((await manager.watch(ok.jobId, 20)).state, 'completed');
    assert.equal(calls.get(dir4), 1, 'prepared listing is reused by build()');
  } finally {
    releaseDir2?.('[]');
    clearMcpListCache();
    await manager.dispose();
    await other.dispose();
    f.cleanup();
  }
});

test('production Codex MCP listing runs asynchronously without freezing the event loop', async () => {
  const f = fixture();
  clearMcpListCache();
  let onConnect!: (socket: import('node:net').Socket) => void;
  const connected = new Promise<import('node:net').Socket>(resolve => {
    onConnect = resolve;
  });
  const server = createServer(socket => onConnect(socket));
  server.unref();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as import('node:net').AddressInfo).port;
  const codexScript = join(f.home, 'async-codex.cjs');
  writeFileSync(
    codexScript,
    `
    const net = require('node:net');
    if (process.argv.slice(2).join(' ') !== 'mcp list --json') process.exit(1);
    const sock = net.connect(${port}, '127.0.0.1');
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', chunk => buf += chunk);
    sock.on('end', () => { process.stdout.write(buf); process.exit(0); });
  `
  );
  const real = new CodexConnector(undefined, () => ({
    resolved: true,
    command: codexScript,
    source: 'explicit-path' as const,
    searchedPaths: [],
  }));
  const jobSpec: JobSpec = {
    id: 'async-job',
    connector: 'codex',
    prompt: 'hi',
    cwd: f.home,
    mode: 'write',
    timeoutMin: 10,
    finalPath: join(f.home, 'jobs', 'async-job', 'final.txt'),
  };
  try {
    const preparing = real.prepare(jobSpec);
    const socket = await connected;
    socket.on('error', () => {});
    socket.end(JSON.stringify([{ name: 'agents', enabled: true }]));
    await preparing;
    socket.destroy();
    assert.deepEqual(real.build(jobSpec).args.slice(0, 2), [
      '-c',
      'mcp_servers.agents.enabled=false',
    ]);
  } finally {
    clearMcpListCache();
    server.close();
    f.cleanup();
  }
});

test('aborting prepare stops waiting for the MCP listing and kills the listing process', async () => {
  const f = fixture();
  clearMcpListCache();
  let onConnect!: (socket: import('node:net').Socket) => void;
  const connected = new Promise<import('node:net').Socket>(resolve => {
    onConnect = resolve;
  });
  const server = createServer(socket => onConnect(socket));
  server.unref();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as import('node:net').AddressInfo).port;
  const codexScript = join(f.home, 'hung-codex.cjs');
  writeFileSync(
    codexScript,
    `
    const net = require('node:net');
    net.connect(${port}, '127.0.0.1');
    setInterval(() => {}, 1000);
  `
  );
  const real = new CodexConnector(undefined, () => ({
    resolved: true,
    command: codexScript,
    source: 'explicit-path' as const,
    searchedPaths: [],
  }));
  const jobSpec: JobSpec = {
    id: 'abort-job',
    connector: 'codex',
    prompt: 'hi',
    cwd: f.home,
    mode: 'write',
    timeoutMin: 10,
    finalPath: join(f.home, 'jobs', 'abort-job', 'final.txt'),
  };
  try {
    const controller = new AbortController();
    const preparing = real.prepare(jobSpec, controller.signal);
    const rejected = assert.rejects(preparing, /aborted/);
    const socket = await connected;
    const closed = new Promise<void>(resolve => socket.on('close', () => resolve()));
    socket.on('error', () => {});
    controller.abort();
    await rejected;
    await closed; // the child exited, so its connection closed
  } finally {
    clearMcpListCache();
    server.close();
    f.cleanup();
  }
});

test('mcpListKey shares one cache entry across worktrees without project config, scopes project configs, and bounds the map', () => {
  const f = fixture();
  clearMcpListCache();
  const codexHome = join(f.home, 'codex-home');
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-6-astra"\n');
  const env = { CODEX_HOME: codexHome };
  const wt1 = join(f.home, 'repo.worktrees', 'task-a-111');
  const wt2 = join(f.home, 'repo.worktrees', 'task-b-222');
  const repo = join(f.home, 'repo');
  const scopedRepo = join(f.home, 'scoped-repo');
  const scopedSub = join(scopedRepo, 'packages', 'app');
  const wtWithConfig = join(f.home, 'repo.worktrees', 'task-c-333');
  for (const dir of [wt1, wt2, repo, scopedSub, wtWithConfig]) mkdirSync(dir, { recursive: true });
  mkdirSync(join(scopedRepo, '.codex'), { recursive: true });
  const ancestorConfig = join(scopedRepo, '.codex', 'config.toml');
  writeFileSync(ancestorConfig, '# ancestor project config\n');
  mkdirSync(join(wtWithConfig, '.codex'), { recursive: true });
  writeFileSync(join(wtWithConfig, '.codex', 'config.toml'), '# worktree project config\n');

  const listed = JSON.stringify([
    { name: 'agents', enabled: true, transport: { type: 'stdio', command: 'node', args: [] } },
  ]);
  const calls: string[] = [];
  const run = (_exe: string, cwd: string) => {
    calls.push(cwd);
    return listed;
  };
  try {
    // Worktrees and repos with no project config produce the same key and share one listing.
    assert.equal(mcpListKey('codex', wt1, env), mcpListKey('codex', wt2, env));
    assert.equal(mcpListKey('codex', wt1, env), mcpListKey('codex', repo, env));
    assert.deepEqual(orchestratorServers('codex', wt1, env, run, 10_000), ['agents']);
    assert.deepEqual(orchestratorServers('codex', wt2, env, run, 11_000), ['agents']);
    assert.deepEqual(orchestratorServers('codex', repo, env, run, 12_000), ['agents']);
    assert.equal(calls.length, 1, 'worktrees without project config share one mcp list call');

    // A worktree or directory with a local or ancestor project config gets its own scoped entry.
    assert.notEqual(mcpListKey('codex', wt1, env), mcpListKey('codex', wtWithConfig, env));
    assert.notEqual(mcpListKey('codex', wt1, env), mcpListKey('codex', scopedRepo, env));
    assert.notEqual(mcpListKey('codex', wt1, env), mcpListKey('codex', scopedSub, env));
    assert.deepEqual(orchestratorServers('codex', wtWithConfig, env, run, 13_000), ['agents']);
    assert.deepEqual(orchestratorServers('codex', scopedSub, env, run, 14_000), ['agents']);
    assert.equal(calls.length, 3);
    assert.deepEqual(orchestratorServers('codex', scopedSub, env, run, 15_000), ['agents']);
    assert.equal(calls.length, 3, 'scoped directory reuses its own cached entry');

    // Editing an ancestor project config invalidates the subdir entry at once.
    const future = new Date(Date.now() + 10_000);
    utimesSync(ancestorConfig, future, future);
    assert.deepEqual(orchestratorServers('codex', scopedSub, env, run, 16_000), ['agents']);
    assert.equal(calls.length, 4, 'edited ancestor .codex/config.toml invalidates cache');

    // Bounding: inserting more than MCP_LIST_MAX_ENTRIES distinct entries caps the map size.
    clearMcpListCache();
    for (let i = 0; i < MCP_LIST_MAX_ENTRIES + 12; i++) {
      const dir = join(f.home, `bounded-${i}`);
      mkdirSync(join(dir, '.codex'), { recursive: true });
      writeFileSync(join(dir, '.codex', 'config.toml'), `# ${i}\n`);
      orchestratorServers('codex', dir, env, run, 20_000 + i);
    }
    assert.equal(mcpListCacheSize(), MCP_LIST_MAX_ENTRIES, 'mcp list cache is bounded');
  } finally {
    clearMcpListCache();
    f.cleanup();
  }
});
