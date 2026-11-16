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
- [Glossary](#glossary)

## Tools

Replace `<p>` with `codex` or `agy`.

| Tool | Behavior |
| --- | --- |
| `<p>_agent` | Start with exactly one of `prompt` or `promptFile`, plus absolute `cwd`. |
| `agent_status` | Read compact state, capabilities, latest `seq` and last activity; `verbose: true` adds raw events and stderr. Omit `jobId` for compact live jobs across connectors. |
| `agent_result` | Read final text, diagnostics, `finishedAt`, any `worktreeEscape` warning and the `resume` line; `waitSec` is 0–10. Marks stopped output collected. |
| `agent_follow` | Wait for the next stop, pause, question or approval. Explicit `maxWaitSec`: default 1800, maximum 7200. |
| `agent_message` | Steer a running worker; resume a stopped native session as a new job. Queued jobs reject messages; expired-question cleanup finishes before a continuation starts. |
| `agent_resume` | Resume a stopped session with a nonblank message. |
| `agent_answer` | Answer with `answer` and optional `qid`, or respond to a pending approval with `decision`. |
| `agent_stop` | Stop an owned process tree; allow 30 seconds for Windows cleanup (10 elsewhere), plus up to 3 seconds for native interruption, and report unconfirmed cleanup. |
| `agent_list` | List recent jobs across connectors; default 50, maximum 100. |
| `agent_read` | Page saved `prompt`, `stdout`, `stderr`, `final`, `patch`, `verify`, `reasoning` or `notes`. |
| `agent_retry` | Replace paused, lost, failed or stalled work; optional model or target `connector`, defaulting to the job's connector. Target connector options are validated. |
| `agent_collect` | Save a binary patch and return diff stat, patch path and removal result; `includePatch: true` adds capped patch text. Optionally remove a stopped worktree and branch. |
| `<p>_usage` | Read cached quota, used percentages, reset times and meters, plus the advisory `scheduling` summary. |

Management tools resolve `jobId` through the shared store and dispatch to its connector; unknown IDs error. Connector prefixes apply only to launch and usage. Recent/live list entries contain id, connector, label, state, model and elapsed or finished time. A single-job status adds reason, effort, elapsed seconds, latest `seq`, capabilities, pending input, worktree path and one activity line of at most 200 characters.

Results and file pages cap text at 20,000 characters. Stopped jobs without final text include bounded diagnostics. `health` reports all connectors, `selftest` checks both prefixes with fake jobs, and `debug_log` reads the bounded, redacted server traffic log.

## Launch settings

| Setting | Rule |
| --- | --- |
| `mode` | `read` by default; also `write`, `trusted`, `full`. Request `full` explicitly. |
| `model`, `effort` | Omission uses connector defaults. With explicit effort, agy drops the model's `-low`, `-medium`, `-high`, `-xhigh` or `-max` suffix and passes the effort separately. Codex preserves the pair. Metadata and immediate results report the resolved pair. Agy rejects `ultra`. |
| `transport` | Codex: `app-server` by default, or `exec`; agy accepts `exec` and rejects `app-server`. |
| `approvals` | `never` by default; `on-request` uses native Codex app-server approvals or experimental agy hooks, where a missing hook is detected only after one tool call runs; use Codex for approval-dependent work. See [Agy approval hook](#agy-approval-hook). |
| `approvalTimeoutMin` | Decline unanswered approvals and Codex MCP elicitations after 30 minutes by default. Agy rejects values above the registered hook ceiling. |
| `timeoutMin` | Positive wall-clock limit, default 120 minutes; cleanup covers descendants. |
| `stallTimeoutMin`, `onStall` | Default 10 minutes and `report`; zero disables stall detection, `kill` stops stalled jobs. |
| `worktree`, `label` | Optional isolated Git worktree based on HEAD; label is sanitized. |
| `resumeSession` | Native session to resume in `cwd`. |
| `category` | Recorded label for the job. |
| `handoff` | `{ summary, transcriptPath? }` from Claude Code; see Hand-offs. |
| `handoffFrom` | Stopped job to continue; see Hand-offs. |
| `idempotencyKey` | Reuse a matching recent launch. |
| `verify`, `verifyTimeoutMin` | Run a shell check after success; requires a non-read mode; default 10 minutes. |

Codex modes use read-only, workspace-write, or danger-full-access sandboxes. Full mode forces approval policy `never`. Exec retains its headless approval behavior. With `approvals: never`, agy uses plan mode for reads, accept-edits plus sandbox for writes, and accept-edits without sandbox for trusted work. Full bypasses permission checks. On Windows, trusted mode supports Git Bash/MSYS2 commands that fail inside CLI sandboxes.

Prompts travel over stdin. Windows processes use hidden windows, direct npm-shim resolution and process-tree cleanup. Agy read mode requests a recovery turn only after an empty first response or denied actions; an empty recovery response preserves earlier text.

## Capabilities

Launch, status and result report the job's `capabilities`. `health` reports each connector's effective default transport capabilities, including when unavailable.

| Connector / transport | `steering` | `approvals` | `resume` |
| --- | --- | --- | --- |
| Codex / app-server | `mid-turn` | `native` | `true` |
| Codex / exec | `none` | `none` | `true` |
| agy / exec | `next-turn` | `experimental` | `true` |

Capabilities describe transport support; the job's `approvals` policy still selects whether approvals are requested. Codex exec preserves headless permissions and native resume, without interactive approvals. `agent_message` rejects steering on `none` jobs and acknowledges `next-turn` messages as queued for the next turn.

## Messages and input

Codex app-server accepts mid-turn steering. Exec rejects steering while running. Agy queues stream-json user turns. Messages return immediately while steering; messages that resume stopped jobs wait for the next event or return an MCP task. Mode, model, effort and timeout overrides apply only to resumed jobs.

Pending questions and approvals require `agent_answer`. Supply exactly one of `answer` or `decision`; decisions are `accept`, `acceptForSession`, `decline`, `cancel`. Codex native user-input requests and MCP elicitations share the bridge question mailbox. Question claims prevent competing askers; stale IDs reject. A complete answer or expiry wins one immutable per-question decision file. Readers use that decision even if its compatibility mailbox was not written before a crash; identical answers are idempotent and different answers reject. Temporary decision-file locks are retried; answer text never determines whether expiry won. Workers should omit `timeoutSec` on `ask_orchestrator` unless a short deadline is essential; omission retains the default wait.

An unanswered worker question expires into `event: paused` with `reason: question_expired`. The result retains its question text and `qid` in `awaitingInput`, and the native session stays resumable. The bridge directs the worker to end its turn with work done and the open question, without guessing. For managed jobs the expired bridge call stays outstanding until its process is terminated, including after metadata settles or the request is cancelled. The server enforces the stop: Codex app-server interrupts the turn; agy and Codex exec stop the process tree. Expired questions never retry automatically. An answer with the expired `qid`, or a message to the paused job, starts a new job in the same session with the question and answer in its prompt and supersedes the paused job. The answer result's `resumedJobId` identifies that continuation for the next-event wait. An answer arriving before expiry follows the live mailbox flow. When no question is pending, `agent_answer` returns `{ responded: false, expired: true }` and observes the next unreported event; a final event already delivered in this process is not repeated. Only an unknown job errors.

Codex MCP elicitations expose the message as `awaitingInput.question` and enum values as `options`. A single-field form maps your answer to that field in `{ action: "accept", content }`. Use JSON values for boolean, numeric and array fields; use a JSON object for multiple fields. Mismatched field types and enum values decline the elicitation. URL requests expose the URL in the question and accept after your answer. A form with no fields accepts with `content: {}`. An answer of `decline` or `cancel` declines any elicitation, as does `no` for a URL or empty form; `agent_answer { decision: "decline" | "cancel" }` does the same while an elicitation is pending. A multi-field question lists each field name and type. Unanswered elicitations decline without content.

Follow-ups inherit the native session, settings and worktree. Removed worktrees fall back to the original cwd. Retrying or resuming paused work supersedes the old job atomically and preserves its quota pause. Retry handoffs create fresh native sessions on the target connector.

## Tasks and progress

Launch, follow, retry, resume, answer and messages support MCP tasks. A task-augmented running-job steer returns an already-completed acknowledgement task; an ordinary call returns the acknowledgement directly. Each task captures one next event: stop, pause, question or approval. Input completes the task with details; answer through `agent_answer` to create the next observation.

Each persisted question, approval, pause or stop advances the job's monotonic `seq` in `meta.json`. A task or blocking wait reporting an event includes `event` and its `seq`. Within a server process, only one watcher claims each `(jobId, seq)`; concurrent watchers wait for the next event. At a terminal event, other watchers finish with `alreadyDelivered: true` and no repeated `event`. A watch started on a finished job has `alreadyFinal: true` and reports its final event once if this process has not delivered it. Status and result are reads and always return the latest `seq`. Other processes read the same persisted sequence values.

The quota `advisory` appears only in the launch response (task creation or blocking launch result), never in subsequent wake results. No elicitation form is emitted.

`server/discover` supports `2026-07-28` and the `io.modelcontextprotocol/tasks` extension. Permission is per call through protocol/client-capability metadata. Modern create returns `resultType: task`; reads, lists and notifications use status-discriminated records. The `2025-11-25` initialize protocol and explicit `task: {}` fallback remain supported.

Task IDs can differ from job IDs. Records persist under `tasks/` and completed results are immutable. Reads and polling reconcile terminal records written by another server, settle pending `tasks/result` calls and notify clients. Tasks route by the job connector; `tasks/list` covers both. Poll guidance is 15 seconds; TTL is null.

Without task augmentation, advancing calls remain pending without a two-hour deadline. Explicit follows retain their wait limit. With a progress token, watches report local transitions and heartbeat at most every 20 seconds. Cancelling a watch leaves the worker running. Cancelling a launch task stops its owned worker; cancelling a follow task ends only observation. Disconnects end local waits; active workers continue saving results.

## Store and configuration

`config.json`, `jobs/`, `tasks/`, cached quota and machine locks share one home. `AGENTS_JOBS_HOME` overrides it; `AGENTS_JOBS_MAX` overrides the default eight slots. Stale locks and dead owners recover at startup; lost work retains partial output.

A settled job writes `exit.json` (`outcome`, `code`, `signal`, `finishedAt`, `state`, `reason`, and when set `verify`, `error` and `worktreeEscape`) atomically after its final text and before its record update. It is never rewritten; retries and resumes are new jobs. A dead owner with a sentinel settles from it instead of becoming `lost`, restoring those fields so a crash cannot turn `verify_failed` into `completed`, and status and result take `finishedAt` from it. Paused jobs get no sentinel. Terminal jobs older than `retention.terminalDays` (default 7; `AGENTS_JOBS_RETENTION_DAYS` overrides) and their task records are pruned at startup and hourly while the server runs. Reserved jobs are kept. Every process termination path closes log descriptors, disposes input handlers and stops snapshot timers within the cleanup budget. Unconfirmed tree termination retains its reservation; late process closure triggers another liveness check.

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

Disabled or missing CLIs keep their tools listed and return clear launch errors. The other connector continues operating. Configuration loads at startup. `AGENTS_JOBS_CODEX_TRANSPORT` overrides Codex transport configuration. Ownership checks protect steering and cancellation; other servers can read output and answer persisted questions.

Quota pauses persist and retry after known reset times; unknown resets require explicit retry. Agy pauses share the model's quota group: Gemini (Hydrogen), Claude/GPT, or Argon. Model-less agy errors use the job's model group. Codex model-less errors pause the whole connector; named errors pause that model. Existing entries without a model or scope still pause the whole connector until reset or a successful explicit retry. A successful job started after a pause lifts only pauses covering its model and releases affected quota-paused peers. Extending a pause updates its deadline without creating another pause event. Non-quota pauses remain unchanged. Recently passed clock-only resets retry after 60 seconds; older times roll to tomorrow.

Usage probes share a machine cache and failure backoff; failed snapshots honour the battery interval too. The `usage-refresh` subcommand runs the agy probe with `automatic: true`, which skips the signed-out re-probe, so it neither deletes failure snapshots nor forces a probe; only the `agy_usage` tool re-probes a signed-out result immediately. `usage.intervalMin` and `usage.batteryIntervalMin` default to 15 and 30 minutes; corresponding `AGENTS_JOBS_USAGE_INTERVAL_MIN` and `AGENTS_JOBS_USAGE_BATTERY_INTERVAL_MIN` override them. Job edges refresh at most once per minute. Codex falls back to session logs. Agy `refresh` respects caching; `tallies` adds local job token totals. Codex ignores these compatibility options.

## Scheduling

Quota snapshots are advisory: no usage percentage or priority blocks or delays a launch. Pools come from `pools` in `<home>/models.json` (model patterns and windows); observed usage comes from the shared connector caches (`codex`, `agy-<group>`). Pools without a cache read as unavailable. Actual CLI usage-limit errors follow the quota pause rules in Store and configuration.

- At launch, the job records its category label, resolved model and effort, and pools. Settling releases it from the active count.
- The launch response carries `advisory`, and `<p>_usage` carries `scheduling`: each pool window reports observed usage, snapshot age, reset information and the count of other active jobs (queued or running). The usage tool counts all active jobs.
- Missing snapshots, snapshots older than 30 minutes and passed resets produce warnings. A window whose reset has passed reads `unknown — reset passed`, never 0%. Malformed pool or cache files never fail a launch.

## Hand-offs

- **Failover.** `agent_retry` with a different `connector`, or a launch with `handoffFrom: <jobId>` on a different connector, starts the new prompt with a hand-off of about 4 KB: original task, last agent message, progress notes, files changed (`git status`, plus commits since the base for worktrees), what remains and the old job's resume line. The hand-off names the old job's directory, because the listed files live there and the new job may run elsewhere. When the old prompt already opened with a hand-off, the new one keeps the original task text, never a nested hand-off. A launch with `handoffFrom` on the same connector resumes the native session without a summary. The job records `handoffFrom`.
- **Claude Code to worker.** `handoff` prepends the summary and "read the transcript at the path for detail; it is read-only". The path must be an existing file and is never copied. The job records `handoffFrom: claude`.
- **Worker to Claude Code.** `agent_result` with `handoff: true` returns about 2 KB: state, work done, files changed, open questions and the native resume line.

Wake holds inhibit sleep while jobs run; Windows Modern Standby can also hold the display. Set `wakeHold: false` to disable.

## Worktrees and bridge

Worktrees use `<root>.worktrees/<label>-<id>` with a common-Git-directory fallback. Dirty checkout changes are excluded. Collection captures new/binary files and worker commits against the saved base, saves `patch.diff`, and supports `remove: none | worktree | worktree+branch`. Applying changes remains the caller's responsibility.

A worktree job must not change the main checkout. Each job records `HEAD` and the dirty paths (`git status --porcelain=v1 -z`, with size and mtime) in `main-baseline.json`, with `takenAt`. The baseline is taken after the queue lock is released and before the worker spawns; the settle-time comparison runs outside any lock. Each call is bounded to 10 seconds and skipped on timeout (no baseline, no check). Paths that differ get `worktreeEscape: { changed, headMoved }` and a one-line `warning`: `Main checkout changed during this worktree job (may be unrelated): ...`. Others can change the main checkout during a job, so the report does not attribute the change to the worker; the job state is unchanged. Collects record the main-checkout changes they make in `collect-windows.json`; windows ending at or after the baseline's `takenAt` are subtracted.

Results of jobs with a session ID include `resume: { command, sessionId, cwd }`: `codex resume <id>` or `agy --conversation <id>`, run in `cwd`. A connector supplies it with `resumeCommand(sessionId)`.

Workers call `ask_orchestrator` for decisions and `report_progress` for milestone notes. Codex configures the bridge per job. For agy, run `bash scripts/install-agy-bridge.sh`; `--uninstall` removes it. The installer backs up the global MCP config and preserves other servers. `AGY_MCP_CONFIG_PATH` redirects only the installer for tests. Worker identity comes from `AGENT_JOB_ID` and `AGENTS_JOBS_HOME`. Without identity the bridge advertises no tools and exits quietly on stdin EOF.

### Agy approval hook

agy on-request approvals are experimental. Run `npm run build`, then `bash scripts/install-agy-hooks.sh` from the final checkout. The installer adds the named `agents-jobs-approvals` entry to `~/.gemini/config/hooks.json`, with a `PreToolUse` matcher of `*`. It backs up changed configuration and preserves other named hooks. `--uninstall` removes only this entry and the shim. `AGY_HOOKS_CONFIG_PATH` and `AGY_HOOKS_SHIM_PATH` redirect the installer, and the launch check, for tests.

The registered command runs a stable shim, `~/.agents-jobs/hooks/agy-pretool.mjs`, that uses only Node built-ins. It reads stdin fully, then imports the checkout's `dist/hooks/agy-pretool.js` (path embedded at install). If the import fails, for example while `dist` is rebuilding, it prints nothing and exits 0 (agy reads `{}` as a deny), unless `AGENT_JOB_ID` and `AGENTS_JOBS_HOME` identify a job whose `meta.json` has `approvals: "on-request"`; that job gets a deny with a reason. `npm run build` compiles into `dist.tmp`, then renames `dist` to `dist.old` and `dist.tmp` to `dist` (retrying briefly on EPERM, EACCES and EBUSY, restoring `dist.old` if the swap fails) only when `tsc` succeeds, so `dist` always exists.

The registered handler has a 24-hour outer timeout. Each job enforces its exact `approvalTimeoutMin` inside the hook. Set `AGENTS_JOBS_AGY_HOOK_TIMEOUT_SEC` when installing to change the ceiling. Launches require an enabled registration of the shim command with sufficient timeout.

On-request agy jobs use accept-edits with session allow rules for file access, commands and MCP tools; write mode retains its sandbox. The hook allows file reads and the builder's read-only command allowlist in read mode. Write and trusted modes also allow commands and workspace edits. Edits through symlinks must remain inside the workspace or worktree Git directory. Other calls become `pendingApproval` with kind `commandExecution`, `fileChange` or `permissions`, and finish the waiting task with `event: "approval"`.

`accept` and `acceptForSession` allow the pending call (`acceptForSession` applies to that call only). `decline`, `cancel` and timeout return a hard deny with a reason. Concurrent hook requests serialize through the job mailbox. Without both job identity variables, or with `approvals: never`, the hook prints nothing and leaves agy's permission rules active; agy reads empty output as no opinion and `{}` as a deny. Every path reads stdin to EOF before answering, so a large payload never gives agy `EPIPE`.

A missing hook is detected, not prevented. On-request jobs hold broad session rules and the hook is the gate, so a hook that is not running must not go unnoticed. Before deciding, the hook appends `<conversationId>:<stepIdx>` to `hook-seen` in the job folder for every call it handles for an on-request job. Every `step_update` with `step_type: "tool"` carries the same conversation ID and step index, and agy runs the hook before the tool. A step reported `DONE` whose key `hook-seen` proves missing stops the job with `reason: approval_hook_inactive` (`failureReason` likewise) and an error naming `scripts/install-agy-hooks.sh`; that tool has already run. A step still unacknowledged after 30 seconds, or at a normal exit, fails the same way. An unreadable `hook-seen` (retried briefly) proves nothing, cancelled steps and cancelled or timed-out jobs are not counted, and there is no latch: each step needs its own line. Measured on agy 1.5.3: `read_file`, `run_command`, `write_file`, `edit_file` and `call_mcp_tool` all call the hook with matching keys.

The hook retries an unreadable or partial `meta.json` for about a second. It denies only once the job is established as an on-request agy job (or, for an unreadable `meta.json`, when the marker proves it); an invalid job ID, a missing job or an early failure prints nothing. A sampler read error on `approval.json` counts as no change. Each approval's deadline starts once the hook holds the approval lock, not while it queued. While waiting, the hook re-reads `meta.json` (at most every 2 seconds) and denies if the job is no longer running. After the deadline it reads the answer once more, so an answer accepted at the last moment is honoured.

## Smoke suite

`npm run smoke` builds the server and drives real `codex` and `agy` CLIs through `node dist/index.js` over MCP stdio without task augmentation. It uses a temporary `AGENTS_JOBS_HOME` (copying `<real home>/models.json` if present) and runs `light` models at `low` effort.

- **Checks:** `health` (missing/signed-out CLIs skip unless named in `--require`), `<p>_usage`, `models` (registry models matched against `health` model IDs directly or with `-<effort>`), plain `read` job (`capabilities` and `seq`), `ask_orchestrator` + `agent_answer`, `agent_stop` with process-tree cleanup, and Codex mid-turn `agent_message` behind `--full`.
- **Flags and output:** `--only codex|agy`, `--require codex,agy`, `--timeout <s>` (default 180), `--full`. Each check prints `PASS`, `FAIL` or `SKIP`; failures print `jobId` and its `meta.json` path and keep the temp home for inspection, while passing runs delete it.

## Glossary

| Term | Meaning |
| --- | --- |
| Connector | CLI adapter with a tool prefix, model catalog and usage source. |
| Job | Persisted queued or running work and its artifacts. |
| Task | Immutable observation of one job event. |
| Worktree | Isolated Git checkout owned by a job. |
