# Background agents reasoning

Design rationale for rules cited as `(R#)` in [agents-jobs.md](agents-jobs.md), ordered newest first.

## R11 (2026-11-24): Claude connector mirrors agy

agy orchestrators have no native Sonnet or Haiku; `claude_agent` gives them that tier. Claude Code keeps native subagents. The connector mirrors agy (`claude -p` stream-json, stdin held per turn for next-turn steering, bridge-only MCP config) to reuse the stdin, resume and process-tree code. Rejected: native approvals in the first PR (about 1.5x the work; next work item 1) and the Claude Agent SDK in-process (large dependency, a second process model). Hard limits: workers never see the user-scope `agents` server, never hang on a permission prompt, never run the user's hooks or toasts, and a `rejected` rate limit stops launches until reset.

## R10 (2026-11-22): Agy mode and stall timing

Agy's CLI default, `auto`, can read outside the workspace without asking. An explicit mode preserves the requested boundary. The 15-minute stall default leaves time for agy's 10-minute silent-thinking wait.

## R9 (2026-11-16): `exit.json` sentinel before record update

A crash between post-run verification or cleanup and store record persistence otherwise marks the job `lost` or `completed`, masking `verify_failed` or stop reasons and losing `finishedAt`. Keeping the sentinel immutable and separate from `meta.json` avoids partial-write ambiguity.

## R8 (2026-11-16): Stable agy hook shim and staged `dist` swap

Deleting or emptying `dist` mid-build breaks active `PreToolUse` hooks. Staging the build limits the import gap to the directory swap. The shim can deny a managed approval request if the import fails during that gap.

## R7 (2026-11-16): `hook-seen` post-call detection for agy approvals

`on-request` agy jobs run with broad session allow rules where the external hook is the sole approval gate. The server can check registration before spawn. Per-step acknowledgements detect hook failures after a tool call. Recorded checks matched the hook and tool-step keys for `read_file`, `run_command`, `write_file`, `edit_file` and `call_mcp_tool`.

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

Paired-load testing reproduced `killFailed: true` timeouts under the earlier 10-second Windows budget. Holding slot reservations until confirmed tree exit prevents `maxJobs` oversubscription while descendants terminate.
