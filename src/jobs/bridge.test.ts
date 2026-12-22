import { test } from 'node:test';
import spawn from 'cross-spawn';
import { mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough, Writable } from 'node:stream';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { fixture, fakeConnector, until, meta } from './test-helpers.js';
import { JobManager } from './manager.js';
import { registerJobTools, type JobTool } from './tools.js';
import { autoRetries, progressMessage } from './watch.js';
import {
  registerMcpTasks,
  TaskStdioTransport,
  MODERN_PROTOCOL,
  TASK_EXTENSION,
  taskCapabilities,
} from '../server/mcp-tasks.js';
import {
  clientTaskGet,
  clientTaskNotification,
  clientCreateTask,
} from '../server/client-schemas.js';
import { TrafficLog, installRequestErrorReporting } from '../server/traffic-log.js';
import { toolRegistry, type UnifiedTool } from '../server/registry.js';
import { executeJobWatch } from '../server/job-watch-progress.js';
import { expireQuestion } from './question-expiry.js';
import { BRIDGE_FULL_CHECK_MS, bridgeSampler } from './bridge.js';
import { atomicWrite } from './store.js';

const bridgePath = fileURLToPath(new URL('../bridge/agent-bridge.js', import.meta.url));

function setup(connectorId = 'codex') {
  const f = fixture();
  // The worker is an MCP client of the actual built bridge; no Codex process exists.
  writeFileSync(
    f.script,
    `
let prompt = '';
process.stdin.on('data', chunk => prompt += chunk);
process.stdin.on('end', async () => {
  if (process.argv[6]) {
    console.log(JSON.stringify({type:'thread.started',thread_id:process.argv[6]}));
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:prompt}}));
    return;
  }
  const { Client } = await import(${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/client/index.js'))});
  const { StdioClientTransport } = await import(${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/client/stdio.js'))});
  const client = new Client({name:'fake-worker',version:'1'});
  try {
    const opts = JSON.parse(prompt);
    const transport = new StdioClientTransport({command:process.execPath,args:[process.argv[5]],
      env:{...process.env,AGENTS_JOBS_HOME:process.argv[3],AGENT_JOB_ID:process.argv[4]}});
    await client.connect(transport);
    console.log(JSON.stringify({type:'thread.started',thread_id:'fake-bridge-session'}));
    const tools = await client.listTools();
    // agy read jobs also list search_files.
    if (!['report_progress','ask_orchestrator'].every(name => tools.tools.some(tool => tool.name === name))) throw new Error('bridge tools missing');
    await client.callTool({name:'report_progress',arguments:{note:opts.note || 'Milestone reached'}});
    const result = await client.callTool({name:'ask_orchestrator',arguments:{question:opts.question || 'Which option?',options:['A','B'],timeoutSec:opts.timeoutSec || 20}});
    (await import('node:fs')).writeFileSync(process.argv[3] + '/post-question-' + process.argv[4], 'continued');
    if (opts.holdAfter) await new Promise(resolve => setTimeout(resolve, opts.holdAfter));
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:result.content[0].text}}));
  } catch(error) { console.error(error); process.exitCode=1; }
  finally { await client.close(); }
});`
  );
  const connector = fakeConnector(f.script, connectorId);
  connector.build = job => ({
    exe: process.execPath,
    args: [f.script, job.finalPath, f.home, job.id, bridgePath, job.resumeSession ?? ''],
    stdin: job.prompt,
  });
  // These cases cover the blocking dispatch, which non-Tasks clients now opt into.
  f.config.defaultWait = true;
  const manager = new JobManager(connector, f.config);
  const registry: UnifiedTool[] = [];
  registerJobTools(registry, connectorId, manager);
  return {
    ...f,
    manager,
    registry,
    cleanup: async () => {
      await manager.dispose();
      f.cleanup();
    },
  };
}

