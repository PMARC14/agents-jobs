import { existsSync, renameSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import spawn from 'cross-spawn';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(root, 'dist');
const staging = resolve(root, 'dist.tmp');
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
if (result.status === 0 && existsSync(staging)) {
  rmSync(output, { recursive: true, force: true });
  renameSync(staging, output);
} else {
  rmSync(staging, { recursive: true, force: true });
}
process.exitCode = result.status ?? 1;
