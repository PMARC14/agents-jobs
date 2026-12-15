import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fixture, meta } from './test-helpers.js';
import { JobStore } from './store.js';

const smokeModule = () =>
  import(pathToFileURL(resolve('scripts/smoke.mjs')).href) as Promise<{
    remainingProcessesScript(jobId: string, rootPid?: number, smokePid?: number): string;
    findRemainingProcesses(
      jobId: string,
      rootPid?: number,
      runPs?: (script: string) => Promise<{ stdout: string }>
    ): Promise<Array<{ ProcessId: number; Name?: string; ParentProcessId?: number }>>;
    waitForTreeDead(
      home: string,
      jobId: string,
      preStopMeta: unknown,
      deps?: {
        now?: () => number;
        sleep?: (ms: number) => Promise<void>;
        timeoutMs?: number;
        treeAlive?: () => Promise<boolean>;
        findRemaining?: (jobId: string, rootPid?: number) => Promise<unknown[]>;
      }
    ): Promise<{
      dead: boolean;
      alive: boolean;
      reserved: boolean;
      remaining: unknown[];
      probeError?: string;
    }>;
  }>;

test('Windows smoke probe script parses cleanly and detects live untracked descendants', async () => {
  const smoke = await smokeModule();
  const script = smoke.remainingProcessesScript('job-abc', 42, 99);
  assert.ok(!script.includes('; '), 'PowerShell script must be newline-joined');
  assert.ok(script.includes('\n'));

  if (process.platform !== 'win32') return;
  const tag = `smoke-probe-${randomUUID()}`;
  const child = spawn(process.execPath, ['-e', `// ${tag}\nsetTimeout(() => {}, 60000);`], {
    stdio: 'ignore',
    windowsHide: true,
  });
  try {
    await new Promise<void>((res, rej) => {
      child.once('spawn', () => res());
      child.once('error', rej);
    });
    const remaining = await smoke.findRemainingProcesses(tag, -1);
    assert.ok(
      remaining.some(proc => proc.ProcessId === child.pid),
      `expected probe to find descendant ${child.pid}, got ${JSON.stringify(remaining)}`
    );
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});

test('smoke cleanup check fails on probe errors and retains the reserved check on the final poll', async () => {
  const smoke = await smokeModule();
  await assert.rejects(
    () =>
      smoke.findRemainingProcesses('job-1', 1, async () => {
        throw new Error('ps failed');
      }),
    /ps failed/
  );

  const f = fixture();
  const store = new JobStore(f.home);
  try {
    const job = meta(f.home, { id: 'probe-job', state: 'killed', reserved: false });
    store.create(job, 'p');

    let clock = 0;
    const stepClock = async (ms: number) => {
      clock += ms;
    };

    // Probe errors never silently pass cleanup.
    const failedProbe = await smoke.waitForTreeDead(f.home, job.id, job, {
      now: () => clock,
      sleep: stepClock,
      timeoutMs: 400,
      treeAlive: async () => false,
      findRemaining: async () => {
        throw new Error('CIM query failed');
      },
    });
    assert.equal(failedProbe.dead, false);
    assert.match(failedProbe.probeError ?? '', /CIM query failed/);

    // Final poll still honors `reserved: true` even when no processes are reported alive.
    clock = 0;
    store.write({ ...job, reserved: true });
    const stillReserved = await smoke.waitForTreeDead(f.home, job.id, job, {
      now: () => clock,
      sleep: stepClock,
      timeoutMs: 400,
      treeAlive: async () => false,
      findRemaining: async () => [],
    });
    assert.equal(stillReserved.dead, false);
    assert.equal(stillReserved.reserved, true);

    // Transient probe failure during polling recovers before deadline.
    clock = 0;
    store.write({ ...job, reserved: false });
    let attempts = 0;
    const recovered = await smoke.waitForTreeDead(f.home, job.id, job, {
      now: () => clock,
      sleep: stepClock,
      timeoutMs: 400,
      treeAlive: async () => false,
      findRemaining: async () => {
        if (++attempts === 1) throw new Error('transient');
        return [];
      },
    });
    assert.equal(recovered.dead, true);
    assert.equal(attempts, 2);
  } finally {
    f.cleanup();
  }
});
