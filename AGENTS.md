# Repository instructions

`agents-jobs` is a TypeScript ESM MCP server for Codex and agy background workers. Shared behavior lives in `src/jobs`; adapters live in `src/connectors`.

- Use two-space indentation, single quotes and `.js` import extensions.
- Add a connector folder and an entry in `src/connectors/index.ts`; keep one shared tool schema.
- Keep Windows process creation behind audited hidden-window paths in `src/jobs/proc.ts`.
- Run `npm test` for the build and fake-worker suite; `npm run lint` type-checks.
- Update `docs/agents-jobs.md` when behavior changes; keep each rule in one place.
- Do not commit or push unless explicitly instructed.

See [HANDOFF.md](HANDOFF.md) for current state, remaining gates and working rules.
