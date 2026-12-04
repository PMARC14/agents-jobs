// Keep test processes, stores and native helper artifacts inside this worktree.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const directory = fileURLToPath(new URL('../.test-tmp/', import.meta.url));
mkdirSync(directory, { recursive: true });
const runDirectory = process.env.AGENTS_JOBS_TEST_HOME ?? mkdtempSync(join(directory, 'run-'));
process.env.AGENTS_JOBS_TEST_HOME = runDirectory;
process.env.TEMP = runDirectory;
process.env.TMP = runDirectory;
process.env.TMPDIR = runDirectory;
process.env.AGENTS_JOBS_HOME = join(runDirectory, 'store');
process.env.AGENTS_JOBS_CLAUDE_USAGE_DIR = join(runDirectory, 'claude-usage');

// Stub CLIs first on PATH, so no test reaches the real agy, codex or claude (spending quota or
// running agy's updater). On Windows the resolver refuses a non-npm `.cmd`, so the CLI reads as not runnable
// (as on CI); elsewhere each call is logged. Tests that need a CLI pass their own fake.
import { delimiter } from 'node:path';
import { writeFileSync, chmodSync } from 'node:fs';
const stubs = join(runDirectory, 'cli-stubs');
mkdirSync(stubs, { recursive: true });
const log = join(runDirectory, 'cli-stub-calls.log');
for (const name of ['agy', 'codex', 'claude']) {
  if (process.platform === 'win32')
    writeFileSync(join(stubs, `${name}.cmd`), `@echo ${name} %*>>"${log}"\r\n@echo ${name} is a test stub 1>&2\r\n@exit /b 1\r\n`);
  else {
    writeFileSync(join(stubs, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\necho '${name} is a test stub' >&2\nexit 1\n`);
    chmodSync(join(stubs, name), 0o755);
  }
}
process.env.PATH = `${stubs}${delimiter}${process.env.PATH ?? ''}`;
process.env.AGENTS_JOBS_CLI_STUB_LOG = log;
