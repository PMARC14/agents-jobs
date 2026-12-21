import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import spawn from 'cross-spawn';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';
import { JobManager, groupByParent } from './manager.js';
import { JobStore } from './store.js';
import { registerJobTools, type JobTool } from './tools.js';
import { createBridge } from '../bridge/agent-bridge.js';
import { hiddenToolsFor, isReadOnlyClient } from '../server/self-connector.js';
import { readConfig } from './config.js';
import { codexBridge } from '../connectors/codex/codexBridge.js';
import { buildClaudeArgs } from '../connectors/claude/claudeCommandBuilder.js';
import { classifyAgyCall, isOtherMcpCall } from '../hooks/agy-policy.js';
import { textPatch } from './job-view.js';
import { expireQuestion } from './question-expiry.js';

const SECRET = 'SENTINEL-do-not-leak';
const prefixOf = (id: string) => id;
const CONTROL = ['agent_answer', 'agent_message', 'agent_pr_feedback', 'agent_retry', 'agent_stop'];

/** A finished job with a sentinel in every file read_job must never return. */
function seedJob(store: JobStore, home: string, id: string, extra: Record<string, unknown> = {}) {
  store.create(
    meta(home, { id, state: 'completed', label: `label-${id}`, ...extra }),
    `prompt ${SECRET}`
  );
  for (const name of ['stdout', 'stderr', 'reasoning', 'notes'] as const)
    writeFileSync(store.path(id, name), `${name} ${SECRET}\n`);
  writeFileSync(store.path(id, 'final'), 'final answer');
}

async function bridgePeer(home: string, id: string) {
  const server = createBridge(home, id);
  const client = new Client({ name: 'worker', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return {
    client,
    read: async (args: Record<string, unknown>) =>
      (await client.callTool({ name: 'read_job', arguments: args })) as {
        isError?: boolean;
        content: { text: string }[];
      },
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test('read-only clients lose launch, steer and stop tools; other clients keep them', () => {
  assert.equal(isReadOnlyClient('Viewer', ['viewer']), true);
  assert.equal(isReadOnlyClient('viewer-2', ['viewer']), false);
  assert.equal(isReadOnlyClient(undefined, ['viewer']), false);
  const hidden = hiddenToolsFor('viewer', prefixOf, false, ['VIEWER'], ['codex', 'agy', 'claude']);
  assert.deepEqual(
    [...hidden].sort(),
    ['agy_agent', 'claude_agent', 'codex_agent', ...CONTROL].sort()
  );
  // Self-connector hiding still applies on top: Claude Code read-only also loses claude_usage.
  assert.deepEqual(
    [
      ...hiddenToolsFor('claude-code', prefixOf, false, ['claude-code'], ['codex', 'claude']),
    ].sort(),
    ['claude_agent', 'claude_usage', 'codex_agent', ...CONTROL].sort()
  );
  assert.deepEqual([...hiddenToolsFor('other', prefixOf, false, ['viewer'], ['codex'])], []);
  const f = fixture();
  try {
    writeFileSync(join(f.home, 'config.json'), JSON.stringify({ readOnlyClients: 'viewer' }));
    assert.throws(() => readConfig({ AGENTS_JOBS_HOME: f.home }), /readOnlyClients/);
  } finally {
    f.cleanup();
  }
});

test('the server hides and refuses control tools for a client named in readOnlyClients', async () => {
  const f = fixture();
  writeFileSync(
    join(f.home, 'config.json'),
    JSON.stringify({ wakeHold: false, readOnlyClients: ['Viewer-Test'] })
  );
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    AGENTS_JOBS_HOME: f.home,
    CODEX_CLI_PATH: join(f.home, 'missing-codex'),
    PATH: f.home,
  };
  delete env.AGENT_JOB_ID;
  delete env.AGENTS_JOBS_ALLOW_NESTED;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../index.js', import.meta.url))],
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'viewer-test', version: '1' });
  try {
    await client.connect(transport);
    const names = (await client.listTools()).tools.map(tool => tool.name);
    for (const name of ['codex_agent', 'agy_agent', 'claude_agent', ...CONTROL])
      assert.ok(!names.includes(name), `${name} is hidden`);
    for (const name of [
      'agent_status',
      'agent_list',
      'agent_read',
      'agent_follow',
      'agent_collect',
      'codex_usage',
    ])
      assert.ok(names.includes(name), `${name} stays visible`);
    for (const name of ['agent_stop', 'agent_pr_feedback', 'codex_agent']) {
      const refused = (await client
        .callTool({
          name,
          arguments: {
            jobId: 'x',
            pr: 'https://github.com/acme/widgets/pull/1',
            prompt: 'x',
            cwd: f.home,
          },
        })
        .catch((error: Error) => ({ isError: true, content: [{ text: error.message }] }))) as {
        isError?: boolean;
        content: { text: string }[];
      };
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /readOnlyClients/);
    }
    // health reports the hidden tools for this client.
    const health = (await client.callTool({ name: 'health', arguments: {} })) as {
      content: { text: string }[];
    };
    const reported = JSON.parse(health.content[0].text).client;
    assert.equal(reported.name, 'viewer-test');
    for (const name of ['codex_agent', ...CONTROL]) assert.ok(reported.hiddenTools.includes(name));
  } finally {
    await client.close();
    f.cleanup();
  }
});

