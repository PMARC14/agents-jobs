# Contributing

Develop and validate changes to `agents-jobs` before opening a pull request.

## Pull requests

1. Follow the worktree and coding rules in [AGENTS.md](AGENTS.md).
2. Install the Node.js version in [`.nvmrc`](.nvmrc) and run `npm ci`.
3. Run the checks in [AGENTS.md](AGENTS.md) and run `npm run format:check`.
4. For behavior changes, record design rationale in [agents-jobs.reasoning.md](docs/agents-jobs.reasoning.md) when needed.
5. Open a pull request against `main` using the [PR template](.github/pull_request_template.md).

## CI

Pull requests changing code or tooling run `npm run lint`, `npm run build` and `npm pack --dry-run` on `windows-latest`. Full `npm test` and package validation run weekly (Monday 04:17 UTC) and manually via **Actions -> CI -> Run workflow**. Pushes and docs-only pull requests skip CI. Enable Linux or macOS CI only on request.
