# Contributing

Develop and validate changes to `agents-jobs` before opening a pull request.

## Pull requests

1. Follow the worktree and coding rules in [AGENTS.md](AGENTS.md).
2. Install the Node.js version in [`.nvmrc`](.nvmrc) and run `npm ci`.
3. Run the checks in [AGENTS.md](AGENTS.md) and run `npm run format:check`.
4. For behavior changes, record design rationale in [agents-jobs.reasoning.md](docs/agents-jobs.reasoning.md) when needed.
5. Open a pull request against `main` using the [PR template](.github/pull_request_template.md).

## CI

CI runs only on demand, because this private repo's Actions minutes are limited and Windows minutes bill double. Add the `run-ci` label to a pull request for `npm run lint`, `npm run build` and `npm pack --dry-run` on Linux, or `run-ci-full` to also run the full `npm test` and package validation on `windows-latest`. You can also use **Actions -> CI -> Run workflow** (tick **full** for the Windows suite). There is no push, schedule or automatic pull request trigger: run `npm run lint` and `npm test` locally before every pull request.