test('a legacy read-only client is refused before it sends notifications/initialized', async () => {
  const f = fixture();
  writeFileSync(
    join(f.home, 'config.json'),
    JSON.stringify({ wakeHold: false, readOnlyClients: ['early-viewer'] })
  );
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    AGENTS_JOBS_HOME: f.home,
    CODEX_CLI_PATH: join(f.home, 'missing-codex'),
    PATH: f.home,
  };
  delete env.AGENT_JOB_ID;
  delete env.AGENTS_JOBS_ALLOW_NESTED;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../index.js', import.meta.url))], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffer = '';
  const replies = new Map<number, any>();
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', chunk => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.id !== undefined) replies.set(message.id, message);
    }
  });
  const request = async (id: number, method: string, params: object) => {
    child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    await until(() => replies.has(id), method);
    return replies.get(id);
  };
  try {
    await request(1, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'early-viewer', version: '1' },
    });
    // No notifications/initialized: the initialize name still applies.
    const names = (await request(2, 'tools/list', {})).result.tools.map((t: any) => t.name);
    assert.ok(!names.includes('agent_stop') && !names.includes('codex_agent'));
    const refused = await request(3, 'tools/call', {
      name: 'agent_stop',
      arguments: { jobId: 'x' },
    });
    assert.match(
      refused.error?.message ?? refused.result?.content?.[0]?.text ?? '',
      /readOnlyClients/
    );
  } finally {
    child.kill();
    await new Promise(done => child.once('close', done));
    f.cleanup();
  }
});

