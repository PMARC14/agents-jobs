import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { workerEnv } from './worker-env.js';
import { readConfig } from './config.js';
import { JobManager } from './manager.js';
import { fixture, fakeConnector } from './test-helpers.js';
import { AgyConnector } from '../connectors/agy/agy.js';
import { CodexConnector } from '../connectors/codex/codex.js';
import type { JobSpec } from './connector.js';
import { ClaudeConnector } from '../connectors/claude/claude.js';
import { agyUsageEnv } from '../connectors/agy/agyUsage.js';
import { codexUsageEnv } from '../connectors/codex/codexUsage.js';

const VENDOR_VARS = {
  OPENAI_API_KEY: 'sk-openai-planted',
  OPENAI_BASE_URL: 'https://planted.example/v1',
  CODEX_API_KEY: 'codex-planted',
  CODEX_HOME: '/planted/codex-home',
  CODEX_CA_CERTIFICATE: '/planted/ca.pem',
  GEMINI_API_KEY: 'gem-planted',
  AGY_ADC_AUTH: '1',
  GOOGLE_API_KEY: 'google-planted',
  GOOGLE_APPLICATION_CREDENTIALS: '/planted/adc.json',
  GOOGLE_CLOUD_PROJECT: 'planted-project',
  GOOGLE_CLOUD_LOCATION: 'planted-region',
  GOOGLE_GENAI_USE_VERTEXAI: 'true',
} as const;
type VendorVar = keyof typeof VENDOR_VARS;
const CODEX_VARS = (Object.keys(VENDOR_VARS) as VendorVar[]).filter(name =>
  /^(CODEX|OPENAI)_/.test(name)
);
const AGY_VARS = (Object.keys(VENDOR_VARS) as VendorVar[]).filter(name =>
  /^(GEMINI|GOOGLE|AGY)_/.test(name)
);