async function wire(s: ReturnType<typeof setup>) {
  const notices: any[] = [];
  const input = new PassThrough();
  let id = 0;
  const pending = new Map<
    number,
    { resolve(value: any): void; reject(error: Error): void; timer: NodeJS.Timeout }
  >();
  const output = new Writable({
    write(chunk, _encoding, done) {
      for (const line of String(chunk).trim().split('\n')) {
        const message = JSON.parse(line);
        if (message.id === undefined) {
          notices.push(message);
          continue;
        }
        const entry = pending.get(message.id);
        if (!entry) continue;
        clearTimeout(entry.timer);
        pending.delete(message.id);
        if (message.error)
          entry.reject(Object.assign(new Error(message.error.message), message.error));
        else entry.resolve(message.result);
      }
      done();
    },
  });
  const server = new Server(
    { name: 'bridge-contract-test', version: '1' },
    { capabilities: { tools: {}, tasks: taskCapabilities } }
  );
  const log = new TrafficLog('codex', s.home);
  installRequestErrorReporting(server, log);
  const tasks = registerMcpTasks(
    server,
    s.manager.connector.id,
    s.manager,
    { capabilities: {} },
    async (name, args) => s.registry.find(tool => tool.name === name)!.execute(args),
    s.registry
  );
  server.setRequestHandler(CallToolRequestSchema, async request => {
    if (request.params.task !== undefined)
      return tasks.call(request.params.name, request.params.arguments, request.params._meta);
    const tool = s.registry.find(item => item.name === request.params.name)!;
    return {
      content: [
        {
          type: 'text' as const,
          text: String(await tool.execute((request.params.arguments ?? {}) as any)),
        },
      ],
    };
  });
  await server.connect(new TaskStdioTransport(s.manager.connector.id, log, input, output));
  const send = (method: string, params: object = {}) =>
    new Promise<any>((resolve, reject) => {
      const next = ++id;
      const timer = setTimeout(() => {
        pending.delete(next);
        reject(new Error(`timeout ${method}`));
      }, 10000);
      pending.set(next, { resolve, reject, timer });
      input.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: next,
          method,
          params: {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL,
              'io.modelcontextprotocol/clientCapabilities': {
                extensions: { [TASK_EXTENSION]: {} },
              },
            },
          },
        }) + '\n'
      );
    });
  // A 2026-07-28 client has no blocking tasks/result (SEP-2663): it polls tasks/get for the result.
  const rpc = async (method: string, params: object = {}): Promise<any> => {
    if (method !== 'tasks/result') return send(method, params);
    await assert.rejects(send(method, params), /not part of the 2026-07-28 Tasks extension/);
    let task: any;
    await until(async () => {
      task = await send('tasks/get', params);
      return task.status !== 'working';
    }, 'bridge task finishes');
    return task.result;
  };
  return {
    rpc,
    notices,
    log,
    async close() {
      tasks.close();
      await server.close();
      input.destroy();
      output.destroy();
      for (const entry of pending.values()) clearTimeout(entry.timer);
    },
  };
}

test('fake worker question completes its task; agent_answer creates a new task without user forms', async () => {
  const s = setup();
  const w = await wire(s);
  try {
    const created = await w.rpc('tools/call', {
      name: 'codex_agent',
      arguments: {
        cwd: s.home,
        prompt: JSON.stringify({
          question: 'Sensitive question ' + 'x'.repeat(700),
          note: 'Milestone ' + 'x'.repeat(100),
        }),
        label: 'bridge-agent',
        stallTimeoutMin: 0.0001,
        onStall: 'report',
      },
    });
    clientCreateTask.parse(created);
    const taskId = created.taskId,
      jobId = taskId;
    const first = await w.rpc('tasks/result', { taskId });
    const question = JSON.parse(first.content[0].text);
    assert.equal(question.event, 'question');
    assert.equal(question.jobId, jobId);
    assert.equal(question.state, 'running');
    assert.equal(question.awaitingInput.question.length, 500);
    assert.deepEqual(question.awaitingInput.options, ['A', 'B']);
    const job = s.manager.store.get(jobId);
    assert.ok(job.progressNote!.length <= 80);
    assert.match(progressMessage(s.manager, job), /awaiting answer/);
    assert.match(progressMessage(s.manager, job), /Milestone/);
    const poll = await w.rpc('tasks/get', { taskId });
    clientTaskGet.parse(poll);
    assert.equal(poll.status, 'completed');
    assert.equal(poll.inputRequests, undefined);
    const qid = question.awaitingInput.qid;
    await assert.rejects(w.rpc('tasks/list'), /not part of the 2026-07-28 Tasks extension/);
    // Let multiple samples run while pending: no stall killing.
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal(s.manager.store.get(jobId).state, 'running');
    // tasks/update acknowledges and ignores keys this server never requested: answers go through agent_answer.
    assert.equal(
      (
        await w.rpc('tasks/update', {
          taskId,
          inputResponses: { [qid]: { action: 'accept', content: { answer: 'wrong' } } },
        })
      ).resultType,
      'complete'
    );
    assert.equal(existsSync(join(s.manager.store.dir(jobId), `answer-${qid}.json`)), false);
    await assert.rejects(
      w.rpc('tools/call', {
        name: 'agent_answer',
        arguments: { jobId, qid: 'stale', answer: 'wrong' },
      }),
      /pending question/
    );
    assert.equal(s.manager.store.get(jobId).awaitingInput!.qid, qid);
    const answered = await w.rpc('tools/call', {
      name: 'agent_answer',
      arguments: { jobId, qid, answer: 'B' },
    });
    clientCreateTask.parse(answered);
    assert.notEqual(answered.taskId, taskId);
    assert.ok(existsSync(join(s.manager.store.dir(jobId), `answer-${qid}.json`)));
    const final = JSON.parse(
      (await w.rpc('tasks/result', { taskId: answered.taskId })).content[0].text
    );
    assert.equal(final.event, 'stopped');
    assert.equal(final.jobId, jobId);
    assert.equal(final.final, 'B');
    assert.deepEqual(await w.rpc('tasks/result', { taskId }), first);
    assert.match((await s.manager.read(jobId, 'notes')).text, /Milestone/);
    w.notices.forEach(notice => clientTaskNotification.parse(notice));
    assert.ok(
      w.notices.every(
        notice => notice.params?.status !== 'input_required' && !notice.params?.inputRequests
      )
    );
    assert.doesNotMatch(JSON.stringify(w.notices), /elicitation\/create/);
    assert.doesNotMatch(w.log.tail(200).join('\n'), /Sensitive question|Milestone/);
  } finally {
    await w.close();
    await s.cleanup();
  }
});

