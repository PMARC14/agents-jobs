# Contributing

Develop and validate changes to `agents-jobs` before opening a pull request.

## Pull requests

1. Follow the worktree and coding rules in [AGENTS.md](AGENTS.md).
2. Install the Node.js version in [`.nvmrc`](.nvmrc) and run `npm ci`.
3. Run `npm run format`, `npm run lint` and `npm test`.
4. For behavior changes, record design rationale in [agents-jobs.reasoning.md](docs/agents-jobs.reasoning.md) when needed.
5. Open a pull request against `main` using the [PR template](.github/pull_request_template.md).
6. After merging, clean up worktrees, branches, test folders and stale launchers with [Development cleanup](docs/development-cleanup.md).

## CI

CI runs only the cheap check by itself, to keep Windows runs for when they matter. Every update to a ready (non-draft) pull request runs `npm run lint`, `npm run format:check`, `npm run build`, the POSIX tests and `npm pack --dry-run` on Linux; changes only to Markdown, `docs/` or `LICENSE` skip it, and the `run-ci` label runs it on demand (for example on a draft). Add the `run-ci-full` label, or use **Actions -> CI -> Run workflow** with **full**, to also run `npm test` and package validation on `windows-latest`; do that before a release or a risky merge. There is no push or schedule trigger, and the rest of the test suite does not run on Linux yet. The test environment puts stub `agy`, `codex` and `claude` commands first on `PATH`, so tests never run the real CLIs; tests that need one pass a fake. Each `npm test` run (`scripts/test-run.mjs`) shares one run folder and one Job Object launcher (`AGENTS_JOBS_JOBWRAP_DIR`) and checks it at startup. Each test process that uses an available launcher probes it once. When Smart App Control or another policy refuses it at startup, the run sets `AGENTS_JOBS_NO_JOBOBJECT=1` and the Job Object tests skip with that reason. The run folder under `.test-tmp/` (stores and `TEMP`) is deleted on exit; set `AGENTS_JOBS_KEEP_TEST_TMP=1` to keep it.

When a CLI or MCP client update breaks something, see [Keeping up with CLI updates](docs/cli-updates.md).