/** Sets the vendor credential variables on process.env for the callback, then restores them. */
async function withVendorVars<T>(run: () => T | Promise<T>): Promise<T> {
  const previous = Object.fromEntries(
    Object.keys(VENDOR_VARS).map(name => [name, process.env[name]])
  );
  Object.assign(process.env, VENDOR_VARS);
  try {
    return await run();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function assertOnly(env: NodeJS.ProcessEnv, kept: VendorVar[], who: string) {
  for (const name of Object.keys(VENDOR_VARS) as VendorVar[]) {
    if (kept.includes(name)) assert.equal(env[name], VENDOR_VARS[name], `${who} keeps ${name}`);
    else assert.equal(env[name], undefined, `${who} drops ${name}`);
  }
}

test('workerEnv keeps default allowlist and prefixes and drops host secrets and denied vars', () => {
  const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
  const base: NodeJS.ProcessEnv = {
    [pathKey]: '/usr/bin:/bin',
    SystemRoot: 'C:\\Windows',
    TEMP: '/tmp',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    XDG_CONFIG_HOME: '/home/user/.config',
    FNM_DIR: '/home/user/.local/share/fnm',
    NVM_DIR: '/home/user/.nvm',
    FNM_MULTISHELL_PATH: '/run/user/1000/fnm_multishells/1',
    http_proxy: 'http://proxy:8080',
    HTTPS_PROXY: 'https://proxy:8443',
    OPENAI_API_KEY: 'sk-openai',
    GEMINI_API_KEY: 'gem-key',
    GH_TOKEN: 'ghp_secret',
    AWS_SECRET_ACCESS_KEY: 'aws_secret',
    ANTHROPIC_API_KEY: 'sk-ant-secret',
    CLAUDE_CODE_X: '1',
    CLAUDECODE: '1',
    GIT_DIR: '/evil/.git',
    GIT_WORK_TREE: '/evil',
    npm_config_token: 'npm-secret',
    npm_lifecycle_event: 'test',
    npm_package_name: 'agents-jobs',
  };

  const env = workerEnv(base, {});
  assert.equal(env[pathKey], '/usr/bin:/bin');
  if (process.platform === 'win32') {
    assert.equal('PATH' in env, false, 'preserves original Path casing on Windows');
  }
  assert.equal(env.SystemRoot, 'C:\\Windows');
  assert.equal(env.TEMP, '/tmp');
  assert.equal(env.LANG, 'en_US.UTF-8');
  assert.equal(env.LC_ALL, 'en_US.UTF-8');
  assert.equal(env.XDG_CONFIG_HOME, '/home/user/.config');
  assert.equal(env.FNM_DIR, '/home/user/.local/share/fnm');
  assert.equal(env.NVM_DIR, '/home/user/.nvm');
  assert.equal(env.FNM_MULTISHELL_PATH, undefined);
  assert.equal(env.http_proxy, 'http://proxy:8080');
  assert.equal(env.HTTPS_PROXY, 'https://proxy:8443');

  for (const dropped of [
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'GH_TOKEN',
    'AWS_SECRET_ACCESS_KEY',
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_X',
    'CLAUDECODE',
    'GIT_DIR',
    'GIT_WORK_TREE',
    'npm_config_token',
    'npm_lifecycle_event',
    'npm_package_name',
  ]) {
    assert.equal(env[dropped], undefined, `expected ${dropped} to be dropped`);
  }
});

test('workerEnv passthrough names and prefixes beat the denied prefixes, and only for the caller that passes them', () => {
  const base: NodeJS.ProcessEnv = {
    PATH: '/bin',
    ANTHROPIC_API_KEY: 'k',
    ANTHROPIC_BASE_URL: 'u',
    CLAUDE_CONFIG_DIR: 'c',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_SSE_PORT: '9',
    GIT_DIR: '/g',
    GH_TOKEN: 't',
  };
  const passthrough = ['ANTHROPIC_*', 'CLAUDE_CODE_USE_*', 'CLAUDE_CONFIG_DIR'];
  const env = workerEnv(base, {}, [], passthrough);
  assert.equal(env.ANTHROPIC_API_KEY, 'k');
  assert.equal(env.ANTHROPIC_BASE_URL, 'u');
  assert.equal(env.CLAUDE_CONFIG_DIR, 'c');
  assert.equal(env.CLAUDE_CODE_USE_BEDROCK, '1');
  for (const name of [
    'CLAUDECODE',
    'CLAUDE_CODE_ENTRYPOINT',
    'CLAUDE_CODE_SSE_PORT',
    'GIT_DIR',
    'GH_TOKEN',
  ])
    assert.equal(env[name], undefined, name);
  const plain = workerEnv(base, {}, []);
  for (const name of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_CODE_USE_BEDROCK',
  ])
    assert.equal(plain[name], undefined, name);
});

test('workerEnv matches case-insensitively on Windows while preserving key spelling', () => {
  if (process.platform !== 'win32') return;
  const env = workerEnv(
    {
      pAtH: 'C:\\Tools',
      lc_ctype: 'C.UTF-8',
      xdg_cache_home: 'C:\\cache',
      claude_session: 'nope',
      git_dir: 'C:\\nope',
      NPM_CONFIG_AUTH: 'nope',
    },
    {}
  );
  assert.equal(env.pAtH, 'C:\\Tools');
  assert.equal(env.lc_ctype, 'C.UTF-8');
  assert.equal(env.xdg_cache_home, 'C:\\cache');
  assert.equal(env.claude_session, undefined);
  assert.equal(env.git_dir, undefined);
  assert.equal(env.NPM_CONFIG_AUTH, undefined);
});

test('workerEnv adds config and AGENTS_JOBS_WORKER_ENV_ALLOW extras, while denied prefixes still win', () => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({
        workerEnv: {
          allow: [
            'CUSTOM_CFG_VAR',
            'ANTHROPIC_API_KEY',
            'GIT_DIR',
            'CLAUDE_CODE_X',
            'npm_config_x',
          ],
        },
      })
    );
    const cfg = readConfig({ AGENTS_JOBS_HOME: f.home });
    assert.deepEqual(cfg.workerEnv?.allow, [
      'CUSTOM_CFG_VAR',
      'ANTHROPIC_API_KEY',
      'GIT_DIR',
      'CLAUDE_CODE_X',
      'npm_config_x',
    ]);

    const base: NodeJS.ProcessEnv = {
      PATH: '/bin',
      AGENTS_JOBS_HOME: f.home,
      AGENTS_JOBS_WORKER_ENV_ALLOW: 'CUSTOM_ENV_VAR, CLAUDECODE , GIT_WORK_TREE, npm_package_ver',
      CUSTOM_CFG_VAR: 'from-config',
      CUSTOM_ENV_VAR: 'from-env',
      UNLISTED_SECRET: 'nope',
      ANTHROPIC_API_KEY: 'denied',
      GIT_DIR: 'denied',
      GIT_WORK_TREE: 'denied',
      CLAUDE_CODE_X: 'denied',
      CLAUDECODE: 'denied',
      npm_config_x: 'denied',
      npm_package_ver: 'denied',
    };

    for (const env of [workerEnv(base, {}, cfg.workerEnv?.allow), workerEnv(base, {})]) {
      assert.equal(env.CUSTOM_CFG_VAR, 'from-config');
      assert.equal(env.CUSTOM_ENV_VAR, 'from-env');
      assert.equal(env.UNLISTED_SECRET, undefined);
      assert.equal(env.AGENTS_JOBS_WORKER_ENV_ALLOW, undefined);
      assert.equal(env.ANTHROPIC_API_KEY, undefined);
      assert.equal(env.GIT_DIR, undefined);
      assert.equal(env.GIT_WORK_TREE, undefined);
      assert.equal(env.CLAUDE_CODE_X, undefined);
      assert.equal(env.CLAUDECODE, undefined);
      assert.equal(env.npm_config_x, undefined);
      assert.equal(env.npm_package_ver, undefined);
    }
  } finally {
    f.cleanup();
  }
});

