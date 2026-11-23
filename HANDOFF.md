# Agents-jobs handoff

The installed build reports connector login and CLI state through `health`. See the [server reference](docs/agents-jobs.md) for current behavior.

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
