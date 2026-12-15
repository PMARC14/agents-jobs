import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUsageTool } from './usage.js';
import type { ConnectorEntry } from '../connectors/index.js';
import { CodexConnector } from '../connectors/codex/codex.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, meta } from '../jobs/test-helpers.js';
import { JobStore } from '../jobs/store.js';

test('usage preserves unavailable reports and explicit cache recovery without an authentication preflight', async () => {
  let reads = 0;
  const entry = {
    id: 'test-usage',
    prefix: 'test',
    unsupported: {},
    connector: {
      async detect() {
        throw new Error('Usage must probe its own shared cache');
      },
    },
    async usage(args: { refresh: boolean; tallies: boolean }) {
      reads++;
      assert.deepEqual(
        args,
        { refresh: false, tallies: false },
        'refresh is gone; tallies is agy-only'
      );
      return { available: false, reason: 'CLI unavailable or not signed in' };
    },
  } as unknown as ConnectorEntry;
  const tool = createUsageTool(entry);
  const result = JSON.parse((await tool.execute({ refresh: true, tallies: true })) as string);
  assert.equal(result.available, false);
  assert.match(result.reason, /unavailable/);
  assert.equal(reads, 1);
});

test('usage scheduling reports active pool counts without estimating costs', async () => {
  const f = fixture();
  const previous = process.env.AGENTS_JOBS_HOME;
  process.env.AGENTS_JOBS_HOME = f.home;
  try {
    writeFileSync(
      join(f.home, 'models.json'),
      JSON.stringify({ pools: { codex: { models: ['gpt-*'], windows: ['5h', 'weekly'] } } })
    );
    const store = new JobStore(f.home);
    store.create(
      meta(f.home, { id: 'active', state: 'running', usage: { pools: ['codex'] } }),
      'task'
    );
    store.create(
      meta(f.home, { id: 'paused', state: 'paused', usage: { pools: ['codex'] } }),
      'task'
    );
    const entry: ConnectorEntry = {
      id: 'codex',
      prefix: 'codex',
      connector: new CodexConnector(),
      unsupported: {},
      async usage() {
        return { available: true };
      },
    };
    const report = JSON.parse(
      (await createUsageTool(entry, undefined, f.config).execute({})) as string
    );
    assert.deepEqual(
      report.scheduling.windows.map((w: any) => w.activeJobs),
      [1, 1]
    );
    assert.deepEqual(Object.keys(report.scheduling.windows[0]).sort(), [
      'activeJobs',
      'observed',
      'pool',
      'window',
    ]);
    assert.match(report.scheduling.warnings.join(' '), /no usage snapshot/);
  } finally {
    if (previous === undefined) delete process.env.AGENTS_JOBS_HOME;
    else process.env.AGENTS_JOBS_HOME = previous;
    f.cleanup();
  }
});

test("usage reports configured pools that match the connector's registry models, beside its declared pools", async () => {
  const f = fixture();
  const previous = process.env.AGENTS_JOBS_HOME;
  process.env.AGENTS_JOBS_HOME = f.home;
  try {
    writeFileSync(
      join(f.home, 'models.json'),
      JSON.stringify({
        pools: {
          local: { models: ['llama-*'], windows: ['5h'] },
          other: { models: ['mistral-*'], windows: ['5h'] },
          'codex-lab': { models: ['gpt-lab-*'], windows: ['weekly'] },
        },
        categories: { light: { codex: 'llama-3', effort: 'low' } },
      })
    );
    const entry: ConnectorEntry = {
      id: 'codex',
      prefix: 'codex',
      connector: new CodexConnector(),
      unsupported: {},
      async usage() {
        return { available: true };
      },
    };
    const report = JSON.parse(
      (await createUsageTool(entry, undefined, f.config).execute({})) as string
    );
    assert.deepEqual(
      report.scheduling.windows.map((w: any) => `${w.pool} ${w.window}`),
      ['local 5h', 'codex-lab weekly', 'codex 5h', 'codex weekly']
    );
    assert.equal(report.scheduling.windows[0].observed.state, 'unavailable');
  } finally {
    if (previous === undefined) delete process.env.AGENTS_JOBS_HOME;
    else process.env.AGENTS_JOBS_HOME = previous;
    f.cleanup();
  }
});
