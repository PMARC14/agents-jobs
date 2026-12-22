# Keeping up with CLI updates

agents-jobs drives three fast-moving CLIs (Codex, agy and Claude Code) and talks to MCP clients that change too. Most breakage comes from a CLI changing an undocumented output format or a protocol detail, not from this code. This page is the routine for catching and fixing that, written so an AI agent can follow it.

## When to run it

- After any of the CLIs or an MCP client (Claude Code, Codex, agy) updates. All three auto-update.
- Before a release.
- When the smoke suite, `health`, `<p>_usage` or job wakes start failing without a code change.

## Routine

1. **Record versions.** Run `codex --version`, `agy --version` and `claude --version`, and compare them with the [verified versions](agents-jobs.md#runtime-and-routing).
2. **Run the smoke suite** from a checkout with a built `dist` (`node scripts/smoke.mjs`; add `--only <connector>` to narrow it, and `--full` for steering and resume). It uses real CLIs and a little quota, in a temporary home. Delete the `agents-jobs-smoke-*` folder it keeps under the temp directory afterwards. For Codex MCP client updates, also run the [Codex orchestrator smoke](#codex-orchestrator-smoke).
3. **Check the surfaces below** for any connector whose smoke step failed, or whose release notes mention a changed area.
4. **Fix and pin:** update the parser or builder, then add the new output to the connector's `fixtures/` with synthetic values (no real session ids, usage numbers or time zones), plus a test for both the old and the new format when the old one may still be in use.
5. **Update the record:** bump the verified-versions table only after the smoke suite passes for that connector, and add a CHANGELOG line naming the CLI version.

## Codex orchestrator smoke

Use a signed-in Codex CLI session and the [Codex registration and polling recipe](agents-jobs.md#codex-as-orchestrator). To keep your Codex config unchanged, attach the server for one session with `codex -c 'mcp_servers.agents.command="node"' -c 'mcp_servers.agents.args=["/absolute/path/to/agents-jobs/dist/index.js"]'`. Add `-c 'mcp_servers.agents.env={AGENTS_JOBS_SHOW_SELF_CONNECTOR="1"}'` for the opt-in check. Record the Codex version and the MCP dialect from `debug_log`.

- **Default visibility.** Check that `health.client` identifies Codex and lists `codex_agent` and `codex_usage` as hidden. Check that those tools are absent and the other connectors and shared tools are listed.
- **Question.** From Codex, launch a `read` job on a signed-in Claude or agy connector with its worker bridge available. Ask it to call `ask_orchestrator` with “Which colour?” and reply with the answer it receives. Check that launch returns a `jobId` and a follow surfaces the question.
- **Bounded follow.** Leave the reported question unanswered for one more follow. With the recipe's wait limit, check that the call returns `timedOut: true` before Codex's tool timeout and the question is still pending.
- **Answer and result.** Read the current question in status, answer `blue` using the recipe, and follow to a stop. Check that `agent_result` shows `state: completed` and final text `blue`.
- **Opt-in visibility.** Enable own-connector visibility and start a fresh Codex session. Check that `health.client` still identifies Codex, both Codex tools are listed, and `codex_agent` can complete a short `read` job.

## Surfaces that depend on CLI behavior

| Connector   | Surface                                                                             | Code                                                               | Breaks when                                                                                                               |
| ----------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Codex       | app-server JSON-RPC (threads, turns, steering, approvals, elicitation, rate limits) | `src/connectors/codex/codexAppServer.ts`, `codexElicitation.ts`    | method or notification names, params or event order change                                                                |
| Codex       | `exec --json` stream                                                                | `src/connectors/codex/codex.ts`                                    | event types or fields change                                                                                              |
| Codex       | MCP server listing, model catalog, version                                          | `codex.ts`, `versionDetection.ts`, `binaryResolver.ts`             | `codex mcp list` output, model ids or install layout change                                                               |
| Codex       | usage (`account/rateLimits/read`, session-log `rate_limits`)                        | `src/connectors/codex/codexUsage.ts`                               | window names or shapes change                                                                                             |
| agy         | headless print mode, plan mode, permissions and `--settings` rules                  | `src/connectors/agy/agyCommandBuilder.ts`, `agy.ts`                | flags, modes or permission rule syntax change                                                                             |
| agy         | stream output, tool steps, conversation files                                       | `agy.ts`, `fixtures/`                                              | event shapes or the conversation layout under `~/.gemini/antigravity-cli` change                                          |
| agy         | PreToolUse hook payload and decisions                                               | `src/hooks/agy-pretool.ts`, `agy-policy.ts`, `agy-registration.ts` | payload fields, decision values or hook config format change                                                              |
| agy         | `/usage` JSON and model list                                                        | `agyUsage.ts`, `modelList.ts`                                      | group names, windows or model ids change                                                                                  |
| agy         | auto-updater                                                                        | `AGY_CLI_DISABLE_AUTO_UPDATE` in spawn env                         | the accepted value changes (agy 1.5.23 started requiring the literal `true`)                                              |
| Claude Code | `-p` stream-json and input stream                                                   | `src/connectors/claude/claudeParse.ts`, `claudeCommandBuilder.ts`  | message types change; for example, a synthetic `result` for a leftover background task (`origin.kind: task-notification`) |
| Claude Code | `/usage` text                                                                       | `claudeParse.ts` (`parseClaudeUsageText`)                          | line format changes (2.1.347 added `· 12m of 5h ·` before `resets`)                                                       |
| Claude Code | allowed tools, permission modes, `--permission-prompt-tool`                         | `claudeCommandBuilder.ts`, `constants.ts`                          | flag names or tool names change                                                                                           |
| All clients | MCP handshake and Tasks negotiation                                                 | `src/server/mcp-tasks.ts`, `src/server/index.ts`                   | a client adopts a newer protocol revision (Claude Code 2.1.347 probes `server/discover`, `initialize` after ~3 s)         |

For agy catalog changes, compare both columns of `agy models` with the examples and offline IDs in `src/connectors/agy`. Check defaults, effort suffixes, quota groups, health fallback and short names in `src/jobs/watch.ts`. Test a configured ID outside the offline catalog.

## Rules for fixes

- Prefer tolerant parsing: skip unknown fields and segments instead of failing, and fail open to "unknown" rather than guessing (for example, a reset time that can't be read is omitted, not invented).
- Keep the previous format working until the old CLI version is gone from the verified table.
- Never point real configs or tests at a user's home; the smoke suite and tests use temporary homes.
- If an update changes a protocol (MCP revision, Codex app-server), check the spec or the CLI's release notes, not only the observed output.

See [Smoke suite](agents-jobs.md#smoke-suite) for flags and [Update a live installation](agents-jobs.md#update-a-live-installation) for rebuilding after a fix.
