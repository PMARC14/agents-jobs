# Agents-jobs handoff

`main` (#13–#32, 2026-11-30) is built and loaded on this PC. See the [server reference](docs/agents-jobs.md) for current behavior.

## State

- **Adapted to the current CLIs:** agy 1.5.10–1.5.15 and Codex 0.171 (GPT-6.2 Astra and Sol, Gemini 4 Neon). The stall default is 15 minutes.
- **Hardening:**
  - Workers and `verify` commands get an allowlisted environment.
  - Worktree git calls run without hooks, filters, fsmonitor or lazy fetch, and collection uses the recorded git dir.
  - New jobs are capped at 40 per hour (`maxLaunchesPerHour`).
- **Review fixes:** 15 findings from a whole-repo Neon review are fixed with regression tests. They include MCP logs on stdout, Codex `needs_login` detection, and agy steering that now resumes after a stop instead of failing with "input has closed".
- **agy orchestration:** `install-agy-bridge.sh --with-orchestrator` registers `agents` in agy, and it is installed on this PC. A worker session (`AGENT_JOB_ID` set) or headless probe (`AGENTS_JOBS_PROBE=1`) gets a zero-tool stub, and the approval hook gates `agents` calls.
- **Generic clients (#24):** launch and advancing tools take `wait: false` (`defaultWait`, `AGENTS_JOBS_WAIT`); each `<p>_agent` schema is built per connector; tool text says "the orchestrator". `health` reports `healthy`/`degraded`/`unhealthy`; macOS holds use `caffeinate`.
- **Design pass, done (#25–#32):** per-connector credentials, structured errors with a stable `reason`, self-describing connectors, content-based worktree-escape checks, Codex dated resets, and agy's background updater off for every agy process (it opened `agy --version` console windows), and the Windows launcher creating its child inside the job (a tree-kill during startup had left suspended `powershell.exe` orphans).
- **Claude connector:** `claude_agent` and `claude_usage` run `claude -p` stream-json workers. `read` uses `dontAsk` with edit and shell tools disallowed (plan mode denied the bridge tools), or `default` with `on-request`. `approvals: on-request` routes permission prompts to the orchestrator through the bridge's `approve` tool (live-tested accept and decline on haiku). `node scripts/smoke.mjs --full --require claude` passes 7/7 (health, usage, models, plain, question, stop, steer) on haiku/low. Design rationale: R11 in the [reasoning file](docs/agents-jobs.reasoning.md).

## Remaining gates

1. Passed on the desktop (2026-11-24): `health`, `agy_usage`, a queued `agent_message` steer on a read-mode agy job (`STEER-OK` in the final answer), an `on-request` approval round-trip, and the band, status line and toasts. Still open: superseded history and pending-input suppression in the UI.
2. Try an interactive agy orchestrator session (Neon): it should list `agents` tools, launch a Hydrogen job and get its result. Workers it starts must show no `agents` tools.
3. Resolve GitHub billing and verify a green Windows workflow. See the [CI policy](CONTRIBUTING.md#ci).
4. Test install and rollback on a clean machine and a signed-out profile (`health` reports `needs_login`; quota probes leave a working login intact).
5. Follow the companion setup's native-first boundary design. First, test whether Codex `trusted` can use Codex's Windows sandbox.

## Next work

1. Add a read-only patch viewer, role presets and a PR feedback loop.
2. agy 1.5.15 dropped `list_dir`. `read` jobs now get a file map in their first turn (`src/connectors/agy/fileMap.ts`), but they still have no search tool. Consider a server-side grep result or an allowlisted read-only command if reviews need search.

## Design pass (Neon, 2026-11-27): ranked follow-ups

Missing numbers shipped in #25–#32. Spot-checked items are marked ✓.

3. **One `JobManager` (L): not worth it.** Its concrete costs had small fixes (#34): a handoff retry runs on the target connector's manager, so the calling server owns the new job, and a server's connectors share one idle scan (about 54 ms of CPU per second per server, now about 5). Revisit only if per-connector state causes another bug.
4. **Non-blocking default (M):** for clients without Tasks, default to `wait: false` and keep `agent_follow` as the only blocking wait. 2025-11-25 `task: {}` calls bypass `wait`.
5. **Mode contract (M):** documented in [What a worker can do](docs/agents-jobs.md#what-a-worker-can-do). Open gaps, each a behaviour change for the owner to approve: Claude `read` allows the `Agent` tool and the user's allow rules; Claude `write` has no shell, unlike Codex and agy `write`; Codex and agy workers keep the user's other MCP servers, whose tools no mode restricts.
6. **Quota sources (M):**
   - Connectors declare the cache source and window lookup for their pools.
   - Derive default pools from connectors, with `models.json` as an override; standalone installs get empty advisories today.
   - `recordRateLimit` still writes outside the usage-cache lock; a probe that ran meanwhile now yields to it (#39), but two live writers can still race.
7. **MCP Tasks dialect (M):** emit `com.anthropic/agent-task` only to Claude Code. `tasks/list` should read records without starting watchers. Add `wait:false` to `selftest`.
8. **Schema pruning (M):**
   - Drop single-value `transport`/`approvals` and `approvalTimeoutMin` where unsupported.
   - Drop the no-op `refresh` and the agy-only `tallies`.
   - Make `agent_retry.connector` an enum.
   - Merge `agent_resume` into `agent_message`.
9. **Cross-process control (M):** another live server can now stop any job and answer its approvals (`control.json` relays what needs the owner's process). Left: steering a foreign job, and per-worktree locks so `agent_collect` stops holding the global lock during long git calls.
11. **Before Claude approvals (M): done.** A connector declares `approvalMailbox` (agy does), and the manager routes `on-request` approvals by it instead of by connector name. `eventDelivered`, the `Connector.bridgeConfig` hook and the legacy `codexCli`/`agyCli` health keys are gone. The `answer-<qid>` hard link stays: workers read it directly.
