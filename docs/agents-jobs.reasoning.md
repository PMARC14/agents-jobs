# Background agents: reasoning

Design rationale for rules cited as `(R#)` in [agents-jobs.md](agents-jobs.md), ordered newest first.

## R9 (2026-11-16): `exit.json` sentinel before record update

A crash between post-run verification or cleanup and store record persistence otherwise marks the job `lost` or `completed`, masking `verify_failed` or stop reasons and losing `finishedAt`. Keeping the sentinel immutable and separate from `meta.json` avoids partial-write ambiguity.

## R8 (2026-11-16): Stable agy hook shim and atomic `dist` swap

Deleting or emptying `dist` mid-build breaks active `PreToolUse` hooks. A Node-builtin shim plus an atomic `dist.tmp` -> `dist` -> `dist.old` swap keeps the handler resolvable across builds and fails closed on transient import errors.

## R7 (2026-11-16): `hook-seen` post-call detection for agy approvals

`on-request` agy jobs run with broad session allow rules where the external hook is the sole approval gate. Because the server cannot prevent a disabled or missing hook prior to spawn, checking `hook-seen` per tool step bounds unapproved execution to at most one tool call.

## R6 (2026-11-16): Drain hook stdin to EOF on every path

Closing stdin early on large tool payloads causes `EPIPE` in agy, even when the hook ignores non-job or `never`-approval invocations.

## R5 (2026-11-16): Post-deadline answer re-read in agy hook

Re-checking `approval.json` once after the deadline avoids rejecting an `agent_answer` written right on the timeout boundary.

## R4 (2026-11-16): Non-attributable main-checkout worktree escape check

Editors, concurrent jobs or external tools can modify the main checkout during a worktree job. Subtracting `collect-windows.json` and surfacing `worktreeEscape` warns the caller without false-failing the job.

## R3 (2026-11-16): Failover hand-off names the prior directory

Changed files listed in a failover summary remain in the prior job's `cwd` or worktree, whereas the target-connector continuation may run in a different directory.

## R2 (2026-11-16): `trusted` mode for Windows MSYS2 and Git Bash

Windows Git Bash and MSYS2 commands fail inside CLI sandboxes. Providing an unsandboxed `accept-edits` tier avoids forcing callers into `full` permission bypass.

## R1 (2026-11-15): 30-second Windows process-tree cleanup budget

Paired-load testing (`handoff-review`) reproduced `killFailed: true` timeouts under the earlier 10-second Windows budget. Holding slot reservations until confirmed tree exit prevents `maxJobs` oversubscription while descendants terminate.
