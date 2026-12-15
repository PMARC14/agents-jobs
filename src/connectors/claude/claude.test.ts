import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
      id: 'job-1',
      connector: 'claude',
      prompt: 'do the thing',
      cwd: home,
      mode: 'write' as const,
      timeoutMin: 30,
      finalPath: join(home, 'jobs', 'job-1', 'final.txt'),
      model: 'opus',
      effort: 'high',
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
    assert.match(
      line.message.content,
      /^If you need a decision or information from the orchestrator, call `ask_orchestrator`/
    );
    assert.ok(line.message.content.endsWith('do the thing'));
    assert.ok(built.stdin.endsWith('\n'));
  }));

test('claude: build rewrites the config on resume', () =>
  withJob(home => {
    const job = {
      id: 'job-1',
      connector: 'claude',
      prompt: 'again',
      cwd: home,
      mode: 'read' as const,
      timeoutMin: 30,
      finalPath: join(home, 'jobs', 'job-1', 'final.txt'),
      resumeSession: 'sess-9',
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
      id: 'job-1',
      connector: 'claude',
      prompt: 'p',
      cwd: home,
      mode: 'write',
      timeoutMin: 30,
      finalPath: join(home, 'jobs', 'job-1', 'final.txt'),
      worktree: { root: home, path: home, gitDir: join(home, '.git'), branch: 'b', baseSha: 'abc' },
    };
    assert.equal(flag(make(home).build(job).args, '--add-dir'), join(home, '.git'));
  }));

