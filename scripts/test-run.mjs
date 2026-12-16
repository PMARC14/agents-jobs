// `npm test` entry. Node's test runner applies --import only in each test file's process, so
// shared per-run state is set up here: test-env (loaded first, as the run's owner) creates the run
// folder, probes the shared Job Object launcher once and deletes the folder when this process exits.
// Every test file inherits the folder through AGENTS_JOBS_TEST_RUN and works in its own subfolder.
import { spawnSync } from 'node:child_process';
import './test-env.mjs';

const run = spawnSync(
  process.execPath,
  ['--import', './scripts/test-env.mjs', '--test', ...process.argv.slice(2)],
  { stdio: 'inherit' }
);
if (run.error) console.error(run.error);
process.exit(run.status ?? 1);
