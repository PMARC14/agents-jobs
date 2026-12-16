import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import spawn from 'cross-spawn';
import { fixture, meta } from '../jobs/test-helpers.js';
import { JobStore } from '../jobs/store.js';

const entry = fileURLToPath(new URL('../index.js', import.meta.url));
const installer = resolve('scripts/install-agy-hooks.sh').replace(/\\/g, '/');
const bash =
  process.env.AGENTS_JOBS_BASH ??
  process.env.CLAUDE_CODE_GIT_BASH_PATH ??
  (process.platform === 'win32'
    ? join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/bin/bash.exe')
    : 'bash');

function run(
  command: string,
  args: string[],
  env: Record<string, string | undefined>,
  input: string
) {
  const merged = { ...process.env, ...env };
  for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
  return spawn.sync(command, args, {
    env: merged as NodeJS.ProcessEnv,
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
}

const call = (extra: object = {}) =>
  JSON.stringify({
    toolCall: { name: 'view_file', args: { AbsolutePath: join(process.cwd(), 'x') } },
    ...extra,
  });

test('hook prints nothing for an invalid job ID or a missing job, and denies nothing before ownership is known', () => {
  const f = fixture();
  try {
    for (const id of ['../escape', 'has space', 'no-such-job']) {
      const result = run(
        process.execPath,
        [entry, 'hook', 'agy-pretool'],
        { AGENT_JOB_ID: id, AGENTS_JOBS_HOME: f.home },
        call()
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '', id);
    }
  } finally {
    f.cleanup();
  }
});

test('hook acknowledges each on-request call by conversation ID and step index, before deciding', () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const job = meta(f.home, { connector: 'agy', approvals: 'on-request', state: 'running' });
  store.create(job, 'fake');
  try {
    const env = { AGENT_JOB_ID: job.id, AGENTS_JOBS_HOME: f.home };
    for (const step of [3, 5]) {
      const result = run(
        process.execPath,
        [entry, 'hook', 'agy-pretool'],
        env,
        call({ conversationId: 'conv-9', stepIdx: step })
      );
      assert.equal(result.status, 0, result.stderr);
    }
    // A denied (malformed) call is acknowledged too.
    run(
      process.execPath,
      [entry, 'hook', 'agy-pretool'],
      env,
      JSON.stringify({ conversationId: 'conv-9', stepIdx: 6 })
    );
    const lines = readFileSync(join(store.dir(job.id), 'hook-seen'), 'utf8')
      .split('\n')
      .filter(Boolean);
    assert.deepEqual(lines, ['conv-9:3', 'conv-9:5', 'conv-9:6']);
  } finally {
    f.cleanup();
  }
});

test('installed shim denies only an identified on-request job when the hook cannot load', () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const onRequest = meta(f.home, {
    id: 'job-on-request',
    connector: 'agy',
    approvals: 'on-request',
    state: 'running',
  });
  const never = meta(f.home, {
    id: 'job-never',
    connector: 'agy',
    approvals: 'never',
    state: 'running',
  });
  store.create(onRequest, 'fake');
  store.create(never, 'fake');
  const shim = join(f.home, 'shim', 'agy-pretool.mjs');
  const install = run(
    bash,
    [installer],
    { AGY_HOOKS_CONFIG_PATH: join(f.home, 'hooks.json'), AGY_HOOKS_SHIM_PATH: shim },
    ''
  );
  try {
    assert.equal(install.status, 0, install.stderr);
    // Break the import: point the shim at a module that does not exist.
    const source = readFileSync(shim, 'utf8');
    writeFileSync(
      shim,
      source.replace(/const target = ".*";/, 'const target = "file:///nonexistent/agy-pretool.js";')
    );
    const shimRun = (env: Record<string, string | undefined>) =>
      run(
        process.execPath,
        [shim],
        { AGENT_JOB_ID: undefined, AGENTS_JOBS_HOME: undefined, ...env },
        call()
      );
    const read = meta(f.home, {
      id: 'job-read',
      connector: 'agy',
      mode: 'read',
      approvals: 'never',
      state: 'running',
    });
    store.create(read, 'fake');
    const readCall = (input: string) =>
      run(process.execPath, [shim], { AGENT_JOB_ID: read.id, AGENTS_JOBS_HOME: f.home }, input);
    assert.equal(
      JSON.parse(
        readCall(
          JSON.stringify({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'docs' } } })
        ).stdout
      ).decision,
      'deny',
      'read: other MCP server'
    );
    assert.equal(
      JSON.parse(readCall('not json').stdout).decision,
      'deny',
      'read: unparseable call'
    );
    assert.equal(readCall(call()).stdout, '', 'read: a file read stays no opinion');
    const direct = (name: string) =>
      readCall(JSON.stringify({ toolCall: { name, args: {} } })).stdout;
    assert.equal(
      direct('mcp_agent_bridge_search_files'),
      '',
      'read: bridge search stays no opinion'
    );
    for (const name of [
      'mcp_agent_bridge_search_files_all',
      'mcp_agent_bridge_approve',
      'mcp_docs_search_files',
    ])
      assert.equal(JSON.parse(direct(name)).decision, 'deny', `read: ${name}`);
    // The fallback shim mirrors the hook: read_job only for a job with readableJobs.
    const shimReadJob = JSON.stringify({
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'agent_bridge', ToolName: 'read_job' },
      },
    });
    assert.equal(
      JSON.parse(readCall(shimReadJob).stdout).decision,
      'deny',
      'read: ungranted read_job'
    );
    assert.equal(JSON.parse(direct('mcp_agent_bridge_read_job')).decision, 'deny');
    store.write({ ...store.get(read.id), readableJobs: [read.id] });
    assert.equal(readCall(shimReadJob).stdout, '', 'read: granted read_job stays no opinion');
    assert.equal(direct('mcp_agent_bridge_read_job'), '');
    const denied = shimRun({ AGENT_JOB_ID: onRequest.id, AGENTS_JOBS_HOME: f.home });
    assert.equal(denied.status, 0, denied.stderr);
    assert.equal(JSON.parse(denied.stdout).decision, 'deny');
    assert.match(JSON.parse(denied.stdout).reason, /hook/);
    for (const env of [
      {},
      { AGENT_JOB_ID: never.id, AGENTS_JOBS_HOME: f.home },
      { AGENT_JOB_ID: 'missing-job', AGENTS_JOBS_HOME: f.home },
      { AGENT_JOB_ID: '../x', AGENTS_JOBS_HOME: f.home },
    ]) {
      const result = shimRun(env);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '', JSON.stringify(env));
    }
  } finally {
    f.cleanup();
  }
});