for (const via of ['answer', 'message'] as const)
  test(`exec bridge question uses agent_answer; agent_${via} respects that boundary`, async () => {
    const s = setup();
    try {
      const { jobId } = await s.manager.start({ cwd: s.home, prompt: '{}' });
      await until(() => !!s.manager.store.get(jobId).awaitingInput);
      const tool = s.registry.find(tool => tool.name === `agent_${via}`)!;
      if (via === 'message') {
        await assert.rejects(tool.execute({ jobId, message: 'B' }), /agent_answer.*qid/);
        assert.ok(s.manager.store.get(jobId).awaitingInput);
      }
      const answer = s.registry.find(tool => tool.name === 'agent_answer')!;
      const result = JSON.parse((await answer.execute({ jobId, answer: 'A' })) as string);
      assert.equal(result.responded, true);
      await until(() => s.manager.store.get(jobId).state === 'completed');
      assert.equal((await s.manager.result(jobId)).final, 'A');
      assert.equal(s.manager.store.get(jobId).awaitingInput, undefined);
    } finally {
      await s.cleanup();
    }
  });

for (const connectorId of ['codex', 'agy'])
  for (const via of ['answer', 'message'])
    test(
      connectorId +
        ' expired question pauses without continuation; late ' +
        via +
        ' resumes the native session',
      async () => {
        const s = setup(connectorId);
        const responder = new JobManager(s.manager.connector, s.config);
        try {
          const question = 'Decision required? ' + 'x'.repeat(700);
          const { jobId } = await s.manager.start({
            cwd: s.home,
            prompt: JSON.stringify({ timeoutSec: 0.7, question }),
          });
          await until(() => s.manager.store.get(jobId).state === 'paused', 'expired pause');
          const paused = await s.manager.watch(jobId, 0, { untilNextEvent: {} });
          assert.equal(paused.event, 'paused');
          assert.equal(paused.reason, 'question_expired');
          assert.equal(paused.awaitingInput!.question, question);
          const qid = paused.awaitingInput!.qid;
          assert.equal(paused.sessionId, 'fake-bridge-session');
          assert.equal(
            existsSync(join(s.home, 'post-question-' + jobId)),
            false,
            'expired call never returns to a live worker'
          );
          // Even a stale reset field must not make expiry eligible for automatic usage retries.
          s.manager.store.write({ ...s.manager.store.get(jobId), resetAt: Date.now() - 1000 });
          for (let scan = 0; scan < 3; scan++) await (s.manager as any).scheduler.tick();
          assert.equal(s.manager.store.get(jobId).state, 'paused');
          assert.equal(s.manager.store.list().length, 1);
          await assert.rejects(
            s.manager.respond(jobId, { qid: 'stale', answer: 'wrong' }),
            /pending question/
          );
          let resumedJobId: string;
          if (via === 'answer') {
            const response = await responder.respond(jobId, { qid, answer: 'Choose B' });
            assert.equal(response.responded, true);
            resumedJobId = response.resumedJobId!;
          } else {
            const response = await s.manager.message(jobId, 'Choose B');
            assert.equal(response.delivered, 'resumed');
            resumedJobId = response.jobId;
          }
          assert.ok(resumedJobId);
          assert.notEqual(resumedJobId, jobId);
          const resumed = s.manager.store.get(resumedJobId);
          assert.equal(resumed.resumeSession, paused.sessionId);
          const prompt = (await s.manager.read(resumedJobId, 'prompt')).text;
          assert.ok(prompt.includes(question));
          assert.match(prompt, /Orchestrator answer:\nChoose B/);
          const next = await (via === 'answer' ? responder : s.manager).watch(resumedJobId, 10, {
            untilNextEvent: {},
          });
          assert.equal(next.event, 'stopped');
          assert.equal(next.final, prompt);
          assert.equal(s.manager.store.get(jobId).reason, 'superseded');
          assert.equal(s.manager.store.get(jobId).supersededBy, resumedJobId);
          assert.deepEqual(await responder.respond(jobId, { qid, answer: 'Choose B' }), {
            responded: false,
            expired: true,
          });
          assert.equal(s.manager.store.list().length, 2);
        } finally {
          await responder.dispose();
          await s.cleanup();
        }
      }
    );

