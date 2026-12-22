# quota-band

A Claude Code mod for [agents-jobs](../../README.md): one dim line in the band above the prompt with Codex and agy (Antigravity) quota and active jobs.

```
codex 5h 12% · wk 39% │ agy gem 5h 0% · wk 4% │ jobs 1▶
```

## Install

Requires Claude Code with mod support (v2.1.323 or later) and a built agents-jobs checkout (see [Install](../../README.md#install)).

```bash
claude plugin marketplace add PMARC14/agents-jobs   # or the path of your checkout
claude plugin install quota-band@agents-jobs
```

Run `/reload-plugins` or restart Claude Code to load it.

## What it shows

| Part | Meaning |
|---|---|
| `codex 5h · wk` | Codex 5-hour and weekly usage |
| `agy gem 5h · wk` | agy Gemini 5-hour and weekly usage (agy's Claude and GPT pool is hidden) |
| `jobs` | Retained active jobs: `▶` running, `⏳` queued, `⏸` paused, `?` waiting on an approval or answer |
| `↺` | That window reset after the last snapshot; the next refresh fills it in |
| `(12m ago)` | Snapshot over 15 minutes old |
| yellow | A shown window is at 80% or more |

## Behavior

- Reads `~/.agents-jobs/cache` and `~/.agents-jobs/jobs` every 3 minutes. It adds no probes and reads no credentials.
- Asks the server for a shared usage refresh (`node <entry> usage-refresh`) when a snapshot is missing or 5 minutes old. The server's machine-wide lock keeps several open chats to one probe.
- Shows `refresh failed: run agents-doctor` while refreshes fail, and `quota-band updated: run /reload-plugins` when the checkout holds a newer version than the loaded one.
- Leaves `statusLine` alone, so the footer keeps its hints.
- `/quota-band` hides or shows the line. Claude Code collapses the band with `Ctrl+X Ctrl+A`.

## Settings

| Setting | Default | Use |
|---|---|---|
| `AGENTS_JOBS_HOME` | `~/.agents-jobs` | Job store and usage cache |
| `AGENTS_JOBS_ENTRY` | `~/Git/agents-jobs/dist/index.js` | Server entry for refreshes and the update check |
| `~/.config/agent-ui/layout.json` | all three parts on | `"codex-quota"`, `"agy-quota"`, `"jobs"`: `"band"` or `"off"` |
| `~/.config/agent-ui/install.json` | none | Optional `nodePath` for refreshes (else `node` on `PATH`); `applyScript` enables `/ui-layout` |

## Development

```bash
npm run test:plugins   # from the repository root: version check and band tests
claude plugin test plugins/quota-band
```

Bump `version` in `.claude-plugin/plugin.json` and `VERSION` in `hooks/register.tsx` together for any change outside README and tests.