test('read agy jobs are denied MCP calls to servers other than the worker bridge, with or without approvals', () => {
  const f = fixture();
  const store = new JobStore(f.home);
  try {
    const mcp = (server: string, tool = 'search') =>
      JSON.stringify({
        toolCall: { name: 'call_mcp_tool', args: { ServerName: server, ToolName: tool } },
      });
    for (const approvals of ['never', 'on-request'] as const) {
      const job = meta(f.home, {
        id: `read-${approvals}`,
        connector: 'agy',
        mode: 'read',
        approvals,
        state: 'running',
      });
      store.create(job, 'fake');
      const env = { AGENT_JOB_ID: job.id, AGENTS_JOBS_HOME: f.home };
      for (const input of [
        mcp('docs'),
        mcp('agents'),
        JSON.stringify({ toolCall: { name: 'mcp_docs_search', args: {} } }),
      ]) {
        const result = run(process.execPath, [entry, 'hook', 'agy-pretool'], env, input);
        assert.equal(JSON.parse(result.stdout).decision, 'deny', `${approvals}: ${input}`);
      }
      assert.equal(
        JSON.parse(
          run(process.execPath, [entry, 'hook', 'agy-pretool'], env, 'x'.repeat(16)).stdout
        ).decision,
        'deny',
        'unparseable calls are denied in read'
      );
      const direct = (name: string) => JSON.stringify({ toolCall: { name, args: {} } });
      for (const name of [
        'mcp_agent_bridge_docs_search',
        'mcp_agent_bridge_search_files_all',
        'mcp_agent_bridge_approve',
        'mcp_docs_search_files',
      ])
        assert.equal(
          JSON.parse(
            run(process.execPath, [entry, 'hook', 'agy-pretool'], env, direct(name)).stdout
          ).decision,
          'deny',
          `${approvals}: ${name}`
        );
      for (const input of [
        mcp('agent_bridge', 'report_progress'),
        mcp('agent_bridge', 'search_files'),
        direct('mcp__agent_bridge__search_files'),
      ]) {
        // The on-request policy auto-allows only the call_mcp_tool form; the direct name would wait for approval.
        if (approvals === 'on-request' && input.includes('mcp__')) continue;
        const bridge = run(process.execPath, [entry, 'hook', 'agy-pretool'], env, input);
        assert.notEqual(
          bridge.stdout && JSON.parse(bridge.stdout).decision,
          'deny',
          `${approvals}: ${input}`
        );
      }
      // read_job only with a grant, in either argument casing.
      const readJob = JSON.stringify({
        toolCall: {
          name: 'call_mcp_tool',
          args: { serverName: 'agent_bridge', toolName: 'read_job' },
        },
      });
      const ungranted = run(process.execPath, [entry, 'hook', 'agy-pretool'], env, readJob);
      assert.equal(
        JSON.parse(ungranted.stdout).decision,
        'deny',
        `${approvals}: ungranted read_job`
      );
      store.write({ ...store.get(job.id), readableJobs: [job.id] });
      const granted = run(process.execPath, [entry, 'hook', 'agy-pretool'], env, readJob);
      assert.notEqual(
        granted.stdout && JSON.parse(granted.stdout).decision,
        'deny',
        `${approvals}: granted read_job`
      );
    }
    // Write jobs keep the user's servers (no opinion without approvals).
    const write = meta(f.home, {
      id: 'write-never',
      connector: 'agy',
      mode: 'write',
      approvals: 'never',
      state: 'running',
    });
    store.create(write, 'fake');
    assert.equal(
      run(
        process.execPath,
        [entry, 'hook', 'agy-pretool'],
        { AGENT_JOB_ID: write.id, AGENTS_JOBS_HOME: f.home },
        mcp('docs')
      ).stdout,
      ''
    );
  } finally {
    f.cleanup();
  }
});

