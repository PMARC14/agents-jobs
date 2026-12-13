import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hiddenToolsFor, selfConnectorOf } from './self-connector.js';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startupConfig } from '../jobs/config.js';

const prefixOf = (id: string) => ({ claude: 'claude', codex: 'codex', agy: 'agy' } as Record<string, string>)[id];

test('a client is matched to its own connector by the name it sends', () => {
  assert.equal(selfConnectorOf('claude-code'), 'claude');
  assert.equal(selfConnectorOf('Claude Code'), 'claude');
  assert.equal(selfConnectorOf('codex'), 'codex');
  assert.equal(selfConnectorOf('codex-tui'), 'codex');
  assert.equal(selfConnectorOf('antigravity-client'), 'agy');
  assert.equal(selfConnectorOf('agy'), 'agy');
  assert.equal(selfConnectorOf('hotline'), undefined);
  assert.equal(selfConnectorOf(undefined), undefined);
});

test('a client does not see its own connector unless showSelfConnector is set', () => {
  assert.deepEqual([...hiddenToolsFor('claude-code', prefixOf, false)].sort(), ['claude_agent', 'claude_usage']);
  assert.deepEqual([...hiddenToolsFor('antigravity-client', prefixOf, false)].sort(), ['agy_agent', 'agy_usage']);
  assert.deepEqual([...hiddenToolsFor('claude-code', prefixOf, true)], [], 'shown for testing');
  assert.deepEqual([...hiddenToolsFor('some-other-client', prefixOf, false)], [], 'other clients see every connector');
});

test('connector hiding uses the startup configuration, so a broken config.json cannot fail calls', () => {
  const home = process.env.AGENTS_JOBS_HOME!;
  const file = join(home, 'config.json');
  const snapshot = startupConfig(); // taken at startup, before the edit
  mkdirSync(home, { recursive: true });
  const before = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  try {
    writeFileSync(file, '{"showSelfConnector": tr'); // partly written
    assert.deepEqual([...hiddenToolsFor('claude-code', prefixOf)].sort(), snapshot.showSelfConnector ? [] : ['claude_agent', 'claude_usage']);
    writeFileSync(file, JSON.stringify({ showSelfConnector: !snapshot.showSelfConnector })); // a valid edit waits for a restart
    assert.equal(hiddenToolsFor('claude-code', prefixOf).size, snapshot.showSelfConnector ? 0 : 2);
  } finally {
    if (before === undefined) rmSync(file, { force: true });
    else writeFileSync(file, before);
  }
});
