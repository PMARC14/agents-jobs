# Claude connector design

Status: draft for owner approval, 2026-11-24. Builds on the laptop brief (`~/.claude/briefs/agy-parity/agy-parity-review-2026-11-22.md`, section 4), corrected by live probes of Claude Code 2.1.331 on the desktop.

## Intent

Add a third connector, `claude`, so the `agents` server can run headless Claude Code workers (`claude -p`) the way it runs Codex and agy workers. It exposes `claude_agent` and `claude_usage` beside the shared `agent_*` tools.

**Why:** the owner wants agy (Neon) to be able to take over orchestration, both when Claude quota runs low and possibly as the daily driver with Claude as a consultant. An agy orchestrator has no native Sonnet or Haiku. This connector gives it that tier. Claude Code itself keeps using native subagents and does not need this connector.

## Goals

- `claude_agent` launches a background Claude worker with `cwd`, `mode`, `model`, `effort`, `worktree`, `timeoutMin`, `verify` and `resumeSession`, like the other connectors.
- Steering between turns with `agent_message` (`steering: "next-turn"`), resume with `agent_message`/`agent_resume`, stop with process-tree cleanup.
- `ask_orchestrator` and `report_progress` work from a Claude worker through the existing worker bridge.
- Claude quota is visible before launch (`claude_usage`, scheduling advisory) and a worker that hits the limit pauses the connector until the reset.

## Non-goals (this PR)

