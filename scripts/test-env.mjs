// Keep test processes, stores and native helper artifacts inside this worktree.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const directory = fileURLToPath(new URL('../.test-tmp/', import.meta.url));
mkdirSync(directory, { recursive: true });
// The process that creates the run folder owns it: scripts/test-run.mjs for `npm test`, or the test
// file itself in a direct `node --import ... --test <file>` run. Each test file under an owner gets
// its own subfolder (store, TEMP, CLI stubs), as before; only the launcher folder is shared.
const inherited = process.env.AGENTS_JOBS_TEST_RUN || undefined;
const owner = inherited === undefined;
const runDirectory = inherited ?? mkdtempSync(join(directory, 'run-'));
process.env.AGENTS_JOBS_TEST_RUN = runDirectory;
const home = owner ? runDirectory : mkdtempSync(join(runDirectory, 'file-'));
process.env.AGENTS_JOBS_TEST_HOME = home;
// Every store in the run shares one Job Object launcher, so a run compiles (and an
// application-control policy evaluates) at most one new helper.
process.env.AGENTS_JOBS_JOBWRAP_DIR = join(runDirectory, 'jobwrap');
process.env.TEMP = home;
process.env.TMP = home;
process.env.TMPDIR = home;
process.env.AGENTS_JOBS_HOME = join(home, 'store');
process.env.AGENTS_JOBS_CLAUDE_USAGE_DIR = join(home, 'claude-usage');

// Stub CLIs first on PATH, so no test reaches the real agy, codex or claude (spending quota or
// running agy's updater). On Windows the resolver refuses a non-npm `.cmd`, so the CLI reads as not runnable
// (as on CI); elsewhere each call is logged. Tests that need a CLI pass their own fake.
import { delimiter } from 'node:path';
import { writeFileSync, chmodSync } from 'node:fs';
const stubs = join(home, 'cli-stubs');
mkdirSync(stubs, { recursive: true });
const log = join(home, 'cli-stub-calls.log');
for (const name of ['agy', 'codex', 'claude']) {
  if (process.platform === 'win32')
    writeFileSync(
      join(stubs, `${name}.cmd`),
      `@echo ${name} %*>>"${log}"\r\n@echo ${name} is a test stub 1>&2\r\n@exit /b 1\r\n`
    );
  else {
    writeFileSync(
      join(stubs, name),
      `#!/bin/sh\necho "${name} $*" >> '${log}'\necho '${name} is a test stub' >&2\nexit 1\n`
    );
    chmodSync(join(stubs, name), 0o755);
  }
}
process.env.PATH = `${stubs}${delimiter}${process.env.PATH ?? ''}`;
process.env.AGENTS_JOBS_CLI_STUB_LOG = log;

if (owner) {
  // Exercise the real launch path once per run. A refused launcher runs the command directly.
  if (process.platform === 'win32' && process.env.AGENTS_JOBS_NO_JOBOBJECT !== '1') {
    try {
      const { jobWrapper, jobWrapperIssue } = await import('../dist/jobs/jobobject.js');
      const { runCommandSync } = await import('../dist/jobs/proc.js');
      runCommandSync(process.execPath, ['--version']);
      if (!jobWrapper()) {
        const reason = jobWrapperIssue() ?? 'Job Object launcher unavailable';
        process.env.AGENTS_JOBS_NO_JOBOBJECT = '1';
        process.env.AGENTS_JOBS_JOBOBJECT_SKIP = reason;
        console.error(`test-env: ${reason}; Job Object tests skip`);
      }
    } catch (error) {
      console.error(`test-env: launcher probe skipped: ${String(error)}`);
    }
  }
  // Remove the run folder (stores, TEMP and the launcher) when the runner exits.
  // AGENTS_JOBS_KEEP_TEST_TMP=1 keeps it for debugging.
  process.once('exit', cleanup);
}

export function cleanup() {
  if (!owner || process.env.AGENTS_JOBS_KEEP_TEST_TMP === '1') return;
  process.off('exit', cleanup);
  try {
    rmSync(runDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.error(`test-env: left ${runDirectory}: ${String(error)}`);
  }
}
