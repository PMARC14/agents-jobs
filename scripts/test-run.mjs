// Own the shared run directory until the test runner and its stdio close.
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { cleanup } from './test-env.mjs';

export function supervise(child, host = process, clean = cleanup) {
  const forward = signal => child.kill(signal);
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) host.on(signal, forward);
  const finish = (code, signal) => {
    child.off('close', finish);
    for (const name of signals) host.off(name, forward);
    clean();
    const number = constants.signals[signal];
    host.exitCode = signal ? (Number.isInteger(number) ? 128 + number : 1) : (code ?? 1);
    if (Number.isInteger(number) && host.platform !== 'win32') host.kill(host.pid, signal);
  };
  child.once('close', finish);
  child.on('error', error => {
    console.error(error);
    if (!child.pid) finish(1);
  });
}

if (import.meta.main) {
  supervise(
    spawn(
      process.execPath,
      ['--import', './scripts/test-env.mjs', '--test', ...process.argv.slice(2)],
      { stdio: 'inherit', windowsHide: true }
    )
  );
}
