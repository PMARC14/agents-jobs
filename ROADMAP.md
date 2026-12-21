# Roadmap

Planned and open work for `agents-jobs`. Behavior lives in the [server reference](docs/agents-jobs.md). Design reasons live in the [reasoning file](docs/agents-jobs.reasoning.md).

## Open gaps

- **Sandboxing on Windows.** Codex and agy sandboxes break Git Bash. Worktree jobs that run tests use `trusted`. Running Codex `trusted` inside its own Windows sandbox is untested.
- **Zombie-only process groups on Linux.** When PID 1 leaves orphans unreaped, a group of zombies still answers liveness probes and holds a job slot. An incomplete `/proc` scan can free a live group.
- **Clean installs.** Test installation and rollback on a clean machine. Check `health` with a signed-out profile (`needs_login`) and a missing CLI (`cli_missing`).
- **Windows cleanup budget.** Under load, sequential process probes can exceed 30 seconds. The deadline reports unconfirmed cleanup before verification ends.
- **Low-level lock errors.** Direct callers of `readDecision` and `expireQuestion` receive transient lock errors. The bridge and manager retry them.
- **Resumed-job watches.** A watch inherits the previous job's answered-input filter. No collision with generated question IDs is known.
- **MCP 2026-07-28 fallback.** Claude Code 2.1.347 allows about three seconds for `server/discover`. Under extreme load it can fall back to `2025-11-25` and log `protocolEra: legacy`. It sends no task requests in that dialect. Reconnect with `/mcp` to restore wakes.
- **MCP 2026-07-28 notifications.** Modern connections receive unsolicited `notifications/tasks/status`. The server lacks the extension's `subscriptions/listen` stream for `notifications/tasks`. Clients poll `tasks/get`.
- **agy tool steps.** Tool steps skip inline approval sampling. The pump samples approvals every 500 ms.
- **Role presets.** Presets load at startup and apply only to launches. They cannot select models from `models.json` categories.

## Next work

1. Try the job viewer in Claude Desktop, VS Code and Antigravity as MCP Apps hosts.
2. Test a PowerShell-hosted Job Object launcher for Windows systems that block the compiled helper.
3. Run the [Codex orchestrator smoke](docs/cli-updates.md#codex-orchestrator-smoke) against a live client. Verify MCP Tasks once Codex releases support.
4. Split `manager.ts` in five behavior-preserving PRs. Run lint, format check and tests for each PR, one suite at a time.
   1. Pin the boundaries with the existing cancel-during-preflight, late-close, session-contention and collect-contention checks.
   2. Extract worktree claims, collection, baseline, escape and creation, preserving admission locking and rollback.
   3. Extract the supervisor for active attempts, process callbacks, stop, recovery and control, preserving pump order.
   4. Extract the scheduler for admission, retry, quotas, retention and promotion, preserving both lock sections, FIFO and shared slot counts.
   5. Extract PR feedback scanning and cursors beside `pr.ts`, preserving hooks, lock scopes and at-least-once delivery.

## Later

- Refuse a launch whose owned paths overlap a live job's owned paths.
- Limit tool calls or turns per job.
- Report merge readiness without changing the repository.
- Capture per-turn snapshots with a temporary Git index. Even with `--no-optional-locks`, `git diff` can rewrite the job's index.
- Provide an event feed for clients without Tasks.
