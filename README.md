# agents-jobs

`agents` is a stdio MCP server for persistent Codex and agy background jobs.

## Requirements

- Node.js `>=26.13.1` (pinned in [`.nvmrc`](.nvmrc))
- Git (for isolated worktrees and patch collection)
- `codex`, `agy`, or both, installed and signed in
- Bash (Git Bash on Windows) to run the optional agy bridge and hook installers

## Install

```sh
git clone https://github.com/PMARC14/agents-jobs.git
cd agents-jobs
npm ci
npm run build
```

See [local checks](AGENTS.md) to verify the build.

## Register

Add the built server to your MCP client configuration using the absolute path to `dist/index.js`. See [`.mcp.json.example`](.mcp.json.example).

```json
{
  "mcpServers": {
    "agents": {
      "command": "node",
      "args": ["/path/to/agents-jobs/dist/index.js"]
    }
  }
}
```

Call `health` to check which connectors are ready. For agy worker questions, [install the bridge](docs/agents-jobs.md#worker-bridge).

## Documentation

- [Tools, routing and configuration](docs/agents-jobs.md)
- [Contribution and CI rules](CONTRIBUTING.md)
- [Security policy](SECURITY.md)

## License and attribution

MIT License; see [LICENSE](LICENSE). Derived from Taras Trishchuk's [codex-mcp-tool](https://github.com/x51xxx/codex-mcp-tool) and [antigravity-mcp-server](https://github.com/x51xxx/antigravity-mcp-server), with upstream copyright notices preserved in [LICENSE](LICENSE).
