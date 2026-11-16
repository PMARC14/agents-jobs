# agents-jobs

One stdio MCP server, named `agents`, that runs persistent Codex and agy background jobs across a shared queue, job store and Git worktree manager.

## Requirements

- Node.js `>=26.13.1` (pinned in [`.nvmrc`](.nvmrc))
- Git (for isolated worktrees and patch collection)
- One or both supported CLIs installed and authenticated (`codex` and/or `agy`); a missing CLI returns launch errors for its connector while the other connector operates
- Bash (Git Bash on Windows) to run the optional agy bridge and hook installers

## Install

```sh
git clone https://github.com/PMARC14/agents-jobs.git
cd agents-jobs
npm ci
npm run build
```

Verify locally with `npm run lint` and `npm test`.

## Register

Add the built server to your MCP client configuration using an absolute path to `dist/index.js` (see [`.mcp.json.example`](.mcp.json.example)):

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

- **Agy worker questions:** run `bash scripts/install-agy-bridge.sh` once after building (`--uninstall` removes it; Codex configures the bridge per job).
- **Agy approvals (experimental):** run `bash scripts/install-agy-hooks.sh` after building if you use `approvals: "on-request"` with agy; see [Agy approval hook](docs/agents-jobs.md#agy-approval-hook). Use Codex for approval-dependent work.
- **Standalone or companion setup:** works standalone with any MCP client, or alongside an optional companion setup for shared worker instructions and orchestration conventions.

## Tools

| Tool | Purpose |
| --- | --- |
| `codex_agent`, `agy_agent` | Launch a background job (`prompt` or `promptFile`, absolute `cwd`, optional `worktree`, `mode`, `model`, `effort`) |
| `codex_usage`, `agy_usage` | Read cached quota snapshots, reset times and advisory pool scheduling |
| `agent_status`, `agent_list` | Inspect single-job status or list recent/live jobs across connectors |
| `agent_follow`, `agent_result` | Wait for the next event or collect final output and diagnostics |
| `agent_message`, `agent_resume`, `agent_answer` | Steer a running job, resume a stopped session, or answer questions and approvals |
| `agent_read`, `agent_retry`, `agent_collect`, `agent_stop` | Page artifacts, retry failed/paused work, export patches/clean worktrees, or stop a job |
| `health`, `selftest`, `debug_log` | Check connector health, run isolated stdio self-tests, or read redacted traffic logs |

See [docs/agents-jobs.md](docs/agents-jobs.md) for full tool contracts, launch settings, MCP tasks, quota pauses, hand-offs and smoke tests, and [CONTRIBUTING.md](CONTRIBUTING.md) for contribution rules.

## Security

Default `mode` is `read` (sandboxed/plan) and `write` keeps CLI workspace sandboxing. `trusted` (agy `accept-edits` without CLI sandboxing for Windows MSYS2/Git Bash compatibility) and `full` (permission and sandbox bypass) both run unsandboxed. See [SECURITY.md](SECURITY.md) for supported versions and vulnerability reporting.

## CI

Pull requests changing code or tooling run `lint`, `build` and `npm pack --dry-run` on `windows-latest`. Full `npm test` and package validation run weekly (Monday 04:17 UTC) and manually via **Actions -> CI -> Run workflow**. Pushes and docs-only PRs skip CI; Linux and macOS jobs are disabled until requested.

## License and attribution

MIT License; see [LICENSE](LICENSE). Derived from Taras Trishchuk's [codex-mcp-tool](https://github.com/x51xxx/codex-mcp-tool) and [antigravity-mcp-server](https://github.com/x51xxx/antigravity-mcp-server), with upstream copyright notices preserved in [LICENSE](LICENSE).
