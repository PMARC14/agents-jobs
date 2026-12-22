# Repository instructions

`agents-jobs` is a TypeScript ESM MCP server for Codex, agy and Claude background workers. Shared behavior lives in `src/jobs`; adapters live in `src/connectors`.

- Use two-space indentation, single quotes and `.js` import extensions.
- Add a connector folder and an entry in `src/connectors/index.ts`. Keep the `agent_*` management tool schemas shared; each `<p>_agent` launch schema is built per connector from its `unsupportedOptions` (`src/jobs/tools.ts`).
- Keep Windows process creation behind audited hidden-window paths in `src/jobs/proc.ts`.
- Run `npm run lint` and `npm run format:check`. `npm test` builds the server and runs the fake-worker suite through `scripts/test-run.mjs`. Run one suite at a time except for deliberate load tests.
- For `plugins/`, run `npm run test:plugins` and `claude plugin validate plugins/<name> --profile directory --strict`; bump the plugin version and `VERSION` in `hooks/register.tsx` for any change outside README and tests.
- Update `docs/agents-jobs.md` when behavior changes; keep each rule in one place.
- Work in isolated worktrees from `origin/main` except during authorized local installation. Unlink any `node_modules` junction before removing a temporary worktree.
- Do not commit or push unless explicitly instructed. Never commit directly to `main`.
- Land changes by pull request with a review; maintainers merge. PRs squash-merge.
- A running server loads `dist`: after a merge, rebuild (`npm run build`), restart the MCP client, and reinstall the agy hook (`bash scripts/install-agy-hooks.sh`) when its shim changes.
- When Codex, agy, Claude Code or an MCP client updates, follow [docs/cli-updates.md](docs/cli-updates.md): smoke-test, fix the affected parser or builder with fixtures, then bump the verified versions.

See [ROADMAP.md](ROADMAP.md) for open gaps and planned work.
