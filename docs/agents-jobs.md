# Background agents

`agents` runs Codex, agy and Claude jobs through one MCP server. All connectors share the queue, job store, worktree manager and every `agent_*` tool schema. Each `<p>_agent` launch schema is built per connector (see [Tools](#tools)). See [design rationale](https://github.com/PMARC14/agents-jobs/blob/main/docs/agents-jobs.reasoning.md) for the numbered decisions.

## Contents

- [Runtime and routing](#runtime-and-routing)
- [Tools](#tools)
- [Launch settings](#launch-settings)
- [Execution modes](#execution-modes)
- [Capabilities](#capabilities)
- [Messages and input](#messages-and-input)
- [Tasks and progress](#tasks-and-progress)
- [Store and configuration](#store-and-configuration)
- [Scheduling](#scheduling)
- [Hand-offs](#hand-offs)
- [Worktrees](#worktrees)
- [Worker bridge](#worker-bridge)
- [Agy approval hook](#agy-approval-hook)
- [Claude connector](#claude-connector)
- [Update a live installation](#update-a-live-installation)
- [Smoke suite](#smoke-suite)
- [Review dispositions](#review-dispositions)
- [Glossary](#glossary)

## Runtime and routing

| Component | Verified version | Model or worker |
| --- | --- | --- |
| `agy` | `1.5.15` | Gemini 4 Neon and Gemini 4 Hydrogen |
| Claude Code | `2.1.331` | Claude subagents and the `claude` connector |
| Codex CLI | `0.171.0` | GPT-6.2 Astra and GPT-6.2 Sol |
| Node.js | `26.13.1` | |

Your MCP client selects the connector by calling its launch tool. The server applies no routing policy. Routing policy lives in the orchestrator's own rules. You can register `agents` with any MCP client.

## Tools

Replace `<p>` with `codex`, `agy` or `claude`.

| Tool | Behavior |
| --- | --- |
| `<p>_agent` | Start with exactly one of `prompt` or `promptFile`, plus absolute `cwd`. The schema is built per connector: the enum values a connector lists in `unsupportedOptions` (`effort: ultra`, `transport: app-server`) are absent from its schema, and its `transport` and `approvals` text describes that connector. The `effort` on `agent_message` stays broad, because it dispatches by job; the connector rejects unsupported values. Without MCP Tasks the call returns `{ jobId, state, advisory }` at once; pass `wait: true` (or set `defaultWait`) to wait for the next event (see [Non-blocking calls](#non-blocking-calls)). |
| `agent_status` | Read compact state, capabilities, latest `seq` and last activity. Set `verbose: true` for raw events and stderr. Omit `jobId` for compact live jobs across connectors. |
| `agent_result` | Read final text, diagnostics, `finishedAt`, any `worktreeEscape` warning and the `resume` line. `waitSec` is 0–10. Marks stopped output collected. |
| `agent_follow` | Wait for the next stop, pause, question or approval. `maxWaitSec` defaults to 1800 seconds and allows up to 7200. |
| `agent_message` | Steer a running worker or resume a stopped native session as a new job. See [Messages and input](#messages-and-input). A stopped or question-expired job resumes as a new follow-up job that inherits its session and settings (optional `mode`, `model`, `effort`, `timeoutMin` override them). |
| `agent_answer` | Answer with `answer` and optional `qid`, or respond to a pending approval with `decision` and its `approvalId`. Accepts `wait`. |
| `agent_stop` | Stop an owned process tree. Allow 30 seconds for Windows cleanup (10 elsewhere), plus up to 3 seconds for native interruption, and report unconfirmed cleanup (R1). |
| `agent_list` | List recent jobs across connectors. The default is 50 and the maximum is 100. |
| `agent_read` | Page saved `prompt`, `stdout`, `stderr`, `final`, `patch`, `verify`, `reasoning` or `notes`. |
| `agent_retry` | Replace paused, lost, failed or stalled work. You can specify a model or target `connector` (one of the registered connector IDs). The server defaults to the job's connector and validates the target connector options. |
| `agent_collect` | Save a binary patch and return diff stat, patch path and removal result. Set `includePatch: true` for capped patch text. Optionally remove a stopped worktree and branch. |
| `<p>_usage` | Read cached quota, used percentages, reset times and meters, plus the advisory `scheduling` summary. |
| `health` | Check state, models and capabilities for all connectors. |
| `selftest` | Check every prefix with isolated fake jobs over stdio. |
| `debug_log` | Read the bounded, redacted server traffic log (one per server process; logs idle for 3 days are deleted at server start). |

Management tools look up `jobId` in the shared store and dispatch to its connector. Connector prefixes apply only to launch and usage. Recent/live list entries contain `jobId`, `connector`, `label`, `state`, `model` and elapsed or finished time. Single-job status adds `reason`, `effort`, elapsed seconds, latest `seq`, `capabilities`, pending input, worktree path and one activity line of at most 200 characters.

Each connector supplies the display name for its launch tool and MCP task. Status and follow use the same stdout activity summary, with a connector-specific summary when available.

Results and file pages cap text at 20,000 characters. Stopped jobs without final text include bounded diagnostics.

**Errors.** A failed call returns `isError: true` with `structuredContent.error` holding `code`, `message`, `step` (the tool name) and, when known, a stable `reason`:

| `reason` | `code` | Cause |
|---|---|---|
| `invalid_arguments` | -32602 | Arguments fail the tool schema, or a `jobId` is malformed. |
| `unknown_tool` | -32602 | No such tool. |
| `unknown_job` | -32602 | No job has this `jobId`. |
| `unknown_connector` | -32602 | A stored job names no loaded connector. (An unknown `agent_retry.connector` fails schema validation with `invalid_arguments`: the option is an enum of loaded connectors.) |
| `still_reserved`, `not_resumable` | -32603 | `agent_message` on a job that is still running, queued or cleaning up. |
| `no_session` | -32603 | `agent_message` on a job with no session to resume. |

Other failures have `code` -32603 and no `reason`. Unknown tools and task-augmented calls fail as JSON-RPC errors with the same `code` and `data.reason`.

`health` skips connectors disabled in `config.json` when it builds `issues` and `status`. Top-level `status` is `healthy` when at least one connector is launchable and every installed enabled connector is `ready`, `degraded` when at least one is launchable and an installed enabled connector is `needs_login`, `cli_unusable` or `error`, and `unhealthy` when none is launchable. An enabled connector with `cli_missing` counts as not in use: it stays in `summary` and `issues` but does not change `status`. If every connector is disabled, `issues` says `no connector enabled`.

`health` includes a top-level `summary` with one line per connector. Each connector reports `state`, `message`, `installed`, `authenticated` (`null` when unknown) and `launchable` (ready and enabled). For any state except `ready`, follow `nextStep`. For `needs_login`, that step uses the connector's sign-in instructions when available.

| State | Meaning |
| --- | --- |
| `ready` | The CLI is available and signed in. |
| `needs_login` | The CLI is installed. Sign in with the CLI. |
| `cli_missing` | Install the CLI and restart the server to enable launch. |
| `cli_unusable` | The CLI is too old or fails to start. |
| `error` | The check failed without a specific CLI state. |

Launching on an unavailable connector returns the same reason.

## Launch settings

| Setting | Rule |
| --- | --- |
| `mode` | Defaults to `read`. See [Execution modes](#execution-modes). Request `full` explicitly. |
| `model`, `effort` | Omission uses connector defaults. With explicit effort, agy drops the model's `-low`, `-medium`, `-high`, `-xhigh` or `-max` suffix and passes effort separately. Codex preserves the pair. Metadata and immediate results report the resolved pair. Agy and Claude reject `ultra`. |
| `transport` | Codex only: defaults to `app-server` and also accepts `exec`. Agy and Claude have one transport (`exec`), so their launch schema has no `transport` option; another value is refused. |
| `approvals` | Defaults to `never`. `on-request` uses native Codex approvals, Claude's permission prompts (see [Claude connector](#claude-connector)) or the experimental [agy approval hook](#agy-approval-hook). |
| `approvalTimeoutMin` | Decline unanswered approvals and Codex MCP elicitations after 30 minutes by default. Agy rejects values above the registered hook ceiling. |
| `timeoutMin` | Positive wall-clock limit. The default is 120 minutes. Cleanup covers descendants. |
| `stallTimeoutMin`, `onStall` | Defaults to 15 minutes (R10) and `report`. Set the timeout to zero to disable stall detection or set `onStall` to `kill` to stop stalled jobs. |
| `worktree`, `label` | Request an isolated Git worktree based on `HEAD`. The server sanitizes `label`. |
| `commits` | With `worktree`: the worker may commit. The server then omits the line "Do not commit changes; the orchestrator will collect the patch." from the prompt. The job keeps the option through follow-ups and retries; `agent_collect` captures the commits. |
| `resumeSession` | Native session to resume in `cwd`. |
| `category` | Recorded label for the job. |
| `handoff` | `{ summary, transcriptPath? }` from the orchestrator. See [Hand-offs](#hand-offs). |
| `handoffFrom` | Stopped job to continue. See [Hand-offs](#hand-offs). |
| `idempotencyKey` | Reuse a matching recent launch. |
| `verify`, `verifyTimeoutMin` | Run a shell check after success. It runs on the host without the sandbox, so only `trusted` and `full` jobs accept it; `read` and `write` launches, resumes and retries that carry it are rejected before any job record is created. The default timeout is 10 minutes. The shell is `bash` when it is on `PATH`, else `sh` (POSIX), or Git Bash on Windows. |

## Execution modes

| Mode | Codex | agy (`read` is the same with `approvals: on-request`; see [agy approval hook](#agy-approval-hook)) |
| --- | --- | --- |
| `read` | `read-only` | `plan` |
| `write` | `workspace-write` | `accept-edits` with `--sandbox` |
| `trusted` | `danger-full-access` | `accept-edits` without `--sandbox` (R2) |
| `full` | `danger-full-access` and approval policy `never` | Bypass permission checks and sandboxing. |

Every agy launch outside `full` passes `--mode` explicitly (R10). The agy terminal sandbox in `write` blocks `~/.config` and `AppData\Roaming` except common developer-tool settings.

### What a worker can do

The same mode grants different powers per connector. This table is the contract; [ROADMAP.md](https://github.com/PMARC14/agents-jobs/blob/main/ROADMAP.md) lists the open gaps.

| Mode | Codex | agy | Claude |
| --- | --- | --- | --- |
| `read` | Shell in the read-only Codex sandbox; no edits. | File-read tools, a file map and, with the [worker bridge](#worker-bridge) installed, `search_files`; no shell, no edits. | `Read`, `Grep` and `Glob`; no edits, shell or subagents. `WebFetch` and `WebSearch` work only where the user's allow rules permit them. |
| `write` | Edits and shell inside the workspace (and a worktree's Git directory), in the Codex sandbox. | Edits, and shell in agy's terminal sandbox. | Edits and shell, unsandboxed: Claude has no OS sandbox, so `write` is `trusted`. |
| `trusted` | Edits and shell, unsandboxed. | Edits and shell, unsandboxed. | Edits and shell, unsandboxed. |
| `full` | Everything, with no approval prompts. | Everything; permission checks bypassed. | Everything (`--dangerously-skip-permissions`). |

| Also loaded | Codex | agy | Claude |
| --- | --- | --- | --- |
| User MCP servers | Not in `read`; other modes load all but `agents`. The server finds them with `codex mcp list --json` on whatever executable `CODEX_CLI_PATH` resolves to, whatever its file name; a failed listing fails the launch with `spawn_error` before the worker starts. The listing runs asynchronously after the job is reserved, outside the machine lock, so a slow listing never blocks other control. | Loaded, but in `read` the approval hook denies every MCP call except the worker bridge; `agents` loads as a zero-tool stub. | No; only the worker bridge. |
| User config and rules | `~/.codex/config.toml`. | Global agy config and the approval hook. | Permission allow rules merge in; hooks are disabled. |

Both `trusted` and `full` run unsandboxed. The supervisor has no confinement or multi-account isolation. Workers receive the allowlisted environment described in [Store and configuration](#store-and-configuration), not the full server environment. See [Worker bridge](#worker-bridge) for job identity.

Prompts travel over stdin. Windows processes use hidden windows, direct npm-shim resolution and process-tree cleanup. Agy read mode puts a file map of the job's `cwd` in the first turn, because agy 1.5.15 has no directory-listing tool and read mode denies shell commands. The map is a breadth-first walk capped at 1,500 files and depth 8; it skips VCS, dependency and build folders and does not follow links. It's left out for resumed sessions and never built for the home folder or a drive root. Agy read mode requests a recovery turn only after an empty first response or denied actions. An empty recovery response preserves earlier text.

## Capabilities

Launch, status and result report the job's `capabilities`. `health` reports each connector's effective default transport capabilities, including when unavailable.

| Connector / transport | `steering` | `approvals` | `resume` |
| --- | --- | --- | --- |
| Codex / app-server | `mid-turn` | `native` | `true` |
| Codex / exec | `none` | `none` | `true` |
| agy / exec | `next-turn` | `experimental` | `true` |
| Claude / exec | `next-turn` | `native` | `true` |

Set `approvals` to select the job's policy within the transport's capabilities. Codex `exec` preserves headless permissions and native resume without interactive approvals. `agent_message` rejects steering on `none` jobs and acknowledges `next-turn` messages as queued for the next turn (agy read jobs keep input open through the recovery turn). If a running job's input has already closed, the message waits for the stop and resumes the session, returning `delivered: "resume-after-stop"` and `resumedJobId`. A cross-connector `agent_retry` checks that the target connector is enabled and available before superseding the source job. The server that runs the retry owns the new job, so its wakes reach the calling client.

## Messages and input

Codex `app-server` steers mid-turn. A steer that arrives while a `turn/start` is pending waits for it, and replacement turns start one at a time. Agy queues `stream-json` user turns. Queued jobs reject messages. Messages return immediately while steering, and messages resuming stopped jobs return an MCP task for Tasks clients and otherwise return at once, unless `wait: true` or `defaultWait` waits for the next event. Mode, model, effort and timeout overrides apply only to resumed jobs. Expired-question cleanup finishes before a continuation starts.

Pending questions and approvals require `agent_answer` with exactly one of `answer` or `decision` (`accept`, `acceptForSession`, `decline`, `cancel`). A `decision` for a pending approval must also carry its `approvalId` (the `id` in `pendingApproval`). The manager and each transport (Codex app-server, the agy and Claude mailbox) check it against the current pending approval just before delivery and refuse a missing or different id with an error, so a late decision for an expired approval cannot answer the next one. Codex native user-input requests and MCP elicitations share the bridge question mailbox:

- Question claims prevent competing askers. Stale IDs return an error.
- A complete answer or expiry wins one immutable per-question decision file. Readers use that decision even if its compatibility mailbox was not written before a crash. Identical answers are idempotent. A different answer returns an error.
- The server retries temporary decision-file locks. The decision state controls expiry.
- Workers omit `timeoutSec` on `ask_orchestrator` unless a short deadline is essential. Omission retains the default wait.

Unanswered question expiry and late answers follow these rules:

- Expiry produces `event: paused` with `reason: question_expired`, keeping the question text and `qid` in `awaitingInput` and leaving the native session resumable.
- The bridge directs the worker to end its turn with work done and the open question, without guessing.
- For managed jobs, an expired bridge call stays outstanding until its process terminates, including after metadata settles or the request cancels. For Codex `app-server`, the server interrupts the turn. For agy and Codex `exec`, it stops the process tree. Expired questions never retry automatically.
- Answering with the expired `qid`, or messaging the paused job, starts a new job in the same session with the question and answer in its prompt and supersedes the paused job. `resumedJobId` identifies that continuation.
- Answers arriving before expiry follow the live mailbox flow.
- With no question pending, `agent_answer` returns `{ responded: false, expired: true }`; with a wait it also observes the next unreported event without repeating a final event delivered in this process. Only an unknown job errors.

Codex MCP elicitations expose the message as `awaitingInput.question` and enum values as `options`. A single-field form maps the answer to that field in `{ action: "accept", content }`. Supply JSON values for boolean, numeric and array fields, and a JSON object for multiple fields (listed with field names and types). Mismatched types or enum values decline the elicitation. URL requests expose the URL in the question and accept after an answer. Empty forms accept with `content: {}`. `decline` or `cancel` declines any elicitation, as does `no` for a URL or empty form. While input is pending, you can also pass `decision: "decline"` or `decision: "cancel"` to `agent_answer`. Unanswered elicitations decline without content.

Follow-ups inherit the native session, settings and worktree. Removed worktrees fall back to the original `cwd`. Retrying or resuming paused work supersedes the old job atomically and preserves its quota pause. A resume that pauses on a saved quota pause before it starts stays pending: a further `agent_message` to it or to the job it continues appends the message to its prompt and replaces it, and `agent_retry` of that job replaces it, with or without a worktree. Only an unstarted continuation of the same session on the same connector is replaced; a continuation that started and paused mid-turn, or one paused on another connector, keeps blocking another one in the same worktree, as do running, queued or reserved continuations. Retry handoffs create fresh native sessions on the target connector. A job that starts again from its saved prompt (an automatic retry after a quota pause, or `agent_retry`) gets the steers recorded in its `steer.log` appended as "Follow-up instructions from the orchestrator:". An automatic retry writes them into the job's prompt and moves the log to `steer.delivered.log`, so later restarts do not repeat them.

## Tasks and progress

Launch, follow, retry, answer and messages support MCP tasks. A task-augmented running-job steer returns an already-completed acknowledgement task. An ordinary call returns the acknowledgement directly. Each task captures one next event (`stop`, `pause`, `question`, or `approval`). Input completes the task with details, and answering through `agent_answer` creates the next observation.

Each persisted question, approval, pause or stop advances the job's monotonic `seq` in `meta.json`. Blocking waits and tasks report `event` and `seq`:

- Within a server process, one watcher claims each `(jobId, seq)`. Concurrent watchers wait for the next event, except that a direct (non-task) `agent_follow` also returns a pending pause, question or approval that another watcher claimed, when it starts or times out, once per `seq`. At a terminal event, waiting watchers finish with `alreadyDelivered: true` and no repeated `event`.
- A watch started on a finished job sets `alreadyFinal: true` and reports its final event once per process.
- `agent_status` and `agent_result` are reads and return the latest `seq`. Other processes read the same persisted values.
- The quota `advisory` appears only in the launch response, never in subsequent wake results. No elicitation form is emitted.

`server/discover` supports `2026-07-28` and the `io.modelcontextprotocol/tasks` extension. Enable tasks per call through protocol and client-capability metadata. Modern create returns `resultType: task`. Reads, lists and notifications use status-discriminated records. The `2025-11-25` initialize protocol and explicit `task: {}` fallback remain supported.

Task IDs can differ from job IDs. Records persist under `tasks/` with immutable completed results. The first server to finish a task claims it by creating `<taskId>.terminal` atomically; one server wins, and any other adopts the winner's record without writing. Reads prefer the marker over a `<taskId>.json` that still says `working`, and a failed json write keeps the marker and retries the json later. A marker that exists but is unreadable is logged once and ignored. Pruning a job removes its markers, and removes abandoned marker staging files (`<taskId>.<uuid>.tmp`) older than five minutes. Reads and polling reconcile terminal records written by another server, settle pending `tasks/result` calls and notify clients. Tasks route by job connector. `tasks/list` covers both connectors. Poll guidance is 15 seconds. TTL is `null`.

Tasks clients get a task. Other clients' advancing calls return at once unless `wait: true` or `defaultWait` makes them wait for the next event with no two-hour deadline (see [Non-blocking calls](#non-blocking-calls)). Explicit follows retain their wait limit. With a progress token, watches report local transitions and heartbeat at most every 20 seconds. Cancelling a launch task stops its owned worker. Cancelling a watch or follow task ends only observation. Disconnects end local waits. Active workers continue saving results.

### Non-blocking calls

Clients without MCP Tasks support (for example agy, plain Codex CLI and most other MCP clients) freeze the orchestrator's turn for the whole job, or hit their own tool timeout, when a call waits. `<p>_agent`, `agent_retry`, `agent_answer` and `agent_message` (when it resumes a stopped session) accept `wait`:

- **`wait: false`:** return at once with `{ jobId, state, advisory? }` (plus the launch's own fields such as `warning`, and `delivered` for `agent_message`) without waiting for the next stop, pause, question or approval. For `agent_answer` that resumes an expired question, `jobId` is the new job. Steering messages already return immediately.
- **`wait: true`:** wait for the next event, as before.
- **Omitted:** use the server default. It returns at once (then poll with `agent_follow`), unless `config.json` sets `"defaultWait": true` or the environment sets `AGENTS_JOBS_WAIT=1` (`0`, `true` and `false` also work; the environment wins). Set the default for a whole client in its MCP `env`.
- **Tasks clients:** `wait` is ignored; every launch and advancing call becomes a task, which returns at once and wakes the client.

`agent_answer` sent through a server that does not own the job returns once the owner has cleared the question or approval (up to 2 s), so a following `agent_follow` cannot receive it again.

Polling pattern: launch with `wait: false`, keep the `jobId`, then call `agent_follow` with `maxWaitSec` below the client's tool timeout (or `agent_status`) until the state is final, and read it with `agent_result`. `agent_follow` returns `timedOut: true` when the window passes with no event, so repeat it. Cancelling or timing out a follow never stops the job.

## Store and configuration

`config.json`, `jobs/`, `tasks/`, cached quota and machine locks share the default home at `~/.agents-jobs`. Set `AGENTS_JOBS_HOME` to change it or `AGENTS_JOBS_MAX` to override the default eight slots. Use a dedicated directory for `AGENTS_JOBS_HOME`: on Linux and macOS the server makes the home folder and its own entries in it owner-only, and leaves other entries alone. The server recovers stale locks and dead owners at startup. Lost jobs retain partial output. Each job belongs to the server that started it; another live server (another chat, or a reconnected client) can still manage it. `agent_stop` ends a queued or paused job directly; for a running job it writes a request, `control/<id>.json`, in the job folder, the owner stops the job on its next 500 ms tick and answers with `control/<id>.ack.json`, and the call waits for the stop. Answers to questions and approval decisions for agy and Claude go straight to the worker's mailbox; a Codex native decision goes through the same request and ack files. Steering still needs the owner. The queue checks every 500 ms; while every job is finished, a server's connectors share one metadata scan, refreshed at most every 2 seconds, or at once after this server writes a job.

A settled job writes `exit.json` (`outcome`, `code`, `signal`, `finishedAt`, `state`, `reason`, and when set `verify`, `error` and `worktreeEscape`) atomically after its final text and before its record update. The sentinel is immutable. Retries and resumes create new jobs. A dead owner with a sentinel settles from it instead of becoming `lost`, restoring those fields and setting `finishedAt` from it (R9). Paused jobs write no sentinel. Terminal jobs older than `retention.terminalDays` (7 by default, overridden by `AGENTS_JOBS_RETENTION_DAYS`) and their task records expire at startup and hourly while running. Native conversations are kept by default, because you may have continued one by hand. Records pruned while deletion is off lose their session link, so enabling it later deletes only the sessions whose records still exist. To delete them, set `connectors.agy.deleteConversations` to `true` in `config.json` or `AGENTS_JOBS_AGY_DELETE_CONVERSATIONS=1` (the environment wins). Then, when a job started its native session and no remaining record names it, the connector deletes that conversation with the expired record (agy: `conversations/<session>.db` and `brain/<session>/` under `~/.gemini/antigravity-cli`), even if you continued it by hand. Sessions passed in with `resumeSession` that no job started are never deleted. The server keeps reserved jobs. Every termination path closes log descriptors, disposes input handlers and stops snapshot timers within the cleanup budget. Unconfirmed tree termination retains its reservation. Late process closure triggers another liveness check.

```json
{
  "maxJobs": 8,
  "maxLaunchesPerHour": 40,
  "wakeHold": true,
  "defaultWait": false,
  "workerEnv": { "allow": [] },
  "connectors": {
    "codex": { "enabled": true, "defaultTransport": "app-server" },
    "agy": { "enabled": true, "defaultModel": "gemini-4-hydrogen-medium" },
    "claude": { "enabled": true }
  }
}
```

- **Permissions.** On Linux and macOS the home and every folder the server creates (jobs, `cache`, `logs`, `tasks`, `collecting`, `hooks`) are mode `0700`, and job files, records, logs and locks `0600`, whatever the umask. At startup each home that exists looser has its group and other bits cleared once per process (symlinks and entries owned by another user are skipped), and the server logs the count and first paths to stderr. Windows keeps its default per-user access rules and ignores modes.
- **Default wait.** `defaultWait` (`AGENTS_JOBS_WAIT` overrides; unset returns at once) sets what an omitted `wait` means on launch and advancing tools. See [Non-blocking calls](#non-blocking-calls).
- **Own connector hidden.** A client that is itself one of the CLIs does not see that CLI's own connector: Claude Code gets no `claude_agent`/`claude_usage`, Codex no `codex_*`, agy no `agy_*`, because each has native subagents. The client is identified by the name it sends at initialize (`claude-code…`, `codex…`, `antigravity…`/`agy…`); `health` reports it as `client`. Set `"showSelfConnector": true` (or `AGENTS_JOBS_SHOW_SELF_CONNECTOR=1`) to show them, for example for testing. Other clients see every connector.
- **Launch cap.** `maxLaunchesPerHour` (default 40; `AGENTS_JOBS_MAX_LAUNCHES_PER_HOUR` overrides; `0` disables) counts machine-wide job creations in a rolling 60-minute window: launches, retries, resumes and follow-ups on every connector. A launch over the cap fails fast with the count, the cap and when the oldest counted launch ages out. Management calls, idempotent duplicates and expired-question answers are exempt.
- **Worker environment.** Workers, `verify` commands, usage probes, `--version` and `agy models` receive an allowlisted environment with OS, temp, locale, proxy, Node, nvm and fnm variables (not `FNM_MULTISHELL_PATH`). Names starting with `CLAUDE`, `ANTHROPIC_`, `GIT_` or `npm_` are stripped. Each connector declares the auth and config variables it passes to its CLI (`*` is a prefix).
  - `codex`: `CODEX_*`, `OPENAI_*`.
  - `agy`: `GEMINI_*`, `GOOGLE_*`, `AGY_*`. Every agy process also gets `AGY_CLI_DISABLE_AUTO_UPDATE=true`: agy's background updater runs `agy --version` in a visible console window. agy 1.5.23 accepts only `true`; `1` no longer stops it. Update agy with `agy update`.
  - `claude`: `ANTHROPIC_*`, `CLAUDE_CODE_USE_*`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_GIT_BASH_PATH`, `CLAUDE_CONFIG_DIR`, `IS_SANDBOX`, `CLOUD_ML_REGION`, `VERTEX_REGION_*` and the `AWS_*` credential, region and profile variables. Nested-session markers such as `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` and `CLAUDE_CODE_SSE_PORT` stay stripped.

  `verify` commands get no vendor credentials. To add names for every worker, probe and `verify` command, use `workerEnv.allow` or the comma-separated `AGENTS_JOBS_WORKER_ENV_ALLOW`.
- **Windows launcher.** Workers and helper calls start through `jobwrap`, which creates the child inside a kill-on-close Job Object with `CREATE_NO_WINDOW`: stopping a job or killing the server leaves no orphans and opens no console. `AGENTS_JOBS_LAUNCHER_TRACE=1` prints which creation path ran; `AGENTS_JOBS_NO_JOBOBJECT=1` turns the launcher off.

Disabled or missing CLIs keep their tools listed and return clear launch errors while the other connectors operate. Configuration loads at startup. `AGENTS_JOBS_CODEX_TRANSPORT` overrides Codex transport configuration. Ownership checks protect steering and cancellation. Other servers can read output and answer persisted questions. A server that does not own a running job stops it, or applies a native approval, by writing its own `control/<id>.json` request in the job folder, addressed to the owner (identity and manager id) with an `expiresAt` equal to its wait limit (15 seconds for approvals, the kill timeout plus 5 seconds for stops). Only that owner acts on it: it applies each request once, unless `expiresAt` has passed, and answers with `control/<id>.ack.json` (`status`: `applied`, `expired`, `mismatch` or `error`). The caller polls for its own ack. An expired approval returns `responded: false, expired: true`; a mismatched or failed one throws; a stop that expires throws. The caller also fails at once when the owner is no longer alive or an approval's job has ended (a stop counts as done). On timeout the caller unlinks only its own request. Uncollected control requests and expired acknowledgements are swept when a job launches or settles; fresh acknowledgements stay until collected or expired.

Quota pauses persist and retry after known reset times. Reset times are read from ISO timestamps, retry delays, relative times (`in 2h 30m`) and local clock times with or without a date (`try again at 1:41 AM`, `try again at Nov 29th, 2026 1:41 AM`); a stated time already past retries in a minute. A clean final answer clears an earlier usage-limit signal, and bare `429` or `exhausted` text on agy stderr does not pause a quota group. For an unknown reset, retry explicitly.

- Agy pauses share the model's quota group (`Gemini` for Neon, Hydrogen and Carbon, or `Claude/GPT`). Model-less agy errors use the job's model group.
- Codex model-less errors pause the whole connector. Named errors pause that model. Existing entries without a model or scope pause the whole connector until reset or successful explicit retry.
- A successful job started after a pause lifts only pauses covering its model and releases affected quota-paused peers. Extending a pause updates its deadline without creating another pause event. A pause also lifts early when usage resets before its `resetAt`: while a connector has a pause, the queue refreshes usage at most once per 5 minutes per pause scope and lifts the pause if every window of its pool shows under 100% in a snapshot newer than the pause. Unreadable, stale or missing usage keeps the pause. Other pause reasons stay in effect. A job paused by a usage limit reports `pauseNote` in `agent_status` and `agent_result` (and in follow progress): the pause time, the 5-minute re-check and that `agent_retry` starts it now.
- Recently passed clock-only resets retry after 60 seconds. Older times roll to tomorrow.

Usage probes share a machine cache and failure backoff. Failed snapshots honor the battery interval. The `usage-refresh` subcommand sets `automatic: true`, skipping signed-out re-probes and leaving failure snapshots intact. Codex sign-in is detected from app-server JSON-RPC errors and auth stderr; an explicit `health` or `<p>_usage` call re-probes a signed-out result immediately, and automatic refreshes after 60 seconds. `usage.intervalMin` and `usage.batteryIntervalMin` default to 15 and 30 minutes (`AGENTS_JOBS_USAGE_INTERVAL_MIN` and `AGENTS_JOBS_USAGE_BATTERY_INTERVAL_MIN` override). Job edges refresh at most once per minute. Codex falls back to session logs. While a Codex app-server job runs, its rolling `account/rateLimits/updated` notifications merge into the same snapshot (sparse: a missing window keeps its last value; other limit buckets are ignored), as Claude `rate_limit_event` updates do, so the band stays current without extra probes. `agy_usage` takes `tallies` (local agy job token totals); the other usage tools take no options.

## Scheduling

Quota snapshots advise launch decisions. Usage percentages and priorities never block or delay a launch. Each connector declares default pools (model patterns and windows) that read from its shared usage cache: `codex` (`gpt-*`), `agy-gemini` (`gemini-*`), `agy-claude-gpt` (`claude-*`, `gpt-*`) and `claude` (any model), each with `5h` and `weekly` windows. A pool in `pools` in `<home>/models.json` replaces the whole default of the same name; other names add pools. A default applies only to its own connector's jobs. `<p>_usage` reports the pools a connector declares, pools named for it (`claude-team`), and the pool each of its registry models resolves to, so a configured pool such as `local` appears when one of those models matches it; its windows read as unavailable unless a connector declares a cache for that name. Without a readable `models.json`, the defaults apply. A window without a snapshot reads as unavailable. Actual CLI usage-limit errors follow the quota pause rules in [Store and configuration](#store-and-configuration).

- At launch, the job records its category label, resolved model and effort, and pools. Settling releases it from the active count.
- Launch responses include `advisory`, and `<p>_usage` includes `scheduling`. Each pool window reports observed usage, snapshot age, reset information and the count of other active jobs (`queued` or `running`). `<p>_usage` counts all active jobs.
- Missing snapshots, snapshots older than 30 minutes and passed resets emit warnings. Windows with passed resets read `unknown — reset passed`, never `0%`. Malformed pool or cache files never fail a launch.

## Hand-offs

- **Failover.** `agent_retry` with a different `connector`, or a launch with `handoffFrom: <jobId>` on a different connector, prepends an approximately 4 KB hand-off with the original task, last agent message, progress notes, changed files (`git status`, plus commits since base for worktrees), remaining work, the old job's directory (R3) and its resume line. If the old prompt opened with a hand-off, the new prompt keeps the original task text without nesting. `handoffFrom` on the same connector resumes the native session without a summary. The job records `handoffFrom`.
- **Orchestrator to worker.** The orchestrator is the client driving the jobs (Claude Code, agy, Codex or another MCP client). `handoff` prepends a `## Hand-off from the orchestrator` section with the summary and `"read the transcript at the path for detail; it is read-only"`. The path must exist and is never copied. The job records `handoffFrom: orchestrator`; job records from before the claude connector hold `claude` for the same thing, and status reports them as `orchestrator`. A failover records the old job ID instead.
- **Worker to orchestrator.** `agent_result` with `handoff: true` returns about 2 KB with state, work done, files changed, open questions and the native resume line.

Wake holds inhibit sleep while jobs run. Windows uses `SetThreadExecutionState` (and holds the display on Modern Standby), macOS runs `caffeinate -i -w <server pid>`, and other platforms use `systemd-inhibit`. Where the inhibitor is missing (Linux without systemd), the server logs `Wake hold unavailable` and the machine can sleep during jobs. Set `wakeHold: false` to disable.

## Worktrees

Every server-side Git call for worktrees (creation, baseline, collection, hand-off file lists) disables hooks, fsmonitor, the untracked cache, external diff, textconv and every configured filter driver, strips inherited `GIT_DIR`-style variables, and sets `GIT_NO_LAZY_FETCH`, `GIT_TERMINAL_PROMPT=0` and `GIT_CONFIG_NOSYSTEM`. Creation checks out with no sparse or submodule inheritance. Collection uses the server-recorded Git directory; when the worktree's `.git` no longer points there, the result carries `gitDirTampered: true` and a warning.

Worktrees use `<root>.worktrees/<label>-<id>` with a common-Git-directory fallback, excluding dirty checkout changes. Collection captures new/binary files and worker commits against the saved base, saves `patch.diff`, and supports `remove: none | worktree | worktree+branch`. Applying changes remains the caller's responsibility. Each collect claims its worktree with a marker carrying a unique token; every connector's manager in the process shares one claim registry, so only the claimant releases the marker and a sibling's reap never removes a live one.

Worktree jobs must not modify the main checkout. Each job records `HEAD` and dirty paths (`git status --porcelain=v1 -z` status code, a rename or copy source in either status column, and a SHA-256 of the content) in `main-baseline.json` with `takenAt`. Hashing reads files asynchronously, so the 10-second bound holds. Files over 8 MiB are stamped by size and mtime, and a path whose parent folder resolves outside the checkout (a link or junction) is stamped `outside` and never read. The settle-time snapshot also hashes every baseline path that status no longer lists, so an unstaged modification (` M`) git listed only because its index was stale is not reported unless its content changed. Staged work that disappears is always reported. A baseline written by an older version (no `v: 2`) compares `HEAD` only. The baseline runs after releasing the queue lock and before worker spawn. A cancel that lands during the baseline wins: just before spawn the server re-reads the record under the lock and launches only a job still queued, reserved and owned by it. The settle-time comparison runs outside locks. Both calls time out at 10 seconds and skip on timeout. Changed paths produce `worktreeEscape: { changed, headMoved }` and `warning`: `Main checkout changed during this worktree job (may be unrelated): ...`, leaving job state unchanged and without attributing edits to the worker (R4). Collects record main-checkout changes in `collect-windows.json`. Windows ending at or after `takenAt` are subtracted.

Results of jobs with a session ID include `resume: { command, sessionId, cwd }`: `codex resume <id>` or `agy --conversation <id>`, run in `cwd`, supplied via `resumeCommand(sessionId)`.

## Worker bridge

Call `ask_orchestrator` for decisions and `report_progress` for milestone notes. The bridge identifies the job through `AGENT_JOB_ID` and `AGENTS_JOBS_HOME`. If either variable is missing, it advertises no tools and exits quietly on stdin EOF.

Agy `read` jobs also get `search_files { pattern, path?, glob?, maxResults? }`, named in their prompt. The bridge lists and runs it only when the job's `meta.json` says `connector: agy` and `mode: read`.

- **Input.** `pattern` is a JavaScript regular expression, matched line by line. `path` narrows the search to a file or folder. `glob` filters files by their path relative to `cwd`; without a `/` it matches the file name.
- **Output.** `path:line: text` lines relative to the job's `cwd`, then `truncated: true` or `false`.
- **Scope.** Text files under `cwd`. A `path` outside it, or through a symlink or junction, is rejected, and links are never followed. The file map's skipped folders, binary files and files over 1 MiB are not searched.
- **Caps.** 100 matching lines by default (500 at most), 500 characters per line, 64 KiB of results and 10 seconds per call. Reaching the line count, size or time cap sets `truncated`.

Codex configures the bridge per job. For agy, run `bash scripts/install-agy-bridge.sh` after building. The script registers `agent_bridge` in `~/.gemini/config/mcp_config.json`. It backs up changed config and preserves unrelated servers (it removes only the entries it owns). An `agent_bridge` or `agents` entry that does not run this checkout is owned by someone else: install refuses to overwrite it and exits non-zero, and `--uninstall` leaves it in place. An entry whose absolute path ends in this server's own `dist/bridge/agent-bridge.js` or `dist/index.js` but no longer exists (a moved or deleted checkout) is stale: install replaces it, and `--uninstall` leaves it. Pass `--with-orchestrator` to also register the `agents` server there, so interactive agy sessions can orchestrate jobs. Pass `--uninstall` to remove both entries. Set `AGY_MCP_CONFIG_PATH` to redirect only the installer for tests. Both agy installers write the stable nvm-windows Node path (`$NVM_SYMLINK/node.exe`) instead of a versioned folder, so registrations survive `nvm use`.

Workers and headless probes load the same global agy config. The `agents` server therefore starts as a zero-tool stub when `AGENT_JOB_ID` is set, or when `AGENTS_JOBS_PROBE=1` is set (the agy usage probe sets it, as should any script that runs `agy -p` outside a job): it opens no store, locks, timers or wake holds. Set `AGENTS_JOBS_ALLOW_NESTED=1` to allow nested orchestration deliberately. Codex starts MCP servers without the worker's environment, so each Codex worker instead disables every enabled server that `codex mcp list --json` (run in the job's directory) reports as named `agents` or with a stdio command or argument naming `agents-jobs`, using `-c mcp_servers.<name>.enabled=false` (the worker's own `agent_bridge` excepted). The listing runs before the worker spawns, asynchronously and outside the machine lock, and server shutdown aborts it. It is reused for 5 minutes per Codex binary, directory and `CODEX_HOME`. When the listing fails, or a matching server's name contains a dot (Codex cannot disable those for one run), the job fails with `spawn_error` rather than run unguarded. For agy `on-request` jobs, the approval hook also sends every call to the `agents` server for approval, in every mode.

## Agy approval hook

Agy `on-request` approvals are experimental. A missing hook can allow a call to run before the server detects it. Use Codex for approval-dependent work.

`read` jobs need the hook whenever `~/.gemini/config/mcp_config.json` lists servers besides `agents` and `agent_bridge`: it denies their MCP calls (agy has no per-run switch to unload them). Run `npm run build`, then `bash scripts/install-agy-hooks.sh` from the final checkout to register `agents-jobs-approvals` in `~/.gemini/config/hooks.json` with `PreToolUse` matcher `*`. The installer backs up changed config and preserves unrelated hooks. Pass `--uninstall` to remove the registration and shim, including the launcher on Windows. `AGY_HOOKS_CONFIG_PATH` and `AGY_HOOKS_SHIM_PATH` redirect both the installer and launch check for tests.

- **Shim.** The hook invokes `~/.agents-jobs/hooks/agy-pretool.mjs` (Node built-ins only), which reads stdin fully and imports the checkout's `dist/hooks/agy-pretool.js` (embedded at install). If import fails, it prints nothing and exits 0, unless `AGENT_JOB_ID` and `AGENTS_JOBS_HOME` identify a job whose policy it cannot evaluate: see Failure mode.
- **Timeouts.** The registered handler has a 24-hour outer timeout (`AGENTS_JOBS_AGY_HOOK_TIMEOUT_SEC` overrides at install). Each job enforces its `approvalTimeoutMin` inside the hook. Launches require an enabled registration of the shim command with sufficient timeout.
- **Policy and serialization.** An agy `read` job ignores `on-request`: nothing can be approved there, so the job is recorded as `approvals: never`, keeps `plan` mode and its read-only rules, and raises no approvals or hook-inactive failures. If its hook ever runs with `on-request`, the hook hard-denies every call outside the read tools, the three worker-bridge tools and the builder's read-only command allowlist. `on-request` `write` and `trusted` agy jobs use `accept-edits` with session allow rules for file access, commands and MCP tools (`write` keeps `--sandbox`). The hook allows workspace edits and commands in those modes (symlinks must resolve inside the workspace or worktree Git directory). Other calls become `pendingApproval` (`commandExecution`, `fileChange`, or `permissions`) and finish the waiting task with `event: "approval"`. `accept` and `acceptForSession` allow only that call. `decline`, `cancel` and timeout return a hard deny with a reason. Concurrent requests serialize through the job mailbox. Without job identity, or for a job with `approvals: never` that is not a `read` job (a `read` job still has other MCP servers denied), the hook prints nothing (`{}` means deny, and empty output means no opinion). Every path drains stdin to EOF before exiting (R6).
- **Missing-hook detection.** Before deciding, the hook appends `<conversationId>:<stepIdx>` to `hook-seen` in the job folder. Every `step_update` with `step_type: "tool"` carries the same key. A `DONE` step, a step unacknowledged after 30 seconds, or a normal exit missing its `hook-seen` key stops the job with `reason: approval_hook_inactive` (`failureReason` likewise) naming `scripts/install-agy-hooks.sh` (R7). The server briefly retries unreadable `hook-seen` files before treating the check as inconclusive. It skips cancelled steps and cancelled or timed-out jobs. Each step needs its own acknowledgement.
- **Failure mode.** A job is identified by `AGENT_JOB_ID` (a valid ID) and `AGENTS_JOBS_HOME`. For an identified job the hook fails closed: it denies with a reason when `meta.json` exists but stays unreadable after the retry or is not a plain object with the job's `id` and string `connector`, `mode` and `approvals`, or when the policy module cannot be imported (the shim applies the same rules from its own read of `meta.json`, covering `on-request` and `read` jobs). It prints nothing when the ID is malformed, when `meta.json` is absent and no `hook-seen` marker exists (a stale ID or a pruned job), and when the job is not an agy job.
- **Dead publisher.** An `approval.json` whose publisher no longer holds `approval.lock`, and that was neither answered nor timed out, is withdrawn without recording `approval_timeout`. If the file cannot be removed it stays withdrawn for this server and removal is retried; an aborted request also retries the removal.
- **Readiness and deadline.** The hook retries unreadable/partial `meta.json` for ~1 second before the Failure mode rule applies. `approval.json` sampler errors count as no change. The approval deadline starts once the hook acquires the approval lock, re-reading `meta.json` at most every 2 seconds and denying if no longer running. After the deadline expires, the hook reads `approval.json` once more (R5).

## Claude connector

`claude_agent` spawns `claude -p` with `--input-format stream-json --output-format stream-json --verbose`. The server writes user lines to stdin, parses `system/init`, `assistant`, `rate_limit_event` and `result` events, and resumes with `--resume <session_id>` (R11). Run `claude_usage` or `health` to check readiness.

Claude activity shows assistant text, `tool: <name>`, `thinking` or the result text. Init and rate-limit events retain the previous activity when it is in the recent stdout tail.

| Mode | Flags |
| --- | --- |
| `read` | `--permission-mode dontAsk --disallowedTools Edit MultiEdit Write NotebookEdit Agent Task Bash PowerShell`, bridge tools allowed. Inspect with `Read`, `Grep` and `Glob` only; no edits, shell or subagents. Plan mode denied the bridge tools, so it is not used. |
| `write` | Same as `trusted`: Claude has no OS sandbox to confine a shell. `claude_agent` describes `write` that way and a `write` launch returns a `warning` saying so. |
| `trusted` | `--permission-mode acceptEdits --allowedTools Bash PowerShell` |
| `full` | `--dangerously-skip-permissions` |

The CLI refuses `--dangerously-skip-permissions` when it runs as root, as in many containers. Set `IS_SANDBOX=1` in the server's environment for `full` mode there. The server passes `IS_SANDBOX` through to `claude` workers when set (see the worker environment rules).

Every mode but `full` also allows `mcp__agent_bridge__ask_orchestrator` and `mcp__agent_bridge__report_progress`.

- **Isolation.** Workers load only the worker bridge (`--strict-mcp-config` with a per-job MCP config), so the `agents` server and the user's other MCP servers are absent. User hooks are disabled with `--settings '{"disableAllHooks":true}'`. With `approvals: never`, launches pass `--permission-prompts none`, so a call that would prompt is denied and the model continues.
- **Capabilities.** `steering: next-turn` (a steer becomes the next stdin user line), `approvals: native`, `resume: true`.
- **Approvals.** With `approvals: on-request` (any mode but `full`), launches pass `--permission-prompts host --permission-prompt-tool mcp__agent_bridge__approve` instead of `none`. Each call that would prompt reaches the bridge's `approve` tool, which writes the job's approval mailbox like the agy hook (`commandExecution` for shell, `fileChange` for edits, `permissions` otherwise), and the job reports `pendingApproval`. `accept` and `acceptForSession` allow that call; `decline`, `cancel` and timeout deny it with a reason. `read` uses `--permission-mode default` and still denies edits, shell and subagents; tools `dontAsk` would deny (such as `WebFetch` and `WebSearch`) become approvals. `write` and `trusted` allow shell, so they ask only for other tools. Claude Code itself still allows harmless commands (for example `echo`, or `mkdir` inside the workspace in `acceptEdits`) without a prompt. A prompt Claude cancels is withdrawn from the mailbox. Workers get `MCP_TOOL_TIMEOUT` of 25 hours, so bridge waits outlast the CLI's tool timeout.
- **Models.** Any CLI model alias (`opus`, `sonnet`, `haiku`, `opusplan`, `sonnet[1m]`, ...) or full model ID: one token of letters, digits and `._:[]@-` that starts with a letter or digit. The CLI rejects unknown models. IDs starting with `gpt-` or `gemini-` are rejected up front, because `claude` cannot run other vendors' models. The default is `sonnet`. `effort` accepts `low`, `medium`, `high`, `xhigh` and `max`. `transport` is not used.
- **No result.** A `result` with `origin.kind: task-notification` (a background task left over from a resumed session) is ignored: it neither ends the turn nor closes stdin. A run that exits 0 without any `result` event ends `failed` with `reason: no_result` (`failureReason: cli_error`) and keeps `sessionId`, so `agent_message` or `agent_retry` can resume it.
- **Quota.** `claude_usage` runs the zero-token `claude -p /usage` probe. Live `rate_limit_event` updates refresh the 5-hour and weekly windows during a job. Only a `rejected` status pauses the plan-wide `claude` scope (every model shares one pool). Warning statuses do not pause. A usage-limit result with no known reset becomes a plain error, not a pause.

## Update a live installation

Wait for active jobs to finish before rebuilding live `dist/`. `npm run build` compiles to `dist.tmp`. After `tsc` passes, it renames `dist` to `dist.old` and promotes `dist.tmp` to `dist`. It retries `EPERM`, `EACCES` and `EBUSY` briefly and restores `dist.old` if promotion fails (R8).

Rerun the installed agy bridge or hook installers when paths or hooks change. Restart MCP clients afterward.

## Smoke suite

`npm run smoke` builds the server and drives real `codex`, `agy` and `claude` CLIs through `node dist/index.js` over MCP stdio without task augmentation, using a temporary `AGENTS_JOBS_HOME` (copying `<real home>/models.json` if present) and `low` effort. It uses each connector's `light` model from the registry if available.

- **Checks.** `health` (missing/signed-out CLIs skip unless in `--require`), `<p>_usage`, `models` (registry models matched against `health` model IDs directly or with `-<effort>`), plain `read` job (`capabilities` and `seq`), `ask_orchestrator` + `agent_answer`, `agent_stop` with process-tree cleanup, and, behind `--full`, Codex mid-turn `agent_message` and Claude next-turn steering.
- **Flags and output.** `--only codex|agy|claude`, `--require codex,agy,claude` (alone, limits the run to the listed connectors), `--timeout <s>` (default 180), `--full`, `--keep` (keep the temp `AGENTS_JOBS_HOME` after a passing run). Each check prints `PASS`, `FAIL` or `SKIP`. Failures print `jobId` and its `meta.json` path and retain the temp home, while passing runs delete it.

## Review dispositions

| Finding | Disposition | Where fixed or tracked |
| --- | --- | --- |
| Concurrent answer and expiry could drop a continuation answer. | Commit one immutable decision and read it even if the compatibility write fails. | [question-decision.ts](../src/jobs/question-decision.ts) |
| Concurrent task follows could block the losing call. | Wait for watcher readiness and only await the event for the claiming watcher. | [mcp-tasks.ts](../src/server/mcp-tasks.ts) |
| Question expiry reported `failureReason: cli_error`. | Classify expiry as a pause with no failure reason. | [store.ts](../src/jobs/store.ts) |
| An expired bridge call could return before the worker stopped. | Hold the managed call during termination. | [agent-bridge.ts](../src/bridge/agent-bridge.ts) |
| Windows cleanup exceeded the 10-second budget in paired runs. | Allow 30 seconds and keep slot reservations until confirmed cleanup (R1). | [proc.ts](../src/jobs/proc.ts), [manager.ts](../src/jobs/manager.ts) |
| `agent_message` could race expired-question cleanup. | Route through the manager's synchronized message path. | [tools.ts](../src/jobs/tools.ts), [manager.ts](../src/jobs/manager.ts) |
| The question deadline could misread a transient lock or answer text as expiry. | Poll transient reads and track expiry explicitly. | [agent-bridge.ts](../src/bridge/agent-bridge.ts) |
| Missing compatibility files or a failed read could hide committed expiry. | Track observed questions and consume a recovery stamp after a successful read. | [bridge.ts](../src/jobs/bridge.ts), [question-expiry.ts](../src/jobs/question-expiry.ts) |
| Extending a quota pause emitted extra events. Clearing it stranded peers. | Preserve the pause identity and release affected peers. | [manager.ts](../src/jobs/manager.ts) |
| Termination could leak descriptors and timers when descendant pipes stayed open. | Use a bounded finalizer and recheck reservations on late closure. | [proc.ts](../src/jobs/proc.ts), [manager.ts](../src/jobs/manager.ts) |
| Sequential Windows process probes can outlast the cleanup budget under host load. | Open tuning decision. The outer deadline can report unconfirmed cleanup before verification ends. | [proc.ts](../src/jobs/proc.ts) |
| Transient locks can reach direct `readDecision` and `expireQuestion` callers. | The bridge and manager retry. The low-level reads still propagate lock errors to callers. | [agent-bridge.ts](../src/bridge/agent-bridge.ts), [question-decision.ts](../src/jobs/question-decision.ts), [question-expiry.ts](../src/jobs/question-expiry.ts) |
| Watches of a resumed job carry the prior job's answered-input filter. | Open defensive cleanup. No collision is known with generated question IDs. | [mcp-tasks.ts](../src/server/mcp-tasks.ts), [job-watch-progress.ts](../src/server/job-watch-progress.ts) |
| agy tool-step handling skips inline approval sampling. | The 500 ms pump still samples approvals. | [manager.ts](../src/jobs/manager.ts) |

## Glossary

| Term | Meaning |
| --- | --- |
| Bridge | Worker-facing MCP server (`ask_orchestrator`, `report_progress`; `search_files` for agy `read` jobs). |
| Connector | CLI adapter with a tool prefix, model catalog and usage source. |
| Elicitation | Codex MCP interactive form or URL request surfaced via `agent_answer`. |
| Job | Persisted queued, running, paused or terminal unit of work and its artifacts. |
| Pool | Model patterns and quota windows that share a quota ([Scheduling](#scheduling)). |
| Sentinel | Immutable `exit.json` written on settlement to protect terminal metadata. |
| Task | Immutable MCP observation of one job event (`seq`). |
| Worktree | Isolated Git checkout owned by a job under `<root>.worktrees/`. |