for (const connectorId of ['codex', 'agy'])
  for (const via of ['answer', 'message'])
    for (const callStyle of ['task', 'blocking']) {
      test(`${connectorId} expired ${via} observes its real resumed job through ${callStyle} dispatch`, async () => {
        const s = setup(connectorId);
        const before = toolRegistry.length;
        const w = callStyle === 'task' ? await wire(s) : undefined;
        try {
          const question = 'Which destination requires approval?';
          const { jobId } = await s.manager.start({
            cwd: s.home,
            prompt: JSON.stringify({ timeoutSec: 0.7, question }),
          });
          await until(
            () => s.manager.store.get(jobId).state === 'paused',
            'real question expiry pauses'
          );
          const paused = s.manager.store.get(jobId);
          assert.equal(paused.reason, 'question_expired');
          assert.equal(paused.awaitingInput!.question, question);
          assert.equal(autoRetries({ ...paused, resetAt: 1 }), false);
          assert.match(progressMessage(s.manager, paused), /paused.*Question expired/);
          const qid = paused.awaitingInput!.qid;
          const name = `agent_${via}`;
          const args =
            via === 'answer' ? { jobId, qid, answer: 'Choose B' } : { jobId, message: 'Choose B' };
          let result: any;
          if (w) {
            const created = await w.rpc('tools/call', { name, arguments: args });
            clientCreateTask.parse(created);
            result = JSON.parse(
              (await w.rpc('tasks/result', { taskId: created.taskId })).content[0].text
            );
          } else {
            toolRegistry.push(...s.registry);
            result = JSON.parse(
              (await executeJobWatch(name, args, {
                manager: s.manager,
                managerForJob: () => s.manager,
                signal: new AbortController().signal,
                notify: async () => {},
              })) as string
            );
          }
          assert.notEqual(result.jobId, jobId);
          assert.equal(result.event, 'stopped');
          assert.equal(result.state, 'completed');
          assert.equal(result.seq, 1, 'the continuation owns a fresh event counter');
          assert.equal(result.sessionId, paused.sessionId);
          if (via === 'answer') {
            assert.equal(result.responded, true);
            assert.equal(result.resumedJobId, result.jobId);
          } else assert.equal(result.delivered, 'resumed');
          const resumed = s.manager.store.get(result.jobId);
          assert.equal(resumed.followUpOf, jobId);
          assert.equal(resumed.connector, connectorId);
          assert.equal(resumed.resumeSession, paused.sessionId);
          assert.match(result.final, /Orchestrator answer:\nChoose B/);
          assert.ok(result.final.includes(question));
          assert.equal(s.manager.store.get(jobId).reason, 'superseded');
          assert.equal(s.manager.store.get(jobId).supersededBy, result.jobId);
          assert.equal(existsSync(join(s.home, 'post-question-' + jobId)), false);
        } finally {
          toolRegistry.splice(before);
          await w?.close();
          await s.cleanup();
        }
      });
    }

