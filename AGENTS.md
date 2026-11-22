# Repository instructions

`agents-jobs` is a TypeScript ESM MCP server for Codex and agy background workers. Shared behavior lives in `src/jobs`; adapters live in `src/connectors`.

- Use two-space indentation, single quotes and `.js` import extensions.
- Add a connector folder and an entry in `src/connectors/index.ts`. Keep one shared tool schema.
- Keep Windows process creation behind audited hidden-window paths in `src/jobs/proc.ts`.
- Run `npm test` sequentially for the build and fake-worker suite. Use concurrent runs for deliberate load tests. Run `npm run lint` to type-check.
- Update `docs/agents-jobs.md` when behavior changes; keep each rule in one place.
- Work in isolated worktrees from `origin/main` except during authorized local installation. Unlink any `node_modules` junction before removing a temporary worktree.
- Do not commit or push unless explicitly instructed. Never commit directly to `main`.

See [HANDOFF.md](HANDOFF.md) for current state, remaining gates and next work.
