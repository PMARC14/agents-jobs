import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgyConnector } from '../connectors/agy/agy.js';
import { connectors } from '../connectors/index.js';
import { readConfig } from '../jobs/config.js';
import { fixture } from '../jobs/test-helpers.js';
import { buildHealthStatus, healthTool } from './health.js';

// Kept agy health checks from 2455a7e, applied to the merged diagnostics.
test('health reports detection, model IDs and effective job configuration with fakes', async t => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({
        connectors: {
          agy: { enabled: false, defaultModel: 'custom-default', reviewModel: 'custom-review' },
        },
      })
    );
    const connector = new AgyConnector();
    t.mock.method(connector, 'detect', async () => ({
      available: true,
      exe: 'fake-agy',
      version: 'fake-version',
    }));
    t.mock.method(connector, 'models', async () => ['fake-model-id']);
    const entry = { ...connectors.find(entry => entry.id === 'agy')!, connector };
    const status = await buildHealthStatus([entry], readConfig({ AGENTS_JOBS_HOME: f.home }));
    assert.deepEqual(status.connectors.agy, {
      available: true,
      exe: 'fake-agy',
      version: 'fake-version',
      capabilities: connector.capabilities,
      state: 'ready',
      message: 'agy is ready',
      installed: true,
      authenticated: true,
      launchable: false,
      models: ['fake-model-id'],
      reviewModel: 'custom-review',
      defaultModel: 'custom-default',
      jobsEnabled: false,
    });
    writeFileSync(join(f.home, 'config.json'), '{}');
    writeFileSync(
      join(f.home, 'models.json'),
      JSON.stringify({ categories: { 'frontier-review': { agy: ['registry-review', 'second'] } } })
    );
    const fromRegistry = await buildHealthStatus([entry], readConfig({ AGENTS_JOBS_HOME: f.home }));
    assert.equal(
      (fromRegistry.connectors.agy as { reviewModel?: string }).reviewModel,
      'registry-review'
    );
    assert.deepEqual(await connector.health(), {
      available: true,
      exe: 'fake-agy',
      version: 'fake-version',
      models: ['fake-model-id'],
      reviewModel: connector.reviewModel,
    });
    for (const entry of connectors) {
      t.mock.method(entry.connector, 'detect', async () => {
        throw new Error('fake detection failure');
      });
    }
    const failed = await healthTool.execute({});
    assert.equal(typeof failed, 'object');
    if (typeof failed === 'object') {
      assert.equal(failed.structuredContent.status, 'unhealthy');
      assert.ok((failed.structuredContent.connectors as Record<string, unknown>).agy);
      assert.ok((failed.structuredContent.connectors as Record<string, unknown>).codex);
      assert.equal(failed.structuredContent.agyCli, undefined, 'legacy per-CLI keys are gone');
      assert.ok((failed.structuredContent.connectors as Record<string, unknown>).claude);
      assert.equal((failed.structuredContent.issues as string[]).length, 3);
    }
  } finally {
    f.cleanup();
  }
});

test('health separates ready, signed-out and missing-CLI connectors with next steps', async t => {
  const f = fixture();
  try {
    const codex = connectors.find(entry => entry.id === 'codex')!;
    const agy = connectors.find(entry => entry.id === 'agy')!;
    t.mock.method(codex.connector, 'detect', async () => ({
      available: false,
      state: 'needs_login' as const,
      reason: 'Codex is not signed in: run codex login',
      exe: 'fake-codex',
    }));
    t.mock.method(agy.connector, 'detect', async () => ({
      available: false,
      state: 'cli_missing' as const,
      reason: 'Antigravity CLI not found',
    }));
    t.mock.method(codex.connector, 'models', async () => []);
    t.mock.method(agy.connector, 'models', async () => []);
    const status = await buildHealthStatus([codex, agy], readConfig({ AGENTS_JOBS_HOME: f.home }));
    const c = status.connectors.codex as Record<string, unknown>;
    const a = status.connectors.agy as Record<string, unknown>;
    assert.equal(c.state, 'needs_login');
    assert.equal(c.installed, true);
    assert.equal(c.authenticated, false);
    assert.equal(c.launchable, false);
    assert.match(String(c.nextStep), /codex login/);
    assert.equal(a.state, 'cli_missing');
    assert.equal(a.installed, false);
    assert.equal(a.authenticated, null);
    assert.match(String(a.nextStep), /Install the agy CLI/);
    assert.equal(status.status, 'unhealthy');
    assert.deepEqual(status.issues.length, 2);
    assert.ok(status.summary.some(line => line.startsWith('codex: needs_login')));
    assert.ok(status.summary.some(line => line.startsWith('agy: cli_missing')));
  } finally {
    f.cleanup();
  }
});

