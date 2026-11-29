# Claude connector Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `claude` connector to the `agents` MCP server so `claude_agent` / `claude_usage` run headless Claude Code workers like the Codex and agy connectors.

**Architecture:** Mirror the agy connector: spawn `claude -p` with stream-json in and out, hold stdin open per turn for next-turn steering, map job modes to permission modes, give workers a bridge-only MCP config. Quota comes from the zero-token `/usage` probe plus live `rate_limit_event`s, cached like the other connectors.

**Tech Stack:** TypeScript (Node 26, ESM), `node:test`, existing `src/jobs/*` infrastructure.

**Spec:** `docs/superpowers/specs/2026-11-24-claude-connector-design.md`

## Global Constraints

- Command base: `claude -p --input-format stream-json --output-format stream-json --verbose`.
- Always: `--settings '{"disableAllHooks":true}'`, `--permission-prompts none`, `--mcp-config <jobDir>/claude-mcp.json --strict-mcp-config`. Never `--no-session-persistence` on jobs.
- Modes: `read` → `--permission-mode dontAsk --disallowedTools Edit Write NotebookEdit Bash PowerShell`; `write` → `--permission-mode acceptEdits --disallowedTools Bash PowerShell`; `trusted` → `--permission-mode acceptEdits --allowedTools Bash PowerShell`; `full` → `--dangerously-skip-permissions`. Every mode but `full` adds `--allowedTools mcp__agent_bridge__ask_orchestrator mcp__agent_bridge__report_progress`.
- User input line: `{"type":"user","message":{"role":"user","content":"<text>"}}` + `\n`.
- Capabilities `{ steering: 'next-turn', approvals: 'none', resume: true }`; `defaultTransport: 'exec'`; `unsupportedOptions: { approvals: ['on-request'], transport: ['app-server'], effort: ['ultra'] }`.
- Models: `opus`, `sonnet`, `haiku`; `claude-*` full IDs pass through. Default `sonnet`. Efforts: `low`, `medium`, `high`, `xhigh`, `max`.
- `quotaPauseScope()` returns `'claude'` for every model. `usageLimit.resetAt` is **milliseconds**; cache `resetsAt` is **epoch seconds**; cache `usedPercent` is 0–100.
- Worker env: `workerEnv(process.env, { AGENT_JOB_ID, AGENTS_JOBS_HOME })` (already strips `CLAUDE*`/`ANTHROPIC_*`).
- Repo rules: AGENTS.md; author `pmarc14 <16502495+PMARC14@users.noreply.github.com>`; no Claude attribution; tests via `npm run build && node --import ./scripts/test-env.mjs --test <dist files>`; full suite `npm test` (one known unrelated failure: "agy: sibling retry and resume tasks preserve their job mapping across reconnects", needs Codex).

## Review Focus

1. A rate-limit event with `status: "allowed_warning"` (or any non-`rejected` status) must not pause the connector — Task 3.
2. A steer sent while a turn runs must be delivered after that turn's `result`, and stdin must close after the steered turn's `result` — Task 2.
3. A resumed job must still get a fresh `claude-mcp.json` (the file may have been deleted with old job state) — Task 4.
4. A `claude-sonnet-5-5` job must be stamped into the `claude` pool, not `agy-claude-gpt` — Task 1.
5. `/usage` output with a missing line (for example no weekly line) must still cache the line that exists and not throw — Task 3.

---

### Task 1: Pool lookup prefers the job's connector; `claude` cache source

**Files:**
- Modify: `src/jobs/scheduling.ts` (`poolsFor`, `cachedWindow`)
- Test: `src/jobs/scheduling.test.ts`

**Interfaces:**
- Produces: `poolsFor(home, connector, model?)` unchanged signature; pools named `connector` or prefixed `` `${connector}-` `` are searched before all pools. `cachedWindow` reads `cache/claude-usage.json` for pool `claude` with `parsed.fiveHour` / `parsed.weekly` (`{ usedPercent, resetsAt }`), same shape as Codex.

- [ ] **Step 1: Failing tests** in `scheduling.test.ts`:
  - `poolsFor prefers the job connector's pools over pattern matches elsewhere`: registry with `agy-claude-gpt` (`models: ['claude-*']`) listed before `claude` (`models: ['opus','sonnet','haiku','claude-*']`); `poolsFor(home,'claude','claude-sonnet-5-5')` → names `['claude']`; `poolsFor(home,'agy','claude-opus-5-5-high')` → `['agy-claude-gpt']`.
  - `observe reads the claude cache`: write `cache/claude-usage.json` `{ takenAt: now, parsed: { fiveHour: { usedPercent: 28, resetsAt: <now+1h s> }, weekly: { usedPercent: 66, resetsAt: <now+8h s> } } }`; `observe(home,'claude','5h').usedPercent === 28`, `'weekly'` → 66.
