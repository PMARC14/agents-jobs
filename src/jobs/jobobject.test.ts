import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import spawn from 'cross-spawn';
import { fixture } from './test-helpers.js';
import {
  BLOCKED_MESSAGE,
  BLOCKED_RETRY_MS,
  JOB_WRAPPER_SOURCE,
  PROBE_EXIT_CODE,
  jobWrapper,
  jobWrapperIssue,
  markJobWrapperBlocked,
  resetJobWrapperCache,
  type ProbeResult,
} from './jobobject.js';
import { runCommand, runCommandSync, startProcess } from './proc.js';
import { buildHealthStatus } from '../server/health.js';

const windows = { skip: process.platform !== 'win32' && 'jobWrapper is Windows only' };
const hash = createHash('sha256').update(JOB_WRAPPER_SOURCE).digest('hex').slice(0, 8);
const blocked: ProbeResult = {
  ok: false,
  refused: true,
  error: 'spawnSync jobwrap UNKNOWN',
};

/** A launcher folder with a placeholder executable (never run: the probe is injected). */
function launcherDir(home: string) {
  const dir = join(home, 'jobwrap');
  mkdirSync(dir, { recursive: true });
  const exe = join(dir, `jobwrap-${hash}.exe`);
  writeFileSync(exe, 'placeholder');
  return { dir, exe, marker: join(dir, `jobwrap-${hash}.blocked`) };
}

/** Runs fn with the launcher enabled and the in-process verdict reset before and after. */
function withLauncher<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const saved = Object.fromEntries(
    ['AGENTS_JOBS_NO_JOBOBJECT', ...Object.keys(env)].map(key => [key, process.env[key]])
  );
  delete process.env.AGENTS_JOBS_NO_JOBOBJECT;
  for (const [key, value] of Object.entries(env))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  resetJobWrapperCache();
  const restore = () => {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    resetJobWrapperCache();
  };
  try {
    const result = fn();
    if (result instanceof Promise) return result.finally(restore) as T;
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

test('a refused probe falls back and records a dated negative verdict', windows, () => {
  const f = fixture();
  try {
    const { dir, exe, marker } = launcherDir(f.home);
    const warnings: string[] = [];
    const now = Date.parse('2026-12-16T10:00:00Z');
    const result = withLauncher({}, () =>
      jobWrapper({ cacheDir: dir, probe: () => blocked, warn: m => warnings.push(m), now })
    );
    assert.equal(result, undefined);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(BLOCKED_MESSAGE));
    const verdict = JSON.parse(readFileSync(marker, 'utf8'));
    assert.equal(verdict.hash, hash);
    assert.equal(verdict.exe, exe);
    assert.equal(verdict.blockedAt, new Date(now).toISOString());
    assert.match(verdict.error, /UNKNOWN/);
  } finally {
    f.cleanup();
  }
});

test('a probe timeout or wrong exit code falls back for this process only', windows, t => {
  const f = fixture();
  try {
    const { dir, exe, marker } = launcherDir(f.home);
    const timeout = Object.assign(new Error('spawnSync jobwrap ETIMEDOUT'), { code: 'ETIMEDOUT' });
    for (const [run, text] of [
      [{ status: null, pid: 42, error: timeout }, /ETIMEDOUT/],
      [{ status: 1, pid: 42, stderr: '' }, /exit 1 instead of 7/],
    ] as const)
      withLauncher({ AGENTS_JOBS_JOBWRAP_DIR: dir }, () => {
        let next: object = run;
        const sync = t.mock.method(spawn, 'sync', () => next);
        const warn = t.mock.method(console, 'warn', () => {});
        try {
          assert.equal(jobWrapper(), undefined);
          assert.equal(jobWrapper(), undefined);
          assert.equal(sync.mock.callCount(), 1, 'one probe per process');
          assert.match(jobWrapperIssue()!, text);
          assert.doesNotMatch(jobWrapperIssue()!, /policy/);
          assert.equal(existsSync(marker), false, 'no verdict is saved');
          // The same failure after a passed probe is not saved either.
          resetJobWrapperCache();
          assert.equal(markJobWrapperBlocked(exe, new Error('spawn UNKNOWN')), true);
          assert.doesNotMatch(jobWrapperIssue()!, /policy/);
          assert.equal(existsSync(marker), false);
          // The next server start probes again.
          resetJobWrapperCache();
          next = { status: PROBE_EXIT_CODE };
          assert.equal(jobWrapper(), exe);
        } finally {
          sync.mock.restore();
          warn.mock.restore();
        }
      });
  } finally {
    f.cleanup();
  }
});

