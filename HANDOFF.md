# Handoff: agents-jobs

Review fixes, regressions and behavior documentation are merged through [PR #4](https://github.com/PMARC14/agents-jobs/pull/4). The rename and installation switch were already complete.
The server has not been rebuilt or its installers rerun as part of this merge. Follow-up verification remains open.

## Current state

- Node toolchain: [`.nvmrc`](.nvmrc) pins local development and GitHub Actions. CI cadence and manual runs: [README](README.md#ci).
- Permanent repository: `C:/Users/pmadd/Git/agents-jobs`, branch `main`. The server runs from its `dist` directory; pulling source does not rebuild or restart it.
- State home and variables: `~/.agents-jobs`, `AGENTS_JOBS_*`. Launch/usage tools are per connector; management tools are shared `agent_*` tools.
- Behavior contract: [background agents](docs/agents-jobs.md). Findings and load evidence: [review record](docs/reviews/2026-11-15-handoff-review.md).
- Companion fixes and design draft are merged through [multi-agent PR #4](https://github.com/PMARC14/multi-agent/pull/4). The design still requires review before implementation.
- Retained evidence worktree: `C:/Users/pmadd/Git/agents-jobs.worktrees/handoff-review-2026-11-14`, branch `wip/handoff-review-2026-11-14`. Its ignored `.test-tmp` directory holds local test logs. Start future work from current `origin/main` in an isolated worktree.

## Merged fixes

| Area | Current source behavior |
| --- | --- |
| Answer versus expiry | One immutable, hard-linked per-question decision wins; readers recover even when compatibility mailbox writes fail. |
| Expired bridge calls | Metadata settlement cannot return control to a live worker; abort permits cleanup without a response. |
| MCP tasks | Concurrent follows return task acknowledgements; reconciliation waits only for the watcher that claimed an event. |
| Diagnostics | A normal question-expiry pause has no `cli_error` failure reason. |
| Windows cleanup | Cleanup gets 30 seconds, plus up to 3 seconds for native interruption. Other platforms retain 10 seconds plus interruption. Final load validation remains open. |

The server race, lifecycle and diagnostic bugs were found in this session by Codex and Astra while reviewing the changes supplied by the Fable handoff. That handoff already identified the cleanup-timing investigation and documentation/design work.

## Validation

- Node 26.13.1: lint, focused stdin checks (3/3) and the final full suite (503/503) passed in `node-ci-2026-11-15`. The first run passed 502/503; the existing stdin test now consumes the completed stream before asserting. Logs: `%TEMP%/node26-server-tests-20261115.log` and `%TEMP%/node26-server-tests-final-20261115.log`.
- Original `92f7a3b`: 496/496 passed alone. Deliberate concurrent suites passed 491/496 and 493/496, reproducing actual `killFailed: true` outcomes and expired-worker continuation.
- Merged runtime changes: lint passed, 18 focused regressions passed, and one full suite passed 503/503.
- The repeat passed 501/503 with two MCP timeouts while Modern Standby overlapped the run (09:52–12:22 local, 2026-11-15). All three targeted MCP cases passed immediately afterward. This is not a passing repeat. Evidence: `.test-tmp/handoff-validation-ready.*` and `.test-tmp/handoff-validation-second.*` in the retained worktree.
- CI passed all seven OS/Node jobs and package validation on the runtime changes. Consult GitHub for later merge/head checks.
- Astra completed the original server/companion reviews and one server-fix review. Argon high completed an independent static review and citation audit at `a4e9839`: [Argon report](docs/reviews/2026-11-15-argon-review.md). Its retained findings require triage; this review does not close the runtime validation gates.

## Remaining work

1. Run an uninterrupted repeat full suite with the machine awake, preferably on AC. Use the companion `hold` skill for long validation. Rerun lint and both full suites if code changes.
2. Repeat the paired-suite load experiment against the final build, without rebuilding between concurrent runs. Confirm cleanup and expiry behavior separately from test readiness.
3. Triage the retained findings in the Argon report. Reproduce code defects before implementation; land follow-up fixes through new PRs and rerun affected checks.
4. Coordinate the permanent build and installers with other chats. Run `npm run smoke -- --full` against the matching build, then restart Claude Code and verify one real task wake. Smoke spends real CLI quota. The 2026-11-14 installed baseline passed agy 6/6 and Codex 7/7; those results do not validate these fixes.
5. Review the companion supervisor proposal before implementation. No supervisor, Windows sandbox backend or multi-account implementation exists yet.
6. Triage the existing dependency advisories from `npm audit`: 12 total (1 critical, 7 high, 4 moderate). The Node/CI change does not update dependencies; the proposed Zod fix includes a major-version migration.
7. After retaining needed evidence and completing integration, remove obsolete worktrees and branches. The PC defaults to Node 26.13.1; remove Node 24.21.0 only after existing processes using it exit.

## Worktree and installation rules

- Build/test in an isolated worktree, not the live checkout, except for a coordinated installation. Run one full suite at a time outside the deliberate load experiment.
- The retained worktree's `node_modules` is a junction to the permanent checkout. Unlink it before worktree removal; never recursively delete through it.
- Keep commits on branches, authored `pmarc14 <16502495+PMARC14@users.noreply.github.com>`, without AI attribution. `main` lands through PRs.
- Install scripts own home configuration; do not edit installed profiles by hand.

## Remaining limits

- agy on-request approvals detect a missing hook after a call may run; use Codex for approval-dependent work.
- `trusted` has no Windows sandbox. Account changes still share connector state.
- agy signed-out usage and the final client-specific task seams still need live checks. agy steering waits for the next turn; `acceptForSession` covers one call.
