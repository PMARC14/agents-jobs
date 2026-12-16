# Changelog

## 3.0.0 (unreleased)

agents-jobs is a fork of [codex-mcp-tool](https://github.com/x51xxx/codex-mcp-tool) (MIT) and also draws on [antigravity-mcp-server](https://github.com/x51xxx/antigravity-mcp-server) (MIT). It turns the original single-call Codex bridge into an MCP server that runs long-lived background jobs on Codex, agy (Antigravity) and Claude Code CLIs.

Changes since the fork:

- Background jobs: launch, watch, send follow-ups to, steer, stop, retry and resume jobs; one shared `agent_*` toolset manages all connectors by `jobId`.
- Connectors for Codex, agy and Claude Code, each with its own launch and usage tools.
- Job modes (`read`, `write`, `trusted`, `full`) with approvals, a questions channel (`ask_orchestrator`) and a bridge that routes worker questions and approval prompts to the orchestrator.
- Optional git worktree isolation per job, patch capture, verification commands and cleanup.
- Read-only patch viewer: `agent_collect` saves a per-file change list, `agent_read` pages it with `name: 'stat'` and pages one file of a saved patch with `file`. The `agent_collect` `stat` field is now numstat style (per-file added and removed counts, full paths) instead of `git diff --stat` output.
- Durable job store under `~/.agents-jobs` with a machine-wide lock, retention pruning and private file permissions.
- Quota awareness: per-connector usage probes, a shared usage cache, launch caps and quota pauses that scope to the affected model group.
- Windows hardening: Job Object launcher so cancel kills orphaned descendants, Git Bash for verification, and safe spawning of `.cmd` shims.
- agy hooks and bridge installers (`scripts/install-agy-hooks.sh`, `scripts/install-agy-bridge.sh`) with uninstall support.
- MCP tasks support, structured tool errors with stable reasons, and an optional `claude/channel` wake.
- The server hides a client's own connector from its tool list.
- The `com.anthropic/agent-task` task metadata goes only to Claude Code, `tasks/list` starts no watchers, and `selftest` also runs plain (non-task) launch and follow calls.
- MCP `2026-07-28` alignment: a spec-conformant `server/discover` (result type, cache hints, server identity, no deprecated `logging`), `tasks/update` and acknowledgement-only `tasks/cancel` for the Tasks extension, `-32021` for task requests without it, and no `tasks/list` or `tasks/result` for modern clients; the entry answers `server/discover` before loading the server (cold start about 35 ms, inside Claude Code's 3-second probe bound), and own-connector hiding reads each modern request's `clientInfo`; the `2025-11-25` dialect is unchanged.
- MCP `2026-07-28` fixes: the early discover reader exits cleanly on closed input, passes input errors and closes on to the server, survives a broken stdout and then stops reading stdin so the process can exit, replays buffered input in order with backpressure in linear time, and answers only string or number IDs; a modern `tasks/cancel` of a terminal task is acknowledged; malformed task params are `-32602` after the dialect and capability checks; the Tasks extension counts as declared only when its value is an object; an unsupported `_meta` protocol version gets `-32022` listing every accepted version; client identity follows the request's dialect (initialize for `2025-11-25`, the request's own `clientInfo` for `2026-07-28`) in hiding, `health` and task metadata.
- Redaction of secrets in the traffic log and bounded, root-confined `search_files` for bridged workers.
- Updated Codex CLI compatibility and model catalog; dropped removed model names and approval policies.
- Renamed to `agents-jobs`: package, state home, `AGENTS_JOBS_*` variables and hook names.
- Safety: agy `read` jobs stay read-only (plan mode; approvals don't apply), `verify` runs only in `trusted` or `full` mode, deleting native agy conversations on retention is opt-in, and the agy installers never overwrite or remove another tool's entries.
- Reliability: job slots stay reserved until a worker's process tree is confirmed gone; helper timeouts on Linux and macOS stop the helper's whole process group; quota pauses, hand-offs, retries and cross-server approvals, stops and task results are race-free under concurrent servers (deterministic concurrency tests).
- Foreign steering: `agent_message` steers a running job owned by another live server through that server's control folder, delivered once per request; a timeout reports delivery unknown instead of resending.
- CI: Linux lint, format check, build, POSIX tests and pack on pull requests; the Windows test suite runs on request.
- Upgrading: servers still running older code do not write the task `.terminal` marker, so during a rolling upgrade old and new servers are not serialized against each other, and an older owner refuses a steer from another server (or, as the job ends, leaves it to time out as delivery unknown); restart them together.
- Resources: read-only `agents://jobs` MCP resources (status, final, stat, patch, patch/{file}) for the 25 most recent jobs; capped at 65,536 characters, binary hunks summarized, private and uncached, no subscriptions.
- Viewing rights: `readOnlyClients` in `config.json` hides and refuses the launch, steer, stop and collect tools (and worker-stopping `tasks/cancel`) for the named clients; `readableJobs` on launch (at most 10) gives a worker the read-only bridge tool `read_job` (status, stat, binary-free patch, final; untrusted, 20,000-character pages, grant rechecked on every call).
- Child jobs: a nested `agents` server stamps launches with its worker's job as `parentJobId`; `agent_list` groups children under their parent, `agent_status` shows `children`, question and approval events name the job and its parent, and `agent_stop` takes `cascade: true`.
- Session exclusivity: follow-ups, explicit `resumeSession` launches, same-connector retries and scheduler promotion prevent two jobs from resuming the same connector and native session simultaneously, while keeping unstarted quota-paused replacements working.
- PR feedback loop: `agent_pr_feedback` reads new or edited GitHub PR reviews, comments and failed checks (`failure`, `timed_out`) through a REST-only server-side `gh` helper performing a complete ascending scan up to 1,000 items per endpoint (refusing larger PRs with `too_large`; `GH_TOKEN`, `GITHUB_TOKEN`, `GH_HOST` reserved for `gh` only, never workers), filters by author association (`OWNER`, `MEMBER`, `COLLABORATOR` and PR author, configurable via `prFeedback`), tracks committed state (`anchorJobId`, `rounds`, `delivered`) plus at most one `inFlight` batch on canonicalized `version: 2` per-PR records under `<home>/prs/` with at-least-once semantics (commit on observed child completion; `busy` while queued/running/paused; discard and re-send on failed/killed/lost/superseded; re-anchor on resumable replacement sharing connector and native session; `gcDelivered` only on complete fresh snapshots bounded at 5,000 non-visible keys and 20 check heads), gates non-`dryRun` calls on active quota pauses (`quota_paused` with no job or record change), builds cross-source oldest-first quoted/fenced prompts capped at 20,000 characters that size fences and bodies together, preserve omitted items, refuse zero-delivery resumes and follow the job's `commits` setting, refuses removed worktrees and corrupt/mismatched records, supports `dryRun`, prunes PR records with their anchor/in-flight jobs, and is hidden from `readOnlyClients`.
- Package contents: tests, test helpers, source maps and type declarations are not published.

## Versioning

This fork's first release is 3.0.0, above upstream's last release (2.6.0), so its versions never collide with upstream's. Upstream's release tags are not part of this repository.
