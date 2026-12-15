import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, fakeConnector, meta, until } from './test-helpers.js';
import { JobManager } from './manager.js';
import { JobStore } from './store.js';

// Worker that reports the prompt it received as its final text.
function echoWorker(script: string) {
  writeFileSync(
    script,
    `
let input = '';
process.stdin.on('data', c => input += c);
process.stdin.on('end', () => {
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:input}}));
});
`
  );
}

const steer = (store: JobStore, id: string, ...messages: string[]) =>
  writeFileSync(
    join(store.dir(id), 'steer.log'),
    messages.map(message => JSON.stringify({ timestamp: 'x', message }) + '\n').join('')
  );

function paused(f: ReturnType<typeof fixture>) {
  const store = new JobStore(f.home);
  store.create(
    meta(f.home, {
      id: 'paused',
      owner: { pid: process.pid, startTime: 'old-owner' },
      state: 'paused',
      reason: 'usage_limit',
      resetAt: Date.now() - 1,
      steers: 2,
    }),
    'original task'
  );
  steer(store, 'paused', 'use tabs', 'skip the docs');
  return store;
}

test('an automatic retry after a quota pause carries the steers once', async () => {
  const f = fixture();
  echoWorker(f.script);
  const store = paused(f);
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    await until(() => store.get('paused').state === 'completed', 'auto retry');
    const expected =
      'original task\n\nFollow-up instructions from the orchestrator:\n- use tabs\n- skip the docs';
    assert.equal(store.read('paused', 'final').trim(), expected);
    assert.equal(store.read('paused', 'prompt'), expected);
    assert.equal(existsSync(join(store.dir('paused'), 'steer.log')), false);
    assert.equal(existsSync(join(store.dir('paused'), 'steer.delivered.log')), true);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('agent_retry of a paused job carries the steers into the new prompt', async () => {
  const f = fixture();
  echoWorker(f.script);
  const store = paused(f);
  store.writePauses([{ connector: 'codex', since: Date.now(), resetAt: Date.now() + 3_600_000 }]);
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const { jobId } = await manager.requeue('paused');
    assert.equal(
      store.read(jobId, 'prompt'),
      'original task\n\nFollow-up instructions from the orchestrator:\n- use tabs\n- skip the docs'
    );
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a corrupt steer.log line is skipped and the valid steers still carry', async () => {
  const f = fixture();
  echoWorker(f.script);
  const store = paused(f);
  writeFileSync(
    join(store.dir('paused'), 'steer.log'),
    JSON.stringify({ message: 'use tabs' }) +
      '\n{"message":"tru\n' +
      JSON.stringify({ message: 'skip the docs' }) +
      '\n'
  );
  store.writePauses([{ connector: 'codex', since: Date.now(), resetAt: Date.now() + 3_600_000 }]);
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const { jobId } = await manager.requeue('paused');
    assert.equal(
      store.read(jobId, 'prompt'),
      'original task\n\nFollow-up instructions from the orchestrator:\n- use tabs\n- skip the docs'
    );
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});
