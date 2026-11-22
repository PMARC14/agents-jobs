# Background agents

`agents` registers Codex and agy connectors in one process. Both expose the same arguments and persist jobs under `~/.agents-jobs`.

## Contents

- [Tools](#tools)
- [Launch settings](#launch-settings)
- [Capabilities](#capabilities)
- [Messages and input](#messages-and-input)
- [Tasks and progress](#tasks-and-progress)
- [Store and configuration](#store-and-configuration)
- [Scheduling](#scheduling)
- [Hand-offs](#hand-offs)
- [Worktrees and bridge](#worktrees-and-bridge)
- [Smoke suite](#smoke-suite)
- [Review history and dispositions](#review-history-and-dispositions)
- [Glossary](#glossary)

## Tools

Replace `<p>` with `codex` or `agy`.

| Tool | Behavior |
| --- | --- |
| `<p>_agent` | Start with exactly one of `prompt` or `promptFile`, plus absolute `cwd`. |
| `agent_status` | Read compact state, capabilities, latest `seq` and last activity; `verbose: true` adds raw events and stderr. Omit `jobId` for compact live jobs across connectors. |
| `agent_result` | Read final text, diagnostics, `finishedAt`, any `worktreeEscape` warning and the `resume` line; `waitSec` is 0–10. Marks stopped output collected. |
| `agent_follow` | Wait for the next stop, pause, question or approval. Explicit `maxWaitSec`: default 1800, maximum 7200. |
| `agent_message` | Steer a running worker or resume a stopped native session as a new job; see [Messages and input](#messages-and-input). |
| `agent_resume` | Resume a stopped session with a nonblank message. |
| `agent_answer` | Answer with `answer` and optional `qid`, or respond to a pending approval with `decision`. |
| `agent_stop` | Stop an owned process tree; allow 30 seconds for Windows cleanup (10 elsewhere), plus up to 3 seconds for native interruption, and report unconfirmed cleanup (R1). |
| `agent_list` | List recent jobs across connectors; default 50, maximum 100. |
| `agent_read` | Page saved `prompt`, `stdout`, `stderr`, `final`, `patch`, `verify`, `reasoning` or `notes`. |
| `agent_retry` | Replace paused, lost, failed or stalled work; optional model or target `connector`, defaulting to the job's connector. Target connector options are validated. |
| `agent_collect` | Save a binary patch and return diff stat, patch path and removal result; `includePatch: true` adds capped patch text. Optionally remove a stopped worktree and branch. |
| `<p>_usage` | Read cached quota, used percentages, reset times and meters, plus the advisory `scheduling` summary. |

Management tools resolve `jobId` through the shared store and dispatch to its connector; unknown IDs error. Connector prefixes apply only to launch and usage. Recent/live list entries contain `id`, `connector`, `label`, `state`, `model` and elapsed or finished time. Single-job status adds `reason`, `effort`, elapsed seconds, latest `seq`, `capabilities`, pending input, worktree path and one activity line of at most 200 characters.

Results and file pages cap text at 20,000 characters. Stopped jobs without final text include bounded diagnostics. `health` reports each connector's `state` with a `message` and `nextStep`: `ready`, `needs_login` (CLI present, signed out; run the CLI's login), `cli_missing` (no CLI, so that connector is off until it is installed and the server restarted) or `cli_unusable` (CLI present but too old or failing). It also reports `installed`, `authenticated` (`null` when unknown), `launchable` (ready and enabled) and a one-line `summary` per connector. Launching a job on an unavailable connector fails with the same reason. `health` also lists models, so it reports all connectors, `selftest` checks both prefixes with fake jobs, and `debug_log` reads the bounded, redacted server traffic log.

## Launch settings

| Setting | Rule |
| --- | --- |
| `mode` | `read` by default; also `write`, `trusted`, `full`. Request `full` explicitly. |
| `model`, `effort` | Omission uses connector defaults. With explicit effort, agy drops the model's `-low`, `-medium`, `-high`, `-xhigh` or `-max` suffix and passes effort separately; Codex preserves the pair. Metadata and immediate results report the resolved pair. Agy rejects `ultra`. |
| `transport` | Codex: `app-server` by default, or `exec`; agy accepts `exec` and rejects `app-server`. |
| `approvals` | `never` by default; `on-request` uses native Codex approvals or [Agy approval hook](#agy-approval-hook) (experimental; use Codex for approval-dependent work). |
| `approvalTimeoutMin` | Decline unanswered approvals and Codex MCP elicitations after 30 minutes by default. Agy rejects values above the registered hook ceiling. |
| `timeoutMin` | Positive wall-clock limit, default 120 minutes; cleanup covers descendants. |
| `stallTimeoutMin`, `onStall` | Default 15 minutes (above agy's own 10-minute silent-thinking wait) and `report`; zero disables stall detection, `kill` stops stalled jobs. |
| `worktree`, `label` | Optional isolated Git worktree based on `HEAD`; `label` is sanitized. |
| `resumeSession` | Native session to resume in `cwd`. |
| `category` | Recorded label for the job. |
| `handoff` | `{ summary, transcriptPath? }` from Claude Code; see [Hand-offs](#hand-offs). |
| `handoffFrom` | Stopped job to continue; see [Hand-offs](#hand-offs). |
| `idempotencyKey` | Reuse a matching recent launch. |
| `verify`, `verifyTimeoutMin` | Run a shell check after success; requires a non-read mode; default 10 minutes. |

Codex modes use `read-only`, `workspace-write`, or `danger-full-access` sandboxes; `full` forces approval policy `never`, and `exec` retains headless approval behavior. With `approvals: never`, agy uses `plan` mode for reads, `accept-edits` plus `--sandbox` for writes, and `accept-edits` without sandbox for `trusted` (R2); `full` bypasses permission checks.

Every non-`full` agy launch passes `--mode` explicitly, since the CLI default (`auto`, agy 1.5.14+) reads outside the workspace without asking. The agy terminal sandbox (`write`) blocks `~/.config` and `AppData\Roaming` except common developer-tool settings (agy 1.5.10+).

Prompts travel over stdin. Windows processes use hidden windows, direct npm-shim resolution and process-tree cleanup. Agy read mode requests a recovery turn only after an empty first response or denied actions; an empty recovery response preserves earlier text.

## Capabilities

Launch, status and result report the job's `capabilities`. `health` reports each connector's effective default transport capabilities, including when unavailable.

| Connector / transport | `steering` | `approvals` | `resume` |
| --- | --- | --- | --- |
| Codex / app-server | `mid-turn` | `native` | `true` |
| Codex / exec | `none` | `none` | `true` |
| agy / exec | `next-turn` | `experimental` | `true` |

Capabilities describe transport support; the job's `approvals` policy still selects whether approvals are requested. Codex `exec` preserves headless permissions and native resume without interactive approvals. `agent_message` rejects steering on `none` jobs and acknowledges `next-turn` messages as queued for the next turn.

## Messages and input

Codex `app-server` accepts mid-turn steering; `exec` rejects steering while running; agy queues `stream-json` user turns. Queued jobs reject messages. Messages return immediately while steering, and messages resuming stopped jobs wait for the next event or return an MCP task. Mode, model, effort and timeout overrides apply only to resumed jobs; expired-question cleanup finishes before a continuation starts.

Pending questions and approvals require `agent_answer` with exactly one of `answer` or `decision` (`accept`, `acceptForSession`, `decline`, `cancel`). Codex native user-input requests and MCP elicitations share the bridge question mailbox:

- Question claims prevent competing askers; stale IDs reject.
- A complete answer or expiry wins one immutable per-question decision file. Readers use that decision even if its compatibility mailbox was not written before a crash; identical answers are idempotent and different answers reject.
- Temporary decision-file locks are retried; answer text never determines whether expiry won.
- Workers omit `timeoutSec` on `ask_orchestrator` unless a short deadline is essential; omission retains the default wait.

Unanswered question expiry and late answers follow these rules:

- Expiry produces `event: paused` with `reason: question_expired`, keeping the question text and `qid` in `awaitingInput` and leaving the native session resumable.
- The bridge directs the worker to end its turn with work done and the open question, without guessing.
- For managed jobs, an expired bridge call stays outstanding until its process terminates, including after metadata settles or the request cancels. The server enforces the stop: Codex `app-server` interrupts the turn; agy and Codex `exec` stop the process tree. Expired questions never retry automatically.
- Answering with the expired `qid`, or messaging the paused job, starts a new job in the same session with the question and answer in its prompt and supersedes the paused job; `resumedJobId` identifies that continuation.
- Answers arriving before expiry follow the live mailbox flow.
- With no question pending, `agent_answer` returns `{ responded: false, expired: true }` and observes the next unreported event without repeating a final event delivered in this process. Only an unknown job errors.

Codex MCP elicitations expose the message as `awaitingInput.question` and enum values as `options`. A single-field form maps the answer to that field in `{ action: "accept", content }`. Supply JSON values for boolean, numeric and array fields, and a JSON object for multiple fields (listed with field names and types); mismatched types or enum values decline the elicitation. URL requests expose the URL in the question and accept after an answer; empty forms accept with `content: {}`. `decline` or `cancel` declines any elicitation, as does `no` for a URL or empty form; `agent_answer { decision: "decline" | "cancel" }` does the same while pending. Unanswered elicitations decline without content.

Follow-ups inherit the native session, settings and worktree; removed worktrees fall back to the original `cwd`. Retrying or resuming paused work supersedes the old job atomically and preserves its quota pause. Retry handoffs create fresh native sessions on the target connector.

## Tasks and progress

Launch, follow, retry, resume, answer and messages support MCP tasks. A task-augmented running-job steer returns an already-completed acknowledgement task; an ordinary call returns the acknowledgement directly. Each task captures one next event (`stop`, `pause`, `question`, or `approval`); input completes the task with details, and answering through `agent_answer` creates the next observation.

Each persisted question, approval, pause or stop advances the job's monotonic `seq` in `meta.json`. Blocking waits and tasks report `event` and `seq`:

- Within a server process, one watcher claims each `(jobId, seq)`; concurrent watchers wait for the next event. At a terminal event, waiting watchers finish with `alreadyDelivered: true` and no repeated `event`.
- A watch started on a finished job sets `alreadyFinal: true` and reports its final event once per process.
- `agent_status` and `agent_result` are reads and return the latest `seq`; other processes read the same persisted values.
- The quota `advisory` appears only in the launch response, never in subsequent wake results. No elicitation form is emitted.

`server/discover` supports `2026-07-28` and the `io.modelcontextprotocol/tasks` extension; permission is per call through protocol and client-capability metadata. Modern create returns `resultType: task`; reads, lists and notifications use status-discriminated records. The `2025-11-25` initialize protocol and explicit `task: {}` fallback remain supported.

Task IDs can differ from job IDs. Records persist under `tasks/` with immutable completed results. Reads and polling reconcile terminal records written by another server, settle pending `tasks/result` calls and notify clients. Tasks route by job connector; `tasks/list` covers both. Poll guidance is 15 seconds; TTL is `null`.

Without task augmentation, advancing calls stay pending without a two-hour deadline; explicit follows retain their wait limit. With a progress token, watches report local transitions and heartbeat at most every 20 seconds. Cancelling a launch task stops its owned worker; cancelling a watch or follow task ends only observation. Disconnects end local waits; active workers continue saving results.

## Store and configuration

`config.json`, `jobs/`, `tasks/`, cached quota and machine locks share one home. `AGENTS_JOBS_HOME` overrides it; `AGENTS_JOBS_MAX` overrides the default eight slots. Stale locks and dead owners recover at startup; lost work retains partial output.

A settled job writes `exit.json` (`outcome`, `code`, `signal`, `finishedAt`, `state`, `reason`, and when set `verify`, `error` and `worktreeEscape`) atomically after its final text and before its record update; it is never rewritten, and retries/resumes are new jobs. A dead owner with a sentinel settles from it instead of becoming `lost`, restoring those fields and setting `finishedAt` from it (R9). Paused jobs write no sentinel. Terminal jobs older than `retention.terminalDays` (default 7; `AGENTS_JOBS_RETENTION_DAYS` overrides) and their task records prune at startup and hourly while running; reserved jobs are kept. Every termination path closes log descriptors, disposes input handlers and stops snapshot timers within the cleanup budget. Unconfirmed tree termination retains its reservation; late process closure triggers another liveness check.

```json
{
  "maxJobs": 8,
  "wakeHold": true,
  "connectors": {
    "codex": { "enabled": true, "defaultTransport": "app-server" },
    "agy": { "enabled": true, "defaultModel": "gemini-4-hydrogen-medium" }
  }
}
```

Disabled or missing CLIs keep their tools listed and return clear launch errors while the other connector operates. Configuration loads at startup; `AGENTS_JOBS_CODEX_TRANSPORT` overrides Codex transport configuration. Ownership checks protect steering and cancellation; other servers can read output and answer persisted questions.

Quota pauses persist and retry after known reset times; unknown resets require explicit retry:

- Agy pauses share the model's quota group (`Gemini` / Hydrogen, `Claude/GPT`, or `Argon`); model-less agy errors use the job's model group.
- Codex model-less errors pause the whole connector; named errors pause that model. Existing entries without a model or scope pause the whole connector until reset or successful explicit retry.
- A successful job started after a pause lifts only pauses covering its model and releases affected quota-paused peers. Extending a pause updates its deadline without creating another pause event; non-quota pauses remain unchanged.
- Recently passed clock-only resets retry after 60 seconds; older times roll to tomorrow.

Usage probes share a machine cache and failure backoff; failed snapshots honor the battery interval. The `usage-refresh` subcommand sets `automatic: true`, skipping signed-out re-probes and leaving failure snapshots intact; only `agy_usage` re-probes a signed-out result immediately. `usage.intervalMin` and `usage.batteryIntervalMin` default to 15 and 30 minutes (`AGENTS_JOBS_USAGE_INTERVAL_MIN` and `AGENTS_JOBS_USAGE_BATTERY_INTERVAL_MIN` override). Job edges refresh at most once per minute. Codex falls back to session logs. Agy `refresh` respects caching; `tallies` adds local job token totals (Codex ignores these compatibility options).

## Scheduling

Quota snapshots are advisory: no usage percentage or priority blocks or delays a launch. Pools come from `pools` in `<home>/models.json` (model patterns and windows); observed usage comes from shared connector caches (`codex`, `agy-<group>`). Pools without a cache read as unavailable. Actual CLI usage-limit errors follow the quota pause rules in [Store and configuration](#store-and-configuration).

- At launch, the job records its category label, resolved model and effort, and pools; settling releases it from the active count.
- Launch responses include `advisory`, and `<p>_usage` includes `scheduling`: each pool window reports observed usage, snapshot age, reset information and the count of other active jobs (`queued` or `running`); `<p>_usage` counts all active jobs.
- Missing snapshots, snapshots older than 30 minutes and passed resets emit warnings. Windows with passed resets read `unknown — reset passed`, never `0%`. Malformed pool or cache files never fail a launch.

## Hand-offs

- **Failover:** `agent_retry` with a different `connector`, or a launch with `handoffFrom: <jobId>` on a different connector, prepends an ~4 KB hand-off: original task, last agent message, progress notes, changed files (`git status`, plus commits since base for worktrees), remaining work, the old job's directory (R3) and its resume line. If the old prompt opened with a hand-off, the new prompt keeps the original task text without nesting. `handoffFrom` on the same connector resumes the native session without a summary. The job records `handoffFrom`.
- **Claude Code to worker:** `handoff` prepends the summary and `"read the transcript at the path for detail; it is read-only"`. The path must exist and is never copied; the job records `handoffFrom: claude`.
- **Worker to Claude Code:** `agent_result` with `handoff: true` returns ~2 KB: state, work done, files changed, open questions and the native resume line.

Wake holds inhibit sleep while jobs run; Windows Modern Standby can also hold the display. Set `wakeHold: false` to disable.

## Worktrees and bridge

Worktrees use `<root>.worktrees/<label>-<id>` with a common-Git-directory fallback, excluding dirty checkout changes. Collection captures new/binary files and worker commits against the saved base, saves `patch.diff`, and supports `remove: none | worktree | worktree+branch`. Applying changes remains the caller's responsibility.

Worktree jobs must not modify the main checkout. Each job records `HEAD` and dirty paths (`git status --porcelain=v1 -z`, size and mtime) in `main-baseline.json` with `takenAt`. The baseline runs after releasing the queue lock and before worker spawn; the settle-time comparison runs outside locks. Both calls time out at 10 seconds and skip on timeout. Changed paths produce `worktreeEscape: { changed, headMoved }` and `warning`: `Main checkout changed during this worktree job (may be unrelated): ...`, leaving job state unchanged and without attributing edits to the worker (R4). Collects record main-checkout changes in `collect-windows.json`; windows ending at or after `takenAt` are subtracted.

Results of jobs with a session ID include `resume: { command, sessionId, cwd }`: `codex resume <id>` or `agy --conversation <id>`, run in `cwd`, supplied via `resumeCommand(sessionId)`.

Workers call `ask_orchestrator` for decisions and `report_progress` for milestone notes. Codex configures the bridge per job; agy uses the global bridge installed per [Register](../README.md#register) (`--uninstall` removes it). The installer backs up the global MCP config and preserves other servers; `AGY_MCP_CONFIG_PATH` redirects only the installer for tests. Worker identity comes from `AGENT_JOB_ID` and `AGENTS_JOBS_HOME`; without both, the bridge advertises no tools and exits quietly on stdin EOF.

### Agy approval hook

Agy `on-request` approvals are experimental. Run `npm run build`, then `bash scripts/install-agy-hooks.sh` from the final checkout to register `agents-jobs-approvals` in `~/.gemini/config/hooks.json` with `PreToolUse` matcher `*`. The installer backs up changed config and preserves other named hooks; `--uninstall` removes only this entry and shim. `AGY_HOOKS_CONFIG_PATH` and `AGY_HOOKS_SHIM_PATH` redirect both the installer and launch check for tests.

- **Shim and build swap:** The hook invokes `~/.agents-jobs/hooks/agy-pretool.mjs` (Node built-ins only), which reads stdin fully and imports the checkout's `dist/hooks/agy-pretool.js` (embedded at install). If import fails, it prints nothing and exits 0 (agy treats `{}` as deny), unless `AGENT_JOB_ID` and `AGENTS_JOBS_HOME` identify an `on-request` job, which receives a deny with a reason. `npm run build` compiles to `dist.tmp` and swaps `dist` -> `dist.old` -> `dist.tmp` (retrying briefly on `EPERM`/`EACCES`/`EBUSY`, restoring `dist.old` on failure) only when `tsc` passes (R8).
- **Timeouts:** The registered handler has a 24-hour outer timeout (`AGENTS_JOBS_AGY_HOOK_TIMEOUT_SEC` overrides at install); each job enforces its `approvalTimeoutMin` inside the hook. Launches require an enabled registration of the shim command with sufficient timeout.
- **Policy and serialization:** `on-request` agy jobs use `accept-edits` with session allow rules for file access, commands and MCP tools (`write` keeps `--sandbox`). The hook allows file reads and the builder's read-only command allowlist in `read` mode, plus workspace edits and commands in `write` and `trusted` modes (symlinks must resolve inside the workspace or worktree Git directory). Other calls become `pendingApproval` (`commandExecution`, `fileChange`, or `permissions`) and finish the waiting task with `event: "approval"`. `accept` and `acceptForSession` allow only that call; `decline`, `cancel` and timeout return a hard deny with a reason. Concurrent requests serialize through the job mailbox. Without job identity or with `approvals: never`, the hook prints nothing (`{}` is deny; empty output is no opinion). Every path drains stdin to EOF before exiting (R6).
- **Missing-hook detection:** Before deciding, the hook appends `<conversationId>:<stepIdx>` to `hook-seen` in the job folder. Every `step_update` with `step_type: "tool"` carries the same key. A `DONE` step, a step unacknowledged after 30 seconds, or a normal exit missing its `hook-seen` key stops the job with `reason: approval_hook_inactive` (`failureReason` likewise) naming `scripts/install-agy-hooks.sh` (R7). Unreadable `hook-seen` (retried briefly) proves nothing; cancelled steps and cancelled or timed-out jobs are excluded, with no latch across steps. Measured on agy 1.5.3: `read_file`, `run_command`, `write_file`, `edit_file` and `call_mcp_tool` emit matching keys.
- **Readiness and deadline:** The hook retries unreadable/partial `meta.json` for ~1 second and denies only once the job is confirmed as an `on-request` agy job (or marker-proven). `approval.json` sampler errors count as no change. The approval deadline starts once the hook acquires the approval lock, re-reading `meta.json` at most every 2 seconds and denying if no longer running; after the deadline expires, it reads `approval.json` once more (R5).

## Smoke suite

`npm run smoke` builds the server and drives real `codex` and `agy` CLIs through `node dist/index.js` over MCP stdio without task augmentation, using a temporary `AGENTS_JOBS_HOME` (copying `<real home>/models.json` if present) and `light` models at `low` effort.

- **Checks:** `health` (missing/signed-out CLIs skip unless in `--require`), `<p>_usage`, `models` (registry models matched against `health` model IDs directly or with `-<effort>`), plain `read` job (`capabilities` and `seq`), `ask_orchestrator` + `agent_answer`, `agent_stop` with process-tree cleanup, and Codex mid-turn `agent_message` behind `--full`.
- **Flags and output:** `--only codex|agy`, `--require codex,agy`, `--timeout <s>` (default 180), `--full`. Each check prints `PASS`, `FAIL` or `SKIP`; failures print `jobId` and its `meta.json` path and retain the temp home, while passing runs delete it.

## Review history and dispositions

Archived reports: [Handoff review](archive/2026-11-15-handoff-review.md), [Argon review](archive/2026-11-15-argon-review.md), [Argon follow-ups](archive/2026-11-16-argon-followups.md).

| Source / ID | Severity | Finding | Disposition |
| --- | --- | --- | --- |
| Handoff `src/jobs/question-expiry.ts` | P1 | Concurrent answer and expiry across processes dropped continuation answer | Fixed via immutable `question-decision-<qid>.json` (`src/jobs/question-decision.ts`) |
| Handoff `src/server/mcp-tasks.ts` | P2 | Concurrent task follows on one question could leave losing call blocked | Fixed via watcher readiness and claiming-watcher wait (`src/server/mcp-tasks.ts`) |
| Handoff `src/jobs/store.ts` | P3 | Expected question expiry labelled `failureReason: cli_error` | Fixed: expiry pause classification returns no failure reason (`src/jobs/store.ts`) |
| Handoff `src/bridge/agent-bridge.ts` | P1 | Cleanup settled metadata early, letting expired bridge call return | Fixed via abort-aware hold until worker termination (`src/bridge/agent-bridge.ts`) |
| Handoff paired load | — | Paired runs reproduced `killFailed: true` under 10s Windows budget | Fixed: 30s Windows cleanup budget (`R1`) and retained slot reservations |
| Argon `F1` (`src/jobs/tools.ts`) | P1 | `agent_message` bypassed `JobManager.message()` expiry wait | Fixed: synchronized `JobManager.message()` path and guards; regression passes |
| Argon `F2` (`src/bridge/agent-bridge.ts`) | P1 | Deadline fallback conflated transient `readAnswer()` lock or sentinel text with expiry | Fixed: explicit expiry state and retryable reads; sentinel and lock tests pass |
| Argon `F3` (`src/jobs/bridge.ts`) | P2 | Live `bridgeSampler` cleared `awaitingInput` when `question-expired.json` failed | Fixed: tracks observed `qid` and consumes stamp after successful read; recovery tests pass |
| Argon `F4` (`src/jobs/manager.ts`) | P2 | `promote()` flipped extended scope pauses and stranded peers on early lift | Fixed: preserves pause provenance and releases cleared scope peers; group tests pass |
| Argon `F5` (`src/jobs/proc.ts`) | P2 | `killTimer` and error termination skipped `complete()`, leaking descriptors and timers | Fixed: shared bounded finalizer and late-closure recheck; held-pipe tests pass |
| Post-Sol follow-up (reviewed `fdde4db..afe52ff`) | P2 | Recovery-stamp retry defect when reading unseen decisions | Fixed locally; failing-then-passing regression passes (not independently re-reviewed) |
| Argon unverified risks | — | 5 open items (30s load timeouts, `readDecision` locks, `resumedJobId` filter, `agy` `sampleApproval` latency, unused `eventDelivered`) | Open; tracked in [Argon review](archive/2026-11-15-argon-review.md#unverified-risks-and-open-decisions) |

Validation: `npm run lint`, 513/513 serial and paired concurrent suites, `npm audit` (0 advisories), `smoke --full` (12/12) and live wake/question/relay checks pass (2026-11-16); Astra's final pass hit a usage limit (no clean final verdict claimed) and hosted Windows CI awaits billing resolution.

## Glossary

| Term | Meaning |
| --- | --- |
| Bridge | Worker-facing MCP server (`ask_orchestrator`, `report_progress`). |
| Connector | CLI adapter with a tool prefix, model catalog and usage source. |
| Elicitation | Codex MCP interactive form or URL request surfaced via `agent_answer`. |
| Job | Persisted queued, running, paused or terminal unit of work and its artifacts. |
| Pool | Model pattern and quota window group configured in `models.json`. |
| Sentinel | Immutable `exit.json` written on settlement to protect terminal metadata. |
| Task | Immutable MCP observation of one job event (`seq`). |
| Worktree | Isolated Git checkout owned by a job under `<root>.worktrees/`. |
