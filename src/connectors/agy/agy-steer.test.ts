import { tmpdir } from 'node:os';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { AgyConnector } from './agy.js';
import { JobManager, JobMessageError } from '../../jobs/manager.js';
import { fixture, until } from '../../jobs/test-helpers.js';

const usageHomes: string[] = [];
const testUsageCache = () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-steer-usage-'));
  usageHomes.push(home);
  return { home, onBattery: false };
};
after(() => {
  for (const home of usageHomes) rmSync(home, { recursive: true, force: true });
});

test('a steer before the first result writes a user turn, keeps stdin open, and returns queued', async () => {
  const f = fixture();
  writeFileSync(
    f.script,
    `
    const fs = require('node:fs');
    let turns = 0;
    let buffer = '';
    const received = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\\n')) >= 0) {
        const turn = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        turns++;
        received.push(turn.message.content);
        if (turns === 2) {
          // Both initial prompt and steer turns received: emit result 1, then result 2
          console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'First turn done' } }));
          setTimeout(() => {
            console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Steer turn done' } }));
          }, 20);
        }
      }
    });
    process.stdin.on('end', () => {
      fs.writeFileSync(process.argv[2], JSON.stringify({ turns, received, closed: true }));
    });
  `
  );
  const connector = new AgyConnector();
  connector.detect = async () => ({ available: true, exe: process.execPath });
  const build = connector.build.bind(connector);
  connector.build = job => ({
    ...build(job),
    exe: process.execPath,
    args: [f.script, join(dirname(job.finalPath), 'steer-out.json')],
  });
  const manager = new JobManager(connector, f.config);
  try {
    const job = await manager.start({
      prompt: 'initial task',
      cwd: f.home,
      mode: 'write',
    });
    await until(() => manager.store.get(job.jobId).state === 'running');
    const steerRes = await manager.steer(job.jobId, 'steer instruction');
    assert.deepEqual(steerRes, { delivered: 'queued', message: 'Message queued for the next turn.' });
    assert.equal(manager.store.get(job.jobId).steers, 1);
    await until(() => ['completed', 'failed'].includes(manager.store.get(job.jobId).state));
    const result = await manager.result(job.jobId);
    assert.equal(result.state, 'completed');
    assert.equal(result.final, 'Steer turn done');
    const out = JSON.parse(
      readFileSync(join(dirname(manager.store.get(job.jobId).finalPath), 'steer-out.json'), 'utf8')
    );
    assert.equal(out.closed, true);
    assert.equal(out.turns, 2);
    assert.ok(out.received[0].endsWith('initial task'));
    assert.equal(out.received[1], 'steer instruction');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('a result with no pending steer closes stdin', async () => {
  const f = fixture();
  writeFileSync(
    f.script,
    `
    const fs = require('node:fs');
    let turns = 0;
    let buffer = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\\n')) >= 0) {
        const turn = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        turns++;
        console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Quick answer' } }));
      }
    });
    process.stdin.on('end', () => {
      fs.writeFileSync(process.argv[2], JSON.stringify({ turns, closed: true }));
    });
  `
  );
  const connector = new AgyConnector();
  connector.detect = async () => ({ available: true, exe: process.execPath });
  const build = connector.build.bind(connector);
  connector.build = job => ({
    ...build(job),
    exe: process.execPath,
    args: [f.script, join(dirname(job.finalPath), 'no-steer-out.json')],
  });
  const manager = new JobManager(connector, f.config);
  try {
    const job = await manager.start({
      prompt: 'quick task',
      cwd: f.home,
      mode: 'write',
    });
    await until(() => ['completed', 'failed'].includes(manager.store.get(job.jobId).state));
    const result = await manager.result(job.jobId);
    assert.equal(result.state, 'completed');
    assert.equal(result.final, 'Quick answer');
    const out = JSON.parse(
      readFileSync(
        join(dirname(manager.store.get(job.jobId).finalPath), 'no-steer-out.json'),
        'utf8'
      )
    );
    assert.equal(out.closed, true);
    assert.equal(out.turns, 1);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('read-mode recovery is still correct', async () => {
  const f = fixture();
  writeFileSync(
    f.script,
    `
    const fs = require('node:fs');
    let turns = 0;
    let buffer = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\\n')) >= 0) {
        const turn = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        turns++;
        if (turns === 1) {
          console.log(JSON.stringify({
            event: 'result',
            result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'command' }] },
          }));
        } else if (turns === 2) {
          if (!turn.message.content.includes('complete final answer')) process.exit(2);
          console.log(JSON.stringify({
            event: 'result',
            result: { status: 'SUCCESS', response: 'Recovered read answer' },
          }));
        }
      }
    });
    process.stdin.on('end', () => {
      fs.writeFileSync(process.argv[2], JSON.stringify({ turns, closed: true }));
    });
  `
  );
  const connector = new AgyConnector();
  connector.detect = async () => ({ available: true, exe: process.execPath });
  const build = connector.build.bind(connector);
  connector.build = job => ({
    ...build(job),
    exe: process.execPath,
    args: [f.script, join(dirname(job.finalPath), 'read-recovery-out.json')],
  });
  const manager = new JobManager(connector, f.config);
  try {
    const job = await manager.start({
      prompt: 'read task',
      cwd: f.home,
      mode: 'read',
    });
    await until(() => ['completed', 'failed'].includes(manager.store.get(job.jobId).state));
    const result = await manager.result(job.jobId);
    assert.equal(result.state, 'completed');
    assert.equal(result.final, 'Recovered read answer');
    const out = JSON.parse(
      readFileSync(
        join(dirname(manager.store.get(job.jobId).finalPath), 'read-recovery-out.json'),
        'utf8'
      )
    );
    assert.equal(out.closed, true);
    assert.equal(out.turns, 2);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('read-mode recovery combined with steering stays open until both results arrive', async () => {
  const f = fixture();
  writeFileSync(
    f.script,
    `
    const fs = require('node:fs');
    let turns = 0;
    let buffer = '';
    const received = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\\n')) >= 0) {
        const turn = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        turns++;
        received.push(turn.message.content);
        if (turns === 2) {
          // Turn 1 was initial prompt, Turn 2 was steer.
          // Emit result 1 (which triggers recovery turn)
          console.log(JSON.stringify({
            event: 'result',
            result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'command' }] },
          }));
        } else if (turns === 3) {
          // Turn 3 was recovery turn. Emit result for steer then result for recovery.
          console.log(JSON.stringify({
            event: 'result',
            result: { status: 'SUCCESS', response: 'Steer result' },
          }));
          setTimeout(() => {
            console.log(JSON.stringify({
              event: 'result',
              result: { status: 'SUCCESS', response: 'Final recovered answer' },
            }));
          }, 20);
        }
      }
    });
    process.stdin.on('end', () => {
      fs.writeFileSync(process.argv[2], JSON.stringify({ turns, received, closed: true }));
    });
  `
  );
  const connector = new AgyConnector();
  connector.detect = async () => ({ available: true, exe: process.execPath });
  const build = connector.build.bind(connector);
  connector.build = job => ({
    ...build(job),
    exe: process.execPath,
    args: [f.script, join(dirname(job.finalPath), 'read-steer-out.json')],
  });
  const manager = new JobManager(connector, f.config);
  try {
    const job = await manager.start({
      prompt: 'read task',
      cwd: f.home,
      mode: 'read',
    });
    await until(() => manager.store.get(job.jobId).state === 'running');
    const steerRes = await manager.steer(job.jobId, 'steer guidance');
    assert.deepEqual(steerRes, { delivered: 'queued', message: 'Message queued for the next turn.' });
    await until(() => ['completed', 'failed'].includes(manager.store.get(job.jobId).state));
    const result = await manager.result(job.jobId);
    assert.equal(result.state, 'completed');
    assert.equal(result.final, 'Final recovered answer');
    const out = JSON.parse(
      readFileSync(
        join(dirname(manager.store.get(job.jobId).finalPath), 'read-steer-out.json'),
        'utf8'
      )
    );
    assert.equal(out.closed, true);
    assert.equal(out.turns, 3);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('usagePercent returns max window percent from fake usage JSON and undefined on error', async () => {
  const fakeUsageJson = JSON.stringify({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                window: 'weekly',
                remaining_fraction: 0.7, // 30% used
                reset_time: '2026-11-01T00:17:22Z',
              },
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: 0.85, // 15% used
                reset_time: '2026-10-31T20:39:33Z',
              },
            ],
          },
        ],
      },
    },
  });

  const cOk = new AgyConnector({
    usageCache: testUsageCache(),
    runUsage: async () => fakeUsageJson,
  });
  assert.equal(await cOk.usagePercent(), 30);

  const cFail = new AgyConnector({
    usageCache: testUsageCache(),
    runUsage: async () => {
      throw new Error('quota command timed out');
    },
  });
  assert.equal(await cFail.usagePercent(), undefined);
});

test('JobManager launches with advisory usage above the old threshold', async () => {
  const f = fixture();
  const highUsageJson = JSON.stringify({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: 0.05, // 95% used
                reset_time: '2026-10-31T20:39:33Z',
              },
            ],
          },
        ],
      },
    },
  });

  const connector = new AgyConnector({
    usageCache: testUsageCache(),
    runUsage: async () => highUsageJson,
  });
  connector.detect = async () => ({ available: true, exe: process.execPath });
  const manager = new JobManager(connector, f.config);
  manager.connector.build = job => ({ exe: process.execPath, args: [f.script, job.finalPath], stdin: job.prompt });
  try {
    const launched = await manager.start({ prompt: 'advisory task', cwd: f.home });
    assert.equal(launched.state, 'queued');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('Goal C: steer during read-mode recovery turn queues as next turn instead of failing with closed input', async () => {
  const f = fixture();
  const recoveryStarted = join(f.home, 'recovery-started');
  writeFileSync(
    f.script,
    `
    const fs = require('node:fs');
    let turns = 0;
    let buffer = '';
    const received = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\\n')) >= 0) {
        const turn = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        turns++;
        received.push(turn.message.content);
        if (turns === 1) {
          console.log(JSON.stringify({ event: 'init', init: { conversation_id: 'agy-rec-conv' } }));
          console.log(JSON.stringify({
            event: 'result',
            result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'command' }] },
          }));
        } else if (turns === 2) {
          // Recovery turn is now running; signal parent so it steers mid-recovery.
          fs.writeFileSync(${JSON.stringify(recoveryStarted)}, '1');
        } else if (turns === 3) {
          // Steer arrived during recovery! Emit recovery result then steer result.
          console.log(JSON.stringify({
            event: 'result',
            result: { status: 'SUCCESS', response: 'Recovery answer' },
          }));
          setTimeout(() => {
            console.log(JSON.stringify({
              event: 'result',
              result: { status: 'SUCCESS', response: 'Steered after recovery' },
            }));
          }, 20);
        }
      }
    });
    process.stdin.on('end', () => {
      fs.writeFileSync(process.argv[2], JSON.stringify({ turns, received, closed: true }));
    });
  `
  );
  const connector = new AgyConnector();
  connector.detect = async () => ({ available: true, exe: process.execPath });
  const build = connector.build.bind(connector);
  connector.build = job => ({
    ...build(job),
    exe: process.execPath,
    args: [f.script, join(dirname(job.finalPath), 'mid-recovery-out.json')],
  });
  const manager = new JobManager(connector, f.config);
  try {
    const job = await manager.start({
      prompt: 'read task needing recovery',
      cwd: f.home,
      mode: 'read',
    });
    await until(() => {
      if (manager.store.get(job.jobId).state !== 'running') return false;
      try {
        return readFileSync(recoveryStarted, 'utf8') === '1';
      } catch {
        return false;
      }
    }, 'recovery turn started');
    const msgRes = await manager.message(job.jobId, 'focus on section 2');
    assert.deepEqual(msgRes, {
      delivered: 'queued',
      message: 'Message queued for the next turn.',
      jobId: job.jobId,
    });
    await until(() => ['completed', 'failed'].includes(manager.store.get(job.jobId).state));
    const result = await manager.result(job.jobId);
    assert.equal(result.state, 'completed');
    assert.equal(result.final, 'Steered after recovery');
    const out = JSON.parse(
      readFileSync(
        join(dirname(manager.store.get(job.jobId).finalPath), 'mid-recovery-out.json'),
        'utf8'
      )
    );
    assert.equal(out.closed, true);
    assert.equal(out.turns, 3);
    assert.equal(out.received[2], 'focus on section 2');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('Goal C: agent_message when input already closed at the very end waits for stop and resumes with resume-after-stop', async () => {
  const f = fixture();
  const stdinClosedFlag = join(f.home, 'stdin-closed');
  const allowExit = join(f.home, 'allow-exit');
  writeFileSync(
    f.script,
    `
    const fs = require('node:fs');
    let buffer = '';
    let firstPrompt = '';
    const isResumed = process.argv.includes('--resumed');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\\n')) >= 0) {
        const turn = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        firstPrompt = turn.message.content;
        console.log(JSON.stringify({ event: 'init', init: { conversation_id: 'agy-conv-42' } }));
        console.log(JSON.stringify({
          event: 'result',
          result: { status: 'SUCCESS', response: isResumed ? 'resumed:' + firstPrompt : 'first done' },
        }));
      }
    });
    process.stdin.on('end', () => {
      if (!isResumed) {
        fs.writeFileSync(${JSON.stringify(stdinClosedFlag)}, '1');
        // Stay alive briefly after stdin EOF so manager.message hits closed input while state is still running.
        const wait = () => {
          if (fs.existsSync(${JSON.stringify(allowExit)})) process.exit(0);
          setTimeout(wait, 20);
        };
        wait();
      }
    });
  `
  );
  const connector = new AgyConnector({ mcpConfigPath: join(f.home, 'absent-mcp.json') });
  connector.detect = async () => ({ available: true, exe: process.execPath });
  const build = connector.build.bind(connector);
  connector.build = job => ({
    ...build(job),
    exe: process.execPath,
    args: [f.script, ...(job.resumeSession ? ['--resumed'] : [])],
  });
  const manager = new JobManager(connector, f.config);
  try {
    const job = await manager.start({
      prompt: 'initial work',
      cwd: f.home,
      mode: 'write',
    });
    await until(() => {
      if (manager.store.get(job.jobId).state !== 'running') return false;
      try {
        return readFileSync(stdinClosedFlag, 'utf8') === '1';
      } catch {
        return false;
      }
    }, 'stdin closed while running');
    assert.equal(manager.store.get(job.jobId).state, 'running');

    // Call message while running with stdin closed; release the process shortly after.
    const msgPromise = manager.message(job.jobId, 'follow up after close');
    setTimeout(() => writeFileSync(allowExit, '1'), 80);
    const msgRes = (await msgPromise) as any;
    assert.equal(msgRes.delivered, 'resume-after-stop');
    assert.equal(msgRes.followUpOf, job.jobId);
    assert.ok(msgRes.resumedJobId && msgRes.resumedJobId !== job.jobId);
    assert.equal(msgRes.jobId, msgRes.resumedJobId);

    await until(() => ['completed', 'failed'].includes(manager.store.get(msgRes.resumedJobId).state));
    const resumedResult = await manager.result(msgRes.resumedJobId);
    assert.equal(resumedResult.state, 'completed');
    assert.equal(resumedResult.final, 'resumed:follow up after close');
    assert.equal(manager.store.get(msgRes.resumedJobId).resumeSession, 'agy-conv-42');
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('Goal C: agent_message rejects unknown job and sessionless stopped job with typed JobMessageError reasons', async () => {
  const f = fixture();
  const stdinClosedFlag = join(f.home, 'no-session-closed');
  const allowExit = join(f.home, 'no-session-exit');
  writeFileSync(
    f.script,
    `
    const fs = require('node:fs');
    let buffer = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\\n')) >= 0) {
        buffer = buffer.slice(newline + 1);
        // Emit result WITHOUT conversation_id so job cannot be resumed.
        console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'no session' } }));
      }
    });
    process.stdin.on('end', () => {
      fs.writeFileSync(${JSON.stringify(stdinClosedFlag)}, '1');
      const wait = () => {
        if (fs.existsSync(${JSON.stringify(allowExit)})) process.exit(0);
        setTimeout(wait, 20);
      };
      wait();
    });
  `
  );
  const connector = new AgyConnector();
  connector.detect = async () => ({ available: true, exe: process.execPath });
  const build = connector.build.bind(connector);
  connector.build = job => ({
    ...build(job),
    exe: process.execPath,
    args: [f.script],
  });
  const manager = new JobManager(connector, f.config);
  try {
    await assert.rejects(
      manager.message('does-not-exist', 'hello'),
      (error: unknown) => error instanceof JobMessageError && error.reason === 'unknown_job'
    );
    const job = await manager.start({ prompt: 'work', cwd: f.home, mode: 'write' });
    await until(() => {
      if (manager.store.get(job.jobId).state !== 'running') return false;
      try {
        return readFileSync(stdinClosedFlag, 'utf8') === '1';
      } catch {
        return false;
      }
    }, 'stdin closed');
    const msgPromise = manager.message(job.jobId, 'after close');
    setTimeout(() => writeFileSync(allowExit, '1'), 80);
    await assert.rejects(
      msgPromise,
      (error: unknown) => error instanceof JobMessageError && error.reason === 'no_session'
    );
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});
