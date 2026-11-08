import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUsageTool } from './usage.js';
import type { ConnectorEntry } from '../connectors/index.js';

test('usage preserves unavailable reports and explicit cache recovery without an authentication preflight', async () => {
  let reads = 0;
  const entry = {
    id: 'test-usage', prefix: 'test', unsupported: {},
    connector: { async detect() { throw new Error('Usage must probe its own shared cache'); } },
    async usage(args: { refresh: boolean; tallies: boolean }) {
      reads++;
      assert.deepEqual(args, { refresh: true, tallies: true });
      return { available: false, reason: 'CLI unavailable or not signed in' };
    },
  } as unknown as ConnectorEntry;
  const tool = createUsageTool(entry);
  const result = JSON.parse(await tool.execute({ refresh: true, tallies: true }) as string);
  assert.equal(result.available, false);
  assert.match(result.reason, /unavailable/);
  assert.equal(reads, 1);
});
