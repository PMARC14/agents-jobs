# Argon follow-up disposition

The five retained server findings are corrected, with regressions. Original findings remain in [Argon’s report](2026-11-15-argon-review.md).
This record covers the implementation and local validation; it is not a general portability claim.

| Finding | Correction | Regression evidence |
| --- | --- | --- |
| F1: public message/expiry race | The tool uses the manager’s synchronized message path and pending-input guards. | Public message dispatch waits for cleanup and resumes the original native session. |
| F2: answer/expiry confusion | Explicit result state distinguishes answers from expiry; transient reads remain retryable. | Sentinel-equal answer and locked winning answer tests. |
| F3: missing expiry marker/mailbox | Remember the observed question and recover unseen decisions on directory changes. Consume the directory stamp only after a successful read. | Observed/unobserved recovery and transient-lock retry without another directory write. |
| F4: quota transitions | Preserve pause event identity and model provenance; release quota peers when their scope pause clears. Keep non-quota pauses. | Extended-pause sequence/marker test and group pause/follow suites. |
| F5: process finalization | All termination paths share a bounded resource finalizer; late closure rechecks retained reservations. | Held-pipe, stream-error, blocked registration, worker/verification reservation tests. |

## Dependencies and runtime

Node requirements and typings use Node 26. The secured dependency update includes MCP SDK 1.32.2 and Zod 4.6.7. Schema conversion uses Zod’s native input-schema conversion; the legacy converter is no longer a direct dependency. `npm audit` reports zero advisories. Repository/package metadata points to this fork.

The Zod migration follows its [official migration guide](https://zod.dev/v4/changelog) and [JSON Schema contract](https://zod.dev/json-schema); the patched release addresses the [collection-validation advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).

## Validation

- Lint and the final serial suite passed: 513/513.
- Both deliberate concurrent suites passed: 513/513 each against the same build without rebuilding between them.
- Real CLI smoke passed 12/12 on the preceding build. Final installed-build results are recorded in the shared [Claude handoff](https://github.com/PMARC14/orchestrator-setup/blob/main/docs/CLAUDE-HANDOFF.md).
- Sol high independently reviewed server `fdde4db..afe52ff` and companion `12ebb9e..c5b9d4c`. It found one P2 recovery-stamp retry defect; its regression failed before the correction and passed afterward. No other concrete companion defect was reported. The final one-line correction was validated locally, not independently re-reviewed.
- Smoke timeout races now clear losing deadline timers. No hosted green-workflow claim is made while GitHub account billing blocks runner allocation.

Local logs are `%TEMP%/argon-server-release-20261116.log` and `%TEMP%/argon-release-load-{a,b}-20261116.tap`. The independent read-only review is job `3fa1941a-3101-4280-846d-217ea4e317a3`.