test('a recent negative verdict skips the probe; a day-old one probes again', windows, () => {
  const f = fixture();
  try {
    const { dir, exe, marker } = launcherDir(f.home);
    const now = Date.parse('2026-12-16T10:00:00Z');
    let probes = 0;
    const probe = (): ProbeResult => (probes++, blocked);
    withLauncher({}, () => {
      assert.equal(jobWrapper({ cacheDir: dir, probe, warn: () => {}, now }), undefined);
      assert.equal(probes, 1);
      const warnings: string[] = [];
      const later = now + BLOCKED_RETRY_MS - 1000;
      assert.equal(
        jobWrapper({ cacheDir: dir, probe, warn: m => warnings.push(m), now: later }),
        undefined
      );
      assert.equal(probes, 1, 'the cached verdict avoids a new block');
      assert.match(warnings[0], /cached verdict/);
      // After a day the launcher is probed again; a pass clears the verdict.
      const allowed = jobWrapper({
        cacheDir: dir,
        probe: () => (probes++, { ok: true }),
        warn: () => {},
        now: now + BLOCKED_RETRY_MS + 1000,
      });
      assert.equal(allowed, exe);
      assert.equal(probes, 2);
      assert.equal(existsSync(marker), false);
    });
  } finally {
    f.cleanup();
  }
});

test('a verdict whose executable is gone is ignored (a fresh compile is probed)', windows, () => {
  const f = fixture();
  try {
    const dir = join(f.home, 'jobwrap');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `jobwrap-${hash}.blocked`),
      JSON.stringify({ blockedAt: new Date().toISOString() })
    );
    const warnings: string[] = [];
    // The missing compiler shows the verdict was not used: the compile was attempted.
    withLauncher({}, () =>
      jobWrapper({
        cacheDir: dir,
        compiler: join(f.home, 'missing-csc.exe'),
        probe: () => ({ ok: true }),
        warn: m => warnings.push(m),
      })
    );
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0], /application-control/);
    assert.match(warnings[0], /launcher unavailable/);
  } finally {
    f.cleanup();
  }
});

test(
  'AGENTS_JOBS_JOBWRAP_DIR locates the launcher and health reports a blocked one',
  windows,
  async () => {
    const f = fixture();
    try {
      const { dir, marker } = launcherDir(f.home);
      writeFileSync(marker, JSON.stringify({ blockedAt: new Date().toISOString() }));
      await withLauncher({ AGENTS_JOBS_JOBWRAP_DIR: dir }, async () => {
        const original = console.warn;
        console.warn = () => {};
        try {
          assert.equal(jobWrapper(), undefined);
        } finally {
          console.warn = original;
        }
        assert.equal(jobWrapperIssue(), BLOCKED_MESSAGE);
        const health = await buildHealthStatus([]);
        assert.ok(health.issues.includes(BLOCKED_MESSAGE));
      });
    } finally {
      f.cleanup();
    }
  }
);

/** Makes a placeholder (not a runnable image) the in-process launcher, as if the probe had passed. */
function refusedLauncher(t: TestContext, home: string) {
  const { marker } = launcherDir(home);
  const probe = t.mock.method(spawn, 'sync', () => ({ status: PROBE_EXIT_CODE }));
  assert.ok(jobWrapper(), 'the probe passed');
  probe.mock.restore();
  return marker;
}

