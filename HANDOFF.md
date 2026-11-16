# Handoff: agents-jobs

Runtime fixes are merged through [PR #4](https://github.com/PMARC14/agents-jobs/pull/4); Node and Windows-only CI changes are merged through [PR #9](https://github.com/PMARC14/agents-jobs/pull/9).
Argon review is complete; its retained findings require triage. The installed server has not been rebuilt or restarted for these merges.

## Current state

- Permanent checkout: `C:/Users/pmadd/Git/agents-jobs`, branch `main`. Its `dist` directory is live; pulling source does not rebuild or restart it.
- Node toolchain: [`.nvmrc`](.nvmrc). Actions policy and manual runs: [README](README.md#ci).
- Behavior contract: [background agents](docs/agents-jobs.md). Earlier fixes and load evidence: [review record](docs/reviews/2026-11-15-handoff-review.md).
- Independent review: [Argon report](docs/reviews/2026-11-15-argon-review.md), five retained code findings at `a4e9839`. Reproduce claims before implementation; unverified concerns are separate.
- Companion: `C:/Users/pmadd/Git/multi-agent`. Its HANDOFF owns companion fixes, validation and the unimplemented supervisor proposal.

## Validation

- Node 26.13.1: lint, focused stdin checks (3/3), agy read checks (5/5), and two serial local full runs (503/503 each) passed after the stream-timing and forced-EOF fixture corrections.
- The [hosted Windows test job](https://github.com/PMARC14/agents-jobs/actions/runs/43753270295/job/132931715788) passed 503/503. Its separate package job was blocked before runner allocation by account billing/spending settings. This is not a green full workflow.
- Packaging now follows tests on the same Windows runner. The exact package content/size script passed locally (447229 bytes); workflow validation with actionlint 1.7.12 and document/diff checks passed. The consolidated hosted workflow still needs a run once billing permits it.
- Logs: `%TEMP%/node26-server-tests-final-20261115.log`, `%TEMP%/node26-server-windows-only-final-20261115.log` and `%TEMP%/windows-full-pass-20261116.log`.
- Earlier Modern Standby and paired-load failures remain in the review record. They do not invalidate the subsequent serial passes; final paired-load validation remains open.

## Remaining work

1. Triage and fix retained Argon code findings, preserving the original report and recording dispositions and validation. Use new branches and PRs.
2. Address the existing dependency advisories from `npm audit`: 12 total (1 critical, 7 high, 4 moderate). The proposed Zod remediation includes a major migration; do not blindly force it.
3. Repeat the paired-suite load experiment against the final build without rebuilding between concurrent runs. Confirm cleanup and expiry independently of test readiness.
4. Coordinate the permanent build/installers with active chats. Run matching-build `npm run smoke -- --full`, restart Claude Code and verify a real task wake. Smoke uses real CLI quota; earlier installed-baseline results predate the fixes.
5. Resolve the GitHub account billing/spending restriction before expecting new hosted checks. Do not change billing settings without user authorization.
6. Resolve the companion supervisor design gaps before implementation. No supervisor, enforced Windows sandbox or multi-account backend is implemented.
7. Remove obsolete task worktrees after preserving evidence. The PC defaults to Node 26.13.1; uninstall Node 24.21.0 only after processes using it exit.

## Worktree and installation rules

- Build/test in isolated worktrees. Run one full suite at a time outside the deliberate load experiment.
- Retained evidence: `C:/Users/pmadd/Git/agents-jobs.worktrees/handoff-review-2026-11-14`, branch `wip/handoff-review-2026-11-14`; logs are under ignored `.test-tmp`.
- That evidence worktree's `node_modules` is a junction to the permanent checkout. Unlink it before removal; never recursively delete through it.
- Start future work from current `origin/main`. Keep changes on branches; land through PRs under the repository commit instructions.
- Installers own home configuration. Do not manually edit installed profiles or rebuild the live checkout without coordination.

## Limits

Current approval, steering, sandbox and live-validation limits are maintained in the [behavior contract](docs/agents-jobs.md).
