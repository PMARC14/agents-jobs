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
2. Test the Job Object launcher with Smart App Control enabled and with WDAC in Constrained Language Mode. Give launcher failures a distinct signal. Exit 127 is ambiguous.
   - Median launch for `cmd /c exit 0` measured 26 ms direct, 71 ms with jobwrap, and 382 ms with the PowerShell 5.1 launcher. The launcher used `PROC_THREAD_ATTRIBUTE_JOB_LIST` and in-memory `Reflection.Emit`. `Add-Type` writes a temporary DLL.
   - Tree kill passed 10/10. Streams and exit codes matched exactly. Idle memory was 74 MiB.
3. Verify MCP Tasks with Codex as orchestrator once a Codex release supports them. Polling passed the [live smoke](docs/cli-updates.md#codex-orchestrator-smoke).
4. Check the remaining findings of the 2026-12-21 resource audit and fix the ones that hold. Measure before and after.
   - Each connector manager sweeps other servers' jobs and prunes on its own. One pass per server process would do.
   - A server whose client disconnected may keep claiming queued jobs while its own jobs finish.
   - A pending approval polls its files every 100 ms.
   - The agy hook loads its module before it checks whether the session is a worker.
   - Task records, worker logs and some in-memory maps may grow without a bound.

## Later

- Report merge readiness without changing the repository.
- Capture per-turn snapshots with a temporary Git index. Even with `--no-optional-locks`, `git diff` can rewrite the job's index.
- Provide an event feed for clients without Tasks.