- [ ] **Step 2:** run, expect FAIL.
- [ ] **Step 3:** implement both changes.
- [ ] **Step 4:** run `scheduling.test.js`, expect PASS.
- [ ] **Step 5:** commit `feat(scheduling): connector-first pool lookup and claude usage source`.

### Task 2: Command builder and stdin plan

**Files:**
- Create: `src/connectors/claude/claudeCommandBuilder.ts`, `src/connectors/claude/constants.ts`
- Test: `src/connectors/claude/claudeCommandBuilder.test.ts`

**Interfaces:**
- Produces:
  - `constants.ts`: `CLAUDE_EXE = 'claude'`, `DEFAULT_MODEL = 'sonnet'`, `MODEL_ALIASES = ['opus','sonnet','haiku']`, `BRIDGE_TOOLS = ['mcp__agent_bridge__ask_orchestrator','mcp__agent_bridge__report_progress']`.
  - `claudeUserLine(text: string): string`.
  - `buildClaudeArgs(opts: { mode: 'read'|'write'|'trusted'|'full'; model?: string; effort?: string; mcpConfigPath: string; addDirs?: string[]; resumeSession?: string }): string[]`.
  - `bridgeMcpConfig(opts: { nodePath: string; bridgeEntry: string; home: string; jobId: string }): string` → JSON `{ mcpServers: { agent_bridge: { command, args: [bridgeEntry], env: { AGENTS_JOBS_HOME, AGENT_JOB_ID } } } }`.
  - `createClaudeStdinPlan(): StdinPlan` (types from `src/jobs/stdin.ts`).

- [ ] **Step 1: Failing tests:**
  - `buildClaudeArgs maps each mode` — per Global Constraints; assert `--strict-mcp-config`, `--permission-prompts none`, settings JSON parses to `{ disableAllHooks: true }`, no `--no-session-persistence`, bridge tools present except in `full`, `--resume abc` only when `resumeSession`, `--add-dir` per dir, `--model`/`--effort` only when given.
  - `bridgeMcpConfig contains only agent_bridge` — keys of `mcpServers` equal `['agent_bridge']`.
  - `stdin plan closes after a result with no pending steer` — handler fed a `{"type":"result",...}` line returns `{ close: true }`.
  - `stdin plan delivers a steer after the running turn` — `onSteer('x')` before result returns `delivered: 'queued'`; the next `result` returns `{ write: claudeUserLine('x') }` without close; the following `result` returns `{ close: true }`.
- [ ] **Step 2:** run, expect FAIL.
- [ ] **Step 3:** implement. The stdin plan follows `createAgyStdinPlan` in `src/connectors/agy/agyCommandBuilder.ts` minus the read-mode recovery turn.
- [ ] **Step 4:** run, expect PASS.
- [ ] **Step 5:** commit `feat(claude): command builder and stdin plan`.

### Task 3: Parser and usage

**Files:**
- Create: `src/connectors/claude/claudeParse.ts`, `src/connectors/claude/claudeUsage.ts`, `src/connectors/claude/fixtures/` (recorded lines)
- Test: `src/connectors/claude/claudeParse.test.ts`, `src/connectors/claude/claudeUsage.test.ts`

**Interfaces:**
- Consumes: `UsageWindow`/`usageWindow` (`src/jobs/usage.ts`), `getUsage` + `UsageCacheOptions` (`src/jobs/usage-cache.ts`), `usageReset` (`src/jobs/usage-reset.ts`).
- Produces:
  - `parseClaudeLine(line: string, stream: 'stdout'|'stderr', onRateLimit?: (info: RateLimitInfo) => void): JobEvent | null`.
  - `isClaudeNoise(line: string): boolean` (true for `rate_limit_event`, `system` subtypes other than `init`).
  - `type RateLimitInfo = { status: string; resetsAt?: number; unifiedWindows?: Record<'five_hour'|'seven_day', { utilization: number; resetsAt: number; status?: string }> }`.
  - `parseClaudeUsageText(text: string, now: Date): { fiveHour?: UsageWindow; weekly?: UsageWindow }` — lines `Current session: N% used · resets <when>` and `Current week (all models): N% used · resets <when>`.
  - `rateLimitToParsed(info: RateLimitInfo, nowMs: number): { fiveHour?: UsageWindow; weekly?: UsageWindow }` (`utilization × 100`).
  - `getClaudeUsage(opts: { run?: (timeoutMs: number) => Promise<string>; now: number; explicit?: boolean; usageCache?: UsageCacheOptions }): Promise<...>` writing `cache/claude-usage.json`; default runner spawns `claude -p /usage --no-session-persistence --output-format json --settings '{"disableAllHooks":true,"hooks":{}}'` with stdin ignored and `CLAUDE*` env stripped.
  - `recordRateLimit(home: string, info: RateLimitInfo, nowMs: number): void` (merges windows into the cache file atomically).

