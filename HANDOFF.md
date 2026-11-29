# Agents-jobs handoff

`main` (#13–#23, 2026-11-28) includes fnm installers, the agy read-mode file map, Argon retirement, on-demand CI and the `claude` connector; this branch adds generic-client support. See the [server reference](docs/agents-jobs.md) for current behavior.

## State

- **Adapted to the current CLIs:** agy 1.5.10–1.5.15 and Codex 0.171 (GPT-6.2 Astra and Sol, Gemini 4 Neon). The stall default is 15 minutes.
- **Hardening:**
  - Workers and `verify` commands get an allowlisted environment.
  - Worktree git calls run without hooks, filters, fsmonitor or lazy fetch, and collection uses the recorded git dir.
  - New jobs are capped at 40 per hour (`maxLaunchesPerHour`).
- **Review fixes:** 15 findings from a whole-repo Neon review are fixed with regression tests. They include MCP logs on stdout, Codex `needs_login` detection, and agy steering that now resumes after a stop instead of failing with "input has closed".
- **agy orchestration:** `install-agy-bridge.sh --with-orchestrator` registers `agents` in agy, and it is installed on this PC. A worker session (`AGENT_JOB_ID` set) or headless probe (`AGENTS_JOBS_PROBE=1`) gets a zero-tool stub, and the approval hook gates `agents` calls.
- **Generic clients (branch `generic-clients`, stacked on `claude-connector`; G1-G3):** launch and advancing tools take `wait: false` (`defaultWait` config, `AGENTS_JOBS_WAIT`); each `<p>_agent` schema is built per connector; tool text and hand-offs say "the orchestrator" (`handoffFrom: orchestrator`). Portability fixes: `health` status is `healthy`/`degraded`/`unhealthy` and skips disabled connectors; `HANDOFF.md` is no longer packaged; macOS wake hold via `caffeinate`; `IS_SANDBOX` passes to claude workers; `verify` falls back to `sh`; the agy bridge installer no longer removes legacy-path entries; `claude_agent` rejects `gpt-`/`gemini-` models.
- **Claude connector:** `claude_agent` and `claude_usage` run `claude -p` stream-json workers. `read` uses `dontAsk` with edit and shell tools disallowed (plan mode denied the bridge tools). `node scripts/smoke.mjs --full --require claude` passes 7/7 (health, usage, models, plain, question, stop, steer) on haiku/low. Design: [spec](docs/superpowers/specs/2026-11-24-claude-connector-design.md).

## Remaining gates

1. Passed on the desktop (2026-11-24): `health`, `agy_usage`, a queued `agent_message` steer on a read-mode agy job (`STEER-OK` in the final answer), an `on-request` approval round-trip, and the band, status line and toasts. Still open: superseded history and pending-input suppression in the UI.
2. Try an interactive agy orchestrator session (Neon): it should list `agents` tools, launch a Hydrogen job and get its result. Workers it starts must show no `agents` tools.
3. Resolve GitHub billing and verify a green Windows workflow. See the [CI policy](CONTRIBUTING.md#ci).
4. Test install and rollback on a clean machine and a signed-out profile (`health` reports `needs_login`; quota probes leave a working login intact).
5. Follow the companion setup's native-first boundary design. First, test whether Codex `trusted` can use Codex's Windows sandbox.

## Next work

1. Claude approvals (PR 2): support `approvals: on-request` through `--permission-prompt-tool`.
2. Multi-agent routing: send the `claude` categories in `models.json` to `claude_agent` for agy orchestrators.
3. Prune agy conversations with their jobs. agy 1.5.15 no longer prunes conversations beyond the newest 500, so terminal-job retention should also delete `~/.gemini/antigravity-cli/conversations/<session>.db` and `brain/<session>/`.
4. Set Codex workers' MCP override `mcp_servers.agents.enabled=false` as a second guard, if Codex supports that key.
5. Add a read-only patch viewer, role presets and a PR feedback loop.
6. agy 1.5.15 dropped `list_dir`. `read` jobs now get a file map in their first turn (`src/connectors/agy/fileMap.ts`), but they still have no search tool. Consider a server-side grep result or an allowlisted read-only command if reviews need search.
7. `mcp-tasks.test.ts` "agy: sibling retry and resume tasks preserve their job mapping" calls the codex connector and fails on machines without Codex. Make it independent of an installed Codex.

## Design pass (Neon, 2026-11-27) — ranked follow-ups

Spot-checked items are marked ✓.

1. **Worker credentials (S) ✓:** `OPENAI_API_KEY`, `GEMINI_API_KEY` and the Google/agy auth sit in `DEFAULT_ALLOW` (`src/jobs/worker-env.ts:53`), so every worker and every `verify` command sees every vendor's keys. Move them to per-connector passthroughs, give `verify` no vendor credentials, and route the agy and Codex usage probes through `workerEnv` with `AGENTS_JOBS_PROBE=1`.
2. **Self-describing connectors (M):** connector ids, pools, login hints, labels and agy hook logic are hard-coded in `manager.ts`, `scheduling.ts`, `health.ts`, `tools.ts` and `config.ts`. Move them behind `Connector` (label, login hint, pools and scope, env passthrough, activity summary). `watch.ts` and `manager.ts` read Codex-shaped `event.message`, so a Claude job's `lastActivity` reads `[object Object]`.
3. **One `JobManager` (L):** today there is one manager per connector over one store, with N pump loops and N wake holds. Cross-connector retry leaves the new job unowned until another pump claims it.
4. **Non-blocking default (M):** for clients without Tasks, default to `wait: false` and keep `agent_follow` as the only blocking wait. 2025-11-25 `task: {}` calls bypass `wait`.
5. **Mode contract (M):** Claude `write` has no shell and no OS sandbox. Claude `read` still allows Agent, WebFetch and WebSearch, and user allow rules merge in. Codex workers keep the user's other MCP servers. Document per-connector mode capabilities, or align them.
6. **Quota sources (M):**
   - Derive default pools from connectors, with `models.json` as an override; standalone installs get empty advisories today.
   - Add a locked merge for live `rate_limit_event` writes (`claudeUsage.ts:130` writes without the usage-cache lock or clearing the failure file).
   - Delete the unused `Connector.usagePercent` ✓ and the `~/.claude/usage/agy.json` side effect.
7. **MCP Tasks dialect (M):** emit `com.anthropic/agent-task` only to Claude Code. `tasks/list` should read records without starting watchers. Add `wait:false` to `selftest`.
8. **Schema pruning (M):**
   - Drop single-value `transport`/`approvals` and `approvalTimeoutMin` where unsupported.
   - Drop the no-op `refresh` and the agy-only `tallies`.
   - Make `agent_retry.connector` an enum.
   - Merge `agent_resume` into `agent_message`.
9. **Cross-process control (M):** a restarted client can't stop or approve its own jobs (owner-PID checks). `agent_collect` holds the global lock during long git calls; use per-worktree locks.
10. **Structured errors (S):** every failure is `-32603`. Pass `JobMessageError.reason` through, and use `jobId` everywhere (`agent_status` returns `id`).
11. **Before Claude approvals (M):** extract one approval-channel abstraction, then delete dead layers: `eventDelivered`, `bridgeConfig`, legacy `codexCli`/`agyCli` health keys, and the `answer-<qid>` hardlink.