test('health ignores missing CLIs: only claude installed and ready is healthy', async t => {
  const f = fixture();
  try {
    const claude = connectors.find(entry => entry.id === 'claude')!;
    const codex = connectors.find(entry => entry.id === 'codex')!;
    const agy = connectors.find(entry => entry.id === 'agy')!;
    t.mock.method(claude.connector, 'detect', async () => ({ available: true, exe: 'fake' }));
    for (const entry of [codex, agy])
      t.mock.method(entry.connector, 'detect', async () => ({
        available: false,
        state: 'cli_missing' as const,
        reason: `${entry.id} CLI not found`,
      }));
    for (const entry of [claude, codex, agy])
      t.mock.method(entry.connector, 'models', async () => []);
    const status = await buildHealthStatus(
      [claude, codex, agy],
      readConfig({ AGENTS_JOBS_HOME: f.home })
    );
    assert.equal(status.status, 'healthy');
    assert.equal(status.issues.length, 2);
    assert.ok(status.summary.some(line => line.startsWith('codex: cli_missing')));
  } finally {
    f.cleanup();
  }
});

test('health is degraded when a launchable connector sits beside a signed-out one', async t => {
  const f = fixture();
  try {
    const claude = connectors.find(entry => entry.id === 'claude')!;
    const agy = connectors.find(entry => entry.id === 'agy')!;
    t.mock.method(claude.connector, 'detect', async () => ({ available: true, exe: 'fake' }));
    t.mock.method(agy.connector, 'detect', async () => ({
      available: false,
      state: 'needs_login' as const,
      reason: 'agy is not signed in',
    }));
    t.mock.method(claude.connector, 'models', async () => []);
    t.mock.method(agy.connector, 'models', async () => []);
    const status = await buildHealthStatus([claude, agy], readConfig({ AGENTS_JOBS_HOME: f.home }));
    assert.equal(status.status, 'degraded');
  } finally {
    f.cleanup();
  }
});

test('health is unhealthy with the issue "no connector enabled" when every connector is disabled', async t => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({ connectors: { codex: { enabled: false }, agy: { enabled: false } } })
    );
    const codex = connectors.find(entry => entry.id === 'codex')!;
    const agy = connectors.find(entry => entry.id === 'agy')!;
    for (const entry of [codex, agy]) {
      t.mock.method(entry.connector, 'detect', async () => ({ available: true, exe: 'fake' }));
      t.mock.method(entry.connector, 'models', async () => []);
    }
    const status = await buildHealthStatus([codex, agy], readConfig({ AGENTS_JOBS_HOME: f.home }));
    assert.equal(status.status, 'unhealthy');
    assert.deepEqual(status.issues, ['no connector enabled']);
  } finally {
    f.cleanup();
  }
});

test('health ignores disabled connectors and is unhealthy only when none is launchable', async t => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({ connectors: { agy: { enabled: false } } })
    );
    const codex = connectors.find(entry => entry.id === 'codex')!;
    const agy = connectors.find(entry => entry.id === 'agy')!;
    t.mock.method(agy.connector, 'detect', async () => ({
      available: false,
      state: 'cli_missing' as const,
      reason: 'Antigravity CLI not found',
    }));
    t.mock.method(codex.connector, 'models', async () => []);
    t.mock.method(agy.connector, 'models', async () => []);
    const detect = t.mock.method(codex.connector, 'detect', async () => ({
      available: true,
      exe: 'fake',
    }));
    const config = readConfig({ AGENTS_JOBS_HOME: f.home });
    const ok = await buildHealthStatus([codex, agy], config);
    assert.equal(ok.status, 'healthy');
    assert.deepEqual(ok.issues, []);
    detect.mock.mockImplementation(async () => ({
      available: false,
      state: 'cli_missing' as const,
      reason: 'Codex CLI not found',
    }));
    const none = await buildHealthStatus([codex, agy], config);
    assert.equal(none.status, 'unhealthy');
    assert.equal(none.issues.length, 1);
  } finally {
    f.cleanup();
  }
});

test('health marks a ready connector launchable unless its jobs are disabled', async t => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({ connectors: { agy: { enabled: false } } })
    );
    const codex = connectors.find(entry => entry.id === 'codex')!;
    const agy = connectors.find(entry => entry.id === 'agy')!;
    for (const entry of [codex, agy]) {
      t.mock.method(entry.connector, 'detect', async () => ({ available: true, exe: 'fake' }));
      t.mock.method(entry.connector, 'models', async () => []);
    }
    const status = await buildHealthStatus([codex, agy], readConfig({ AGENTS_JOBS_HOME: f.home }));
    assert.equal((status.connectors.codex as { launchable: boolean }).launchable, true);
    assert.equal((status.connectors.agy as { launchable: boolean }).launchable, false);
    assert.equal(status.status, 'healthy');
    assert.deepEqual(status.summary, ['codex: ready', 'agy: ready']);
  } finally {
    f.cleanup();
  }
});
