import { existsSync, renameSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import spawn from 'cross-spawn';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(root, 'dist');
const staging = resolve(root, 'dist.tmp');
const previous = resolve(root, 'dist.old');
if (dirname(output) !== resolve(root))
  throw new Error('Build output must stay inside the repository');
// Compile beside dist and swap on success, so a failed compile keeps the previous dist: the
// global agy hook shim imports from it.
rmSync(staging, { recursive: true, force: true });
const require = createRequire(import.meta.url);
const result = spawn.sync(process.execPath, [require.resolve('typescript/bin/tsc'), '--outDir', staging], {
  cwd: root,
  stdio: 'inherit',
  windowsHide: true,
  shell: false,
});
if (result.error) throw result.error;
// Rename with a short retry: Windows scanners and open handles transiently fail with EPERM/EACCES/EBUSY.
async function rename(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { return renameSync(from, to); }
    catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 20) throw error;
      await sleep(100);
    }
  }
}
if (result.status === 0 && existsSync(staging)) {
  // Never leave no dist: move the old one aside, then put the new one in place or restore the old.
  rmSync(previous, { recursive: true, force: true });
  const hadOutput = existsSync(output);
  if (hadOutput) await rename(output, previous);
  try {
    await rename(staging, output);
  } catch (error) {
    if (hadOutput) await rename(previous, output);
    throw error;
  }
  try { rmSync(previous, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
} else {
  rmSync(staging, { recursive: true, force: true });
}
process.exitCode = result.status ?? 1;
