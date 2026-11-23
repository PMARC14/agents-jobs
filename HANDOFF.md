# Agents-jobs handoff

The installed build reports connector login and CLI state through `health`. See the [server reference](docs/agents-jobs.md) for current behavior.

## In flight (2026-11-22)

Collect each job with `agent_collect { jobId, remove: "worktree+branch" }`, apply the patch on a `wip/` branch, run `npm test` sequentially, then merge by PR. Briefs live in `~/.claude/briefs/`.

| Job | Model | Work | Brief |
| --- | --- | --- | --- |
| `c91ade54` (done, stored) | agy Neon high | Fixes for the 15 review findings, the hourly launch cap (`maxLaunchesPerHour`, default 40) and agy steering (`delivered: "resume-after-stop"`). Stored unreviewed on branch `wip/neon-review-fixes` (pushed); the worker's report is in `~/.claude/briefs/agents-jobs/neon-review-fixes-report.md`. Its suite passed 555/555 at `--test-concurrency=3`; default concurrency hit Windows `processStartTime` timeout flakes. Next: review the diff, run `npm test`, merge by PR, then document the behaviour changes listed in the report | `agents-jobs/fix-neon-review.md` |
| `fcce774a-ca80-4884-8aae-b1e1381ff312` (done) | agy Argon high | Review of the private Claude setup and an agy parity plan, including Claude connector notes. Result in `~/.claude/briefs/agy-parity/argon-review-2026-11-22.md`; unverified, needs owner approval before any change | `agy-parity/review-argon.md` |

After both land: update docs for the new behaviour, rebuild with no jobs running, rerun the agy installers if hooks changed, run `health` and `node scripts/smoke.mjs --full --require codex,agy`, then restart Claude.

## Remaining gates

1. After the next Claude restart, call `health` and check each connector's `state` and the top-level `summary`. The maintainer checks superseded history and pending-input suppression in the UI.
2. Resolve GitHub billing and verify a green Windows workflow at month end. See the [CI policy](CONTRIBUTING.md#ci).
3. Test install and rollback on a clean machine. On a signed-out profile, confirm that `health` reports `needs_login` and that quota probes leave a working login intact. The companion setup's wake-hold skill covers standby.
4. Follow the companion setup's native-first boundary design. First, test whether Codex `trusted` can use Codex's Windows sandbox.

## Next work

1. Pass an allowlisted environment to workers.
2. Suppress hooks, filters, sparse checkout and lazy fetch when creating worktrees. Harden patch collection against a worker-owned `.git`.
3. Cap launches per hour.
4. Add a Claude connector (`claude -p` headless workers with stream-json, session resume and a permission mode per job mode) so agy can orchestrate and delegate to Claude. A design note is pending from the agy parity review.
5. Add a read-only patch viewer, role presets and a PR feedback loop.
