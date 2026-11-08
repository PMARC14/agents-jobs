# Developer handoff

`agent-jobs` exposes one MCP server named `agents` with Codex and agy connectors. Changes are uncommitted in this worktree; agy was ported from `2455a7e`.

## Layout

```text
src/
  index.ts                    # compatibility executable -> server/index
  server/
    index.ts                  # stdio connected before manager initialization
    tools.ts, registry.ts     # generate and dispatch both tool sets
    mcp-tasks.ts              # one task layer, routes by job connector
    job-watch-progress.ts     # next-event waits and progress
    health.ts, debug-tools.ts # shared diagnostics
    commandExecutor.ts        # shared CLI probes
    traffic-log.ts, logger.ts, progress.ts, schemas.ts, types.ts
    client-schemas.ts, processSpawner.ts, usage.ts
  connectors/
    index.ts                  # connector table, managers, unsupported options
    codex/                    # exec/app-server, bridge, usage, binary/version detection
    agy/                      # stream-json, command builder, usage, models, fixtures
  bridge/agent-bridge.ts       # worker mailbox; inactive without worker identity
  jobs/                       # shared queue, store, ownership, worktrees, process cleanup
scripts/
  build.mjs                   # clean dist and compile
  test-env.mjs                # worktree-local test home and temporary files
  install-agy-bridge.sh       # global agy bridge registration
docs/agent-jobs.md             # behavior reference
```

Tests stay beside their sources. Add a connector folder and one entry to `src/connectors/index.ts`; tool schemas and task handling are shared. The entry declares its prefix, adapter, usage reader and unsupported values.

## Test

1. Install dependencies with `npm ci`. In a worker worktree with shared dependencies, use the existing `node_modules` junction.
2. Run `npm run lint`.
3. Run `npm test` twice. It cleans and rebuilds `dist`, then runs the fake-worker suite.

Two consecutive final `npm test` runs each passed 385 tests, with zero failures, cancellations or skips (123.4 s and 122.2 s). `npm run lint` and `git diff --check` pass. The stdio discovery test starts `node dist/index.js`, verifies server name `agents`, checks all 29 tools and compares every corresponding input schema. The task suite exercises both prefixes in modern and fallback protocols. Two connected servers test a transient question that only its owner observes: persisted completion must settle the observer's pending result and send a notification through both reads and polling.

`npm test` overrides inherited `AGENT_JOBS_HOME` and temporary directories under `.test-tmp/run-*`. `AGENT_JOBS_CLAUDE_USAGE_DIR` redirects agy's optional status snapshot. Windows launcher binaries honor `AGENT_JOBS_HOME`. Build and test artifacts are ignored.

## Behavior and scope

- Each connector registers twelve agent tools and one usage tool. Shared diagnostics are `health`, `selftest`, `debug_log`.
- Both prefixes share each schema instance. Agy rejects app-server transport, `approvals: on-request` and `effort: ultra`; `approvalTimeoutMin` is ignored. Codex ignores usage `refresh` and `tallies`.
- Health returns combined connector reports, including `codexCli` and `agyCli`; legacy synchronous-session statistics and prompt/completion endpoints are removed.
- Persisted terminal task records reconcile on reads and polling, abort local observation, settle pending results and notify clients.
- No retained connector behavior was omitted. Duplicate shared tests are consolidated; task contracts run against both prefixes. Tests for deleted synchronous tools, legacy sessions and sync-only behavior are removed.
- Early inherited tests used the default machine usage cache. The orchestrator authorized leaving runtime caches intact; all repository source changes remain in this worktree.

- Lifecycle: `exit.json` sentinel (store `writeExit`/`readExit`), worktree-escape check (`mainCheckoutState` in `jobs/worktree.ts`, baseline `main-baseline.json` per job) and connector `resumeCommand`; see `docs/agent-jobs.md`.

## Removed

Legacy ask, batch, brainstorm, do-act, image-gen, review and supporting parsing, chunking, session and completion utilities; unneeded error/model helpers; tool examples and timeout tools. Agy's legacy digest, plan, bg, delegate, metrics and background task manager are excluded. `src/tools`, `src/utils`, the jobs mirror test, sync script, VitePress site, wiki deployment script and docs deployment workflow are removed. npm's lockfile replaces the documentation-heavy Yarn lockfile. Upstream MIT notices and project attribution remain.

## Limits

Validation uses fake workers and captured agy fixtures. Live model turns, actual agy-to-MCP environment inheritance, human window-flash checks and Linux sleep inhibition need separate integration validation. No commits or pushes were made.