test('runCommandSync retries without a launcher that is refused after the probe', windows, t => {
  const f = fixture();
  try {
    withLauncher({ AGENTS_JOBS_JOBWRAP_DIR: join(f.home, 'jobwrap') }, () => {
      const marker = refusedLauncher(t, f.home);
      const original = console.warn;
      console.warn = () => {};
      try {
        assert.equal(
          runCommandSync(process.execPath, ['-e', 'process.stdout.write("direct")']),
          'direct'
        );
      } finally {
        console.warn = original;
      }
      assert.ok(existsSync(marker), 'the refusal is recorded');
      assert.equal(jobWrapperIssue(), BLOCKED_MESSAGE);
      assert.equal(jobWrapper(), undefined, 'later spawns go direct');
    });
  } finally {
    f.cleanup();
  }
});

test('runCommand retries without a launcher that is refused after the probe', windows, async t => {
  const f = fixture();
  try {
    await withLauncher({ AGENTS_JOBS_JOBWRAP_DIR: join(f.home, 'jobwrap') }, async () => {
      const marker = refusedLauncher(t, f.home);
      const original = console.warn;
      console.warn = () => {};
      try {
        assert.equal(
          await runCommand(process.execPath, ['-e', 'process.stdout.write("direct")']),
          'direct'
        );
      } finally {
        console.warn = original;
      }
      assert.ok(existsSync(marker));
      assert.equal(jobWrapper(), undefined);
    });
  } finally {
    f.cleanup();
  }
});

test('a worker launch starts directly when the launcher is refused', windows, async t => {
  const f = fixture();
  try {
    await withLauncher({ AGENTS_JOBS_JOBWRAP_DIR: join(f.home, 'jobwrap') }, async () => {
      const marker = refusedLauncher(t, f.home);
      const original = console.warn;
      console.warn = () => {};
      try {
        const proc = startProcess({
          exe: process.execPath,
          args: ['-e', 'process.exit(5)'],
          cwd: f.home,
          stdout: join(f.home, 'out'),
          stderr: join(f.home, 'err'),
          async onSpawn() {},
          onSnapshot() {},
          onLine() {},
        });
        const outcome = await proc.done;
        assert.equal(outcome.kind, 'exit');
        assert.equal(outcome.code, 5);
      } finally {
        console.warn = original;
      }
      assert.ok(existsSync(marker));
    });
  } finally {
    f.cleanup();
  }
});

test(
  'an unrelated spawn error does not mark a launcher that still passes the probe',
  windows,
  () => {
    const f = fixture();
    try {
      const { exe, marker } = launcherDir(f.home);
      withLauncher({}, () => {
        assert.equal(
          markJobWrapperBlocked(exe, new Error('spawn ENAMETOOLONG'), () => ({ ok: true })),
          false
        );
        assert.equal(existsSync(marker), false);
        assert.equal(jobWrapperIssue(), undefined);
        const original = console.warn;
        console.warn = () => {};
        try {
          assert.equal(
            markJobWrapperBlocked(exe, new Error('spawn UNKNOWN'), () => blocked),
            true
          );
        } finally {
          console.warn = original;
        }
        assert.ok(existsSync(marker));
        assert.equal(jobWrapperIssue(), BLOCKED_MESSAGE);
      });
    } finally {
      f.cleanup();
    }
  }
);

test('the retry after a refused launcher keeps env and exitCode', windows, async t => {
  const f = fixture();
  try {
    await withLauncher({ AGENTS_JOBS_JOBWRAP_DIR: join(f.home, 'jobwrap') }, async () => {
      const marker = refusedLauncher(t, f.home);
      const warn = t.mock.method(console, 'warn', () => {});
      try {
        await assert.rejects(
          runCommand(
            process.execPath,
            ['-e', 'console.error(process.env.RETRY_PROBE); process.exit(4)'],
            undefined,
            30000,
            { ...process.env, RETRY_PROBE: 'kept' }
          ),
          (error: Error & { exitCode?: number }) => {
            assert.equal(error.exitCode, 4);
            assert.match(error.message, /kept/);
            return true;
          }
        );
      } finally {
        warn.mock.restore();
      }
      assert.ok(existsSync(marker), 'the launcher was refused');
    });
  } finally {
    f.cleanup();
  }
});
