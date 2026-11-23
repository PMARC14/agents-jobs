# Agents-jobs handoff

`main` (#13–#18, 2026-11-23) is built and installed from `C:/Users/pmadd/Git/agents-jobs`. `npm run lint` passes, `npm test` passes (562/562, `--test-concurrency=4`), and `node scripts/smoke.mjs --full --require codex,agy` passes 12/12 on Codex 0.171.0 and agy 1.5.15. See the [server reference](docs/agents-jobs.md) for current behavior.

## State

- **Adapted to the current CLIs:** agy 1.5.10–1.5.15 and Codex 0.171 (GPT-6.2 Astra and Sol, Gemini 4 Neon). The stall default is 15 minutes.
- **Hardening:**
  - Workers and `verify` commands get an allowlisted environment.
  - Worktree git calls run without hooks, filters, fsmonitor or lazy fetch, and collection uses the recorded git dir.
  - New jobs are capped at 40 per hour (`maxLaunchesPerHour`).
- **Review fixes:** 15 findings from a whole-repo Neon review are fixed with regression tests. They include MCP logs on stdout, Codex `needs_login` detection, and agy steering that now resumes after a stop instead of failing with "input has closed".
- **agy orchestration:** `install-agy-bridge.sh --with-orchestrator` registers `agents` in agy, and it is installed on this PC. A worker session (`AGENT_JOB_ID` set) or headless probe (`AGENTS_JOBS_PROBE=1`) gets a zero-tool stub, and the approval hook gates `agents` calls.

## Remaining gates

1. After the Claude restart, call `health` and check each connector's `state` and `summary`. Steer a running read-mode agy job with `agent_message` to confirm it queues. The maintainer still checks superseded history and pending-input suppression in the UI.
2. Try an interactive agy orchestrator session (Neon): it should list `agents` tools, launch a Hydrogen job and get its result. Workers it starts must show no `agents` tools.
3. Resolve GitHub billing and verify a green Windows workflow. See the [CI policy](CONTRIBUTING.md#ci).
4. Test install and rollback on a clean machine and a signed-out profile (`health` reports `needs_login`; quota probes leave a working login intact).
5. Follow the companion setup's native-first boundary design. First, test whether Codex `trusted` can use Codex's Windows sandbox.

## Next work

1. Add a Claude connector: `claude -p` headless workers with stream-json, session resume and a permission mode per job mode, so agy can delegate to Claude. Notes are in the agy parity review (`briefs/agy-parity-review-2026-11-22.md` in the handoff folder).
2. Prune agy conversations with their jobs. agy 1.5.15 no longer prunes conversations beyond the newest 500, so terminal-job retention should also delete `~/.gemini/antigravity-cli/conversations/<session>.db` and `brain/<session>/`.
3. Set Codex workers' MCP override `mcp_servers.agents.enabled=false` as a second guard, if Codex supports that key.
4. Add a read-only patch viewer, role presets and a PR feedback loop.