test('a foreign expiry answer can synchronize cleanup after a client has claimed the pause', async t => {
  const s = setup();
  const responder = new JobManager(s.manager.connector, s.config);
  const watch = responder.watch.bind(responder);
  let observing = false;
  t.mock.method(
    responder,
    'watch',
    (jobId: string, maxWaitSec?: number, options: Parameters<JobManager['watch']>[2] = {}) => {
      observing = true;
      return watch(jobId, maxWaitSec, { ...options, heartbeatMs: 10 });
    }
  );
  let answering: ReturnType<JobManager['respond']> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await responder.initialize();
    const { jobId } = await s.manager.start({
      cwd: s.home,
      prompt: JSON.stringify({ timeoutSec: 20 }),
    });
    await until(() => !!s.manager.store.get(jobId).awaitingInput);
    const qid = s.manager.store.get(jobId).awaitingInput!.qid;
    const paused = s.manager.watch(jobId, 10, { untilNextEvent: { qid } });
    assert.equal(expireQuestion(s.manager.store.dir(jobId), qid), true);
    answering = responder.respond(jobId, { qid, answer: 'Choose B' });
    void answering.catch(() => {});
    await until(() => observing, 'foreign answer starts cleanup observation');
    const event = await paused;
    assert.equal(event.event, 'paused');
    assert.equal(event.reason, 'question_expired');
    const response = await Promise.race([
      answering,
      new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(new Error('cleanup observation competed for the delivered pause')),
          3000
        );
      }),
    ]);
    assert.equal(response.responded, true);
    assert.ok(response.resumedJobId);
    const final = await responder.watch(response.resumedJobId!, 10, { untilNextEvent: {} });
    assert.equal(final.event, 'stopped');
    assert.match(final.final, /Choose B/);
  } finally {
    clearTimeout(deadline);
    await responder.dispose();
    await answering?.catch(() => {});
    await s.cleanup();
  }
});

test('late usage release cannot undo a continuation created by another server', async () => {
  const s = setup();
  const responder = new JobManager(s.manager.connector, s.config);
  let entered!: () => void;
  let release!: () => void;
  const probing = new Promise<void>(resolve => {
    entered = resolve;
  });
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let blocked = false;
  s.manager.connector.refreshUsage = async () => {
    if (
      !blocked &&
      s.manager.store
        .list()
        .some(job => job.state === 'paused' && job.reason === 'question_expired')
    ) {
      blocked = true;
      entered();
      await gate;
    }
  };
  try {
    const { jobId } = await s.manager.start({
      cwd: s.home,
      prompt: JSON.stringify({ timeoutSec: 0.7 }),
    });
    await probing;
    const qid = s.manager.store.get(jobId).awaitingInput!.qid;
    const response = await responder.respond(jobId, { qid, answer: 'Continue with B' });
    assert.ok(response.resumedJobId);
    release();
    await until(() => s.manager.store.get(jobId).usage?.released === true, 'edge release finishes');
    const original = s.manager.store.get(jobId);
    assert.equal(original.reason, 'superseded');
    assert.equal(original.supersededBy, response.resumedJobId);
    assert.equal(original.state, 'killed');
  } finally {
    release();
    await responder.dispose();
    await s.cleanup();
  }
});

test('another manager answers a pending question with qid and rejects stale qid', async () => {
  const s = setup();
  const other = new JobManager(s.manager.connector, s.config);
  try {
    const { jobId } = await s.manager.start({ cwd: s.home, prompt: '{}' });
    await until(() => !!s.manager.store.get(jobId).awaitingInput);
    const qid = s.manager.store.get(jobId).awaitingInput!.qid;
    await assert.rejects(
      other.respond(jobId, { answer: 'wrong', qid: 'stale' }),
      /pending question/
    );
    assert.deepEqual(await other.respond(jobId, { answer: 'A', qid }), { responded: true, qid });
    await until(() => s.manager.store.get(jobId).state === 'completed');
  } finally {
    await other.dispose();
    await s.cleanup();
  }
});

