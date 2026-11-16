# Contributing

Development setup, validation commands and documentation rules for `agents-jobs`.

## Setup

1. Install the Node.js version pinned in [`.nvmrc`](.nvmrc).
2. Install dependencies: `npm ci`.
3. Run type checking and tests: `npm run lint` and `npm test`.
4. Check formatting: `npm run format:check`.

## Pull request flow

1. Branch from `origin/main` in a clean checkout or worktree; never commit directly to `main`.
2. Follow [AGENTS.md](AGENTS.md) (two-space indentation, single quotes, `.js` import extensions, Windows process creation behind `src/jobs/proc.ts`).
3. Run `npm run lint` and `npm test` sequentially on your branch.
4. Update [docs/agents-jobs.md](docs/agents-jobs.md) when behavior changes; keep each rule once, in one place, and record deep rationale in [docs/agents-jobs.reasoning.md](docs/agents-jobs.reasoning.md).
5. Open a pull request against `main` using [the PR template](.github/pull_request_template.md).
