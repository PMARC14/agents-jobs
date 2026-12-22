import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, fakeConnector, meta, until, jobObjectSkip } from './test-helpers.js';
import { JobManager } from './manager.js';
import { usagePools as defaultUsagePools } from '../connectors/index.js';
import { lockTestHooks } from './lock.js';
import { spawnStats } from './spawn-stats.js';
import { currentOwner, finalSpawnOptions, safeSpawn, spawnOptions } from './proc.js';
import {
  COMPILER_SPAWN_OPTIONS,
  CREATE_NO_WINDOW,
  CREATE_SUSPENDED,
  EXTENDED_STARTUPINFO_PRESENT,
  JOB_WRAPPER_SOURCE,
  LAUNCHER_CREATE_FLAGS,
  LAUNCHER_FALLBACK_FLAGS,
  PROC_THREAD_ATTRIBUTE_JOB_LIST,
} from './jobobject.js';
import { getUsage, POWER_TTL_MS } from './usage-cache.js';
import { TrafficLog, describeError, redactPaths } from '../server/traffic-log.js';
import { registerStandaloneTools } from '../server/tools.js';
import type { UnifiedTool } from '../server/registry.js';
type ToolRegistry = UnifiedTool[];

// ---- idle servers spawn nothing ----
test('30 seconds of idle pump ticks call detect() and refreshUsage() and spawn zero times', async () => {
  const f = fixture();
  let detects = 0,
    refreshes = 0;
  const base = fakeConnector(f.script);
  // Fake timers: capture the pump's interval callbacks and fire them by hand (60 x 500 ms = 30 s).
  const ticks: Array<() => void> = [];
  mock.method(globalThis, 'setInterval', ((fn: () => void) => {
    ticks.push(fn);
    return { unref() {}, ref() {} };
  }) as unknown as typeof setInterval);
  const manager = new JobManager(
    {
      ...base,
      async detect() {
        detects++;
        return base.detect();
      },
      async refreshUsage() {
        refreshes++;
      },
    },
    f.config
  );
  try {
    await manager.initialize(); // the owner lookup may spawn once; the baseline is taken after it
    const spawnsBefore = spawnStats.count;
    detects = 0;
    for (let i = 0; i < 60; i++) {
      // 60 ticks of 500 ms
      for (const tick of ticks) tick();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    assert.ok(ticks.length > 0, 'the pump registered its interval');
    assert.equal(detects, 0, 'detect() must not run while there are no jobs');
    assert.equal(refreshes, 0, 'the idle pump never probes usage');
    assert.equal(spawnStats.count, spawnsBefore, 'no process may be spawned while idle');
  } finally {
    await manager.dispose();
    mock.restoreAll();
    f.cleanup();
  }
});

test('pump ticks leave the machine lock alone while another manager runs a job', async () => {
  const f = fixture();
  let locks = 0;
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const running = meta(f.home, { id: 'running', state: 'running', managerId: 'other-manager' });
    running.owner = await currentOwner();
    manager.store.create(running, 'prompt');
    await (manager as any).scheduler.tick(); // the first pass sweeps other managers' jobs once
    lockTestHooks.onLock = () => locks++;
    for (let i = 0; i < 20; i++) await (manager as any).scheduler.tick();
    assert.equal(locks, 0, 'nothing in the queue needs this manager');
    const queued = meta(f.home, { id: 'queued', state: 'queued', connector: running.connector });
    queued.owner = undefined;
    manager.store.create(queued, 'prompt');
    await (manager as any).scheduler.tick();
    assert.ok(locks > 0, 'an unowned queued job is still claimed at once');
  } finally {
    lockTestHooks.onLock = undefined;
    await manager.dispose();
    f.cleanup();
  }
});

