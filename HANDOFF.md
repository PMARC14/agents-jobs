# Developer handoff

`agent-jobs` exposes one MCP server named `agents` with Codex and agy connectors. Approval and elicitation changes are uncommitted in this worktree.

## Layout

```text
src/
  index.ts                    # hook dispatch or server startup
  server/                     # shared tools, MCP tasks, watches and diagnostics
  connectors/
    index.ts                  # connector table, managers and unsupported options
    codex/                    # exec/app-server, elicitations, bridge and usage
    agy/                      # stream-json, command builder, usage and fixtures
    model-effort.test.ts      # normalization, metadata and immediate results
  hooks/                      # agy PreToolUse handler, mode policy and registration checks
  bridge/agent-bridge.ts       # worker question and progress mailbox
  jobs/
    connector.ts              # connector contract and job types
    approvals.ts              # agy approval mailbox and decisions
    manager.ts                # queue, ownership, worker lifecycle and input routing
scripts/
  build.mjs                   # clean dist and compile
  test-env.mjs                # worktree-local test home and temporary files
  install-agy-bridge.sh       # global agy bridge registration
  install-agy-hooks.sh        # named global agy approval hook registration
docs/agent-jobs.md             # behavior and installation reference
```

Add a connector folder and one entry to `src/connectors/index.ts`. Both prefixes share tool schemas and task handling. Connector entries supply model/effort normalization and launch validation; see [Launch settings](docs/agent-jobs.md#launch-settings).

## Validation

1. Use the existing `node_modules` junction in a worker worktree; install dependencies with `npm ci` in a standalone checkout.
2. Run `npm run lint`.
3. Run `npm test` twice. Each run cleans and rebuilds `dist`, then runs the fake-worker suite.
4. Run `git diff --check` and the doc-style checker on changed docs.

Two consecutive `npm test` runs each pass 407 tests, with zero failures, cancellations or skips (131.0 s and 156.7 s). `npm run lint` and `git diff --check` pass. The doc-style checker reports three files and zero warnings.

The agy approval suite runs a fake agy process with the real `node dist/index.js hook agy-pretool` subcommand. It checks approval task events, all four decisions, timeout, no-op paths, in-mode calls, workspace boundaries, symlinks and installer preservation. The hook fixture uses the agy 1.5.3 camelCase `PreToolUse` contract. Codex fake app-server tests cover elicitation question tasks, form content, enum choices and timeout declines. Model/effort tests cover both connectors, immediate results, persisted metadata, follow-ups and retries.

`npm test` overrides inherited `AGENT_JOBS_HOME` and temporary directories under `.test-tmp/run-*`. Installer tests use temporary config paths. `AGENT_JOBS_CLAUDE_USAGE_DIR` redirects agy's optional status snapshot. Build and test artifacts are ignored.

## Integration

- Scheduling and hand-offs: `jobs/scheduling.ts` (pools, advisory, learning) and `jobs/handoff.ts` (failover, Claude Code hand-offs); see `docs/agent-jobs.md`. The failover resume line is a command only for the manager's own connector; otherwise it names connector, session and cwd.
- Lifecycle: `exit.json` sentinel (store `writeExit`/`readExit`), worktree-escape check (`mainCheckoutState` in `jobs/worktree.ts`, baseline `main-baseline.json` per job) and connector `resumeCommand`; see `docs/agent-jobs.md`.
Run the installers from the final checkout after building; see [Worktrees and bridge](docs/agent-jobs.md#worktrees-and-bridge). The global agy hook uses the orchestrator-approved timeout ceiling; each job enforces its own approval timeout. Neither installer has been run against user configuration in this worktree.

Live validation remains for agy 1.5.3 hook environment inheritance, session allow rules with hook allow/deny, native sandbox behavior after acceptance, Codex MCP elicitation against a real server, and explicit model/effort pairs. Fake workers do not validate live model behavior, human window-flash checks or Linux sleep inhibition.

## Scope

Each connector registers twelve agent tools and one usage tool. Shared diagnostics are `health`, `selftest`, `debug_log`. Agy rejects app-server transport and `effort: ultra`. Codex ignores usage `refresh` and `tallies`. See [Background agents](docs/agent-jobs.md) for shared behavior.

No commits or pushes were made. No files under `~/.gemini` or `~/.codex` were edited.
