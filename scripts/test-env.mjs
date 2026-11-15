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