test('detect() is asked only when a job is about to start', async () => {
  const f = fixture();
  let detects = 0;
  const base = fakeConnector(f.script);
  const manager = new JobManager(
    {
      ...base,
      async detect() {
        detects++;
        return base.detect();
      },
    },
    f.config
  );
  try {
    await manager.initialize();
    assert.equal(detects, 0); // idle pump ticks are covered by the fake-timer test above
    const { jobId } = await manager.start({ cwd: f.home, prompt: '{}' });
    await until(() => manager.store.get(jobId).state === 'completed');
    assert.ok(detects >= 1);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('power status is read at most every ten minutes', async () => {
  const f = fixture();
  let time = 1_000_000,
    reads = 0;
  const opts = {
    home: f.home,
    now: () => time,
    ttlMs: 2 * 60_000,
    batteryTtlMs: 30 * 60_000,
    onBattery: () => {
      reads++;
      return false;
    },
  };
  const probe = async () => ({ ok: true, raw: 1, parsed: 1 });
  try {
    assert.ok(POWER_TTL_MS >= 10 * 60_000);
    await getUsage('p', probe, opts);
    time += 3 * 60_000;
    await getUsage('p', probe, opts); // a TTL decision: power is read once
    assert.equal(reads, 1);
    time += 3 * 60_000;
    await getUsage('p', probe, opts); // another TTL decision, but the reading is only 3 minutes old
    assert.equal(reads, 1, 'power state is cached for ten minutes');
  } finally {
    f.cleanup();
  }
});

// ---- Never open a console window ----
test('spawn options never detach on Windows and always hide the window', () => {
  assert.equal(spawnOptions('win32').detached, undefined);
  for (const options of [
    {},
    { detached: true },
    { windowsHide: false, shell: true },
    { stdio: 'pipe' as const },
  ]) {
    const win = finalSpawnOptions(options, 'win32');
    assert.equal(win.windowsHide, true);
    assert.equal(win.shell, false);
    assert.equal('detached' in win, false);
    const posix = finalSpawnOptions(options, 'linux');
    assert.equal(posix.windowsHide, true);
  }
  assert.equal(COMPILER_SPAWN_OPTIONS.windowsHide, true);
});

test('every child process in src goes through hidden-window spawn paths', () => {
  const root = fileURLToPath(new URL('../../src/', import.meta.url));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) files.push(p);
    }
  };
  walk(root);
  const allowed = new Set(['proc.ts', 'jobobject.ts']);
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const name = file.split(/[\\/]/).pop()!;
    const direct =
      /node:child_process|from 'cross-spawn'|\bexecSync\(|\bspawnSync\(|\bexecFile\(/.test(
        text.replace(/import type[^\n]*\n/g, '')
      );
    if (direct)
      assert.ok(allowed.has(name), `${name} starts processes outside the audited spawn paths`);
    if (name !== 'proc.ts')
      assert.doesNotMatch(text, /detached:\s*true/, `${name} must not detach`); // proc.ts detaches only off Windows
  }
  assert.match(readFileSync(join(root, 'jobs', 'proc.ts'), 'utf8'), /windowsHide: true/);
  assert.match(readFileSync(join(root, 'jobs', 'jobobject.ts'), 'utf8'), /windowsHide: true/);
  assert.match(
    readFileSync(join(root, 'jobs', 'proc.ts'), 'utf8'),
    /safeSpawn\([^)]*wrapJob\s*=\s*true/
  );
  const before = spawnStats.viaLauncher;
  const child = safeSpawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  try {
    if (process.platform === 'win32' && process.env.AGENTS_JOBS_NO_JOBOBJECT !== '1') {
      assert.equal(
        spawnStats.viaLauncher,
        before + 1,
        'bare safeSpawn without wrapper argument must default to launcher on Windows'
      );
    }
  } finally {
    child.kill();
  }
});

test('the Job Object launcher creates the child inside its job, with no console window', () => {
  assert.equal(CREATE_SUSPENDED, 0x4);
  assert.equal(CREATE_NO_WINDOW, 0x08000000);
  assert.equal(EXTENDED_STARTUPINFO_PRESENT, 0x00080000);
  assert.equal(PROC_THREAD_ATTRIBUTE_JOB_LIST, 0x2000d);
  // Preferred: the job is attached at creation, so no kill can orphan a half-started child.
  assert.equal(LAUNCHER_CREATE_FLAGS, 0x08080000);
  // Fallback for systems that reject the attribute: create suspended, assign, then resume.
  assert.equal(LAUNCHER_FALLBACK_FLAGS, 0x08000004);
  const literal = (flags: number) => `0x${flags.toString(16).padStart(8, '0')}`;
  assert.ok(
    JOB_WRAPPER_SOURCE.includes(`true, ${literal(LAUNCHER_CREATE_FLAGS)}, IntPtr.Zero`),
    'the job-list CreateProcess must receive the flags constant'
  );
  assert.ok(
    JOB_WRAPPER_SOURCE.includes(`true, ${literal(LAUNCHER_FALLBACK_FLAGS)}, IntPtr.Zero`),
    'the fallback CreateProcess must receive its flags constant'
  );
  assert.ok(
    JOB_WRAPPER_SOURCE.includes(`(IntPtr)${literal(PROC_THREAD_ATTRIBUTE_JOB_LIST)}`),
    'the job list attribute must be set'
  );
});

// ---- follow keeps following an auto-retrying pause ----
test('follow keeps waiting through a pause that will retry, and returns for one that will not', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    manager.store.create(
      meta(f.home, {
        id: 'retrying',
        state: 'paused',
        resetAt: Date.now() + 3_600_000,
        owner: { pid: process.pid, startTime: 'x' },
      }),
      'p'
    );
    manager.store.create(
      meta(f.home, { id: 'stuck', state: 'paused', owner: { pid: process.pid, startTime: 'x' } }),
      'p'
    );
    const started = Date.now();
    const retrying = await manager.watch('retrying', 1, { heartbeatMs: 100 });
    assert.equal(retrying.timedOut, true);
    assert.ok(Date.now() - started >= 900, 'must not return at the pause');
    const stuck = await manager.watch('stuck', 5, { heartbeatMs: 100 });
    assert.equal(stuck.timedOut, false);
    assert.equal(stuck.state, 'paused');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

// ---- traffic log redaction ----
test('error logs redact home paths, cap stacks at 2 KB and never include argument values', () => {
  const home = mkdtempSync(join(tmpdir(), 'traffic-redact-'));
  try {
    const log = new TrafficLog('codex', home);
    const error = new Error(
      `failed in ${homedir()}${'\\'}secret${'\\'}file.txt and C:/Users/someone/else/x`
    );
    error.stack = `Error: boom\n${('    at ' + homedir() + '/proj/file.js:1:1\n').repeat(500)}`;
    log.error('tools/call', error);
    const zod: any = Object.assign(new Error('Invalid input: received "TOP SECRET PROMPT"'), {
      issues: [{ path: ['prompt'], code: 'invalid_type' }],
    });
    log.error('tools/call', zod);
    const lines = log.tail(5);
    const text = lines.join('\n');
    assert.ok(!text.includes(homedir()), 'home directory must be redacted');
    assert.ok(!text.includes('someone'), 'other profile paths must be redacted');
    assert.ok(!text.includes('TOP SECRET'), 'argument values must not be logged');
    assert.match(text, /prompt:invalid_type/);
    const described = describeError(error);
    assert.ok(Buffer.byteLength(described.stack!) <= 2048 + 4);
    assert.equal(redactPaths(`${homedir()}/x`), '~/x');
    // A JSON-RPC error body is redacted too.
    log.message('out', { id: 1, error: { code: -1, message: `bad ${homedir()}/y` } });
    assert.ok(!log.tail(1).join('').includes(homedir()));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a job without an explicit transport uses the connector default, exec stays selectable', async () => {
  const f = fixture();
  const base = fakeConnector(f.script);
  const manager = new JobManager({ ...base, defaultTransport: 'app-server' }, f.config);
  try {
    await manager.initialize();
    const a = await manager.start({ cwd: f.home, prompt: '{}' });
    const b = await manager.start({ cwd: f.home, prompt: '{}', transport: 'exec' });
    assert.equal(manager.store.get(a.jobId).transport, 'app-server');
    assert.equal(manager.store.get(b.jobId).transport, 'exec');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

// ---- Usage cadence (5 min AC / 30 min battery), anchored to job edges ----
import { usageIntervals } from './config.js';
import { runCommand } from './proc.js';

const MIN = 60_000;

test('usage intervals default to 5/30 minutes; config.json then env override them', () => {
  const f = fixture();
  try {
    const env = { AGENTS_JOBS_HOME: f.home };
    assert.deepEqual(usageIntervals(env), { intervalMs: 5 * MIN, batteryIntervalMs: 30 * MIN });
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({ usage: { intervalMin: 20, batteryIntervalMin: 45 } })
    );
    assert.deepEqual(usageIntervals(env), { intervalMs: 20 * MIN, batteryIntervalMs: 45 * MIN });
    assert.deepEqual(
      usageIntervals({
        ...env,
        AGENTS_JOBS_USAGE_INTERVAL_MIN: '5',
        AGENTS_JOBS_USAGE_BATTERY_INTERVAL_MIN: '7',
      }),
      { intervalMs: 5 * MIN, batteryIntervalMs: 7 * MIN }
    );
    assert.deepEqual(usageIntervals({ ...env, AGENTS_JOBS_USAGE_INTERVAL_MIN: 'junk' }), {
      intervalMs: 20 * MIN,
      batteryIntervalMs: 45 * MIN,
    });
  } finally {
    f.cleanup();
  }
});

test('usage probes: job edges probe, 4 idle minutes do not, a reader at 6 minutes probes once, battery waits 30', async () => {
  const f = fixture();
  let time = 10_000_000,
    probes = 0,
    battery = false;
  const probe = async () => {
    probes++;
    return { ok: true, raw: probes, parsed: probes };
  };
  const opts = () => ({ home: f.home, now: () => time, onBattery: battery });
  try {
    await getUsage('c', probe, { ...opts(), force: true }); // job about to start
    assert.equal(probes, 1);
    time += 10_000;
    await getUsage('c', probe, { ...opts(), force: true }); // second job starting right after: covered
    assert.equal(probes, 1, 'at most one probe per connector per 60 s');
    time += 2 * MIN;
    await getUsage('c', probe, { ...opts(), force: true }); // job stopped
    assert.equal(probes, 2);
    time += 4 * MIN;
    await getUsage('c', probe, opts()); // idle readers
    assert.equal(
      probes,
      2,
      'no probe within the 5 minute interval, which the last refresh restarted'
    );
    time += 2 * MIN;
    await getUsage('c', probe, opts()); // 6 minutes after the last refresh
    assert.equal(probes, 3);
    await getUsage('c', probe, opts());
    assert.equal(probes, 3, 'a single probe serves every later reader');
    battery = true;
    time += 20 * MIN;
    await getUsage('c', probe, opts());
    assert.equal(probes, 3, 'on battery 20 minutes is still fresh');
    time += 11 * MIN;
    await getUsage('c', probe, opts());
    assert.equal(probes, 4, 'on battery the interval is 30 minutes');
  } finally {
    f.cleanup();
  }
});

test('the cache uses the startup usage interval, not a later environment or config change', async () => {
  const f = fixture();
  let time = 10_000_000,
    probes = 0;
  const probe = async () => {
    probes++;
    return { ok: true, raw: 1, parsed: 1 };
  };
  const saved = process.env.AGENTS_JOBS_HOME,
    savedInterval = process.env.AGENTS_JOBS_USAGE_INTERVAL_MIN;
  try {
    process.env.AGENTS_JOBS_HOME = f.home;
    process.env.AGENTS_JOBS_USAGE_INTERVAL_MIN = '2';
    const opts = { now: () => time, onBattery: false };
    await getUsage('e', probe, opts);
    time += MIN;
    await getUsage('e', probe, opts);
    assert.equal(probes, 1);
    time += 2 * MIN;
    await getUsage('e', probe, opts);
    assert.equal(probes, 1, 'the startup interval is longer than the edited 2 minutes');
  } finally {
    if (saved === undefined) delete process.env.AGENTS_JOBS_HOME;
    else process.env.AGENTS_JOBS_HOME = saved;
    if (savedInterval === undefined) delete process.env.AGENTS_JOBS_USAGE_INTERVAL_MIN;
    else process.env.AGENTS_JOBS_USAGE_INTERVAL_MIN = savedInterval;
    f.cleanup();
  }
});

test('a failed probe waits the longer of the interval and the backoff', async () => {
  const f = fixture();
  let time = 10_000_000,
    probes = 0;
  const probe = async () => {
    probes++;
    return { ok: false, raw: 'down', parsed: null };
  };
  const opts = { home: f.home, now: () => time, onBattery: false, ttlMs: 1 * MIN };
  try {
    await getUsage('b', probe, opts);
    time += 4 * MIN;
    await getUsage('b', probe, opts);
    assert.equal(probes, 1);
    time += 2 * MIN;
    await getUsage('b', probe, opts);
    assert.equal(probes, 2);
  } finally {
    f.cleanup();
  }
});

test('the manager refreshes usage before dispatch and after a job stops, never while idle', async () => {
  const f = fixture();
  const times: number[] = [];
  const manager = new JobManager(
    {
      ...fakeConnector(f.script),
      async refreshUsage() {
        times.push(Date.now());
      },
    },
    f.config
  );
  try {
    await manager.initialize();
    assert.equal(times.length, 0, 'initialize never probes'); // idle pump ticks: see the fake-timer test above
    const { jobId } = await manager.start({ cwd: f.home, prompt: '{}' });
    assert.ok(times.length >= 1, 'pre-dispatch refresh');
    await until(() => manager.store.get(jobId).state === 'completed');
    await until(
      () => times.some(t => t >= manager.store.get(jobId).finishedAt!),
      'post-stop refresh',
      3000
    );
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test(
  'short CLI checks go through the no-console launcher on Windows',
  { skip: jobObjectSkip() },
  async () => {
    const before = spawnStats.viaLauncher;
    assert.equal(await runCommand(process.execPath, ['-e', 'console.log("ok")']), 'ok');
    assert.equal(
      spawnStats.viaLauncher,
      before + 1,
      'runCommand must use the CREATE_NO_WINDOW launcher'
    );
  }
);

test('blocked queued jobs (full slot, busy session, busy worktree) do not force usage probes in pumpAvailable', async () => {
  const f = fixture();
  f.config.maxJobs = 1;
  let refreshes = 0;
  let detects = 0;
  let available = true;
  const base = fakeConnector(f.script);
  const manager = new JobManager(
    {
      ...base,
      async detect() {
        detects++;
        return available
          ? base.detect()
          : { available: false, state: 'needs_login' as const, reason: 'signed out' };
      },
      async refreshUsage() {
        refreshes++;
      },
    },
    f.config
  );
  try {
    await manager.initialize();
    const owner = await currentOwner();
    // 1. Full slot: one running job occupies maxJobs=1, another is queued behind it.
    const running = meta(f.home, {
      id: 'slot-holder',
      state: 'running',
      owner,
      managerId: 'other-manager',
      sessionId: 'sess-1',
      worktree: {
        root: f.home,
        path: join(f.home, 'wt-1'),
        gitDir: f.home,
        branch: 'b1',
        baseSha: '0000000',
      },
    });
    const queuedSlot = meta(f.home, {
      id: 'queued-slot',
      state: 'queued',
      owner,
      managerId: (manager as any).id,
    });
    const queuedSession = meta(f.home, {
      id: 'queued-session',
      state: 'queued',
      owner,
      managerId: (manager as any).id,
      resumeSession: 'sess-1',
    });
    const queuedWorktree = meta(f.home, {
      id: 'queued-wt',
      state: 'queued',
      owner,
      managerId: (manager as any).id,
      worktree: running.worktree,
    });
    for (const j of [running, queuedSlot, queuedSession, queuedWorktree])
      manager.store.create(j, '{}');

    // Simulate multiple 60 s DETECT_TTL_MS expiries while queued jobs remain blocked.
    for (let i = 0; i < 4; i++) {
      if ((manager as any).scheduler.detected)
        (manager as any).scheduler.detected.at = Date.now() - 120_000;
      await (manager as any).scheduler.tick();
    }
    assert.ok(detects >= 4, 'detect() still checks availability on TTL expiry');
    assert.equal(refreshes, 0, 'pumpAvailable() never forces refreshUsage() for blocked jobs');

    // 2. Waiting for sign-in: while detect() says unavailable, an unblocked job stays queued;
    // once sign-in completes (next cache window), it starts and completes.
    f.config.maxJobs = 4;
    for (const id of ['slot-holder', 'queued-slot', 'queued-session', 'queued-wt']) {
      const record = manager.store.get(id);
      record.state = 'killed';
      record.reserved = false;
      manager.store.write(record);
    }
    available = false;
    (manager as any).scheduler.detected = undefined;
    const waiting = meta(f.home, {
      id: 'wait-signin',
      state: 'queued',
      owner,
      managerId: (manager as any).id,
    });
    manager.store.create(waiting, '{}');
    await (manager as any).scheduler.tick();
    assert.equal(
      manager.store.get('wait-signin').state,
      'queued',
      'job stays queued while signed out'
    );
    assert.equal(refreshes, 0);

    // User signs in; after DETECT_TTL_MS, pumpAvailable() sees available: true and starts it.
    available = true;
    (manager as any).scheduler.detected.at = Date.now() - 120_000;
    await (manager as any).scheduler.tick();
    await until(
      () => manager.store.get('wait-signin').state === 'completed',
      'job starts after sign-in'
    );
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a job with usage pools refreshes usage once at settlement, not twice', async () => {
  const f = fixture();
  writeFileSync(
    join(f.home, 'models.json'),
    JSON.stringify({ pools: { codex: { models: ['gpt-6-*'], windows: ['5h', 'weekly'] } } })
  );
  mkdirSync(join(f.home, 'cache'), { recursive: true });
  const win = { usedPercent: 10, resetsAt: Math.floor(Date.now() / 1000) + 86400 };
  writeFileSync(
    join(f.home, 'cache', 'codex-usage.json'),
    JSON.stringify({ takenAt: Date.now(), ok: true, parsed: { fiveHour: win, weekly: win } })
  );
  let postStartRefreshes = 0;
  let launched = false;
  const connector = fakeConnector(f.script, 'codex');
  connector.refreshUsage = async () => {
    if (launched) postStartRefreshes++;
  };
  const manager = new JobManager(connector, f.config, undefined, {
    usagePools: defaultUsagePools,
  });
  try {
    const { jobId } = await manager.start({ cwd: f.home, model: 'gpt-6-astra', prompt: '{}' });
    launched = true;
    await until(() => manager.store.get(jobId).state === 'completed');
    await until(() => (manager as any).supervisor.active.size === 0, 'settlement finished');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(postStartRefreshes, 1, 'refreshUsage runs once at job end, not twice');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('onSnapshot skips store.save() when the descendant (pid, startTime) set is unchanged', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    let descendantSaves = 0;
    const origSave = manager.store.save.bind(manager.store);
    manager.store.save = (job, owner) => {
      if (job.state === 'running' && Array.isArray(job.descendants)) descendantSaves++;
      return origSave(job, owner);
    };
    const { jobId } = await manager.start({ cwd: f.home, prompt: JSON.stringify({ holdMs: 250 }) });
    await until(() => manager.store.get(jobId).state === 'completed');
    // A fake worker with no children produces an empty snapshot [], matching undefined -> 0 saves.
    assert.equal(descendantSaves, 0, 'empty initial snapshot must not save meta.json');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});
