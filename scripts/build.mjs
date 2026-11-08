import { rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import spawn from 'cross-spawn';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(root, 'dist');
if (dirname(output) !== resolve(root))
  throw new Error('Build output must stay inside the repository');
rmSync(output, { recursive: true, force: true });
const require = createRequire(import.meta.url);
const result = spawn.sync(process.execPath, [require.resolve('typescript/bin/tsc')], {
  cwd: root,
  stdio: 'inherit',
  windowsHide: true,
  shell: false,
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
