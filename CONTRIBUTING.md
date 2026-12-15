# Contributing

Develop and validate changes to `agents-jobs` before opening a pull request.

## Pull requests

1. Follow the worktree and coding rules in [AGENTS.md](AGENTS.md).
2. Install the Node.js version in [`.nvmrc`](.nvmrc) and run `npm ci`.
3. Run `npm run format`, `npm run lint` and `npm test`.
4. For behavior changes, record design rationale in [agents-jobs.reasoning.md](docs/agents-jobs.reasoning.md) when needed.
5. Open a pull request against `main` using the [PR template](.github/pull_request_template.md).

## CI

CI runs only the cheap check by itself, to keep Windows runs for when they matter. Every update to a ready (non-draft) pull request runs `npm run lint`, `npm run format:check`, `npm run build`, the POSIX tests and `npm pack --dry-run` on Linux; changes only to Markdown, `docs/` or `LICENSE` skip it, and the `run-ci` label runs it on demand (for example on a draft). Add the `run-ci-full` label, or use **Actions -> CI -> Run workflow** with **full**, to also run `npm test` and package validation on `windows-latest`; do that before a release or a risky merge. There is no push or schedule trigger, and the rest of the test suite does not run on Linux yet. The test environment puts stub `agy`, `codex` and `claude` commands first on `PATH`, so tests never run the real CLIs; tests that need one pass a fake.

When a CLI or MCP client update breaks something, see [Keeping up with CLI updates](docs/cli-updates.md).