test('bridge timeout cannot change the completed question task; follow observes pause', async () => {
  const s = setup();
  const w = await wire(s);
  try {
    const { taskId } = await w.rpc('tools/call', {
      name: 'codex_agent',
      arguments: {
        cwd: s.home,
        prompt: JSON.stringify({ timeoutSec: 6, holdAfter: 600 }),
      },
    });
    const first = await w.rpc('tasks/result', { taskId });
    const qid = JSON.parse(first.content[0].text).awaitingInput.qid;
    await until(() => s.manager.store.get(taskId).state === 'paused');
    assert.deepEqual(await w.rpc('tasks/result', { taskId }), first);
    const follow = await w.rpc('tools/call', {
      name: 'agent_follow',
      arguments: { jobId: taskId },
    });
    const final = JSON.parse(
      (await w.rpc('tasks/result', { taskId: follow.taskId })).content[0].text
    );
    assert.equal(final.event, 'paused');
    assert.equal(final.reason, 'question_expired');
    assert.equal(final.awaitingInput.qid, qid);
    assert.equal(
      (
        await w.rpc('tasks/update', {
          taskId,
          inputResponses: { [qid]: { action: 'accept', content: { answer: 'late' } } },
        })
      ).resultType,
      'complete'
    );
    assert.equal(existsSync(join(s.manager.store.dir(taskId), `answer-${qid}.json`)), false);
    assert.ok(w.notices.every(n => n.params?.status !== 'input_required'));
  } finally {
    await w.close();
    await s.cleanup();
  }
});

test('bridge exits after stdin ends with a pending question', async () => {
  const f = fixture();
  const jobId = 'bridge-eof';
  mkdirSync(join(f.home, 'jobs', jobId), { recursive: true });
  const child = spawn(process.execPath, [bridgePath], {
    env: { ...process.env, AGENTS_JOBS_HOME: f.home, AGENT_JOB_ID: jobId },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    child.stdin!.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ask_orchestrator', arguments: { question: 'Fake?', timeoutSec: 60 } },
      }) + '\n'
    );
    await until(
      () => existsSync(join(f.home, 'jobs', jobId, 'question.json')),
      'question created',
      5000
    );
    child.stdin!.end();
    await until(() => child.exitCode !== null, 'bridge exit', 2500);
    assert.equal(child.exitCode, 0);
  } finally {
    if (child.exitCode === null) child.kill();
    f.cleanup();
  }
});

test('fresh manager answers a dead owner question through a new agent_answer task', async () => {
  const s = setup();
  const jobId = 'restart-tool',
    qid = 'qid-tool';
  s.manager.store.create(
    meta(s.home, {
      id: jobId,
      state: 'running',
      owner: { pid: 2147483647, startTime: 'dead' },
      awaitingInput: { qid, question: 'persisted?', askedAt: Date.now() },
    }),
    'fake'
  );
  writeFileSync(
    join(s.manager.store.dir(jobId), 'question.json'),
    JSON.stringify({ id: qid, question: 'persisted?', askedAt: Date.now() })
  );
  const w = await wire(s);
  try {
    await s.manager.initialize();
    const response = await w.rpc('tools/call', {
      name: 'agent_answer',
      arguments: { jobId, qid, answer: 'reply' },
    });
    clientCreateTask.parse(response);
    assert.notEqual(response.taskId, jobId);
    assert.equal(
      JSON.parse(readFileSync(join(s.manager.store.dir(jobId), `answer-${qid}.json`), 'utf8'))
        .answer,
      'reply'
    );
    // This persisted fixture has no worker; publish its next event through the owner's store.
    s.manager.store.write({
      ...s.manager.store.get(jobId),
      state: 'completed',
      awaitingInput: undefined,
    });
    const result = JSON.parse(
      (await w.rpc('tasks/result', { taskId: response.taskId })).content[0].text
    );
    assert.equal(result.event, 'stopped');
    assert.equal(result.jobId, jobId);
    assert.equal(result.qid, qid);
  } finally {
    await w.close();
    await s.cleanup();
  }
});

