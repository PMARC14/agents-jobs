# Agents-jobs handoff

`main` (#13–#49, 2026-12-08) is the whole project: no open PRs or branches. 696 tests and the live smoke pass with Codex 0.174 and agy 1.5.25. Behavior lives in the [server reference](docs/agents-jobs.md); reasons in the [reasoning file](docs/agents-jobs.reasoning.md).

## State

- **Connectors:** Codex (`exec` and `app-server`), agy and Claude (`claude -p` stream-json, R11). One shared `agent_*` set manages every job; launch and usage tools are per connector.
- **Tasks:** Claude Code clients always get an MCP task, even with `wait: false`, so jobs show in the task list and wake the chat. `wait: false` serves clients without Tasks.
- **Modes:** per-connector contract in [What a worker can do](docs/agents-jobs.md#what-a-worker-can-do). `read` jobs get no user MCP servers (Codex disables them; the agy hook denies their calls).
- **Cross-process control:** any live server can stop a job or answer its approvals through `control.json`; `agent_collect` reserves its worktree in `~/.agents-jobs/collecting/` and runs git outside the shared lock.
- **agy updater:** every background agy process gets `AGY_CLI_DISABLE_AUTO_UPDATE=true` (agy 1.5.23+ ignores `1`). Interactive agy updates itself.
- **Tests:** stub `agy`, `codex` and `claude` commands lead `PATH` (`scripts/test-env.mjs`), so the suite never runs the real CLIs.
- **CI:** the Linux check runs on every ready PR; the Windows suite runs on the `run-ci-full` label ([CI policy](CONTRIBUTING.md#ci)).

## Open PRs

None.

## Owner to-do and tests

1. On the new PC, follow [Set up a new PC](#set-up-a-new-pc), then restart Claude Code and run `health`.
2. Test install and rollback on a clean machine and a signed-out profile: `health` reports `needs_login`, and quota probes leave a working login intact.
3. In Claude Code, check superseded history and pending-input suppression in the band and status line.
4. Try an interactive agy orchestrator session (Neon): it lists `agents` tools, launches a Hydrogen job and gets its result; its workers show no `agents` tools.
5. Test whether Codex `trusted` can use Codex's Windows sandbox (first step of the companion setup's native-first boundary design).

## Next work

Each item changes client-facing behavior; get the owner's go-ahead first.

1. **Non-blocking default (M):** for clients without Tasks, default to `wait: false` and keep `agent_follow` as the only blocking wait.
2. **Quota sources (M):** connectors declare their cache source and window lookup; default pools come from connectors, with `models.json` as an override (standalone installs get empty advisories today).
3. **MCP Tasks dialect (M):** emit `com.anthropic/agent-task` only to Claude Code; `tasks/list` reads records without starting watchers; add `wait: false` to `selftest`.
4. **Schema pruning (M):** drop single-value `transport`/`approvals` and unsupported `approvalTimeoutMin`; drop the no-op `refresh` and agy-only `tallies`; make `agent_retry.connector` an enum; merge `agent_resume` into `agent_message`.
5. **Foreign steering (M):** steer a job owned by another live server.
6. **Features:** a read-only patch viewer, role presets and a PR feedback loop; a search tool for agy `read` jobs (agy 1.5.15 dropped `list_dir`; they get a file map only).

Not worth doing: one `JobManager` per machine; revisit only if per-connector state causes another bug.

## Set up a new PC

Follow [Setup and installation](https://github.com/PMARC14/multi-agent/blob/main/docs/multi-agent.md#setup-and-installation) in `multi-agent`: it builds this server, registers it, and installs the agy bridge and hook. The multi-agent [HANDOFF](https://github.com/PMARC14/multi-agent/blob/main/HANDOFF.md#private-files) lists the private files and how to recreate each.

## Working rules

See [AGENTS.md](AGENTS.md). The main checkout's `dist` is the live server for every chat: build and test branches in `~/Git/agents-jobs.worktrees/<topic>`.
