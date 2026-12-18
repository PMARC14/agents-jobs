// Own the shared run directory until the test runner and its stdio close.
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { cleanup } from './test-env.mjs';

export function supervise(child, host = process, clean = cleanup) {
  const forward = signal => child.kill(signal);
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) host.on(signal, forward);
  child.on('error', error => console.error(error));
  child.once('close', (code, signal) => {
    for (const name of signals) host.off(name, forward);
    clean();
    host.exitCode = code ?? (signal ? 128 + constants.signals[signal] : 1);
    if (signal && host.platform !== 'win32') host.kill(host.pid, signal);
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
