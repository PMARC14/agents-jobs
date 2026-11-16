# Handoff: agents-jobs

`agents-jobs` on `main`: build, local test suites (513/513 serial and paired concurrent), `npm run lint`, `npm audit` (0 advisories) and live verification (2026-11-16: wake, question/answer, relay with no `resumedJobId` or `supersededBy`, and `smoke --full` 12/12; build installed from the then-current `main`, later commits are documentation) pass.

## Current state

- Checkout and build: `<repo>` on `main` with built `dist/`; Node.js version pinned in [`.nvmrc`](.nvmrc) with matching `engines` and `@types/node`.
- Behavior and reviews: [background agents](docs/agents-jobs.md), [reasoning](docs/agents-jobs.reasoning.md) and [review history and dispositions](docs/agents-jobs.md#review-history-and-dispositions).
- CI policy: Windows `quick-check` on code/tooling PRs; weekly and manual full test and package validation (see [CI policy](README.md#ci)).

## Remaining gates

1. Manual client UI, notification and quota-display checks remain with the maintainer (live wake, question/answer, relay continuation and `smoke --full` 12/12 verified 2026-11-16).
2. Resolve hosted CI billing (blocking GitHub Actions runner allocation), then verify a green Windows workflow; keep Linux/macOS CI disabled unless requested.
3. Complete remaining rollout and local verification items (client config checks and live UI walkthroughs).
4. Supervisor confinement and multi-account isolation are not implemented (`trusted` and `full` execution modes run unsandboxed); design and prototype before enabling untrusted isolation.

## Working rules

- Work in isolated worktrees from `origin/main` (except during authorized local installation); follow [AGENTS.md](AGENTS.md) and never commit directly to `main`.
- Run `npm test` sequentially (parallel runs are reserved for deliberate load tests).
- Keep active jobs idle before rebuilding live `dist/`, rerun installers (`scripts/install-agy-bridge.sh`, `scripts/install-agy-hooks.sh`) when paths or hooks change, and restart MCP clients afterward.
- Unlink any `node_modules` junction inside temporary worktrees before removing them.