- [ ] **Step 1: Failing tests** (fixtures recorded from the live probes in the spec):
  - init → `{ sessionId }`; result success → `{ final: 'ok', sessionId }`; result `is_error: true` → `{ error }`; assistant text → event with progress text; unknown JSON → `null`; non-JSON → `null`.
  - `rate_limit_event` `status: 'allowed'` → `onRateLimit` called, returns `null`; `status: 'allowed_warning'` → no `usageLimit`; `status: 'rejected'` with windows `five_hour.resetsAt=1795594200` rejected and `seven_day` allowed → `usageLimit.resetAt === 1795594200000`.
  - Result text matching a usage-limit message (`/usage limit|rate limit/i`) → `usageLimit` set.
  - `parseClaudeUsageText` on the captured `/usage` text → `fiveHour.usedPercent 28`, `weekly.usedPercent 66`, `resetsAt` finite; text with only the session line → `weekly` undefined, no throw.
  - `rateLimitToParsed` → `0.08` → `8`, `0.63` → `63`.
- [ ] **Step 2:** run, expect FAIL.
- [ ] **Step 3:** implement. Reset text like `Nov 25, 3:09am (America/Toronto)`: reuse `usageReset` if it handles it; otherwise parse month/day/time in the named zone with `Intl.DateTimeFormat` offset lookup.
- [ ] **Step 4:** run, expect PASS.
- [ ] **Step 5:** commit `feat(claude): stream parser and usage cache`.

### Task 4: `ClaudeConnector` and registration

**Files:**
- Create: `src/connectors/claude/claude.ts`
- Modify: `src/connectors/index.ts` (add entry), `src/jobs/tools.ts` only if the title/description needs `Claude` capitalized like `Codex`
- Test: `src/connectors/claude/claude.test.ts`, `src/jobs/tools.test.ts`

**Interfaces:**
- Consumes: Tasks 2–3 exports; `Connector` (`src/jobs/connector.ts`); `workerEnv`.
- Produces: `class ClaudeConnector implements Connector` with `id='claude'`, constructor `(options?: { executeCmd?; runUsage?; now?; usageCache? })` like `AgyConnector`; `normalizeOptions`, `quotaPauseScope`, `validateLaunch` (throws for `approvals: 'on-request'`), `detect`, `models`, `health`, `usagePercent`, `refreshUsage`, `sandboxDirs`, `resumeCommand(id) → 'claude --resume <id>'`, `build(job)` (writes `dirname(job.finalPath)/claude-mcp.json` every call, returns `{ exe, args, stdin: claudeUserLine(job.prompt with the bridge hint), stdinPlan, env }`), `parse` (delegates, `onRateLimit` → `recordRateLimit`), `isNoise`.
- `index.ts` entry: `{ id: 'claude', prefix: 'claude', connector: claude, unsupported: claude.unsupportedOptions, usage: args => getClaudeUsage(...) }`.

- [ ] **Step 1: Failing tests:**
  - `build writes a bridge-only MCP config and maps mode` (temp job dir; file exists, `mcpServers` keys `['agent_bridge']`, env `AGENT_JOB_ID` = job id; args include `--mcp-config <that path>`).
  - `build rewrites the config on resume` (delete file, build with `resumeSession`, file exists, `--resume` present).
  - `env strips CLAUDE vars and sets AGENT_JOB_ID`.
  - `normalizeOptions defaults to sonnet`; `quotaPauseScope('claude-opus-5-5') === 'claude'`.
  - `validateLaunch rejects on-request approvals`.
  - `detect reports cli_missing when claude --version fails` and `needs_login` when the usage probe output says not logged in.
  - `tools.test.ts`: tool list includes `claude_agent` and `claude_usage`.
- [ ] **Step 2:** run, expect FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** run those tests, then `npm run lint` and `npm test` (expect only the known Codex-dependent failure).
- [ ] **Step 5:** commit `feat(claude): ClaudeConnector and claude_agent/claude_usage tools`.

### Task 5: Smoke, docs, live check

**Files:**
- Modify: `scripts/smoke.mjs`, `docs/agents-jobs.md`, `README.md`, `HANDOFF.md`

- [ ] **Step 1:** smoke: include `claude` in the connector loop so `--require claude` runs `claude/usage`, `claude/plain`, `claude/question`, `claude/stop`, and `claude/steer` (with `--full`), all on `haiku`.
- [ ] **Step 2:** run `node scripts/smoke.mjs --full --require claude,agy` (agy only if the owner allows agy usage at the time; otherwise `--require claude`). Expect all claude steps PASS.
- [ ] **Step 3:** docs: connector section, modes table, `claude_usage`, Claude workers' isolation (strict MCP, hooks off, prompts denied). README tool list. HANDOFF: state; next work = PR 2 approvals via `--permission-prompt-tool`, `orchestrator-setup` routing for `claude` categories, and the gate-2 findings (agy `wait: false` non-blocking launch, per-connector tool schemas, generic orchestrator wording).
- [ ] **Step 4:** live: from Claude Code, a `claude_agent` read job (haiku) answers; the job lists no `agents` tools; no toast fires.
- [ ] **Step 5:** commit `docs: Claude connector` and open the PR.
