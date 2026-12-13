# Roadmap

Planned and open work for `agents-jobs`. Behavior lives in the [server reference](docs/agents-jobs.md); design reasons in the [reasoning file](docs/agents-jobs.reasoning.md).

## Open gaps

- **Mode contract:** the per-connector table in [What a worker can do](docs/agents-jobs.md#what-a-worker-can-do) is the contract; gaps are listed there.
- **Sandboxing on Windows:** Codex and agy sandboxes break Git Bash, so test-running worktree jobs use `trusted`. Whether Codex `trusted` can run inside Codex's own Windows sandbox is untested.
- **Zombie-only process groups on Linux:** a container whose PID 1 never reaps orphans can leave a finished job's process group made only of zombies. The group still answers liveness probes, so its slot stays reserved until the container reaps them. A `/proc` scan to ignore zombies was tried and dropped: incomplete scans could free a live group.
- **Clean installs:** install and rollback on a clean machine, a signed-out profile (`health` reports `needs_login`) and a missing CLI (`cli_missing`) need a full pass.

## Next work

1. **MCP Tasks dialect:** emit `com.anthropic/agent-task` only to Claude Code; `tasks/list` reads records without starting watchers; `selftest` covers `wait: false`.
2. **Foreign steering:** steer a job owned by another live server (stop and approvals already work across servers).
3. **Features:** a read-only patch viewer, role presets and a PR feedback loop.

Not planned: one `JobManager` per machine, unless per-connector state causes a bug.