const mcpCall = JSON.stringify({
  toolCall: { name: 'call_mcp_tool', args: { ServerName: 'docs', ToolName: 'search' } },
});
const corrupt = (store: JobStore, id: string) =>
  writeFileSync(join(store.dir(id), 'meta.json'), '{not json');

test('hook fails closed for an identified job whose metadata cannot be read, and stays silent when the record is absent', () => {
  const f = fixture();
  const store = new JobStore(f.home);
  try {
    for (const [id, mode, approvals] of [
      ['broken-read', 'read', 'never'],
      ['broken-write', 'write', 'never'],
      ['broken-on-request', 'write', 'on-request'],
    ] as const) {
      store.create(
        meta(f.home, { id, connector: 'agy', mode, approvals, state: 'running' }),
        'fake'
      );
      corrupt(store, id);
      const result = run(
        process.execPath,
        [entry, 'hook', 'agy-pretool'],
        { AGENT_JOB_ID: id, AGENTS_JOBS_HOME: f.home },
        mcpCall
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).decision, 'deny', id);
      assert.match(JSON.parse(result.stdout).reason, /cannot read job metadata/, id);
    }
    // An absent record is a stale ID, not a job: no opinion (the existing missing-job case).
    const absent = run(
      process.execPath,
      [entry, 'hook', 'agy-pretool'],
      { AGENT_JOB_ID: 'gone-job', AGENTS_JOBS_HOME: f.home },
      mcpCall
    );
    assert.equal(absent.stdout, '');
  } finally {
    f.cleanup();
  }
});

