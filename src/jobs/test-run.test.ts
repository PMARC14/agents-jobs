import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

test('test runner forwards signals, waits for close, cleans up and preserves status', async () => {
  const { supervise } = await import(new URL('../../scripts/test-run.mjs', import.meta.url).href);
  for (const [code, signal, status] of [
    [0, null, 0],
    [9, null, 9],
    [null, 'SIGTERM', 143],
    [null, null, 1],
  ]) {
    const events: string[] = [];
    const child = Object.assign(new EventEmitter(), { kill: (s: string) => events.push(s) });
    const host = Object.assign(new EventEmitter(), {
      exitCode: undefined as number | undefined,
      platform: 'linux',
      pid: 10,
      kill: (pid: number, s: string) => events.push(`${pid} ${s}`),
    });
    supervise(child, host, () => events.push('cleanup'));
    host.emit('SIGINT', 'SIGINT');
    child.emit('exit', code, signal);
    assert.deepEqual(events, ['SIGINT']);
    child.emit('close', code, signal);
    assert.deepEqual(events, ['SIGINT', 'cleanup', ...(signal ? ['10 SIGTERM'] : [])]);
    assert.equal(host.exitCode, status);
    assert.equal(host.listenerCount('SIGINT'), 0);
  }
});
