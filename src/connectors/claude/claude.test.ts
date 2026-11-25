import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { JobSpec } from '../../jobs/connector.js';
import { ClaudeConnector } from './claude.js';

const fixture = (name: string) =>
  readFileSync(new URL(`../../../src/connectors/claude/fixtures/${name}`, import.meta.url), 'utf8');
const NOW = Date.parse('2026-11-24T20:00:00Z');

/** A home with one job directory; `finalPath` sits where the job store puts it. */
const withJob = async (body: (home: string, job: JobSpec) => Promise<void> | void) => {
  const home = mkdtempSync(join(tmpdir(), 'claude-connector-'));
  try {
    const dir = join(home, 'jobs', 'job-1');
    mkdirSync(dir, { recursive: true });
    await body(home, {
      id: 'job-1',
      connector: 'claude',
      prompt: 'do the thing',
      cwd: home,
      mode: 'read',
      timeoutMin: 30,
      finalPath: join(dir, 'final.txt'),
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
const make = (home: string, extra: ConstructorParameters<typeof ClaudeConnector>[0] = {}) =>
  new ClaudeConnector({ now: () => NOW, usageCache: { home, onBattery: false }, ...extra });

test('claude: build writes a bridge-only MCP config and maps mode', () =>
  withJob(home => {
    const job = {
      id: 'job-1', connector: 'claude', prompt: 'do the thing', cwd: home, mode: 'write' as const,
      timeoutMin: 30, finalPath: join(home, 'jobs', 'job-1', 'final.txt'), model: 'opus', effort: 'high',
    };
    const built = make(home).build(job);
    const configPath = join(dirname(job.finalPath), 'claude-mcp.json');
    assert.equal(built.exe, 'claude');
    assert.ok(existsSync(configPath));
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(Object.keys(config.mcpServers), ['agent_bridge']);
    assert.equal(config.mcpServers.agent_bridge.env.AGENT_JOB_ID, 'job-1');
    assert.equal(config.mcpServers.agent_bridge.env.AGENTS_JOBS_HOME, home);
    assert.equal(config.mcpServers.agent_bridge.command, process.execPath);
    assert.match(config.mcpServers.agent_bridge.args[0], /agent-bridge\.js$/);
    assert.equal(flag(built.args, '--mcp-config'), configPath);
    assert.ok(built.args.includes('--strict-mcp-config'));
    assert.equal(flag(built.args, '--permission-mode'), 'acceptEdits');
    assert.equal(flag(built.args, '--model'), 'opus');
    assert.equal(flag(built.args, '--effort'), 'high');
    assert.equal(built.args.includes('--resume'), false);
    assert.equal(typeof built.stdinPlan, 'function');
    const line = JSON.parse(built.stdin);
    assert.equal(line.type, 'user');
    assert.match(line.message.content, /^If you need a decision or information from the orchestrator, call `ask_orchestrator`/);
    assert.ok(line.message.content.endsWith('do the thing'));
    assert.ok(built.stdin.endsWith('\n'));
  }));

test('claude: build rewrites the config on resume', () =>
  withJob(home => {
    const job = {
      id: 'job-1', connector: 'claude', prompt: 'again', cwd: home, mode: 'read' as const,
      timeoutMin: 30, finalPath: join(home, 'jobs', 'job-1', 'final.txt'), resumeSession: 'sess-9',
    };
    const connector = make(home);
    const configPath = join(dirname(job.finalPath), 'claude-mcp.json');
    connector.build(job);
    rmSync(configPath);
    const built = connector.build(job);
    assert.ok(existsSync(configPath));
    assert.equal(flag(built.args, '--resume'), 'sess-9');
    assert.equal(flag(built.args, '--model'), 'sonnet');
  }));

test('claude: build passes the worktree git dir as an added directory', () =>
  withJob(home => {
    const job: JobSpec = {
      id: 'job-1', connector: 'claude', prompt: 'p', cwd: home, mode: 'write', timeoutMin: 30,
      finalPath: join(home, 'jobs', 'job-1', 'final.txt'),
      worktree: { root: home, path: home, gitDir: join(home, '.git'), branch: 'b', baseSha: 'abc' },
    };
    assert.equal(flag(make(home).build(job).args, '--add-dir'), join(home, '.git'));
  }));

test('claude: env strips CLAUDE vars and sets AGENT_JOB_ID', () =>
  withJob(home => {
    const saved = { code: process.env.CLAUDECODE, key: process.env.ANTHROPIC_API_KEY, cfg: process.env.CLAUDE_CONFIG_DIR };
    process.env.CLAUDECODE = '1';
    process.env.ANTHROPIC_API_KEY = 'secret';
    process.env.CLAUDE_CONFIG_DIR = 'x';
    try {
      const job: JobSpec = {
        id: 'job-1', connector: 'claude', prompt: 'p', cwd: home, mode: 'read', timeoutMin: 30,
        finalPath: join(home, 'jobs', 'job-1', 'final.txt'),
      };
      const { env } = make(home).build(job);
      assert.equal(env.AGENT_JOB_ID, 'job-1');
      assert.equal(env.AGENTS_JOBS_HOME, home);
      assert.equal(env.CLAUDECODE, undefined);
      assert.equal(env.ANTHROPIC_API_KEY, undefined);
      assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
    } finally {
      for (const [name, value] of [['CLAUDECODE', saved.code], ['ANTHROPIC_API_KEY', saved.key], ['CLAUDE_CONFIG_DIR', saved.cfg]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }));

test('claude: normalizeOptions defaults to sonnet and validates the model and effort', () => {
  const connector = new ClaudeConnector();
  assert.deepEqual(connector.normalizeOptions({}), { model: 'sonnet', effort: undefined });
  assert.deepEqual(connector.normalizeOptions({ model: 'opus', effort: 'max' }), { model: 'opus', effort: 'max' });
  assert.equal(connector.normalizeOptions({ model: 'claude-opus-5-5' }).model, 'claude-opus-5-5');
  assert.throws(() => connector.normalizeOptions({ model: 'gpt-6-astra' }), /claude does not support model: gpt-6-astra.*opus, sonnet, haiku/);
  assert.throws(() => connector.normalizeOptions({ model: 'gemini-4-argon' }), /does not support model/);
  assert.throws(() => connector.normalizeOptions({ effort: 'ultra' }), /does not support effort: ultra/);
  assert.deepEqual(connector.unsupportedOptions, {
    approvals: ['on-request'], transport: ['app-server'], effort: ['ultra'],
  });
});

test('claude: quotaPauseScope is claude for every model', () => {
  const connector = new ClaudeConnector();
  assert.equal(connector.quotaPauseScope('claude-opus-5-5'), 'claude');
  assert.equal(connector.quotaPauseScope('haiku'), 'claude');
  assert.equal(connector.quotaPauseScope(), 'claude');
});

test('claude: validateLaunch rejects on-request approvals', () => {
  const connector = new ClaudeConnector();
  assert.throws(
    () => connector.validateLaunch({ approvals: 'on-request' }),
    /approvals.*later version.*mode write or trusted/i
  );
  connector.validateLaunch({ approvals: 'never' });
  connector.validateLaunch({});
});

test('claude: capabilities, resume command and sandbox dirs', () => {
  const connector = new ClaudeConnector();
  assert.equal(connector.id, 'claude');
  assert.deepEqual(connector.capabilities, { steering: 'next-turn', approvals: 'none', resume: true });
  assert.equal(connector.defaultTransport, 'exec');
  assert.equal(connector.resumeCommand('abc'), 'claude --resume abc');
  assert.deepEqual(connector.sandboxDirs({ worktree: undefined } as JobSpec), []);
});

test('claude: detect reports cli_missing when claude --version fails', () =>
  withJob(async home => {
    let probed = false;
    const connector = make(home, {
      executeCmd: async () => { throw new Error('ENOENT'); },
      runUsage: async () => { probed = true; return ''; },
    });
    const result = await connector.detect();
    assert.equal(result.available, false);
    assert.equal(result.state, 'cli_missing');
    assert.equal(probed, false);
  }));

test('claude: detect reports needs_login when the usage probe says not logged in', () =>
  withJob(async home => {
    const connector = make(home, {
      executeCmd: async () => '2.1.5 (Claude Code)\n',
      runUsage: async () => JSON.stringify({ type: 'result', is_error: true, result: 'Invalid API key · Please run /login' }),
    });
    const result = await connector.detect({ explicit: true });
    assert.equal(result.available, false);
    assert.equal(result.state, 'needs_login');
    assert.match(result.reason ?? '', /not signed in/);
  }));

test('claude: detect is available when the probe parses, and an unrelated probe failure fails open', () =>
  withJob(async home => {
    const good = make(home, {
      executeCmd: async (command, args) => {
        assert.deepEqual([command, ...args], ['claude', '--version']);
        return '2.1.5 (Claude Code)\n';
      },
      runUsage: async () => fixture('claude-usage.txt'),
    });
    assert.deepEqual(await good.detect(), { available: true, version: '2.1.5 (Claude Code)', exe: 'claude' });
    assert.equal(await good.usagePercent('opus'), 66);
    const other = mkdtempSync(join(tmpdir(), 'claude-connector-'));
    try {
      const flaky = make(other, {
        executeCmd: async () => '2.1.5 (Claude Code)',
        runUsage: async () => 'network unreachable',
      });
      assert.equal((await flaky.detect()).available, true);
      assert.equal(await flaky.usagePercent(), undefined);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  }));

test('claude: health lists the model aliases', () =>
  withJob(async home => {
    const connector = make(home, {
      executeCmd: async () => '2.1.5 (Claude Code)',
      runUsage: async () => fixture('claude-usage.txt'),
    });
    const health = await connector.health();
    assert.equal(health.available, true);
    assert.deepEqual(health.models, ['opus', 'sonnet', 'haiku']);
  }));

test('claude: usage reports both windows from the shared cache', () =>
  withJob(async home => {
    const connector = make(home, { runUsage: async () => fixture('claude-usage.txt') });
    const usage = await connector.usage({ explicit: true });
    assert.equal(usage.available, true);
    assert.equal(usage.fiveHour?.usedPercent, 28);
    assert.equal(usage.weekly?.usedPercent, 66);
    await connector.refreshUsage();
  }));

test('claude: parse records a live rate-limit event in the shared cache and flags only rejection', () =>
  withJob(home => {
    const connector = make(home);
    const warning = connector.parse(fixture('claude-rate-limit-warning.json').trim(), 'stdout');
    assert.equal(warning, null);
    const cache = JSON.parse(readFileSync(join(home, 'cache', 'claude-usage.json'), 'utf8'));
    assert.equal(cache.takenAt, NOW);
    assert.ok(cache.parsed.fiveHour || cache.parsed.weekly);
    const rejected = connector.parse(fixture('claude-rate-limit-rejected.json').trim(), 'stdout');
    assert.ok(rejected?.usageLimit);
    assert.equal(connector.isNoise(fixture('claude-rate-limit-warning.json').trim()), true);
    assert.equal(connector.isNoise('{"type":"assistant"}'), false);
  }));