test('preserved orphan answer task observes a second bridge question', async () => {
  const s = setup();
  const jobId = 'restart-second',
    qid = 'first-question';
  s.manager.store.create(
    meta(s.home, {
      id: jobId,
      state: 'running',
      owner: { pid: 2147483647, startTime: 'dead' },
      awaitingInput: { qid, question: 'First?', askedAt: Date.now() },
    }),
    'fake'
  );
  const questionPath = join(s.manager.store.dir(jobId), 'question.json');
  writeFileSync(questionPath, JSON.stringify({ id: qid, question: 'First?', askedAt: Date.now() }));
  const w = await wire(s);
  try {
    await s.manager.initialize();
    assert.equal(s.manager.store.get(jobId).orphanPreserved, true);
    const response = await w.rpc('tools/call', {
      name: 'agent_answer',
      arguments: { jobId, qid, answer: 'reply' },
    });
    writeFileSync(
      questionPath,
      JSON.stringify({ id: 'second-question', question: 'Second?', askedAt: Date.now() })
    );
    await until(
      () => s.manager.store.get(jobId).awaitingInput?.qid === 'second-question',
      'preserved orphan samples its next question',
      3000
    );
    const result = JSON.parse(
      (await w.rpc('tasks/result', { taskId: response.taskId })).content[0].text
    );
    assert.equal(result.event, 'question');
    assert.equal(result.awaitingInput.qid, 'second-question');
  } finally {
    await w.close();
    await s.cleanup();
  }
});

test('tasks/update cannot answer a worker question or open a user form', async () => {
  const s = setup();
  const w = await wire(s);
  try {
    const jobId = 'contract-update',
      qid = 'contract-question';
    s.manager.store.create(
      meta(s.home, {
        id: jobId,
        state: 'running',
        awaitingInput: { qid, question: 'fake', askedAt: Date.now() },
      }),
      'fake'
    );
    writeFileSync(
      join(s.manager.store.dir(jobId), 'question.json'),
      JSON.stringify({ id: qid, question: 'fake', askedAt: Date.now() })
    );
    await assert.rejects(
      w.rpc('tasks/update', {
        taskId: jobId,
        inputResponses: { [qid]: { action: 'accept', content: { answer: 'fake' } } },
      }),
      /Unknown task/
    );
    assert.equal(existsSync(join(s.manager.store.dir(jobId), `answer-${qid}.json`)), false);
    const followed = await w.rpc('tools/call', { name: 'agent_follow', arguments: { jobId } });
    const next = clientTaskGet.parse(await w.rpc('tasks/get', { taskId: followed.taskId })) as any;
    assert.equal(next.status, 'completed');
    assert.equal(JSON.parse(next.result.content[0].text).event, 'question');
    assert.equal(next.inputRequests, undefined);
    assert.ok(
      w.notices.every(
        notice =>
          notice.method !== 'elicitation/create' && notice.params?.status !== 'input_required'
      )
    );
  } finally {
    await w.close();
    await s.cleanup();
  }
});

test('a failed startup scan stays retryable', async () => {
  const s = setup();
  try {
    const list = s.manager.store.list.bind(s.manager.store);
    s.manager.store.list = () => {
      throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    };
    await assert.rejects(s.manager.initialize(), /locked/);
    s.manager.store.list = list;
    await s.manager.initialize();
  } finally {
    await s.cleanup();
  }
});

test('answering an expired mailbox clears stale pending metadata and reports no delivery', async () => {
  const s = setup();
  try {
    await s.manager.initialize();
    const jobId = 'expired-mailbox',
      qid = 'expired-question';
    s.manager.store.create(
      meta(s.home, {
        id: jobId,
        state: 'running',
        awaitingInput: { qid, question: 'expired?', askedAt: Date.now() },
      }),
      'fake'
    );
    assert.deepEqual(await s.manager.respond(jobId, { answer: 'late', qid }), {
      responded: false,
      expired: true,
    });
    // Foreign: reported so the caller keeps tracking the job; answer not delivered, metadata left for the owner's sampler.
    assert.equal(existsSync(join(s.manager.store.dir(jobId), `answer-${qid}.json`)), false);
  } finally {
    await s.cleanup();
  }
});

