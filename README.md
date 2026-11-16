# agents-jobs

One MCP server, named `agents`, runs persistent Codex and agy background agents. Both connectors share one queue, job store and worktree manager.

## Install

Use the Node.js version pinned in [`.nvmrc`](.nvmrc), install and authenticate the CLIs you use, then build:

```sh
npm ci
npm run build
```

## Register

Register the built server in your MCP client with an absolute path:

```json
{
  "mcpServers": {
    "agents": {
      "command": "node",
      "args": ["C:/path/to/agents-jobs/dist/index.js"]
    }
  }
}
```

For agy worker questions, run `bash scripts/install-agy-bridge.sh` once after building (Codex configures its bridge per job). For experimental agy approvals, see [Agy approval hook](docs/agents-jobs.md#agy-approval-hook).

## Tools

Each connector registers `<prefix>_agent` and `<prefix>_usage`. Shared `agent_*` tools manage jobs by `jobId`, alongside diagnostics (`health`, `selftest`, `debug_log`).

See [the behavior reference](docs/agents-jobs.md) for tool contracts, settings, worktrees and hooks, and [HANDOFF.md](HANDOFF.md) for current state and working rules.

## Attribution

Derived from [Taras Trishchuk's codex-mcp-tool](https://github.com/x51xxx/codex-mcp-tool) and [Taras Trishchuk's Antigravity MCP server](https://github.com/x51xxx/antigravity-mcp-server), through [the agy fork](https://github.com/PMARC14/antigravity-mcp-server) at `2455a7e`. MIT; upstream copyright notices remain in [LICENSE](LICENSE).

## CI

Pull requests changing code or tooling run `lint`, `build` and `npm pack --dry-run` on Windows. Full tests and package validation share one Windows job, run weekly (Monday 04:17 UTC) and manually via **Actions → CI → Run workflow**. Pushes and docs-only PRs do not run CI; Linux and macOS checks are disabled until requested.
