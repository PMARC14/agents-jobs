import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  bridgeMcpConfig,
  buildClaudeArgs,
  claudeUserLine,
  createClaudeStdinPlan,
} from './claudeCommandBuilder.js';
import { BRIDGE_TOOLS } from './constants.js';

const base = { mcpConfigPath: '/job/claude-mcp.json' } as const;
const BASE_FLAGS = [
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
];
const RESULT = JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'ok',
  session_id: 's',
});

/** Values following a flag up to the next flag (variadic lists). */
function values(args: string[], flag: string): string[] {
  const i = args.indexOf(flag);
  if (i < 0) return [];
  const out: string[] = [];
  for (let j = i + 1; j < args.length && !args[j].startsWith('--'); j++) out.push(args[j]);
  return out;
}

test('buildClaudeArgs maps each mode', () => {
  for (const mode of ['read', 'write', 'trusted', 'full'] as const) {
    const args = buildClaudeArgs({ ...base, mode });
    assert.deepEqual(args.slice(0, BASE_FLAGS.length), BASE_FLAGS);
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
    assert.equal(args[args.indexOf('--mcp-config') + 1], base.mcpConfigPath);
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), { disableAllHooks: true });
    assert.ok(!args.includes('--no-session-persistence'));
    assert.ok(!args.includes('--resume'));
    assert.ok(!args.includes('--model'));
    assert.ok(!args.includes('--effort'));
    assert.ok(!args.includes('--add-dir'));
  }

  const read = buildClaudeArgs({ ...base, mode: 'read' });
  assert.equal(read[read.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.deepEqual(values(read, '--allowedTools'), [...BRIDGE_TOOLS]);
  assert.deepEqual(values(read, '--disallowedTools'), [
    'Edit',
    'MultiEdit',
    'Write',
    'NotebookEdit',
    'Agent',
    'Task',
    'Bash',
    'PowerShell',
  ]);

  const write = buildClaudeArgs({ ...base, mode: 'write' });
  // No OS sandbox for Claude, so write gets the shell like trusted.
  assert.deepEqual(
    write.slice(write.indexOf('--permission-mode')),
    buildClaudeArgs({ ...base, mode: 'trusted' }).slice(write.indexOf('--permission-mode'))
  );

  const trusted = buildClaudeArgs({ ...base, mode: 'trusted' });
  assert.equal(trusted[trusted.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.ok(!trusted.includes('--disallowedTools'));
  assert.deepEqual(values(trusted, '--allowedTools'), ['Bash', 'PowerShell', ...BRIDGE_TOOLS]);

  const full = buildClaudeArgs({ ...base, mode: 'full' });
  assert.ok(full.includes('--dangerously-skip-permissions'));
  assert.ok(!full.includes('--permission-mode'));
  assert.ok(!full.includes('--allowedTools'));
  assert.ok(!full.includes('--disallowedTools'));
});

test('buildClaudeArgs adds optional flags only when given', () => {
  const args = buildClaudeArgs({
    ...base,
    mode: 'read',
    model: 'opus',
    effort: 'high',
    addDirs: ['/a', '/b'],
    resumeSession: 'abc',
  });
  assert.equal(args[args.indexOf('--model') + 1], 'opus');
  assert.equal(args[args.indexOf('--effort') + 1], 'high');
  assert.equal(args[args.indexOf('--resume') + 1], 'abc');
  const dirs = args.flatMap((a, i) => (a === '--add-dir' ? [args[i + 1]] : []));
  assert.deepEqual(dirs, ['/a', '/b']);
});

test('claudeUserLine is one stream-json user message', () => {
  const line = claudeUserLine('hi "there"\nnow');
  assert.ok(line.endsWith('\n'));
  assert.equal(line.indexOf('\n'), line.length - 1);
  assert.deepEqual(JSON.parse(line), {
    type: 'user',
    message: { role: 'user', content: 'hi "there"\nnow' },
  });
});

test('bridgeMcpConfig contains only agent_bridge', () => {
  const cfg = JSON.parse(
    bridgeMcpConfig({
      nodePath: '/n/node',
      bridgeEntry: '/b/agent-bridge.js',
      home: '/h',
      jobId: 'j1',
    })
  );
  assert.deepEqual(Object.keys(cfg.mcpServers), ['agent_bridge']);
  assert.deepEqual(cfg.mcpServers.agent_bridge, {
    command: '/n/node',
    args: ['/b/agent-bridge.js'],
    env: { AGENTS_JOBS_HOME: '/h', AGENT_JOB_ID: 'j1' },
  });
});

test('stdin plan closes after a result with no pending steer', () => {
  const handler = createClaudeStdinPlan()({ apply() {}, emit() {} });
  assert.equal(handler(JSON.stringify({ type: 'system', subtype: 'init' }), 'stdout'), undefined);
  assert.equal(handler('not json', 'stdout'), undefined);
  assert.equal(handler(RESULT, 'stderr'), undefined);
  assert.deepEqual(handler(RESULT, 'stdout'), { close: true, done: true });
});

test('stdin plan delivers a steer after the running turn', () => {
  const handler = createClaudeStdinPlan()({ apply() {}, emit() {} });
  const steer = handler.onSteer!('x');
  assert.deepEqual(steer, { delivered: 'queued' });
  // Nothing is written until the running turn's result; then the steer goes out
  // without closing stdin, and the steered turn's result closes it.
  assert.deepEqual(handler(RESULT, 'stdout'), { write: claudeUserLine('x') });
  assert.deepEqual(handler(RESULT, 'stdout'), { close: true, done: true });
});

test("stdin plan clears the finished turn's final when it writes the next turn", async () => {
  const events: unknown[] = [];
  const handler = createClaudeStdinPlan()({ apply() {}, emit: event => events.push(event) });
  handler.onSteer!('x');
  handler(RESULT, 'stdout');
  assert.deepEqual(events, []);
  await Promise.resolve();
  assert.deepEqual(events, [{ final: undefined }]);
  handler(RESULT, 'stdout');
  await Promise.resolve();
  assert.equal(events.length, 1);
});

test('stdin plan sends several steers one per turn', () => {
  const handler = createClaudeStdinPlan()({ apply() {}, emit() {} });
  handler.onSteer!('a');
  handler.onSteer!('b');
  assert.deepEqual(handler(RESULT, 'stdout'), { write: claudeUserLine('a') });
  assert.deepEqual(handler(RESULT, 'stdout'), { write: claudeUserLine('b') });
  assert.deepEqual(handler(RESULT, 'stdout'), { close: true, done: true });
});

test('buildClaudeArgs routes prompts to the bridge approve tool with on-request approvals', () => {
  const at = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
  const base = { mcpConfigPath: 'c.json', approvals: 'on-request' as const };
  const read = buildClaudeArgs({ ...base, mode: 'read' });
  assert.equal(at(read, '--permission-prompts'), 'host');
  assert.equal(at(read, '--permission-prompt-tool'), 'mcp__agent_bridge__approve');
  assert.equal(at(read, '--permission-mode'), 'default');
  for (const tool of ['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Agent', 'Bash', 'PowerShell'])
    assert.ok(read.includes(tool), `read mode still denies ${tool}`);
  const write = buildClaudeArgs({ ...base, mode: 'write' });
  assert.equal(at(write, '--permission-mode'), 'acceptEdits');
  assert.ok(!write.includes('--disallowedTools'));
  assert.ok(write.includes('Bash'), 'write mode allows shell');
  const full = buildClaudeArgs({ ...base, mode: 'full' });
  assert.equal(at(full, '--permission-prompts'), 'none');
  assert.ok(!full.includes('--permission-prompt-tool'), 'full mode never prompts');
  assert.equal(
    at(buildClaudeArgs({ mode: 'write', mcpConfigPath: 'c.json' }), '--permission-prompts'),
    'none'
  );
  const env = (approvals?: boolean) =>
    JSON.parse(
      bridgeMcpConfig({ nodePath: 'n', bridgeEntry: 'b', home: 'h', jobId: 'j', approvals })
    ).mcpServers.agent_bridge.env;
  assert.equal(env(true).AGENTS_JOBS_APPROVALS, '1');
  assert.equal(env().AGENTS_JOBS_APPROVALS, undefined);
});

test('stdin plan ignores the synthetic result of a resume task notification', () => {
  const lines = readFileSync(
    new URL(
      '../../../src/connectors/claude/fixtures/claude-resume-notification.ndjson',
      import.meta.url
    ),
    'utf8'
  )
    .trim()
    .split('\n');
  const handler = createClaudeStdinPlan()({ apply() {}, emit() {} });
  assert.deepEqual(
    lines.map(line => handler(line, 'stdout')),
    lines.map(() => undefined)
  );
  assert.deepEqual(handler(RESULT, 'stdout'), { close: true, done: true });
});
