# Changelog

## Unreleased

agents-jobs is a fork of [codex-mcp-tool](https://github.com/x51xxx/codex-mcp-tool) (MIT) and also draws on [antigravity-mcp-server](https://github.com/x51xxx/antigravity-mcp-server) (MIT). It turns the original single-call Codex bridge into an MCP server that runs long-lived background jobs on Codex, agy (Antigravity) and Claude Code CLIs.

Changes since the fork:

- Background jobs: launch, watch, send follow-ups to, steer, stop, retry and resume jobs; one shared `agent_*` toolset manages all connectors by `jobId`.
- Connectors for Codex, agy and Claude Code, each with its own launch, usage and model-list tools.
- Job modes (`read`, `write`, `trusted`, `full`) with approvals, a questions channel (`ask_orchestrator`) and a bridge that routes worker questions and approval prompts to the orchestrator.
- Optional git worktree isolation per job, patch capture, verification commands and cleanup.
- Durable job store under `~/.agents-jobs` with a machine-wide lock, retention pruning and private file permissions.
- Quota awareness: per-connector usage probes, a shared usage cache, launch caps and quota pauses that scope to the affected model group.
- Windows hardening: Job Object launcher so cancel kills orphaned descendants, Git Bash for verification, and safe spawning of `.cmd` shims.
- agy hooks and bridge installers (`scripts/install-agy-hooks.sh`, `scripts/install-agy-bridge.sh`) with uninstall support.
- MCP tasks support, structured tool errors with stable reasons, and an optional `claude/channel` wake.
- The server hides a client's own connector from its tool list.
- Redaction of secrets in the traffic log and bounded, root-confined `search_files` for bridged workers.
- Updated Codex CLI compatibility and model catalog; dropped removed model names and approval policies.
- Renamed to `agents-jobs`: package, state home, `AGENTS_JOBS_*` variables and hook names.
- CI: Linux lint, build and pack on pull requests; the Windows test suite runs on request.
- Package contents: tests, test helpers, source maps and type declarations are not published.

## Versioning

The `2.6.0` in `package.json` and the `v2.6.0` tag come from the upstream project. The first release of this fork will use a version above upstream's last release. The maintainer picks it.