test('readableJobs is validated at launch, persisted, and inherited by follow-ups', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  const registry: JobTool[] = [];
  registerJobTools(
    Object.assign(registry, { some: registry.some.bind(registry) }),
    'codex',
    manager
  );
  const launch = registry.find(tool => tool.name === 'codex_agent')!;
  try {
    seedJob(manager.store, f.home, 'target');
    await assert.rejects(
      launch.execute({
        prompt: 'x',
        cwd: f.home,
        readableJobs: Array.from({ length: 11 }, (_, i) => `job-${i}`),
      }),
      /10/
    );
    await assert.rejects(
      launch.execute({ prompt: 'x', cwd: f.home, readableJobs: ['missing-job'] }),
      /Unknown jobId: missing-job/
    );
    await assert.rejects(
      launch.execute({ prompt: 'x', cwd: f.home, readableJobs: ['../escape'] }),
      /Invalid jobId/
    );
    const { jobId } = JSON.parse(
      await launch.execute({ prompt: 'x', cwd: f.home, readableJobs: ['target', 'target'] })
    );
    assert.deepEqual(manager.store.get(jobId).readableJobs, ['target']);
    await until(() => manager.store.get(jobId).state === 'completed');
    const followUp = await manager.send(jobId, 'again');
    assert.deepEqual(manager.store.get(followUp.jobId).readableJobs, ['target']);
    await until(() => manager.store.get(followUp.jobId).state === 'completed');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('read_job is offered only with a grant, rechecks it on every call and leaks no prompt or output', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  seedJob(store, f.home, 'target');
  seedJob(store, f.home, 'other');
  const big = 'x'.repeat(30000);
  writeFileSync(store.path('target', 'final'), big);
  writeFileSync(
    store.path('target', 'patch'),
    [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      'diff --git a/logo.png b/logo.png',
      'GIT binary patch',
      'literal 12',
      'zcmZ?wbhEHbWMp7ucmKcu0Nz;wb^rhX',
      '',
    ].join('\n')
  );
  store.create(meta(f.home, { id: 'worker', state: 'running' }), 'worker prompt');
  const ungranted = await bridgePeer(f.home, 'worker');
  try {
    const tools = (await ungranted.client.listTools()).tools.map(tool => tool.name);
    assert.ok(!tools.includes('read_job'), 'not offered without a grant');
    await assert.rejects(ungranted.read({ jobId: 'target', what: 'final' }), /grant/);
  } finally {
    await ungranted.close();
  }
  store.write({ ...store.get('worker'), readableJobs: ['target'] });
  const p = await bridgePeer(f.home, 'worker');
  try {
    assert.ok((await p.client.listTools()).tools.some(tool => tool.name === 'read_job'));
    const outputs: string[] = [];
    for (const what of ['status', 'stat', 'patch', 'final']) {
      const reply = await p.read({ jobId: 'target', what });
      assert.ok(!reply.isError, what);
      const body = JSON.parse(reply.content[0].text);
      assert.equal(body.untrustedJobData, true);
      assert.ok(body.text.length <= 20000);
      outputs.push(reply.content[0].text);
    }
    const final = JSON.parse(outputs[3]);
    assert.equal(final.text.length, 20000);
    assert.equal(final.total, 30000);
    assert.equal(final.nextOffset, 20000);
    const patch = JSON.parse(outputs[2]).text;
    assert.match(patch, /\+new/);
    assert.match(patch, /Binary file logo\.png changed \(new size 12 bytes\)/);
    assert.doesNotMatch(patch, /zcmZ|GIT binary patch/, 'binary hunks are stripped');
    assert.match(JSON.parse(outputs[1]).text, /1\t1\tsrc\/a\.ts/);
    const one = JSON.parse(
      (await p.read({ jobId: 'target', what: 'patch', file: 'src/a.ts' })).content[0].text
    );
    assert.equal(one.file, 'src/a.ts');
    for (const text of outputs) assert.ok(!text.includes(SECRET), 'no prompt or raw output');
    // Prompts and raw output are not selectable at all.
    for (const what of ['prompt', 'stdout', 'stderr', 'reasoning', 'notes']) {
      const reply = await p.read({ jobId: 'target', what });
      assert.equal(reply.isError, true);
      assert.ok(!reply.content[0].text.includes(SECRET));
    }
    const refused = await p.read({ jobId: 'other', what: 'status' });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /not readable/);
    // The grant is re-read on every call: dropping it revokes access at once.
    store.write({ ...store.get('worker'), readableJobs: ['other'] });
    assert.equal((await p.read({ jobId: 'target', what: 'status' })).isError, true);
    assert.ok(!(await p.read({ jobId: 'other', what: 'status' })).isError);
    store.write({ ...store.get('worker'), readableJobs: undefined });
    await assert.rejects(p.read({ jobId: 'other', what: 'status' }), /grant/);
  } finally {
    await p.close();
    f.cleanup();
  }
});

