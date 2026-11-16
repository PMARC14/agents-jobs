# Handoff review and load investigation

The server review covers `git diff e8c2d8c..92f7a3b -- src`. Confirmed findings and regressions are merged through [PR #4](https://github.com/PMARC14/agents-jobs/pull/4); subsequent validation and follow-up fixes are recorded in [HANDOFF](../../HANDOFF.md).

## Confirmed findings

Locations below refer to the reviewed baseline. The current implementation is in the linked files.

| Severity | Baseline location | Failure scenario | Branch correction |
| --- | --- | --- | --- |
| P1 | `src/jobs/question-expiry.ts:12`, `src/jobs/bridge.ts:96` | Separate processes can accept an answer and publish expiry; the caller receives success but no continuation gets the answer. | [Immutable decision](../../src/jobs/question-decision.ts), authoritative reads and recovery when compatibility writes fail. |
| P2 | `src/server/mcp-tasks.ts:291` | Two task follows against one pending question can both await completion; the losing call never returns its task ID until another event. | [Watcher readiness and explicit sampling](../../src/server/mcp-tasks.ts); await only the claiming watcher's result. |
| P3 | `src/jobs/store.ts:93` | Expected expiry is labelled `failureReason: cli_error`. | [Expiry pause classification](../../src/jobs/store.ts) returns no failure reason. |
| P1 | `src/bridge/agent-bridge.ts:173` | Cleanup settles metadata before a worker is dead; the expired bridge call returns and the worker continues. | [Abort-aware hold](../../src/bridge/agent-bridge.ts) does not finish on a metadata transition. |

Checked, OK: event sequence increments and reservation, resumed-job routing, shared management schemas, completed steering acknowledgement tasks, advisory scheduling removal and quota-pause scopes.

Astra independently reviewed the original server changes, the companion repository and the first server-fix diff. Its final review request hit a usage limit; no clean final-review verdict is claimed.

## Reproductions

- Deterministic answer/expiry interleaving on the baseline produced `answerAccepted: true`, `expired: true`, `retainedExpiry: true` and answer `B`.
- Concurrent task-follow creation produced `["completed", "tools/call blocked"]` after 150 ms; the blocked call released only at the next event.
- The 496-test baseline passed alone. Two concurrent runs of `node --import ./scripts/test-env.mjs --test --test-reporter=tap "dist/**/*.test.js"` passed 491 and 493 tests respectively.
- Run A: three expired-worker continuation assertions failed, the quota-pause observation timed out, and Windows descendant cancellation reported `killFailed: true`.
- Run B: the manager's 10-second result poll still saw `running`, the quota-pause observation timed out, and cancel-before-spawn reported `killFailed: true` at approximately 10 seconds.
- Raw local evidence is retained in `.test-tmp/load-a.tap` and `.test-tmp/load-b.tap` in the worktree. It is excluded from git.

## Recorded baseline checks

- `npm run lint`: passed.
- Focused decision, task-surface and bridge tests: 18 passed, zero failed.
- Full suite: 503/503 passed once. The repeat passed 501/503, with two MCP timeouts and multi-hour timer delays. Kernel-Power events 506/507 show Modern Standby from 09:52:28 to 12:22:11 local on 2026-11-15, overlapping the failures. All three targeted MCP cases passed in 8.3 seconds afterward; the interrupted full run is not counted as a pass.
- GitHub CI on the functional draft: all seven OS/Node matrix jobs and package validation passed.
- Current validation and remaining integration gates are maintained in [HANDOFF](../../HANDOFF.md).

## Cleanup budget decision

The merged code increases Windows cleanup from 10 to 30 seconds, retaining up to 3 seconds for native interruption. It keeps process identities and reserved slots until cleanup is confirmed. This is a provisional product change supported by the reproduced `killFailed` outcomes; the final load result is maintained in [HANDOFF](../../HANDOFF.md).

Keep normal test runs sequential. The paired-suite run is a deliberate stress experiment, not the default acceptance command. Tests now separate worker startup, observing a pause, advancing its persisted reset, and confirming cleanup.
