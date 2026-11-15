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
    assert.deepEqual(status.agyCli, {
      available: true,
      exe: 'fake-agy',
      version: 'fake-version',
      capabilities: connector.capabilities,
      installed: true,
      authenticated: true,
      models: ['fake-model-id'],
      reviewModel: 'custom-review',
      defaultModel: 'custom-default',
      jobsEnabled: false,
    });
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
      assert.ok(failed.structuredContent.agyCli);
      assert.ok(failed.structuredContent.codexCli);
      assert.equal((failed.structuredContent.issues as string[]).length, 2);
    }
  } finally {
    f.cleanup();
  }
});