test('hook fails closed for an identified job when the policy module cannot be imported', () => {
  const f = fixture();
  const store = new JobStore(f.home);
  // A copy of the built hook with its policy module missing, so the lazy `./agy-policy.js` import fails.
  const copy = mkdtempSync(join(tmpdir(), 'hook-copy-'));
  try {
    mkdirSync(join(copy, 'hooks'));
    mkdirSync(join(copy, 'jobs'));
    writeFileSync(join(copy, 'package.json'), '{"type":"module"}');
    writeFileSync(
      join(copy, 'hooks', 'agy-pretool.js'),
      readFileSync(fileURLToPath(new URL('./agy-pretool.js', import.meta.url)))
    );
    writeFileSync(
      join(copy, 'jobs', 'question-claim.js'),
      `export * from ${JSON.stringify(new URL('../jobs/question-claim.js', import.meta.url).href)};`
    );
    writeFileSync(
      join(copy, 'run.mjs'),
      `import { main } from './hooks/agy-pretool.js'; await main();`
    );
    const direct = JSON.stringify({ toolCall: { name: 'view_file', args: {} } });
    for (const [id, mode, approvals] of [
      ['import-read', 'read', 'never'],
      ['import-read-on-request', 'read', 'on-request'],
    ] as const) {
      store.create(
        meta(f.home, { id, connector: 'agy', mode, approvals, state: 'running' }),
        'fake'
      );
      const result = run(
        process.execPath,
        [join(copy, 'run.mjs')],
        { AGENT_JOB_ID: id, AGENTS_JOBS_HOME: f.home },
        direct
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).decision, 'deny', id);
    }
    // A write job never loads the policy module with approvals: never, so it keeps its no-opinion path.
    store.create(
      meta(f.home, {
        id: 'import-write',
        connector: 'agy',
        mode: 'write',
        approvals: 'never',
        state: 'running',
      }),
      'fake'
    );
    assert.equal(
      run(
        process.execPath,
        [join(copy, 'run.mjs')],
        { AGENT_JOB_ID: 'import-write', AGENTS_JOBS_HOME: f.home },
        direct
      ).stdout,
      ''
    );
  } finally {
    rmSync(copy, { recursive: true, force: true });
    f.cleanup();
  }
});

test('installed shim fails closed for an identified job whose metadata is unreadable, and ignores an absent one', () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const shim = join(f.home, 'shim', 'agy-pretool.mjs');
  const install = run(
    bash,
    [installer],
    { AGY_HOOKS_CONFIG_PATH: join(f.home, 'hooks.json'), AGY_HOOKS_SHIM_PATH: shim },
    ''
  );
  try {
    assert.equal(install.status, 0, install.stderr);
    writeFileSync(
      shim,
      readFileSync(shim, 'utf8').replace(
        /const target = ".*";/,
        'const target = "file:///nonexistent/agy-pretool.js";'
      )
    );
    for (const [id, mode] of [
      ['shim-broken-read', 'read'],
      ['shim-broken-write', 'write'],
    ] as const) {
      store.create(
        meta(f.home, { id, connector: 'agy', mode, approvals: 'never', state: 'running' }),
        'fake'
      );
      corrupt(store, id);
      const result = run(
        process.execPath,
        [shim],
        { AGENT_JOB_ID: id, AGENTS_JOBS_HOME: f.home },
        mcpCall
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).decision, 'deny', id);
    }
    assert.equal(
      run(process.execPath, [shim], { AGENT_JOB_ID: 'gone-job', AGENTS_JOBS_HOME: f.home }, mcpCall)
        .stdout,
      ''
    );
  } finally {
    f.cleanup();
  }
});

// Valid JSON that is not a usable job record: the policy cannot be evaluated, so it is denied like an unreadable one.
const badRecords: [string, string][] = [
  ['empty-object', '{}'],
  ['array', '[]'],
  ['null', 'null'],
  [
    'other-id',
    JSON.stringify({ id: 'someone-else', connector: 'agy', mode: 'read', approvals: 'never' }),
  ],
  ['no-mode', JSON.stringify({ id: 'no-mode', connector: 'agy', approvals: 'never' })],
  [
    'numeric-approvals',
    JSON.stringify({ id: 'numeric-approvals', connector: 'agy', mode: 'write', approvals: 1 }),
  ],
];