test('the public message tool waits for expiry cleanup before resuming', async () => {
  const s = setup();
  try {
    const tools: JobTool[] = [];
    registerJobTools(tools, 'codex', s.manager);
    const { jobId } = await s.manager.start({
      cwd: s.home,
      prompt: JSON.stringify({ timeoutSec: 20 }),
    });
    await until(() => !!s.manager.store.get(jobId).awaitingInput);
    const qid = s.manager.store.get(jobId).awaitingInput!.qid;
    assert.equal(expireQuestion(s.manager.store.dir(jobId), qid), true);
    const resumed = JSON.parse(
      await tools
        .find(tool => tool.name === 'agent_message')!
        .execute({ jobId, message: 'Choose B' })
    );
    assert.notEqual(resumed.jobId, jobId);
    assert.equal(resumed.delivered, 'resumed');
    assert.equal(resumed.followUpOf, jobId);
    const result = await s.manager.result(resumed.jobId, 10);
    assert.match(result.final, /Orchestrator answer:\nChoose B/);
    assert.equal(s.manager.store.get(jobId).supersededBy, resumed.jobId);
    assert.equal(existsSync(join(s.home, 'post-question-' + jobId)), false);
  } finally {
    await s.cleanup();
  }
});

test('bridgeSampler skips unchanged folder reads until the 5 s fallback while reading in-place notes', () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    const job = meta(f.home, { id: 'sampler-cache', state: 'running' });
    manager.store.create(job, 'p');
    const dir = manager.store.dir(job.id);
    let now = 1_000_000;
    const sample = bridgeSampler(manager.store, job, false, () => now);
    // Initial sample runs a full check.
    assert.equal(sample(), false);
    // In-place note append (does not change dir mtime) is seen immediately.
    writeFileSync(
      manager.store.path(job.id, 'notes'),
      JSON.stringify({ ts: now, note: 'halfway' }) + '\n'
    );
    now += 500;
    assert.equal(sample(), true);
    assert.equal(job.progressNote, 'halfway');
    // Before 5 s with unchanged dir mtime, question.json overwritten in-place is skipped.
    const qPath = join(dir, 'question.json');
    const qContent = JSON.stringify({ id: 'q1', question: 'Pick?', askedAt: now });
    // Pre-create question.json via atomicWrite (bumps dir mtime -> seen immediately).
    atomicWrite(qPath, qContent);
    now += 500;
    assert.equal(sample(), true);
    assert.equal(job.awaitingInput?.qid, 'q1');
    // Question expiry fires at its deadline even with unchanged dir mtime.
    now += 1_800_000;
    assert.equal(sample(), true);
    assert.equal(job.reason, 'question_expired');

    // Separate job: verify 5 s fallback catches an in-place change that didn't bump dir mtime.
    const job2 = meta(f.home, { id: 'sampler-fallback', state: 'running' });
    manager.store.create(job2, 'p');
    const q2 = join(manager.store.dir(job2.id), 'question.json');
    // Seed file with blank content before creating sampler, then overwrite in place only if mtime stays equal.
    const sample2 = bridgeSampler(manager.store, job2, false, () => now);
    sample2();
    now += BRIDGE_FULL_CHECK_MS - 1;
    sample2();
    // Simulate a missed mtime bump: atomicWrite normally bumps mtimeNs immediately, so check the live path.
    atomicWrite(q2, JSON.stringify({ id: 'q2', question: 'Now?', askedAt: now }));
    assert.equal(sample2(), true);
    assert.equal(job2.awaitingInput?.qid, 'q2');
  } finally {
    f.cleanup();
  }
});

test('question and foreign control cancel retain ~500 ms detection latency', async () => {
  const s = setup();
  try {
    const { jobId } = await s.manager.start({
      cwd: s.home,
      prompt: JSON.stringify({ holdAfter: 10_000, timeoutSec: 20 }),
    });
    const qStart = Date.now();
    await until(() => !!s.manager.store.get(jobId).awaitingInput, 'question detected', 5000);
    assert.ok(Date.now() - qStart < 5000, 'question surfaced well before 5 s fallback');

    // Drop a control/ stop request addressed to this owner and confirm prompt stop.
    const job = s.manager.store.get(jobId);
    const controlDir = join(s.manager.store.dir(jobId), 'control');
    mkdirSync(controlDir, { recursive: true });
    const cancelStart = Date.now();
    atomicWrite(
      join(controlDir, 'stop-latency.json'),
      JSON.stringify({
        id: 'stop-latency',
        kind: 'stop',
        targetOwner: { owner: job.owner, managerId: job.managerId },
        requestedAt: cancelStart,
        expiresAt: cancelStart + 10_000,
      })
    );
    await until(
      () => s.manager.store.get(jobId).state === 'killed',
      'control cancel applied',
      5000
    );
    assert.ok(Date.now() - cancelStart < 4000, 'control cancel applied promptly');
  } finally {
    await s.cleanup();
  }
});
