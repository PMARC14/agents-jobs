import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgyConnector } from './agy/agy.js';
import { CodexConnector } from './codex/codex.js';
import { JobManager } from '../jobs/manager.js';
import { fixture, fakeConnector, meta, until } from '../jobs/test-helpers.js';

test('agy resolves explicit effort against suffixed models; Codex retains the requested pair', () => {
  const agy = new AgyConnector();
  const codex = new CodexConnector();
  for (const suffix of ['low', 'medium', 'high', 'xhigh', 'max']) {
    const requested = { model: `gemini-4-carbon-${suffix}`, effort: 'medium' };
    assert.deepEqual(agy.normalizeOptions(requested), {
      model: 'gemini-4-carbon',
      effort: 'medium',
    });
    assert.deepEqual(codex.normalizeOptions(requested), requested);
    assert.equal(agy.normalizeOptions({ model: requested.model }).model, requested.model);
  }
  assert.equal(
    agy.normalizeOptions({ model: 'custom-model', effort: 'low' }).model,
    'custom-model'
  );
});

test('cross-connector retries normalize the target pair before returning and persisting', async () => {
  const f = fixture();
  const target = new AgyConnector();
  // Only normalization is under test; CI machines have no agy to detect.
  target.detect = async () => ({ available: true }) as Awaited<ReturnType<AgyConnector['detect']>>;
  const manager = new JobManager(fakeConnector(f.script), f.config, undefined, {
    connectorFor: id => (id === 'agy' ? target : undefined),
  });
  try {
    manager.store.create(
      meta(f.home, {
        id: 'failed-source',
        state: 'failed',
        model: 'gpt-6-astra',
        effort: 'medium',
      }),
      'saved prompt'
    );
    const retry = await manager.requeue('failed-source', 'gemini-4-carbon-high', 'agy');
    assert.equal(retry.model, 'gemini-4-carbon');
    assert.equal(retry.effort, 'medium');
    assert.equal(manager.store.get(retry.jobId).model, retry.model);
    assert.equal(manager.store.get(retry.jobId).owner, undefined);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('Helium base names and suffixed names resolve to the base name plus the explicit effort, including xhigh', async () => {
  const f = fixture();
  const adapter = new AgyConnector();
  const manager = new JobManager(
    {
      ...fakeConnector(f.script, 'agy'),
      normalizeOptions: adapter.normalizeOptions.bind(adapter),
    },
    f.config
  );
  try {
    for (const effort of ['low', 'medium', 'high', 'xhigh']) {
      const expected = { model: 'gemini-helium', effort };
      for (const model of ['gemini-helium', 'gemini-helium-high'])
        assert.deepEqual(adapter.normalizeOptions({ model, effort }), expected);
    }
    const started = await manager.start({
      cwd: f.home,
      prompt: 'ok',
      model: 'gemini-helium',
      effort: 'xhigh',
    });
    assert.equal(started.model, 'gemini-helium');
    assert.equal(started.effort, 'xhigh');
    const job = manager.store.get(started.jobId);
    assert.equal(job.model, started.model);
    const { args } = adapter.build({ ...job, prompt: 'ok' });
    assert.equal(args[args.indexOf('--model') + 1], 'gemini-helium');
    assert.equal(args[args.indexOf('--effort') + 1], 'xhigh');
    assert.equal((await manager.result(started.jobId, 10)).state, 'completed');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

for (const id of ['agy', 'codex'] as const) {
  test(`${id} immediate results, metadata and follow-ups report the connector-resolved pair`, async () => {
    const f = fixture();
    const adapter = id === 'agy' ? new AgyConnector() : new CodexConnector();
    const connector = {
      ...fakeConnector(f.script, id),
      normalizeOptions: adapter.normalizeOptions.bind(adapter),
    };
    const manager = new JobManager(connector, f.config);
    const expected = {
      model: id === 'agy' ? 'gemini-4-carbon' : 'gemini-4-carbon-high',
      effort: 'medium',
    };
    const pair = (value: { model?: string; effort?: string }) => ({
      model: value.model,
      effort: value.effort,
    });
    try {
      const started = await manager.start({
        cwd: f.home,
        prompt: '{"final":"ok"}',
        model: 'gemini-4-carbon-high',
        effort: 'medium',
        idempotencyKey: 'pair',
      });
      assert.deepEqual(pair(started), expected);
      assert.deepEqual(pair(manager.store.get(started.jobId)), expected);
      assert.deepEqual(
        pair(await manager.start({ cwd: f.home, prompt: 'ignored', idempotencyKey: 'pair' })),
        expected
      );
      await until(() => manager.store.get(started.jobId).state === 'completed');
      assert.deepEqual(pair(await manager.result(started.jobId)), expected);
      const sent = await manager.send(started.jobId, '{"final":"follow"}', {
        model: 'gemini-4-carbon-max',
        effort: 'low',
      });
      const followed = manager.store.get(sent.jobId);
      assert.deepEqual(pair(followed), {
        model: id === 'agy' ? 'gemini-4-carbon' : 'gemini-4-carbon-max',
        effort: 'low',
      });
      await until(() => manager.store.get(sent.jobId).state === 'completed');
      manager.store.write({ ...manager.store.get(sent.jobId), state: 'failed' });
      const retried = await manager.requeue(sent.jobId, 'gemini-4-carbon-high');
      assert.deepEqual(pair(retried), {
        model: id === 'agy' ? 'gemini-4-carbon' : 'gemini-4-carbon-high',
        effort: 'low',
      });
    } finally {
      await manager.dispose();
      f.cleanup();
    }
  });
}

test('offline model fallbacks list the current catalog (agy 1.6.0, Codex 0.171)', async () => {
  const { MODELS: AGY } = await import('./agy/constants.js');
  const { MODELS: CODEX } = await import('./codex/constants.js');
  const agy = Object.values(AGY) as string[];
  const codex = Object.values(CODEX) as string[];
  for (const id of ['gemini-4-neon-high', 'gemini-helium-medium', 'gemini-4-carbon-high'])
    assert.ok(agy.includes(id), id);
  assert.ok(!agy.some(id => id.startsWith('gemini-3.8-flash')), 'Flash is retired');
  for (const id of ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-luna'])
    assert.ok(codex.includes(id), id);
});

test('Gemini models and both orchestrators pause the Gemini group, not 3p', () => {
  const agy = new AgyConnector();
  assert.equal(agy.quotaPauseScope('gemini-helium-high'), 'gem');
  assert.equal(agy.quotaPauseScope('gemini-pro-orchestrator'), 'gem');
  assert.equal(agy.quotaPauseScope('gemini-4-neon-high'), 'gem');
  assert.equal(agy.quotaPauseScope('gemini-pro-orchestrator-neon'), 'gem');
  assert.equal(agy.quotaPauseScope('gemini-4-carbon-high'), 'gem');
  assert.equal(agy.quotaPauseScope('claude-opus-5-5-high'), '3p');
});

test('the default stall window exceeds agy 1.5.10+ silent-thinking wait (10 min)', async () => {
  const { DEFAULT_STALL_TIMEOUT_MIN } = await import('../jobs/manager.js');
  assert.ok(DEFAULT_STALL_TIMEOUT_MIN > 10);
});