test('hook and shim deny an identified job whose record is valid JSON but not a job', () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const shim = join(f.home, 'shim', 'agy-pretool.mjs');
  const install = run(
    bash,
    [installer],
    { AGY_HOOKS_CONFIG_PATH: join(f.home, 'hooks.json'), AGY_HOOKS_SHIM_PATH: shim },
    ''
  );
  try {
    assert.equal(install.status, 0, install.stderr);
    writeFileSync(
      shim,
      readFileSync(shim, 'utf8').replace(
        /const target = ".*";/,
        'const target = "file:///nonexistent/agy-pretool.js";'
      )
    );
    for (const [name, text] of badRecords) {
      const id = `bad-${name}`;
      store.create(
        meta(f.home, { id, connector: 'agy', mode: 'write', approvals: 'never', state: 'running' }),
        'fake'
      );
      writeFileSync(
        join(store.dir(id), 'meta.json'),
        text.replace(/"id":"[^"]*"/, m => (name === 'other-id' ? m : `"id":"${id}"`))
      );
      const env = { AGENT_JOB_ID: id, AGENTS_JOBS_HOME: f.home };
      const hook = run(process.execPath, [entry, 'hook', 'agy-pretool'], env, mcpCall);
      assert.equal(JSON.parse(hook.stdout).decision, 'deny', `hook: ${name}`);
      const viaShim = run(process.execPath, [shim], env, mcpCall);
      assert.equal(JSON.parse(viaShim.stdout).decision, 'deny', `shim: ${name}`);
    }
  } finally {
    f.cleanup();
  }
});

test('the shim treats a missing record as stale only while no hook-seen marker exists', () => {
  const f = fixture();
  const shim = join(f.home, 'shim', 'agy-pretool.mjs');
  const install = run(
    bash,
    [installer],
    { AGY_HOOKS_CONFIG_PATH: join(f.home, 'hooks.json'), AGY_HOOKS_SHIM_PATH: shim },
    ''
  );
  try {
    assert.equal(install.status, 0, install.stderr);
    writeFileSync(
      shim,
      readFileSync(shim, 'utf8').replace(
        /const target = ".*";/,
        'const target = "file:///nonexistent/agy-pretool.js";'
      )
    );
    const env = { AGENT_JOB_ID: 'pruned-job', AGENTS_JOBS_HOME: f.home };
    assert.equal(
      run(process.execPath, [shim], env, mcpCall).stdout,
      '',
      'no record and no marker: no opinion'
    );
    mkdirSync(join(f.home, 'jobs', 'pruned-job'), { recursive: true });
    writeFileSync(join(f.home, 'jobs', 'pruned-job', 'hook-seen'), 'c:1\n');
    assert.equal(
      JSON.parse(run(process.execPath, [shim], env, mcpCall).stdout).decision,
      'deny',
      'the hook already ran for this job'
    );
  } finally {
    f.cleanup();
  }
});

test('the installer writes the hook shim owner-only, as the home tightening expects', () => {
  const f = fixture();
  const shim = join(f.home, 'shim', 'agy-pretool.mjs');
  try {
    const install = run(
      bash,
      [installer],
      { AGY_HOOKS_CONFIG_PATH: join(f.home, 'hooks.json'), AGY_HOOKS_SHIM_PATH: shim },
      ''
    );
    assert.equal(install.status, 0, install.stderr);
    // Windows keeps no POSIX mode bits, so the requested mode is also checked in the installer source.
    assert.match(
      readFileSync(installer, 'utf8'),
      /writeFileSync\(shimTemp, shimSource, \{ flag: 'wx', mode: 0o600 \}\)/
    );
    if (process.platform !== 'win32')
      assert.equal(statSync(shim).mode & 0o077, 0, 'no group or other access');
  } finally {
    f.cleanup();
  }
});
