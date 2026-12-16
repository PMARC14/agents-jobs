import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientNameForRequest, hiddenToolsFor, selfConnectorOf } from './self-connector.js';
import { execFileSync } from 'node:child_process';
import { fixture } from '../jobs/test-helpers.js';

const prefixOf = (id: string) =>
  (({ claude: 'claude', codex: 'codex', agy: 'agy' }) as Record<string, string>)[id];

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

test('a request is identified only by its own dialect', () => {
  const modern = (name?: string) => ({
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    ...(name ? { 'io.modelcontextprotocol/clientInfo': { name, version: '1' } } : {}),
  });
  const claudeInfo = {
    'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '1' },
  };
  // 2025: the client that initialized, whatever _meta says.
  assert.equal(clientNameForRequest(claudeInfo, 'codex'), 'codex');
  assert.equal(clientNameForRequest(undefined, 'codex'), 'codex');
  assert.equal(
    clientNameForRequest(
      { ...claudeInfo, 'io.modelcontextprotocol/protocolVersion': '2025-11-25' },
      'codex'
    ),
    'codex'
  );
  // 2026-07-28: only the request's clientInfo, with no fallback to initialize.
  assert.equal(clientNameForRequest(modern('claude-code'), 'codex'), 'claude-code');
  assert.equal(clientNameForRequest(modern(), 'codex'), undefined);
});

test('a client does not see its own connector unless showSelfConnector is set', () => {
  assert.deepEqual([...hiddenToolsFor('claude-code', prefixOf, false)].sort(), [
    'claude_agent',
    'claude_usage',
  ]);
  assert.deepEqual([...hiddenToolsFor('antigravity-client', prefixOf, false)].sort(), [
    'agy_agent',
    'agy_usage',
  ]);
  assert.deepEqual([...hiddenToolsFor('claude-code', prefixOf, true)], [], 'shown for testing');
  assert.deepEqual(
    [...hiddenToolsFor('some-other-client', prefixOf, false)],
    [],
    'other clients see every connector'
  );
});

test('connector hiding uses the startup configuration, so a broken config.json cannot fail calls', () => {
  // A child process with its own isolated home, so the ambient config is never touched.
  const f = fixture();
  try {
    const script = `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const { startupConfig } = await import(${JSON.stringify(new URL('../jobs/config.js', import.meta.url).href)});
      const { hiddenToolsFor } = await import(${JSON.stringify(new URL('./self-connector.js', import.meta.url).href)});
      const prefixOf = id => id;
      const file = join(process.env.AGENTS_JOBS_HOME, 'config.json');
      const startup = startupConfig();
      const seen = [];
      writeFileSync(file, '{"showSelfConnector": tr'); // partly written
      seen.push([...hiddenToolsFor('claude-code', prefixOf)].sort());
      writeFileSync(file, JSON.stringify({ showSelfConnector: true })); // a valid edit waits for a restart
      seen.push([...hiddenToolsFor('claude-code', prefixOf)].sort());
      console.log(JSON.stringify({ show: startup.showSelfConnector ?? false, seen }));
    `;
    const out = JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, AGENTS_JOBS_HOME: f.home },
        encoding: 'utf8',
      })
    );
    assert.equal(out.show, false);
    assert.deepEqual(out.seen, [
      ['claude_agent', 'claude_usage'],
      ['claude_agent', 'claude_usage'],
    ]);
  } finally {
    f.cleanup();
  }
});
