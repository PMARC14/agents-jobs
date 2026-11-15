# Handoff: agents-jobs

One MCP server, `agents`, that runs Codex CLI and Antigravity (`agy`) as background agents for Claude Code. It replaces the `codex-mcp-tool` and `antigravity-mcp-server` forks (merged 2026-11-08). Behaviour reference: [docs/agents-jobs.md](docs/agents-jobs.md).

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

- **Branches** (`main` lands by PR only; remote `PMARC14/agents-jobs`, private):

  | Branch | Content | Tests |
  |---|---|---|
  | `main` (`e8c2d8c`) | installed and live; per-connector tool names; state in `~/.agent-jobs` | 473 pass twice |
  | `design-review-followups` (PR #1) | shared `agent_*` tools, capabilities, event `seq`, expiry pauses, removals, smoke suite | 494 pass twice |
  | `agents-jobs-rename` (on PR #1) | this document's state: package, state home and variables renamed | 496 pass twice before the smoke commit was added underneath |

- **Local folder:** still `~/Git/agent-jobs` until the switch. The switch procedure is in `multi-agent/HANDOFF.md` ("Pending switch").
- **Registered** in Claude Code at user scope as `agents`, with `node.exe` from nvm's stable `.nodejs` link and `dist/index.js`.
- **Reviews:** four rounds of code review with Astra (Codex) and Argon (agy) on `main`. The design-review changes have had no cross-vendor review yet.
- **Checked against real CLIs:**
  - on `main` (2026-11-11): task wakes and blocking waits on both CLIs; Codex question → answer → stopped; agy question → approval → accept and decline; a message resumes a stopped job; four concurrent usage refreshes give one probe per CLI; a signed-out Codex probe opens nothing;
  - on `design-review-followups` (2026-11-14): `npm run smoke -- --only agy` passes (health, usage, models, plain job, question and answer, stop). The Codex half has not run.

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

1. **Start:** `<prefix>_agent` writes `~/.agents-jobs/jobs/<id>/meta.json`. This store is shared by every `agents` process on the machine. The queue promotes the job under a machine-wide lock; at most 8 jobs run at once.
2. **Run:** the connector spawns the CLI under a Windows Job Object.
   - **Codex** runs through `codex app-server`: steering with `turn/steer`, approvals and elicitations through server requests.
   - **agy** runs `agy -p` with stream-json input and output. Messages queue as later turns.
3. **Ask-back:** workers call `ask_orchestrator` on the bridge MCP server. It writes `question.json`; `agent_answer` writes `answer-<qid>.json`. A question that expires stops the turn and pauses the job (`question_expired`); `agent_answer` or `agent_message` resumes the session as a new job (`resumedJobId`).
4. **Wake:** an MCP task, or a blocking call when the client lacks tasks, ends at the job's next event: `stopped`, `paused`, `question` or `approval`. Answering starts a new task.
   - each event has a per-job `seq`, persisted in `meta.json`; one `(jobId, seq)` is delivered once per server process;
   - quota pauses follow agy quota groups (Gemini/Hydrogen, Claude/GPT, Argon); model-less Codex errors and legacy entries without a model or scope pause the whole connector. See the behaviour reference for reset and retry rules.
5. **Settle:** final text and patch are written, then `exit.json` (immutable) is written last, then metadata. A server that crashes mid-settle is recovered from `exit.json`.
6. **Extras:**
   - each result carries a native resume command and the job's `capabilities` (steering, approvals, resume);
   - each launch carries an advisory quota report (observed usage and active job counts; nothing is estimated or refused);
   - `agent_status` and `agent_collect` are compact unless `verbose` or `includePatch` is set;
   - a worktree job warns if the main checkout changed;
   - a cross-connector retry starts with a hand-off summary.

## agy approvals

agy has no approval protocol in print mode: actions outside its permission rules are silently denied. Approvals therefore go through agy's `PreToolUse` hook.

1. `scripts/install-agy-hooks.sh` registers a named hook, `agents-jobs-approvals`, in `~/.gemini/config/hooks.json`, with matcher `*`. Its command is `..\..\.agents-jobs\hooks\agy-pretool.cmd`, a relative path because agy runs hooks through `cmd /c`, which mangles quoted paths. The `.cmd` file runs `~/.agents-jobs/hooks/agy-pretool.mjs`, a shim that imports `dist/hooks/agy-pretool.js`.
2. **Every agy tool call on the machine runs the hook.** Outside an approval job it prints nothing, which agy reads as "no opinion"; `{}` would be a deny. Cost: one Node start per tool call.
3. **An `approvals: "on-request"` agy job:**
   - The job gets broad session permissions for its mode.
   - For each call, the hook first appends `<conversationId>:<stepIdx>` to `hook-seen`, then classifies the call against the job's mode (`hooks/agy-policy.ts`).
   - **In-mode calls** get `allow`.
   - **Other calls** become `pendingApproval` (`commandExecution`, `fileChange` or `permissions`), and the job's task ends with `event: "approval"`. The hook blocks until `agent_answer { decision }` arrives or the job's `approvalTimeoutMin` passes, then prints `allow` or `deny` with a reason.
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

Terminal, non-reserved jobs older than `retention.terminalDays` (config.json; `AGENTS_JOBS_RETENTION_DAYS` overrides; default 7) are pruned at startup and hourly from the pump loop (`PRUNE_INTERVAL_MS` in `src/jobs/manager.ts`). `store.prune(now, retentionDays)` also removes their task records. Paused, running, queued and reserved jobs are kept.

## Test

- **Unit suite:** `npm run lint`, then `npm test` twice. Tests are fake workers; `AGENTS_JOBS_HOME` and temp directories are per run. Run one full suite at a time on a machine: two at once make process-kill tests fail.
- **Smoke suite:** `npm run smoke` drives the real `codex` and `agy` through the built server with a temporary state home (`--only codex|agy`, `--full` adds the Codex steer check). Run it after every Codex, agy or Claude Code update and after any connector change. The agy question check needs the installed `agent_bridge` to come from the same build.
- **Client checks:** a headless `claude -p` session (no MCP tasks, so the blocking path) plus one interactive session for the task path. The prompts are in `C:\Users\pmadd\Documents\Research\mcp-agent-servers\merge-2026-11-08\live-*.md`; they use the old tool names.

## Known limits

- agy signed-out `/usage` is untested: agy ignores an empty profile.
- agy steering waits for the next turn, and agy `acceptForSession` covers one call only.
- A developer rebuild has a sub-second `dist` rename gap; the shim retries its import.
- A job record locked for more than 2.5 s fails that scan, which is retried; startup also retries every 5 s.
- Task metadata (`com.anthropic/agent-task`) and the 2026-07-28 task envelope are client-specific seams; live-check them after each Claude Code update.
- Three process-kill tests fail when two full suites run at once. Whether a busy machine can mark a real job `kill-failed` is not yet known.
- State is keyed by connector, not by account: after switching a CLI's sign-in, clear `pauses.json` and refresh usage.
- `trusted` mode has no sandbox on Windows; a worktree job is confined only by its brief and the worktree-escape warning.

## Next

1. **The switch** to this branch's names: merge PR #1 and this branch, then follow "Pending switch" in `multi-agent/HANDOFF.md`. Afterwards run `npm run smoke` (both CLIs) and the client checks with the new tool names.
2. **Cross-vendor review** of PR #1 (Astra and Argon); none has run on the design-review changes.
3. **Design doc, then review, then code:** one supervisor process per machine with thin per-chat MCP clients; a sandbox for `trusted` jobs on Windows; several accounts per CLI. Notes: `C:\Users\pmadd\Documents\Research\mcp-agent-servers\design-review-2026-11-11\synthesis.md` and `sandbox-2026-11-14\report-hydrogen.md`.
4. **Kill timing under load** (see Known limits): reproduce with two suites, then decide whether the kill deadline or the tests need changing.

## Glossary

| Term | Meaning |
| --- | --- |
| Connector | Adapter for one CLI behind the shared job engine. |
| Event | `stopped`, `paused`, `question` or `approval`: what ends a task or wait. |
| Bridge | The `agent_bridge` MCP server workers use for `ask_orchestrator`. |
| Shim | `~/.agents-jobs/hooks/agy-pretool.mjs`, the stable hook entry that survives rebuilds. |
| `hook-seen` | Per-job file of `<conversationId>:<stepIdx>` keys the hook acknowledged. |
| `exit.json` | Immutable record of how a job ended, written last. |
