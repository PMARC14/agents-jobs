# Handoff: agents-jobs

The rename and installation switch are complete. The installed server uses `~/Git/agents-jobs/dist`, `~/.agents-jobs`, `AGENTS_JOBS_*`, connector launch/usage tools and shared `agent_*` management tools.
Review fixes are in [draft PR #4](https://github.com/PMARC14/agents-jobs/pull/4), branch `wip/handoff-review-2026-11-14`; they are not installed or merged.

## Resume here

- Worktree: `C:/Users/pmadd/Git/agents-jobs.worktrees/handoff-review-2026-11-14`.
- Work branch base: `92f7a3b`. Runtime sources and live `dist` in the permanent checkout are unchanged; current-state HANDOFF updates land separately.
- Review and load evidence: [review record](https://github.com/PMARC14/agents-jobs/blob/wip/handoff-review-2026-11-14/docs/reviews/2026-11-15-handoff-review.md).
- Behavior and tool contract: [background agents](docs/agents-jobs.md).
- Companion work: `C:/Users/pmadd/Git/multi-agent.worktrees/supervisor-design-2026-11-15`, branch `wip/supervisor-design-2026-11-15`.
- User requested autonomous fixes and PRs, then a documented stopping point. Preserve this work in a draft PR until the remaining checks pass.

## Changes awaiting integration

| Area | Branch behavior |
| --- | --- |
| Answer versus expiry | One immutable, hard-linked per-question decision wins. Readers recover from that decision even when compatibility mailbox writes fail. |
| Expired bridge calls | Managed calls stay pending until cancellation; metadata settlement cannot return control to a live worker. Cancellation releases the claim without sending a response. |
| MCP tasks | Concurrent follows return task acknowledgements; reconciliation waits only for the watcher that claimed an event. |
| Diagnostics | A normal question-expiry pause has no `cli_error` failure reason. |
| Windows cleanup | Cleanup gets 30 seconds, plus up to 3 seconds for native interruption. Other platforms retain 10 seconds plus interruption. This change still needs load validation. |
| Tests | Added race/crash/cancellation regressions. Quota-reset tests advance persisted resets after observing pauses; timeout tests await cleanup. |

## Validation

- Unchanged `92f7a3b`: all 496 tests passed in one solo run.
- Unchanged code under two simultaneous suites: 491/496 and 493/496 passed. Actual `killFailed: true` outcomes and expired-worker continuation were reproduced; see the review record.
- Updated branch: `npm run lint` passed; 18 focused regression tests passed.
- Full `npm test`: 503/503 passed once. The repeat passed 501/503 with two MCP timeouts during Modern Standby (09:52–12:22 local, 2026-11-15); it is not a pass. All three targeted MCP cases passed immediately afterward. Logs/exit codes: `.test-tmp/handoff-validation-ready.*` and `.test-tmp/handoff-validation-second.*`.
- GitHub CI for the functional draft passed all seven OS/Node jobs and package validation. Later handoff-only commits do not change runtime code.
- Astra completed the original server and companion-repository reviews and one server-fix review. A subsequent review request hit its usage limit. Final changes have not had a completed independent review.

## Remaining checks

1. Run an uninterrupted repeat full suite with the machine awake, preferably on AC; use the companion `hold` skill for long validation. The Modern Standby run does not satisfy the repeat gate. Rerun lint and both full suites if code changes.
2. Repeat the paired-suite load experiment against the final build, without rebuilding between concurrent runs. Confirm cleanup and expiry behavior; distinguish test readiness failures from product failures.
3. Run `npm run smoke -- --full`. It spends real Codex/agy quota. The last known installed build passed agy 6/6 and Codex 7/7 with `--full` on 2026-11-14; that does not validate this branch.
4. Finish independent review, move the draft PR to ready, and merge only passing changes. Coordinate installation/rebuild with other chats, then restart Claude Code.
5. Check one task wake in a real Claude Code chat started after restart. This remains unverified.
6. Review the companion supervisor design before implementation. No supervisor, sandbox backend or multi-account implementation was started.

## Worktree rules

- Build and test here, never in the installed main checkout. Run one full suite at a time except for the deliberate load experiment.
- `node_modules` is a junction to the main checkout's dependencies. Unlink that junction before any worktree removal; never recursively delete through it.
- Keep commits on the named branch, authored `pmarc14 <16502495+PMARC14@users.noreply.github.com>`, with no AI attribution. `main` lands through PRs.
- Do not edit installed home configuration by hand; use installers after integration.

## Remaining limits

- agy on-request approvals detect a missing hook after a call may already run; use Codex for approval-dependent work.
- `trusted` currently has no Windows sandbox. Account changes still share connector state.
- agy signed-out usage and the final client-specific task seams still need live checks. Native agy steering waits for the next turn; `acceptForSession` covers one call.