test('textPatch keeps text hunks and replaces binary ones with a note', () => {
  const out = textPatch(
    'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/b.bin b/b.bin\nBinary files a/b.bin and b/b.bin differ\n'
  );
  assert.match(out, /^diff --git a\/a b\/a\n[\s\S]*\+y\nBinary file b\.bin changed\n/);
});

test('the read_job allowlists follow the grant in every connector', () => {
  const f = fixture();
  try {
    const job = {
      ...meta(f.home, { id: 'w' }),
      prompt: 'go',
    };
    const bridgePath = fileURLToPath(new URL('../bridge/agent-bridge.js', import.meta.url));
    const plain = codexBridge(job, bridgePath);
    const granted = codexBridge({ ...job, readableJobs: ['t1'] }, bridgePath);
    assert.ok(!JSON.stringify(plain.config).includes('read_job'));
    assert.ok(!plain.prompt.includes('read_job'));
    const server = (granted.config as any).mcp_servers.agent_bridge;
    assert.ok(server.enabled_tools.includes('read_job'));
    assert.equal(server.tools.read_job.approval_mode, 'approve');
    assert.ok(granted.args.some(arg => arg.startsWith('mcp_servers.agent_bridge.tools.read_job')));
    assert.match(granted.prompt, /read_job[\s\S]*t1/);

    const allowed = (args: string[]) => {
      const i = args.indexOf('--allowedTools');
      return i === -1 ? [] : args.slice(i + 1).filter(arg => arg.startsWith('mcp__'));
    };
    for (const mode of ['read', 'write'] as const) {
      const base = { mode, mcpConfigPath: 'x.json' };
      assert.ok(!allowed(buildClaudeArgs(base)).includes('mcp__agent_bridge__read_job'));
      assert.ok(
        allowed(buildClaudeArgs({ ...base, readJob: true })).includes('mcp__agent_bridge__read_job')
      );
    }

    const call = {
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'agent_bridge', ToolName: 'read_job' },
      },
    };
    assert.equal(classifyAgyCall({ ...job, mode: 'write' }, call).allowed, false);
    assert.equal(
      classifyAgyCall({ ...job, mode: 'write', readableJobs: ['t1'] }, call).allowed,
      true
    );
    assert.equal(isOtherMcpCall('mcp_agent_bridge_read_job', {}), true);
    assert.equal(isOtherMcpCall('mcp_agent_bridge_read_job', {}, true), false);
  } finally {
    f.cleanup();
  }
});

