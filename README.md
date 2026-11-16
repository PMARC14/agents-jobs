# agents-jobs

One MCP server, named `agents`, runs persistent Codex and agy background agents. Both connectors use the shared queue, job store and worktree manager.

## Install

Use the Node.js version pinned in [`.nvmrc`](.nvmrc). Install and authenticate the CLIs you use, then build:

```sh
npm install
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

For agy worker questions, run `bash scripts/install-agy-bridge.sh` once after building. Codex configures its worker bridge per job.

## Tools

Each connector exposes `<prefix>_agent` and `<prefix>_usage`. Shared management tools are `agent_status`, `agent_result`, `agent_follow`, `agent_message`, `agent_resume`, `agent_answer`, `agent_stop`, `agent_list`, `agent_read`, `agent_retry` and `agent_collect`; they route by job ID.

Shared diagnostics: `health`, `selftest`, `debug_log`. Start with `codex_agent` or `agy_agent`, supplying `prompt` or `promptFile` and an absolute `cwd`. Default mode is `read`.

See [the behavior reference](docs/agents-jobs.md) and [developer handoff](HANDOFF.md).

## Attribution

Derived from [Taras Trishchuk's codex-mcp-tool](https://github.com/x51xxx/codex-mcp-tool) and [Taras Trishchuk's Antigravity MCP server](https://github.com/x51xxx/antigravity-mcp-server), through [the agy fork](https://github.com/PMARC14/antigravity-mcp-server) at `2455a7e`. MIT; upstream copyright notices remain in `LICENSE`.

## CI

Pull requests that change code or tooling run TypeScript, build and package checks on Windows. Full tests and package validation share one Windows job, run weekly (Monday 04:17 UTC) and through **Actions → CI → Run workflow**. Pushes and documentation-only pull requests do not run CI. Failed tests block full CI and releases.

Linux and macOS Actions checks are disabled until explicitly re-enabled.
