# agents-jobs

`agents` is a stdio MCP server for persistent background jobs. Any MCP client (Claude Code, agy, Codex) can launch and manage workers on three connectors:

| Connector | Launch tool | Usage tool |
| --- | --- | --- |
| Codex | `codex_agent` | `codex_usage` |
| agy | `agy_agent` | `agy_usage` |
| Claude | `claude_agent` | `claude_usage` |

Shared tools manage any job by `jobId`: `agent_status`, `agent_result`, `agent_follow`, `agent_message` (steers or resumes), `agent_answer`, `agent_stop`, `agent_list`, `agent_read`, `agent_retry`, `agent_collect`. Also `health`, `selftest` and `debug_log`.

## Requirements

- Node.js `>=26.13.1` (pinned in [`.nvmrc`](.nvmrc))
- Git (for isolated worktrees and patch collection)
- At least one of `codex`, `agy` or `claude`, installed and signed in
- Bash (Git Bash on Windows) to run the optional agy bridge and hook installers
- Optional, for the sleep hold during jobs: `caffeinate` (macOS, built in) or `systemd-inhibit` (Linux with systemd). Windows needs nothing. Elsewhere the server logs a warning and runs without a hold; see [Hand-offs](docs/agents-jobs.md#hand-offs)

## Platform support

- **Windows:** supported. The full test suite runs on Windows.
- **Linux and macOS:** experimental. CI builds and packs on Linux, but the test suite does not pass there yet, so expect rough edges.

## Install

```sh
git clone https://github.com/PMARC14/agents-jobs.git
cd agents-jobs
npm ci
npm run build
```

See [local checks](AGENTS.md) to verify the build.

## Register

Add the built server to your MCP client configuration using the absolute path to `<repo>/dist/index.js`. See [`.mcp.json.example`](.mcp.json.example).

```json
{
  "mcpServers": {
    "agents": {
      "command": "node",
      "args": ["<repo>/dist/index.js"]
    }
  }
}
```

Call `health` to check which connectors are ready. For agy worker questions, [install the bridge](docs/agents-jobs.md#worker-bridge).

## Documentation

- [Tools, routing and configuration](docs/agents-jobs.md)
- [Contribution and CI rules](CONTRIBUTING.md)
- [Security policy](SECURITY.md)
- [Roadmap](ROADMAP.md)

## License and attribution

MIT License; see [LICENSE](LICENSE). Derived from Taras Trishchuk's [codex-mcp-tool](https://github.com/x51xxx/codex-mcp-tool) and [antigravity-mcp-server](https://github.com/x51xxx/antigravity-mcp-server), with upstream copyright notices preserved in [LICENSE](LICENSE).
