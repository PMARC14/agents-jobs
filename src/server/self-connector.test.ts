import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hiddenToolsFor, selfConnectorOf } from './self-connector.js';

const prefixOf = (id: string) => ({ claude: 'claude', codex: 'codex', agy: 'agy' } as Record<string, string>)[id];

test('a client is matched to its own connector by the name it sends', () => {
  assert.equal(selfConnectorOf('claude-code'), 'claude');
  assert.equal(selfConnectorOf('Claude Code'), 'claude');
  assert.equal(selfConnectorOf('codex'), 'codex');
  assert.equal(selfConnectorOf('codex-tui'), 'codex');
  assert.equal(selfConnectorOf('antigravity-client'), 'agy');
  assert.equal(selfConnectorOf('agy'), 'agy');
  assert.equal(selfConnectorOf('other-client'), undefined);
  assert.equal(selfConnectorOf(undefined), undefined);
});

test('a client does not see its own connector unless showSelfConnector is set', () => {
  assert.deepEqual([...hiddenToolsFor('claude-code', prefixOf, false)].sort(), ['claude_agent', 'claude_usage']);
  assert.deepEqual([...hiddenToolsFor('antigravity-client', prefixOf, false)].sort(), ['agy_agent', 'agy_usage']);
  assert.deepEqual([...hiddenToolsFor('claude-code', prefixOf, true)], [], 'shown for testing');
  assert.deepEqual([...hiddenToolsFor('some-other-client', prefixOf, false)], [], 'other clients see every connector');
});