test('claude: env keeps auth and config vars, drops nested-session markers, and sets AGENT_JOB_ID', () =>
  withJob(home => {
    const planted: Record<string, string> = {
      ANTHROPIC_API_KEY: 'k',
      ANTHROPIC_AUTH_TOKEN: 't',
      ANTHROPIC_BASE_URL: 'http://gw',
      CLAUDE_CONFIG_DIR: 'x',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_USE_VERTEX: '1',
      ANTHROPIC_VERTEX_PROJECT_ID: 'p',
      CLOUD_ML_REGION: 'r',
      AWS_REGION: 'us-east-1',
      AWS_PROFILE: 'prof',
      CLAUDE_CODE_GIT_BASH_PATH: 'C:/bash.exe',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CODE_SSE_PORT: '1234',
      CLAUDE_CODE_SESSION_ID: 's',
      CLAUDE_CODE_CHILD_SESSION: '1',
      GH_TOKEN: 'ghp_planted',
      IS_SANDBOX: '1',
    };
    const saved = Object.fromEntries(Object.keys(planted).map(name => [name, process.env[name]]));
    Object.assign(process.env, planted);
    try {
      const job: JobSpec = {
        id: 'job-1',
        connector: 'claude',
        prompt: 'p',
        cwd: home,
        mode: 'read',
        timeoutMin: 30,
        finalPath: join(home, 'jobs', 'job-1', 'final.txt'),
      };
      const { env } = make(home).build(job);
      assert.equal(env.AGENT_JOB_ID, 'job-1');
      assert.equal(env.AGENTS_JOBS_HOME, home);
      for (const name of [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'ANTHROPIC_BASE_URL',
        'CLAUDE_CONFIG_DIR',
        'CLAUDE_CODE_USE_BEDROCK',
        'CLAUDE_CODE_USE_VERTEX',
        'ANTHROPIC_VERTEX_PROJECT_ID',
        'CLOUD_ML_REGION',
        'AWS_REGION',
        'AWS_PROFILE',
        'CLAUDE_CODE_GIT_BASH_PATH',
        'IS_SANDBOX',
      ])
        assert.equal(env[name], planted[name], name);
      for (const name of [
        'CLAUDECODE',
        'CLAUDE_CODE_ENTRYPOINT',
        'CLAUDE_CODE_SSE_PORT',
        'CLAUDE_CODE_SESSION_ID',
        'CLAUDE_CODE_CHILD_SESSION',
        'GH_TOKEN',
      ])
        assert.equal(env[name], undefined, name);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }));

test('claude: normalizeOptions defaults to sonnet and validates the model and effort', () => {
  const connector = new ClaudeConnector();
  assert.deepEqual(connector.normalizeOptions({}), { model: 'sonnet', effort: undefined });
  assert.deepEqual(connector.normalizeOptions({ model: 'opus', effort: 'max' }), {
    model: 'opus',
    effort: 'max',
  });
  assert.equal(connector.normalizeOptions({ model: 'claude-opus-5-5' }).model, 'claude-opus-5-5');
  // Any CLI alias, suffix or full ID passes; the CLI rejects unknown models.
  for (const model of [
    'opusplan',
    'sonnet[1m]',
    'opus[1m]',
    'best',
    'claude-sonnet-4-5@20250929',
    'anthropic.claude-3:0',
  ])
    assert.equal(connector.normalizeOptions({ model }).model, model);
  // Other vendors' models are rejected with a clear message.
  for (const model of ['gpt-6-astra', 'GPT-6.2-sol', 'gemini-4-neon', 'Gemini-4-hydrogen-medium'])
    assert.throws(
      () => connector.normalizeOptions({ model }),
      new RegExp(
        `claude cannot run ${model.replace(/\./g, '\\.')}; omit model or use opus/sonnet/haiku or a claude-\\* id`
      ),
      model
    );
  // Anything that could be read as a flag, or is not one plain token, is rejected.
  for (const model of [
    '',
    '-p',
    '--dangerously-skip-permissions',
    'two words',
    'a;b',
    'opus\n',
    '$(x)',
    '[1m]',
    '.hidden',
  ])
    assert.throws(
      () => connector.normalizeOptions({ model }),
      /claude does not support model: .*alias|claude does not support model/,
      model
    );
  assert.throws(() => connector.normalizeOptions({ model: '-p' }), /opus, sonnet, haiku/);
  assert.throws(
    () => connector.normalizeOptions({ effort: 'ultra' }),
    /does not support effort: ultra/
  );
  assert.deepEqual(connector.unsupportedOptions, {
    transport: ['app-server'],
    effort: ['ultra'],
  });
});

test('claude: quotaPauseScope is claude for every model', () => {
  const connector = new ClaudeConnector();
  assert.equal(connector.quotaPauseScope('claude-opus-5-5'), 'claude');
  assert.equal(connector.quotaPauseScope('haiku'), 'claude');
  assert.equal(connector.quotaPauseScope(), 'claude');
});

test('claude: validateLaunch accepts on-request approvals with a positive timeout', () => {
  const connector = new ClaudeConnector();
  connector.validateLaunch({ approvals: 'on-request' });
  connector.validateLaunch({ approvals: 'on-request', approvalTimeoutMin: 5 });
  assert.throws(
    () => connector.validateLaunch({ approvals: 'on-request', approvalTimeoutMin: 0 }),
    /positive/
  );
  assert.equal(connector.approvalMailbox, true);
  connector.validateLaunch({ approvals: 'never' });
  connector.validateLaunch({});
});

test('claude: capabilities, resume command and sandbox dirs', () => {
  const connector = new ClaudeConnector();
  assert.equal(connector.id, 'claude');
  assert.deepEqual(connector.capabilities, {
    steering: 'next-turn',
    approvals: 'native',
    resume: true,
  });
  assert.equal(connector.defaultTransport, 'exec');
  assert.equal(connector.resumeCommand('abc'), 'claude --resume abc');
  assert.deepEqual(connector.sandboxDirs({ worktree: undefined } as JobSpec), []);
});

test('claude: detect reports cli_missing when claude --version fails', () =>
  withJob(async home => {
    let probed = false;
    const connector = make(home, {
      executeCmd: async () => {
        throw new Error('ENOENT');
      },
      runUsage: async () => {
        probed = true;
        return '';
      },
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
      runUsage: async () =>
        JSON.stringify({
          type: 'result',
          is_error: true,
          result: 'Invalid API key · Please run /login',
        }),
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
    assert.deepEqual(await good.detect(), {
      available: true,
      version: '2.1.5 (Claude Code)',
      exe: 'claude',
    });
    const other = mkdtempSync(join(tmpdir(), 'claude-connector-'));
    try {
      const flaky = make(other, {
        executeCmd: async () => '2.1.5 (Claude Code)',
        runUsage: async () => 'network unreachable',
      });
      assert.equal((await flaky.detect()).available, true);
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
    assert.deepEqual(health.models, ['fable', 'opus', 'sonnet', 'haiku']);
  }));

test('claude: usage reports both windows from the shared cache', () =>
  withJob(async home => {
    const connector = make(home, { runUsage: async () => fixture('claude-usage.txt') });
    const usage = await connector.usage({ explicit: true });
    assert.equal(usage.available, true);
    assert.equal(usage.fiveHour?.usedPercent, 25);
    assert.equal(usage.weekly?.usedPercent, 60);
    await connector.refreshUsage();
  }));

const limitResult = (text: string) =>
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: true,
    result: text,
    session_id: 's',
  });
const writeUsageCache = (home: string, parsed: unknown) => {
  mkdirSync(join(home, 'cache'), { recursive: true });
  writeFileSync(
    join(home, 'cache', 'claude-usage.json'),
    JSON.stringify({ takenAt: NOW, ok: true, raw: null, parsed })
  );
};
const window = (usedPercent: number, resetsAt: number) => ({
  usedPercent,
  resetsAt,
  resetAtIso: '',
  resetIn: '',
});
const RESET = NOW / 1000 + 3600;

test('claude: a result limit without a reset takes the exact reset of an exhausted cached window', () =>
  withJob(home => {
    writeUsageCache(home, { fiveHour: window(100, RESET), weekly: window(100, RESET + 7200) });
    const event = make(home).parse(limitResult('API Error: rate limit exceeded'), 'stdout');
    assert.equal(event?.error, 'API Error: rate limit exceeded');
    assert.deepEqual(event?.usageLimit, { resetAt: (RESET + 7200) * 1000 });
  }));

test('claude: a rejected event followed by its limit result keeps the exact reset', () =>
  withJob(home => {
    const connector = make(home);
    const rejected = connector.parse(fixture('claude-rate-limit-rejected.json').trim(), 'stdout');
    assert.ok(rejected?.usageLimit?.resetAt);
    const result = connector.parse(limitResult('Claude usage limit reached'), 'stdout');
    assert.equal(result?.usageLimit?.resetAt, rejected.usageLimit!.resetAt);
  }));

test('claude: a result limit with no exhausted window is a plain error, not a pause', () =>
  withJob(home => {
    writeUsageCache(home, { fiveHour: window(40, RESET), weekly: window(99, RESET) });
    const event = make(home).parse(limitResult('API Error: rate limit exceeded'), 'stdout');
    assert.equal(event?.error, 'API Error: rate limit exceeded');
    assert.equal('usageLimit' in (event ?? {}), false);
    // An exhausted window whose reset already passed is stale, so it does not count either.
    writeUsageCache(home, { fiveHour: window(100, NOW / 1000 - 60) });
    assert.equal(
      make(home).parse(limitResult('API Error: rate limit exceeded'), 'stdout')?.usageLimit,
      undefined
    );
  }));

test('claude: a result limit with no usage cache is a plain error, not a pause', () =>
  withJob(home => {
    const event = make(home).parse(limitResult('API Error: rate limit exceeded'), 'stdout');
    assert.equal(event?.error, 'API Error: rate limit exceeded');
    assert.equal('usageLimit' in (event ?? {}), false);
  }));

test('claude: a limit that already has a reset is unchanged', () =>
  withJob(home => {
    writeUsageCache(home, { fiveHour: window(100, RESET) });
    const event = make(home).parse(limitResult('Claude usage limit reached|1795594200'), 'stdout');
    assert.deepEqual(event?.usageLimit, { resetAt: 1795594200 * 1000 });
  }));

test('claude: build fails clearly when the agent bridge is not built', () =>
  withJob((home, job) => {
    const connector = make(home, { bridgeEntry: join(home, 'missing', 'agent-bridge.js') });
    assert.throws(() => connector.build(job), /agent bridge.*missing.*npm run build/s);
    assert.equal(existsSync(join(dirname(job.finalPath), 'claude-mcp.json')), false);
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
