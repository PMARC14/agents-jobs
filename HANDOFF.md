# Handoff: agent-jobs

One MCP server, `agents`, that runs Codex CLI and Antigravity (`agy`) as background agents for Claude Code. It replaces the `codex-mcp-tool` and `antigravity-mcp-server` forks (merged 2026-11-08). Behaviour reference: [docs/agent-jobs.md](docs/agent-jobs.md).

## Contents

- [State](#state)
- [Layout](#layout)
- [How a job works](#how-a-job-works)
- [agy approvals](#agy-approvals)
- [Install and register](#install-and-register)
- [Retention](#retention)
- [Test](#test)
- [Known limits](#known-limits)
- [Next](#next)
- [Glossary](#glossary)

## State

- **Branch and status:** `main`, pushed to `PMARC14/agent-jobs` (private). 473 tests pass twice; `npm run lint` passes.
- **Registered** in Claude Code at user scope as `agents`, with `node.exe` from nvm's stable `.nodejs` link and `dist/index.js`.
- **Reviews:** four rounds of code review with Astra (Codex) and Argon (agy); the last diff got "no findings" from both. A design review followed on 2026-11-11 with Astra and Fable: `C:\Users\pmadd\Documents\Research\mcp-agent-servers\design-review-2026-11-11\synthesis.md`.
- **Live-checked on the final build:**
  - task wakes and blocking waits on both CLIs;
  - Codex question → answer → stopped;
  - agy question → approval → accept, and approval → decline;
  - `_agent_message` resumes a stopped job;
  - four concurrent usage refreshes give one probe per CLI;
  - signed-out Codex probe opens nothing.

## Layout

```text
src/
  index.ts              # `hook agy-pretool`, `usage-refresh`, or the MCP server
  server/               # tools, MCP tasks (2026-07-28 + 2025-11-25), watches, diagnostics
  connectors/
    index.ts            # connector table: launch/usage prefix, capabilities, shared management routing
    codex/              # exec + app-server transports, elicitations, bridge config, usage probe
    agy/                # stream-json, command builder, usage, model list, fixtures
  hooks/                # agy PreToolUse handler, mode policy, registration check
  bridge/agent-bridge.ts # ask_orchestrator / report_progress mailbox server for workers
  jobs/                 # store, queue, ownership, processes, worktrees, approvals,
                        # scheduling (advisory), hand-offs, usage cache, locks
scripts/  build.mjs, test-env.mjs, install-agy-bridge.sh, install-agy-hooks.sh
```

**Adding a harness:** add a folder under `src/connectors/` and one entry in `connectors/index.ts`. The entry gives a prefix (for example `dsh`), the adapter (implementing the `Connector` contract in `jobs/connector.ts`), a usage reader and any unsupported options. The connector declares steering, approvals and resume capabilities. After `npm run build` and an MCP reconnect (or Claude Code restart), the server adds exactly two tools, `<prefix>_agent` and `<prefix>_usage`, alongside the shared `agent_*` management set keyed by job ID. Task titles and health use the connector entry.

Not automatic:
- **Quota pools:** map the new pool to its usage cache in `jobs/scheduling.ts` and `server/usage.ts`, or its usage shows as unknown.
- **Routing:** add models and pools to `config/models.json` in multi-agent.

## How a job works

1. **Start:** `<prefix>_agent` writes `~/.agent-jobs/jobs/<id>/meta.json`. This store is shared by every `agents` process on the machine. The queue promotes the job under a machine-wide lock; at most 8 jobs run at once.
2. **Run:** the connector spawns the CLI under a Windows Job Object.
   - **Codex** runs through `codex app-server`: steering with `turn/steer`, approvals and elicitations through server requests.
   - **agy** runs `agy -p` with stream-json input and output. Messages queue as later turns.
3. **Ask-back:** workers call `ask_orchestrator` on the bridge MCP server. It writes `question.json`; `_agent_answer` writes `answer-<qid>.json`.
4. **Wake:** an MCP task, or a blocking call when the client lacks tasks, ends at the job's next event: `stopped`, `paused`, `question` or `approval`. Answering starts a new task.
   - quota pauses follow agy quota groups (Gemini/Hydrogen, Claude/GPT, Argon); model-less Codex errors and legacy entries without a model or scope pause the whole connector. See the behaviour reference for reset and retry rules.
5. **Settle:** final text and patch are written, then `exit.json` (immutable) is written last, then metadata. A server that crashes mid-settle is recovered from `exit.json`.
6. **Extras:**
   - each result carries a native resume command;
   - each launch carries an advisory quota report;
   - a worktree job warns if the main checkout changed;
   - a cross-connector retry starts with a hand-off summary.

## agy approvals

agy has no approval protocol in print mode: actions outside its permission rules are silently denied. Approvals therefore go through agy's `PreToolUse` hook.

1. `scripts/install-agy-hooks.sh` registers a named hook, `agent-jobs-approvals`, in `~/.gemini/config/hooks.json`, with matcher `*`. Its command is `..\..\.agent-jobs\hooks\agy-pretool.cmd`, a relative path because agy runs hooks through `cmd /c`, which mangles quoted paths. The `.cmd` file runs `~/.agent-jobs/hooks/agy-pretool.mjs`, a shim that imports `dist/hooks/agy-pretool.js`.
2. **Every agy tool call on the machine runs the hook.** Outside an approval job it prints nothing, which agy reads as "no opinion"; `{}` would be a deny. Cost: one Node start per tool call.
3. **An `approvals: "on-request"` agy job:**
   - The job gets broad session permissions for its mode.
   - For each call, the hook first appends `<conversationId>:<stepIdx>` to `hook-seen`, then classifies the call against the job's mode (`hooks/agy-policy.ts`).
   - **In-mode calls** get `allow`.
   - **Other calls** become `pendingApproval` (`commandExecution`, `fileChange` or `permissions`), and the job's task ends with `event: "approval"`. The hook blocks until `agy_agent_answer { decision }` arrives or the job's `approvalTimeoutMin` passes, then prints `allow` or `deny` with a reason.
4. **Missing-hook detection:** a tool step reported `DONE` without its `hook-seen` key stops the job with `approval_hook_inactive`. So does a step unacknowledged after 30 s, or at exit. This is **detection, not prevention**: that tool already ran. Launch refuses on-request jobs when the hook isn't registered.
5. **Why deny is the gate:** in print mode a hook `allow` does not override agy's own rules, but `deny` always blocks (measured on 1.5.3; agy issue #548). Hence broad rules plus a denying hook.
6. **Experimental:** agy on-request approvals detect a missing hook only after one tool call has run. Use Codex for approval-dependent work; its app-server enforces approvals natively.

## Install and register

```bash
npm ci && npm run build
bash scripts/install-agy-bridge.sh   # registers agent_bridge in ~/.gemini/config/mcp_config.json
bash scripts/install-agy-hooks.sh    # optional: agy approvals (see above)
claude mcp add agents -s user -- "<nvm>/.nodejs/node.exe" "<repo>/dist/index.js"
```

`npm run build` swaps `dist` safely (`dist.tmp` → `dist`), but restart Claude Code (or reconnect MCP) after a rebuild so the server loads the new code.

## Retention

Terminal, non-reserved jobs older than `retention.terminalDays` (config.json; `AGENT_JOBS_RETENTION_DAYS` overrides; default 7) are pruned at startup and hourly from the pump loop (`PRUNE_INTERVAL_MS` in `src/jobs/manager.ts`). `store.prune(now, retentionDays)` also removes their task records. Paused, running, queued and reserved jobs are kept.

## Test

`npm run lint`, then `npm test` twice. Tests are fake workers; `AGENT_JOBS_HOME` and temp directories are per run. Run `npm run smoke` after every Codex, agy or Claude Code update and after any connector change. Live checks use a headless `claude -p` session (no MCP tasks, so the blocking path) plus one interactive session for the task path. The prompts are in `C:\Users\pmadd\Documents\Research\mcp-agent-servers\merge-2026-11-08\live-*.md`.

## Known limits

- agy signed-out `/usage` is untested: agy ignores an empty profile.
- agy steering waits for the next turn, and agy `acceptForSession` covers one call only.
- A developer rebuild has a sub-second `dist` rename gap; the shim retries its import.
- A job record locked for more than 2.5 s fails that scan, which is retried; startup also retries every 5 s.
- Task metadata (`com.anthropic/agent-task`) and the 2026-07-28 task envelope are client-specific seams; live-check them after each Claude Code update.

## Next

Design-review decisions, in priority order; the user decides.

1. Decide agy approvals: make them experimental or drop them, and prefer Codex for approval work.
2. One supervisor process per machine, with thin per-chat MCP clients. It replaces cross-process ownership and lock machinery and keeps control across reconnects.
3. Remove learned cost estimates, keeping the commitment report. Remove the `priority: "optional"` usage refusal (quota is advisory).
4. Expose connector capabilities (steering, approvals, resume) in results. Consider one management tool set keyed by job ID for a third harness.
5. Event sequence numbers, so launch and follow cannot report one event twice.
6. A decision-required question should pause the job instead of telling the worker to "continue with your best judgement" on expiry.

## Glossary

| Term | Meaning |
| --- | --- |
| Connector | Adapter for one CLI behind the shared job engine. |
| Event | `stopped`, `paused`, `question` or `approval`: what ends a task or wait. |
| Bridge | The `agent_bridge` MCP server workers use for `ask_orchestrator`. |
| Shim | `~/.agent-jobs/hooks/agy-pretool.mjs`, the stable hook entry that survives rebuilds. |
| `hook-seen` | Per-job file of `<conversationId>:<stepIdx>` keys the hook acknowledged. |
| `exit.json` | Immutable record of how a job ended, written last. |