- **Approvals.** `approvals: "on-request"` is rejected for `claude` in this PR. PR 2 adds them through `--permission-prompt-tool` and a bridge tool (owner chose this order).
- **Mid-turn steering** and the Claude Agent SDK.
- **Routing changes in `orchestrator-setup`** (mapping the registry's `"claude": "sonnet"|"haiku"` categories to `claude_agent` for agy orchestrators). That is a follow-up PR in `orchestrator-setup` once this merges.

## Anti-goals (failure even if it "works")

- A worker that can launch jobs: it must never see the user-scope `agents` server.
- A worker that hangs on a permission prompt, or that pops desktop toasts or runs the user's hooks.
- Silently spending the owner's Claude plan when it is nearly exhausted: quota must be visible to the orchestrator, and a rejected rate limit must stop further launches until reset.
- Anything that changes Claude Code's own interactive behavior or settings.

## Approaches considered

1. **Mirror the agy connector (chosen).** `claude -p` with stream-json in and out, stdin held open per turn for next-turn steering, permission mode per job mode, bridge-only MCP config. Reuses the stdin-plan, resume and process-tree code. Gap: no approvals until PR 2.
2. **Approach 1 plus native approvals now.** `--permission-prompt-tool` routed to a new bridge tool, surfaced as `pendingApproval`. About 1.5x the work; deferred to PR 2 by the owner.
3. **Claude Agent SDK in-process.** Most control, but a large dependency and a different process model from the other connectors (cleanup and resume twice). Dropped.

## Verified CLI facts (Claude Code 2.1.331, 2026-11-24)

Probe: `claude -p --input-format stream-json --output-format stream-json --verbose --model haiku --permission-mode dontAsk --permission-prompts none --strict-mcp-config --no-session-persistence --settings '{"disableAllHooks":true}'` with one user line on stdin.

- Input line: `{"type":"user","message":{"role":"user","content":"..."}}`.
- Output events, in order: `system`/`init` (`session_id`, `model` resolved to `claude-haiku-5-5`, `permissionMode`), `assistant`, `rate_limit_event`, `result`/`success` (`is_error`, `result` = final text, `session_id`). The process exits after `result` when stdin is at EOF.
- `rate_limit_event.rate_limit_info`: `status` (`allowed` or a limited state), `resetsAt`, `rateLimitType`, and `unifiedWindows.five_hour` / `seven_day` with `utilization` (0 to 1) and `resetsAt` (epoch seconds).
- Flags present: `--permission-mode` (`acceptEdits`, `auto`, `bypassPermissions`, `manual`, `dontAsk`, `plan`), `--permission-prompts none|host`, `--permission-prompt-tool`, `--strict-mcp-config`, `--mcp-config`, `--resume`, `--effort`, `--add-dir`, `--allowedTools`, `--disallowedTools`, `--settings`, `--no-session-persistence`, `--replay-user-messages`.
- Multi-turn stdin (second probe): with stdin held open, the process stays alive after `result`, takes a second user line as a new turn with its own `result`, and exits 0 on EOF.
- `--effort` accepts `low`, `medium`, `high`, `xhigh`, `max`.
- Zero-token quota probe already used by `quota-meters`: `claude -p /usage --no-session-persistence --output-format json --settings '{"disableAllHooks":true,"hooks":{}}'` with `MSYS_NO_PATHCONV=1`.

## Design

### Registration

`src/connectors/claude/` with `ClaudeConnector`, registered in `src/connectors/index.ts` as `{ id: 'claude', prefix: 'claude' }`. Capabilities: `{ steering: 'next-turn', approvals: 'none', resume: true }`, `defaultTransport: 'exec'`. `unsupportedOptions`: `approvals: ['on-request']`, `transport: ['app-server']`.

### Command (`build`)

`claude -p --input-format stream-json --output-format stream-json --verbose`, plus:

- `--model <model>` and `--effort <effort>` when given. Default model `sonnet`.
- `--settings '{"disableAllHooks":true}'`: no user hooks, so no toasts or statusline side effects.
- `--permission-prompts none`: anything that would prompt is denied, never hangs.
- `--mcp-config <jobDir>/claude-mcp.json --strict-mcp-config`: the file contains only `agent_bridge` (node + `dist/bridge/agent-bridge.js`, env `AGENTS_JOBS_HOME`, `AGENT_JOB_ID`), written by `build()` into the job directory (`dirname(job.finalPath)/claude-mcp.json`), rewritten on every build including resume and requeue, and removed with the job directory by normal retention. *Builder's call:* nothing in `manager.ts` writes `bridgeConfig().files` today, so no manager change.
- `--add-dir` for each `sandboxDirs(job)` entry (worktree Git dir).
- `--resume <job.resumeSession>` when resuming. Never pass `--no-session-persistence` on jobs: resume needs the saved session (the probes used it only to avoid clutter).
- Environment: `workerEnv(process.env, { AGENT_JOB_ID, AGENTS_JOBS_HOME })`. It already strips `CLAUDE*`/`ANTHROPIC_*`, which also prevents nested-session refusal; `HOME`/`USERPROFILE` stay so `~/.claude/.credentials.json` authenticates.

Mode mapping:

| Job mode | Flags |
|---|---|
| `read` | `--permission-mode dontAsk --disallowedTools Edit Write NotebookEdit Bash PowerShell` + bridge allow rule |
| `write` | `--permission-mode acceptEdits --disallowedTools Bash PowerShell` + bridge allow rule |
| `trusted` | `--permission-mode acceptEdits --allowedTools Bash PowerShell` + bridge allow rule |
| `full` | `--dangerously-skip-permissions` |

The bridge allow rule is `--allowedTools mcp__agent_bridge__ask_orchestrator mcp__agent_bridge__report_progress`, passed in every mode but `full`, so `ask_orchestrator` works everywhere. With `--permission-prompts none`, any other tool that would prompt is denied and the model carries on; the job does not fail.

*Builder's call (from the review):* `trusted` keeps Claude's normal approval rules (`connector.ts`: "no sandbox but the CLI's normal approval rules"), so it is `acceptEdits` plus an explicit shell allow, not `bypassPermissions`. That keeps `trusted` distinct from `full`; anything outside edits, shell and the bridge (for example web fetches) is denied.

Read mode needs no file map: `dontAsk` plus the disallow list leaves `Read`, `Glob` and `Grep` only. Plan mode was tried first and denied the bridge MCP tools in live runs, so `ask_orchestrator` failed.

### Stdin and steering

A stdin plan like `createAgyStdinPlan`: write the first user line, keep stdin open while a turn runs, queue `agent_message` steers as further user lines, close stdin on a `result` when no steer is pending. User lines use the probed format above.

### Parsing (`parse`)

- `system`/`init` → `sessionId`.
- `assistant` text → progress for the output snapshot and stall detection.
- `result` → `final` (`is_error: false`) or `error` (`is_error: true`).
- `rate_limit_event` → write the windows to `cache/claude-usage.json` (same shape the scheduler reads for other pools: `parsed.fiveHour` / `parsed.weekly` with `usedPercent` 0 to 100 and `resetsAt`). When `status` is `rejected` (or any window's `status` is `rejected`), emit `usageLimit` with `resetAt` in **milliseconds** (manager pause times are ms; the event and cache use seconds) so the manager pauses the connector. Use the latest `resetsAt` among rejected windows. Any other status, including warning-style states, only updates the cache. *Builder's call:* a rejected limit is only seen when it happens; record the payload as a fixture then.
- Treat `rate_limit_event` and other non-content events as noise for stall detection (`isNoise`).

### Usage and scheduling

- `claude_usage`: zero-token `/usage` probe into `cache/claude-usage.json`, honoring the shared cache interval and failure backoff like `agy_usage`. The parser must be verified against live `/usage --output-format json` output; the event updates from running jobs keep it fresh between probes.
- Scheduling: the registry already has a `claude` pool (`opus`, `sonnet`, `haiku`; windows `5h`, `weekly`). Add `claude-*` full IDs to it in `orchestrator-setup/config/models.json` (follow-up PR there); `cachedWindow` learns the `claude` source. `quotaPauseScope` returns `claude` for every model (one plan-wide pool).
- **Pool lookup collision:** the registry's `agy-claude-gpt` pool matches `claude-*`, so a `claude` job with a full model ID would be stamped into agy's pool. Fix: `poolsFor` prefers pools named after the job's connector (or prefixed `<connector>-`) before pattern matching across all pools.

### Detection and models

- `detect`: `claude --version`; `needs_login` when the `/usage` probe reports an auth failure.
- `models`: `opus`, `sonnet`, `haiku`, plus any explicit `claude-*` ID passed through unchanged. `normalizeOptions` defaults the model to `sonnet`, so pool stamping always has a model.

## Testing

- Unit: argument build per mode, MCP config content and `--strict-mcp-config`, stdin plan (single turn, queued steer), parser on recorded fixtures from the live probe (init, assistant, rate limit allowed and limited, result success and error), usage parse, pool lookup fix with an `agy-claude-gpt` registry.
- Smoke: `node scripts/smoke.mjs --full --require claude` gains `claude/usage`, `claude/plain`, `claude/question` (bridge `ask_orchestrator` + `agent_answer`), `claude/stop` and `claude/steer`, using `haiku`.
- Live in the real client: launch from Claude Code and from an interactive agy (Neon) session; confirm the worker lists no `agents` tools and no toast fires.

## Docs

`docs/agents-jobs.md` (connector section, modes table, usage), `README.md` tool list, `HANDOFF.md` (state, next work: PR 2 approvals). `orchestrator-setup` routing is a separate PR.

## Left to the builder

File layout inside `src/connectors/claude/`, shared helpers with agy, fixture format, and the exact `/usage` JSON parse (verify live first).
