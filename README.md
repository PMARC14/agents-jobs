# agents-jobs

`agents` is a stdio MCP server for persistent background jobs. Any MCP client (Claude Code, agy, Codex) can launch and manage workers on three connectors:

| Connector | Launch tool    | Usage tool     |
| --------- | -------------- | -------------- |
| Codex     | `codex_agent`  | `codex_usage`  |
| agy       | `agy_agent`    | `agy_usage`    |
| Claude    | `claude_agent` | `claude_usage` |

Shared tools manage any job by `jobId`: `agent_status`, `agent_result`, `agent_follow`, `agent_message` (steers or resumes), `agent_answer`, `agent_stop`, `agent_list`, `agent_read`, `agent_retry`, `agent_collect`, `agent_pr_feedback`. Also `health`, `selftest` and `debug_log`. Read-only `agents://jobs` MCP resources expose recent job status, final answers and patches (see [docs](docs/agents-jobs.md#resources)).

- Define [role presets](docs/agents-jobs.md#presets) in `config.json` under `presets` to reuse launch settings.
- Open the [read-only job viewer](docs/agents-jobs.md#job-viewer) as an MCP App or export HTML with `agent_collect` and `exportHtml: true`.
- List [view-only clients](docs/agents-jobs.md#store-and-configuration) in `readOnlyClients` to allow collection without removal.
- Grant workers [review access to selected jobs](docs/agents-jobs.md#worker-bridge) and track [parent and child jobs](docs/agents-jobs.md#child-jobs).
- Use the [PR feedback loop](docs/agents-jobs.md#pr-feedback-loop) to send review comments and failed checks back to the worker.

## Requirements

- Node.js `>=26.13.1` (pinned in [`.nvmrc`](.nvmrc))
- Git (for isolated worktrees and patch collection)
- At least one of `codex`, `agy` or `claude`, installed and signed in
- Bash (Git Bash on Windows) to run the optional agy bridge and hook installers
- Optional, for the sleep hold during jobs: `caffeinate` (macOS, built in) or `systemd-inhibit` (Linux with systemd). Windows needs nothing. Elsewhere the server logs a warning and runs without a hold; see [Store and configuration](docs/agents-jobs.md#store-and-configuration)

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

## First job

1. Register the server with your client (see above). For Claude Code:

   ```sh
   claude mcp add agents -- node <repo>/dist/index.js
   ```

2. Call `health` and confirm at least one connector is `ready`.
3. Launch a read-only job. Call `codex_agent`, `agy_agent` or `claude_agent` with:

   ```json
   { "prompt": "Summarize this repository in five bullets.", "cwd": "/absolute/path/to/a/repo" }
   ```

   The call returns a `jobId`. A client that is itself one of these CLIs does not see its own connector; use another one.

4. Call `agent_follow` with the `jobId` to wait for the job to stop, then `agent_result` to read its final text.

## Quota band for Claude Code

An optional Claude Code mod shows Codex and agy quota and active jobs in one line above the prompt, from this server's usage cache:

```sh
claude plugin marketplace add PMARC14/agents-jobs
claude plugin install quota-band@agents-jobs
```

See [plugins/quota-band](plugins/quota-band/README.md).

## Modes and safety

- `mode` defaults to `read` and `approvals` to `never`. Request more access explicitly.
- `trusted` and `full` run workers on the host with no sandbox. `full` also skips permission checks.
- Claude has no OS sandbox, so Claude `write` is unsandboxed and behaves as `trusted`.
- `verify` commands run on the host, not in a worker sandbox.
- Workers get an allowlisted environment, not the server's full environment.
- `AGENTS_JOBS_HOME` must be a dedicated directory.

See [Execution modes](docs/agents-jobs.md#execution-modes) for what each mode allows.

## Uninstall

1. Remove the server from your client, for example `claude mcp remove agents`, or delete the `agents` entry from its MCP config.
2. If you installed the agy bridge or hooks, run `bash scripts/install-agy-bridge.sh --uninstall` and `bash scripts/install-agy-hooks.sh --uninstall`. They remove only their own entries from the agy config and delete the hook shim. The shim lives in `~/.agents-jobs/hooks` even when `AGENTS_JOBS_HOME` is set, so remove that folder too if you set a custom home.
3. Optionally delete the state folder (`~/.agents-jobs`, or `AGENTS_JOBS_HOME` if set) and leftover job worktrees (`git worktree list`, then `git worktree remove`).

## Documentation

- [Tools, routing and configuration](docs/agents-jobs.md)
- [Quota band plugin](plugins/quota-band/README.md)
- [Contribution and CI rules](CONTRIBUTING.md)
- [Development cleanup](docs/development-cleanup.md)
- [Security policy](SECURITY.md)
- [Roadmap](ROADMAP.md)

## License and attribution

MIT License; see [LICENSE](LICENSE). Derived from Taras Trishchuk's [codex-mcp-tool](https://github.com/x51xxx/codex-mcp-tool) and [antigravity-mcp-server](https://github.com/x51xxx/antigravity-mcp-server), with upstream copyright notices preserved in [LICENSE](LICENSE).