test('a nested server stamps its job as parentJobId; list groups children and status names them', async () => {
  const f = fixture();
  f.config.maxJobs = 4;
  const manager = new JobManager(fakeConnector(f.script), f.config);
  const registry: JobTool[] = [];
  registerJobTools(
    Object.assign(registry, { some: registry.some.bind(registry) }),
    'codex',
    manager,
    {
      parentJobId: 'parent',
    }
  );
  const launch = registry.find(tool => tool.name === 'codex_agent')!;
  try {
    seedJob(manager.store, f.home, 'parent');
    const { jobId: child } = JSON.parse(
      await launch.execute({ prompt: 'x', cwd: f.home, label: 'kid' })
    );
    assert.equal(manager.store.get(child).parentJobId, 'parent');
    // An unknown parent (another home, a pruned job) is not stamped.
    const orphan = await manager.start({ prompt: 'x', cwd: f.home, parentJobId: 'nope' });
    assert.equal(manager.store.get(orphan.jobId).parentJobId, undefined);
    await until(() =>
      [child, orphan.jobId].every(id => manager.store.get(id).state === 'completed')
    );
    const list = (await manager.list()) as { jobId: string; parentJobId?: string }[];
    const at = (id: string) => list.findIndex(entry => entry.jobId === id);
    assert.equal(at(child), at('parent') + 1, 'a child is listed right after its parent');
    assert.equal(list[at(child)].parentJobId, 'parent');
    const status = (await manager.status('parent')) as { children?: unknown[] };
    assert.deepEqual(status.children, [{ jobId: child, label: 'kid', state: 'completed' }]);
    assert.equal(((await manager.status(child)) as any).parentJobId, 'parent');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('groupByParent survives parent cycles and missing parents', () => {
  const job = (id: string, parentJobId?: string) => ({ id, parentJobId }) as any;
  const grouped = groupByParent([job('a', 'b'), job('b', 'a'), job('c', 'gone'), job('d', 'd')]);
  assert.deepEqual(grouped.map(entry => entry.id).sort(), ['a', 'b', 'c', 'd']);
});

test('agent_stop cascade stops live descendants first, then the job', async () => {
  const f = fixture();
  f.config.maxJobs = 4;
  const manager = new JobManager(fakeConnector(f.script), f.config);
  const registry: JobTool[] = [];
  registerJobTools(
    Object.assign(registry, { some: registry.some.bind(registry) }),
    'codex',
    manager
  );
  const stop = registry.find(tool => tool.name === 'agent_stop')!;
  const gate = join(f.home, 'never');
  const prompt = JSON.stringify({ gate });
  try {
    const parent = await manager.start({ prompt, cwd: f.home });
    const child = await manager.start({ prompt, cwd: f.home, parentJobId: parent.jobId });
    const grandchild = await manager.start({ prompt, cwd: f.home, parentJobId: child.jobId });
    seedJob(manager.store, f.home, 'done-child', { parentJobId: parent.jobId });
    // A cycle in stored records must not loop.
    seedJob(manager.store, f.home, 'cyc-a', { parentJobId: 'cyc-b' });
    seedJob(manager.store, f.home, 'cyc-b', { parentJobId: 'cyc-a' });
    assert.deepEqual(manager.liveDescendants('cyc-a'), []);
    await until(() =>
      [parent, child, grandchild].every(j => manager.store.get(j.jobId).state === 'running')
    );
    assert.deepEqual(manager.liveDescendants(parent.jobId), [grandchild.jobId, child.jobId]);
    const out = JSON.parse(await stop.execute({ jobId: parent.jobId, cascade: true }));
    assert.deepEqual(
      out.cascade.map((entry: { jobId: string }) => entry.jobId),
      [grandchild.jobId, child.jobId]
    );
    for (const id of [parent.jobId, child.jobId, grandchild.jobId])
      assert.equal(manager.store.get(id).state, 'killed');
    assert.equal(manager.store.get('done-child').state, 'completed');
  } finally {
    writeFileSync(gate, '');
    await manager.dispose();
    f.cleanup();
  }
});

test('a child question names the child and its parent', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    seedJob(manager.store, f.home, 'boss');
    const store = manager.store;
    store.create(
      meta(f.home, {
        id: 'kid',
        label: 'reviewer',
        parentJobId: 'boss',
        state: 'running',
        awaitingInput: { qid: 'q1', question: 'Which?', askedAt: Date.now() },
      }),
      'p'
    );
    const event = (await manager.watch('kid', 1, { untilNextEvent: {} })) as any;
    assert.equal(event.event, 'question');
    assert.equal(event.label, 'reviewer');
    assert.deepEqual(event.parent, { jobId: 'boss', label: 'label-boss' });
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('retries and expired-question resumes keep readableJobs and parentJobId', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    seedJob(manager.store, f.home, 'target');
    seedJob(manager.store, f.home, 'boss');
    const inherited = { readableJobs: ['target'], parentJobId: 'boss' };
    seedJob(manager.store, f.home, 'failed-job', { state: 'failed', ...inherited });
    const retried = await manager.requeue('failed-job');
    const retry = manager.store.get(retried.jobId);
    assert.deepEqual([retry.readableJobs, retry.parentJobId], [['target'], 'boss']);
    await until(() => manager.store.get(retried.jobId).state === 'completed');

    // An expired question on an orphan pauses it; answering resumes the session as a new job.
    const orphan = meta(f.home, {
      id: 'expired-kid',
      state: 'running',
      sessionId: 'session',
      owner: { pid: 2147483647, startTime: 'dead' },
      ...inherited,
    });
    manager.store.create(orphan, 'original');
    writeFileSync(
      join(manager.store.dir(orphan.id), 'question.json'),
      JSON.stringify({ id: 'qid', question: 'Need a decision?', askedAt: Date.now() })
    );
    assert.equal(expireQuestion(manager.store.dir(orphan.id), 'qid'), true);
    const second = new JobManager(fakeConnector(f.script), f.config);
    try {
      await second.initialize();
      assert.equal(second.store.get(orphan.id).reason, 'question_expired');
      const answered = (await second.respond(orphan.id, { answer: 'go' })) as {
        resumedJobId?: string;
      };
      const resumed = second.store.get(answered.resumedJobId!);
      assert.deepEqual([resumed.readableJobs, resumed.parentJobId], [['target'], 'boss']);
      await until(() => second.store.get(answered.resumedJobId!).state === 'completed');
    } finally {
      await second.dispose();
    }
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('read_job edge cases: file without patch, paging, and a pruned granted job', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  seedJob(store, f.home, 'target');
  writeFileSync(store.path('target', 'final'), 'abcdefghij');
  store.create(meta(f.home, { id: 'worker', state: 'running', readableJobs: ['target'] }), 'w');
  const p = await bridgePeer(f.home, 'worker');
  try {
    const bad = await p.read({ jobId: 'target', what: 'final', file: 'a.ts' });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /only with what: 'patch'/);
    const pages: string[] = [];
    for (let offset = 0; ; ) {
      const page = JSON.parse(
        (await p.read({ jobId: 'target', what: 'final', offset, limit: 4 })).content[0].text
      );
      pages.push(page.text);
      assert.equal(page.total, 10);
      if (page.nextOffset >= page.total) break;
      offset = page.nextOffset;
    }
    assert.deepEqual(pages, ['abcd', 'efgh', 'ij']);
    const past = JSON.parse(
      (await p.read({ jobId: 'target', what: 'final', offset: 50 })).content[0].text
    );
    assert.equal(past.text, '');
    // A granted job that retention pruned reads as unknown, with no path in the message.
    rmSync(store.dir('target'), { recursive: true, force: true });
    const gone = await p.read({ jobId: 'target', what: 'status' });
    assert.equal(gone.isError, true);
    assert.match(gone.content[0].text, /Unknown jobId: target/);
    assert.ok(!gone.content[0].text.includes(f.home));
  } finally {
    await p.close();
    f.cleanup();
  }
});

test('groupByParent nests three levels under their roots, newest first', () => {
  const job = (id: string, parentJobId?: string) => ({ id, parentJobId }) as any;
  // Newest first, as the store lists them.
  const grouped = groupByParent([
    job('grandchild', 'child'),
    job('other-root'),
    job('child2', 'root'),
    job('child', 'root'),
    job('root'),
  ]);
  assert.deepEqual(
    grouped.map(entry => entry.id),
    ['other-root', 'root', 'child2', 'child', 'grandchild']
  );
});

test('agent_stop cascade survives one failing child and a live parent cycle', async () => {
  const f = fixture();
  f.config.maxJobs = 4;
  const manager = new JobManager(fakeConnector(f.script), f.config);
  const registry: JobTool[] = [];
  let broken = '';
  registerJobTools(
    Object.assign(registry, { some: registry.some.bind(registry) }),
    'codex',
    manager,
    {
      managerForJob: id => {
        if (id && id === broken) throw new Error('lookup failed');
        return manager;
      },
    }
  );
  const stop = registry.find(tool => tool.name === 'agent_stop')!;
  const gate = join(f.home, 'never');
  const prompt = JSON.stringify({ gate });
  try {
    const parent = await manager.start({ prompt, cwd: f.home });
    const good = await manager.start({ prompt, cwd: f.home, parentJobId: parent.jobId });
    const bad = await manager.start({ prompt, cwd: f.home, parentJobId: parent.jobId });
    await until(() =>
      [parent, good, bad].every(j => manager.store.get(j.jobId).state === 'running')
    );
    // A live cycle: the parent claims its own child as parent.
    manager.store.write({ ...manager.store.get(parent.jobId), parentJobId: good.jobId });
    broken = bad.jobId;
    const out = JSON.parse(await stop.execute({ jobId: parent.jobId, cascade: true }));
    const byId = Object.fromEntries(
      out.cascade.map((entry: { jobId: string }) => [entry.jobId, entry])
    );
    assert.equal(byId[good.jobId].state, 'killed');
    assert.match(byId[bad.jobId].error, /lookup failed/);
    assert.equal(out.cascade.length, 2, 'the cycle does not repeat the parent');
    assert.equal(manager.store.get(parent.jobId).state, 'killed');
    assert.equal(manager.store.get(good.jobId).state, 'killed');
    broken = '';
    await stop.execute({ jobId: bad.jobId });
  } finally {
    writeFileSync(gate, '');
    await manager.dispose();
    f.cleanup();
  }
});

test('a child approval names the child and its parent', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    seedJob(manager.store, f.home, 'boss');
    manager.store.create(
      meta(f.home, {
        id: 'kid',
        label: 'builder',
        parentJobId: 'boss',
        state: 'running',
        pendingApproval: {
          id: 'a1',
          kind: 'commandExecution',
          summary: 'npm test',
          requestedAt: 1,
        },
      }),
      'p'
    );
    const event = (await manager.watch('kid', 1, { untilNextEvent: {} })) as any;
    assert.equal(event.event, 'approval');
    assert.equal(event.label, 'builder');
    assert.deepEqual(event.parent, { jobId: 'boss', label: 'label-boss' });
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('agent_status children exclude the job itself, clip labels and cap at 50', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    seedJob(manager.store, f.home, 'root', { parentJobId: 'root' });
    for (let i = 0; i < 52; i++)
      seedJob(manager.store, f.home, `kid-${i}`, { parentJobId: 'root', label: 'x'.repeat(300) });
    const status = (await manager.status('root')) as any;
    assert.equal(status.children.length, 50);
    assert.equal(status.childCount, 52);
    assert.equal(status.childrenTruncated, true);
    assert.ok(status.children.every((child: any) => child.jobId !== 'root'));
    assert.equal(status.children[0].label.length, 203);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('read_job pages a long final in bounded chunks and reports more instead of a total', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  seedJob(store, f.home, 'big');
  // Two-byte characters, so pages straddle chunk boundaries mid-character.
  writeFileSync(store.path('big', 'final'), 'é'.repeat(200_000));
  store.create(meta(f.home, { id: 'worker', state: 'running', readableJobs: ['big'] }), 'w');
  const p = await bridgePeer(f.home, 'worker');
  try {
    const read = async (offset: number, limit: number) =>
      JSON.parse((await p.read({ jobId: 'big', what: 'final', offset, limit })).content[0].text);
    const first = await read(0, 10);
    assert.equal(first.text, 'é'.repeat(10));
    assert.equal(first.more, true);
    assert.equal('total' in first, false);
    const deep = await read(150_000, 5);
    assert.equal(deep.text, 'ééééé');
    assert.equal(deep.nextOffset, 150_005);
    assert.equal(deep.more, true);
    const last = await read(199_998, 10);
    assert.equal(last.text, 'éé');
    assert.equal(last.total, 200_000);
    assert.equal(last.more, undefined);
  } finally {
    await p.close();
    f.cleanup();
  }
});

/** A manager with an agent_stop tool and gated fake workers. */
function cascadeRig() {
  const f = fixture();
  f.config.maxJobs = 4;
  const manager = new JobManager(fakeConnector(f.script), f.config);
  const registry: JobTool[] = [];
  registerJobTools(
    Object.assign(registry, { some: registry.some.bind(registry) }),
    'codex',
    manager
  );
  const stop = registry.find(tool => tool.name === 'agent_stop')!;
  const gate = (name: string) => join(f.home, `gate-${name}`);
  return { f, manager, stop, gate, prompt: (name: string) => JSON.stringify({ gate: gate(name) }) };
}

test('cascade refuses a parent this server cannot stop before touching any child', async () => {
  const { f, manager, stop, gate, prompt } = cascadeRig();
  try {
    await manager.initialize();
    // Lost but still holding its slot, owned by another (live) manager: cancel would refuse it.
    manager.store.create(
      meta(f.home, {
        id: 'dead-parent',
        state: 'lost',
        reserved: true,
        owner: (manager as any).owner,
        managerId: 'another-server',
      }),
      'p'
    );
    const child = await manager.start({
      prompt: prompt('child'),
      cwd: f.home,
      parentJobId: 'dead-parent',
    });
    await until(() => manager.store.get(child.jobId).state === 'running');
    await assert.rejects(stop.execute({ jobId: 'dead-parent', cascade: true }), /owning server/);
    assert.equal(manager.store.get(child.jobId).state, 'running', 'no child was stopped');
    await stop.execute({ jobId: child.jobId });
    writeFileSync(gate('child'), '');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('cascade returns a parent stop failure beside the children it stopped', async () => {
  const { f, manager, stop, gate, prompt } = cascadeRig();
  try {
    const parent = await manager.start({ prompt: prompt('parent'), cwd: f.home });
    const child = await manager.start({
      prompt: prompt('child'),
      cwd: f.home,
      parentJobId: parent.jobId,
    });
    await until(() => [parent, child].every(j => manager.store.get(j.jobId).state === 'running'));
    const cancel = manager.cancel.bind(manager);
    manager.cancel = async (id: string) => {
      if (id === parent.jobId) throw new Error('stop failed');
      return cancel(id);
    };
    const out = JSON.parse(await stop.execute({ jobId: parent.jobId, cascade: true }));
    assert.equal(out.jobId, parent.jobId);
    assert.equal(out.error, 'stop failed');
    assert.deepEqual(out.cascade, [{ jobId: child.jobId, state: 'killed' }]);
    manager.cancel = cancel;
    writeFileSync(gate('parent'), '');
    await until(() => manager.store.get(parent.jobId).state === 'completed');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('cascade returns the status of a parent that ended while its children were stopped', async () => {
  const { f, manager, stop, gate, prompt } = cascadeRig();
  try {
    const parent = await manager.start({ prompt: prompt('parent'), cwd: f.home });
    const child = await manager.start({
      prompt: prompt('child'),
      cwd: f.home,
      parentJobId: parent.jobId,
    });
    await until(() => [parent, child].every(j => manager.store.get(j.jobId).state === 'running'));
    const cancel = manager.cancel.bind(manager);
    manager.cancel = async (id: string) => {
      const result = await cancel(id);
      if (id === child.jobId) {
        // The parent finishes its own work meanwhile.
        writeFileSync(gate('parent'), '');
        await until(() => manager.store.get(parent.jobId).state === 'completed');
      }
      return result;
    };
    const out = JSON.parse(await stop.execute({ jobId: parent.jobId, cascade: true }));
    assert.equal(out.error, undefined);
    assert.equal(out.state, 'completed');
    assert.deepEqual(out.cascade, [{ jobId: child.jobId, state: 'killed' }]);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});
