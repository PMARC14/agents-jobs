# Handoff: agents-jobs

`agents-jobs` on `main`: build, local test suites (513/513 serial and paired concurrent), `npm run lint`, `npm audit` (0 advisories) and live verification (2026-11-16: wake, question/answer, relay with no `resumedJobId` or `supersededBy`, and `smoke --full` 12/12; build installed from the then-current `main`, later commits are documentation) pass.

## Current state

- Checkout and build: `<repo>` on `main` with built `dist/`; Node.js version pinned in [`.nvmrc`](.nvmrc) with matching `engines` and `@types/node`.
- Behavior and reviews: [background agents](docs/agents-jobs.md), [reasoning](docs/agents-jobs.reasoning.md) and [review history and dispositions](docs/agents-jobs.md#review-history-and-dispositions).
- CI policy: Windows `quick-check` on code/tooling PRs; weekly and manual full test and package validation (see [CI policy](README.md#ci)).

## Remaining gates

1. After the next Claude restart, call `health` and confirm each connector's `state` and `summary` (the build with login and CLI state reporting is installed; see [docs](docs/agents-jobs.md)). Manual superseded-history and pending-input suppression UI checks remain with the maintainer.
2. Hosted CI: resolve GitHub billing, then verify one green Windows workflow at month end; keep Linux and macOS CI disabled unless requested.
3. Clean-machine install and rollback, and a signed-out profile test (`health` should report `needs_login`, and the quota probes must not disturb a working login). Standby is covered by the wake-hold skill.
4. Isolation is not implemented: `trusted` and `full` run unsandboxed. The ordered spikes are in the companion setup's native-first boundary design; the first is whether Codex `trusted` can use Codex's own Windows sandbox.

## Next work, in priority order

1. Pass an allowlisted environment to workers (the agy connector currently spreads the full process environment).
2. Suppress hooks, filters and sparse or lazy-fetch config when creating worktrees, and harden patch collection against a worker-owned `.git`.
3. Add an hourly launch cap to stop runaway fan-out.
4. Later: a read-only patch viewer, role presets and a PR-feedback loop.

## Working rules

- Work in isolated worktrees from `origin/main` (except during authorized local installation); follow [AGENTS.md](AGENTS.md) and never commit directly to `main`.
- Run `npm test` sequentially (parallel runs are reserved for deliberate load tests).
- Keep active jobs idle before rebuilding live `dist/`, rerun installers (`scripts/install-agy-bridge.sh`, `scripts/install-agy-hooks.sh`) when paths or hooks change, and restart MCP clients afterward.
- Unlink any `node_modules` junction inside temporary worktrees before removing them.
