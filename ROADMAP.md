# Roadmap

Planned and open work for `agents-jobs`. Behavior lives in the [server reference](docs/agents-jobs.md); design reasons in the [reasoning file](docs/agents-jobs.reasoning.md).

## Open gaps

- **Sandboxing on Windows:** Codex and agy sandboxes break Git Bash, so test-running worktree jobs use `trusted`. Whether Codex `trusted` can run inside Codex's own Windows sandbox is untested.
- **Zombie-only process groups on Linux:** a container whose PID 1 never reaps orphans can leave a finished job's process group made only of zombies. The group still answers liveness probes, so its slot stays reserved until the container reaps them. A `/proc` scan to ignore zombies was tried and dropped: incomplete scans could free a live group.
- **Clean installs:** install and rollback on a clean machine, a signed-out profile (`health` reports `needs_login`) and a missing CLI (`cli_missing`) need a full pass.
- **Windows cleanup budget:** sequential process probes can outlast the 30-second cleanup budget under host load; the outer deadline then reports unconfirmed cleanup before verification ends. Tuning is open.
- **Low-level lock errors:** `readDecision` and `expireQuestion` propagate transient lock errors to direct callers; the bridge and manager retry them.
- **Resumed-job watches:** a watch of a resumed job carries the prior job's answered-input filter. No collision with generated question IDs is known.
- **MCP 2026-07-28 fallback:** Claude Code 2.1.347 waits about 3 seconds for the `server/discover` reply; a server that starts slower (for example under load when many sessions resume at once) is treated as `2025-11-25`, and Claude Code sends no task requests in that dialect, so the session gets no wakes until the server is reconnected (`/mcp`); its MCP log then reads `protocolEra: legacy` and "answered the server/discover probe after its bound". The entry now answers discover before loading the server (about 35 ms cold, 76 ms with 16 concurrent starts), so only extreme load should still hit this; watch for it after Claude Code updates.
- **MCP 2026-07-28 notifications:** modern connections still get unsolicited `notifications/tasks/status`; the extension defines `notifications/tasks` on a `subscriptions/listen` stream, which is not implemented. Clients poll `tasks/get` either way.
- **agy tool steps:** tool-step handling skips inline approval sampling; the 500 ms pump still samples approvals.

## Next work

1. **Features:** none planned. Role presets, the PR feedback loop (`agent_pr_feedback`), viewing rights (read-only clients, worker review grants), parent/child jobs and the read-only job viewer (MCP App and `exportHtml`) are done. The viewer has run only in a fake host; try it in Claude Desktop, VS Code and Antigravity. Presets v1 has no hot reload, no presets on `agent_message` or `agent_retry`, and no models from `models.json` categories. The read-only patch viewer is done for saved patches (`agent_read` `stat` and `file`); a live preview of uncollected worktrees is not planned, because `git diff` rewrites the job's index even with `--no-optional-locks`.

Not planned: one `JobManager` per machine, unless per-connector state causes a bug.