test('workerEnv ignores invalid config and applies extra last', () => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({ workerEnv: { allow: 'not-array' } })
    );
    assert.equal(readConfig({ AGENTS_JOBS_HOME: f.home }).workerEnv, undefined);

    writeFileSync(join(f.home, 'config.json'), JSON.stringify({ workerEnv: 'bad' }));
    assert.equal(readConfig({ AGENTS_JOBS_HOME: f.home }).workerEnv, undefined);

    writeFileSync(join(f.home, 'config.json'), '{ malformed json');
    const env = workerEnv(
      { PATH: '/bin', AGENTS_JOBS_HOME: f.home, GH_TOKEN: 'secret' },
      { AGENT_JOB_ID: 'job-1', AGENTS_JOBS_HOME: '/override', GIT_LFS_SKIP_SMUDGE: '1' }
    );
    assert.equal(env.PATH, '/bin');
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.AGENT_JOB_ID, 'job-1');
    assert.equal(env.AGENTS_JOBS_HOME, '/override');
    assert.equal(env.GIT_LFS_SKIP_SMUDGE, '1');
  } finally {
    f.cleanup();
  }
});

test('agy and codex build envs drop planted host secrets', () => {
  const f = fixture();
  const prevSecret = process.env.PLANTED_WORKER_SECRET;
  const prevGh = process.env.GH_TOKEN;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  process.env.PLANTED_WORKER_SECRET = 'top-secret-value';
  process.env.GH_TOKEN = 'ghp_planted';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-planted';
  try {
    const job: JobSpec = {
      id: 'env-test-job',
      connector: 'agy',
      prompt: 'hi',
      cwd: f.home,
      mode: 'read',
      timeoutMin: 10,
      finalPath: join(f.home, 'jobs', 'env-test-job', 'final.txt'),
    };
    const agy = new AgyConnector({ mcpConfigPath: join(f.home, 'absent-mcp.json') });
    const agyBuilt = agy.build(job);
    assert.equal(agyBuilt.env.PLANTED_WORKER_SECRET, undefined);
    assert.equal(agyBuilt.env.GH_TOKEN, undefined);
    assert.equal(agyBuilt.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(agyBuilt.env.AGENT_JOB_ID, job.id);
    assert.equal(agyBuilt.env.AGENTS_JOBS_HOME, f.home);

    const codex = new CodexConnector(undefined, () => ({
      resolved: true,
      command: '/fake/codex.exe',
      source: 'explicit-path' as const,
      searchedPaths: [],
    }));
    for (const transport of ['exec', 'app-server'] as const) {
      const codexBuilt = codex.build({ ...job, connector: 'codex', transport });
      assert.equal(codexBuilt.env.PLANTED_WORKER_SECRET, undefined);
      assert.equal(codexBuilt.env.GH_TOKEN, undefined);
      assert.equal(codexBuilt.env.ANTHROPIC_API_KEY, undefined);
    }
  } finally {
    if (prevSecret === undefined) delete process.env.PLANTED_WORKER_SECRET;
    else process.env.PLANTED_WORKER_SECRET = prevSecret;
    if (prevGh === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = prevGh;
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
    f.cleanup();
  }
});

test('verify command does not see a planted host secret', async () => {
  const f = fixture();
  const prevSecret = process.env.PLANTED_VERIFY_SECRET;
  const prevGh = process.env.GH_TOKEN;
  process.env.PLANTED_VERIFY_SECRET = 'verify-secret-123';
  process.env.GH_TOKEN = 'ghp_verify_secret';
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const job = await manager.start({
      prompt: 'test',
      cwd: f.home,
      mode: 'trusted',
      verify: 'printf "secret=[%s] gh=[%s]\\n" "${PLANTED_VERIFY_SECRET:-}" "${GH_TOKEN:-}"',
      verifyTimeoutMin: 1,
    });
    const result = await manager.watch(job.jobId, 20);
    assert.equal(result.state, 'completed');
    assert.equal(result.verify?.passed, true);
    const verifyOut = (await manager.read(job.jobId, 'verify')).text;
    assert.match(verifyOut, /secret=\[\] gh=\[\]/);
    assert.doesNotMatch(verifyOut, /verify-secret-123/);
    assert.doesNotMatch(verifyOut, /ghp_verify_secret/);
  } finally {
    await manager.dispose();
    if (prevSecret === undefined) delete process.env.PLANTED_VERIFY_SECRET;
    else process.env.PLANTED_VERIFY_SECRET = prevSecret;
    if (prevGh === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = prevGh;
    f.cleanup();
  }
});

test('each connector gets only its own vendor credentials', async () => {
  const f = fixture();
  try {
    await withVendorVars(() => {
      const job: JobSpec = {
        id: 'creds-job',
        connector: 'agy',
        prompt: 'hi',
        cwd: f.home,
        mode: 'read',
        timeoutMin: 10,
        finalPath: join(f.home, 'jobs', 'creds-job', 'final.txt'),
      };
      const agy = new AgyConnector({ mcpConfigPath: join(f.home, 'absent-mcp.json') });
      assertOnly(agy.build(job).env, AGY_VARS, 'agy worker');
      const codex = new CodexConnector(undefined, () => ({
        resolved: true,
        command: '/fake/codex.exe',
        source: 'explicit-path' as const,
        searchedPaths: [],
      }));
      for (const transport of ['exec', 'app-server'] as const)
        assertOnly(
          codex.build({ ...job, connector: 'codex', transport }).env,
          CODEX_VARS,
          `codex ${transport} worker`
        );
      const claude = new ClaudeConnector({ bridgeEntry: f.script });
      assertOnly(claude.build({ ...job, connector: 'claude' }).env!, [], 'claude worker');
      assertOnly(agyUsageEnv(), AGY_VARS, 'agy usage probe');
      assertOnly(codexUsageEnv(), CODEX_VARS, 'codex usage probe');
      assert.equal(agyUsageEnv().AGENTS_JOBS_PROBE, '1');
      assert.equal(codexUsageEnv().AGENTS_JOBS_PROBE, '1');
    });
  } finally {
    f.cleanup();
  }
});

test('verify command sees no vendor credentials', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await withVendorVars(async () => {
      const job = await manager.start({
        prompt: 'test',
        cwd: f.home,
        mode: 'trusted',
        verify:
          'printf "o=[%s] g=[%s] c=[%s]\\n" "${OPENAI_API_KEY:-}" "${GEMINI_API_KEY:-}" "${CODEX_HOME:-}"',
        verifyTimeoutMin: 1,
      });
      const result = await manager.watch(job.jobId, 20);
      assert.equal(result.verify?.passed, true);
      assert.match((await manager.read(job.jobId, 'verify')).text, /o=\[\] g=\[\] c=\[\]/);
    });
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('vendor helper processes receive the connector environment and resolve CLI shims', async () => {
  const f = fixture();
  const isWindows = process.platform === 'win32';
  const pathKey =
    Object.keys(process.env).find(key =>
      isWindows ? key.toLowerCase() === 'path' : key === 'PATH'
    ) ?? 'PATH';
  const previous = {
    [pathKey]: process.env[pathKey],
    CODEX_CLI_PATH: process.env.CODEX_CLI_PATH,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  };
  const log = join(f.home, 'helper-env.ndjson');
  try {
    process.env[pathKey] = f.home;
    process.env.ANTHROPIC_API_KEY = 'planted-anthropic';
    for (const name of ['overridden-codex', 'agy', 'claude']) {
      const exe = join(f.home, name + (isWindows ? '.cmd' : ''));
      const body = `const args = process.argv.slice(2);
const names = ${JSON.stringify([...Object.keys(VENDOR_VARS), 'ANTHROPIC_API_KEY', 'AGENTS_JOBS_PROBE', 'MSYS_NO_PATHCONV'])};
const env = Object.fromEntries(names.map(name => [name, process.env[name]]));
const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path');
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ name: ${JSON.stringify(name)}, args, env, pathKey, path: process.env[pathKey] }) + '\\n');
if (args[0] === 'models') console.log('fake-model\\tFake model');
else if (args[0] === 'debug') console.log('["fake-model"]');
else console.log('0.171.0');`;
      if (isWindows) {
        writeFileSync(join(f.home, name + '.cjs'), body);
        writeFileSync(exe, `@"${process.execPath}" "%~dp0${name}.cjs" %*\r\n`);
      } else {
        writeFileSync(exe, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
      }
      if (name === 'overridden-codex') process.env.CODEX_CLI_PATH = exe;
    }
    await withVendorVars(async () => {
      const codex = new CodexConnector(undefined, undefined, undefined, {
        home: f.home,
        live: async () => undefined,
      });
      const agy = new AgyConnector({ usageCache: { home: f.home }, runUsage: async () => '' });
      const claude = new ClaudeConnector({
        usageCache: { home: f.home },
        runUsage: async () => '',
      });
      assert.equal((await codex.detect()).available, true);
      assert.deepEqual(await codex.models(), ['fake-model']);
      assert.equal((await agy.detect()).available, true);
      assert.deepEqual(await agy.models(), ['fake-model']);
      assert.equal((await claude.detect()).available, true);
      const calls = readFileSync(log, 'utf8')
        .trim()
        .split(/\r?\n/)
        .map(line => JSON.parse(line));
      assert.deepEqual(
        calls.map(call => [call.name, ...call.args]),
        [
          ['overridden-codex', '--version'],
          ['overridden-codex', 'debug', 'models'],
          ['agy', '--version'],
          ['agy', 'models'],
          ['claude', '--version'],
        ]
      );
      for (const call of calls) {
        assertOnly(
          call.env,
          call.name === 'overridden-codex' ? CODEX_VARS : call.name === 'agy' ? AGY_VARS : [],
          call.name
        );
        assert.equal(
          call.env.ANTHROPIC_API_KEY,
          call.name === 'claude' ? 'planted-anthropic' : undefined
        );
        assert.equal(call.env.AGENTS_JOBS_PROBE, '1');
        assert.equal(call.pathKey, pathKey);
        if (call.name === 'claude') assert.equal(call.env.MSYS_NO_PATHCONV, '1');
        if (call.name === 'overridden-codex')
          assert.ok(call.path.split(delimiter).includes(dirname(process.execPath)));
      }
    });
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    f.cleanup();
  }
});
