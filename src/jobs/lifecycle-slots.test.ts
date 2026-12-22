import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, fakeConnector, until } from './test-helpers.js';
import { JobManager } from './manager.js';
import { usagePools as sources } from '../connectors/index.js';

function usageSetup(f: ReturnType<typeof fixture>) {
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
}

test('a quota pause published during the settlement usage refresh is not retried until settlement ends', async () => {
  const f = fixture();
  usageSetup(f);
  const resetAt = Date.now() + 1;
  const connector = fakeConnector(f.script, 'codex', resetAt);
  let entered!: () => void;
  let release!: () => void;
  const probing = new Promise<void>(resolve => {
    entered = resolve;
  });
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let blocked = false;
  connector.refreshUsage = async () => {
    if (!blocked && manager.store.list().some(job => job.state === 'paused')) {
      blocked = true;
      entered();
      await gate;
    }
  };
  const manager = new JobManager(connector, f.config, undefined, { usagePools: sources });
  try {
    const once = join(f.home, 'once');
    const { jobId } = await manager.start({
      cwd: f.home,
      model: 'gpt-6-astra',
      effort: 'high',
      category: 'frontier-review',
      prompt: JSON.stringify({ limit: true, once }),
    });
    await probing;
    await until(() => manager.store.get(jobId).state === 'paused', 'pause published');
    await until(() => Date.now() >= resetAt, 'quota reset');
    await (manager as any).scheduler.tick();
    await (manager as any).scheduler.tick();
    const held = manager.store.get(jobId);
    assert.equal(held.state, 'paused', 'no second worker starts while the first attempt settles');
    assert.equal(held.reserved, false);
    release();
    await until(() => manager.store.get(jobId).state === 'completed', 'retry completes');
    await until(() => (manager as any).supervisor.active.size === 0, 'active entry released');
  } finally {
    release();
    await manager.dispose();
    f.cleanup();
  }
});

test('a transient file error while sampling one job does not throw from the pump or starve other jobs', async () => {
  const f = fixture();
  const warnings: string[] = [];
  const manager = new JobManager(fakeConnector(f.script), f.config, {
    ...console,
    warn: (message: string) => warnings.push(message),
  } as any);
  try {
    await manager.initialize();
    let sampled = 0;
    const active = (manager as any).supervisor.active as Map<string, unknown>;
    active.set('broken', {
      job: { id: 'broken' },
      sample() {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      },
    });
    active.set('healthy', {
      job: { id: 'healthy' },
      sample() {
        sampled++;
      },
    });
    let pumping: Promise<void> | undefined;
    assert.doesNotThrow(() => {
      pumping = (manager as any).scheduler.tick();
    });
    await pumping;
    assert.equal(sampled, 1);
    assert.ok(warnings.some(message => message.includes('broken')));
  } finally {
    (manager as any).supervisor.active.clear();
    await manager.dispose();
    f.cleanup();
  }
});

test('cancelling a job paused during its settlement usage refresh ends the record and it never retries', async () => {
  const f = fixture();
  usageSetup(f);
  const connector = fakeConnector(f.script, 'codex', Date.now() + 1);
  let entered!: () => void;
  let release!: () => void;
  const probing = new Promise<void>(resolve => {
    entered = resolve;
  });
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let blocked = false;
  connector.refreshUsage = async () => {
    if (!blocked && manager.store.list().some(job => job.state === 'paused')) {
      blocked = true;
      entered();
      await gate;
    }
  };
  const manager = new JobManager(connector, f.config, undefined, { usagePools: sources });
  try {
    const once = join(f.home, 'once');
    const { jobId } = await manager.start({
      cwd: f.home,
      model: 'gpt-6-astra',
      effort: 'high',
      category: 'frontier-review',
      prompt: JSON.stringify({ limit: true, once }),
    });
    await probing;
    await until(() => manager.store.get(jobId).state === 'paused', 'pause published');
    await Promise.race([
      manager.cancel(jobId),
      new Promise((_, reject) => setTimeout(() => reject(new Error('cancel hung')), 10000).unref()),
    ]);
    assert.equal(manager.store.get(jobId).state, 'killed');
    assert.equal(manager.store.get(jobId).reason, 'cancelled');
    release();
    await until(() => (manager as any).supervisor.active.size === 0, 'settlement ends');
    await (manager as any).scheduler.tick();
    const final = manager.store.get(jobId);
    assert.equal(final.state, 'killed');
    assert.equal(final.reserved, false);
    assert.equal(
      final.resetAt,
      undefined,
      'the late usage release does not restore the pause time'
    );
  } finally {
    release();
    await manager.dispose();
    f.cleanup();
  }
});

test('a cancel that lands while the quota pause is being recorded ends the job instead of pausing it', async () => {
  const f = fixture();
  const connector = fakeConnector(f.script, 'codex', Date.now() + 1);
  const manager = new JobManager(connector, f.config);
  let entered!: () => void;
  let release!: () => void;
  const recording = new Promise<void>(resolve => {
    entered = resolve;
  });
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  (manager as any).scheduler.recordQuota = async () => {
    entered();
    await gate;
  };
  try {
    const { jobId } = await manager.start({
      cwd: f.home,
      prompt: JSON.stringify({ limit: true, once: join(f.home, 'once') }),
    });
    await recording;
    const cancelling = manager.cancel(jobId);
    await until(
      () => (manager as any).supervisor.active.get(jobId)?.cancelled === true,
      'cancel registered'
    );
    release();
    await Promise.race([
      cancelling,
      new Promise((_, reject) => setTimeout(() => reject(new Error('cancel hung')), 10000).unref()),
    ]);
    await (manager as any).scheduler.tick();
    await (manager as any).scheduler.tick();
    const final = manager.store.get(jobId);
    assert.equal(final.state, 'killed');
    assert.equal(final.reason, 'cancelled');
    assert.equal(final.reserved, false);
  } finally {
    release();
    await manager.dispose();
    f.cleanup();
  }
});
