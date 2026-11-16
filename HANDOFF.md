# Handoff: agents-jobs

Merged `main` (`60783be`; sister repo `multi-agent` `6b7e617`) was installed by Claude on 2026-11-16; installers ran and the doctor is clean. Neither repository has open PRs or issues.

## Current state

- Checkouts: `<home>/Git/agents-jobs` (`main`, live `dist`) and sister repo `<home>/Git/multi-agent`; shared verification steps live in [CLAUDE-HANDOFF.md](https://github.com/PMARC14/multi-agent/blob/main/docs/CLAUDE-HANDOFF.md).
- Runtime and CI: Node pinned in [`.nvmrc`](.nvmrc) with matching `engines` and typings; see [CI policy](README.md#ci).
- Behavior and validation: [background agents](docs/agents-jobs.md), [Argon report](docs/reviews/2026-11-15-argon-review.md) and [fix dispositions](docs/reviews/2026-11-16-argon-followups.md) (local suite, paired load and `npm audit` pass).
- Companion roadmap: [hardening and rollout](https://github.com/PMARC14/multi-agent/blob/main/docs/proposals/2026-11-16-hardening-and-rollout.md).

## Remaining gates

1. Live wake, question/answer, relay continuation and `smoke --full` (12/12) verified 2026-11-16; manual UI, notification and quota-display checks remain per [CLAUDE-HANDOFF.md](https://github.com/PMARC14/multi-agent/blob/main/HANDOFF.md#remaining-gates).
2. Resolve GitHub account billing (blocking hosted CI until after November 2026), then obtain a green Windows workflow; do not increase spending automatically or enable Linux/macOS CI unless requested.
3. Complete items in [hardening and rollout](https://github.com/PMARC14/multi-agent/blob/main/docs/proposals/2026-11-16-hardening-and-rollout.md).
4. Review and prototype supervisor confinement and account contracts before implementation; `trusted` execution runs unsandboxed.

## Working rules

- Build and test in isolated worktrees from current `origin/main` (except during authorized live installation); commit and PR per [AGENTS.md](AGENTS.md).
- Run full suites sequentially except for deliberate paired-load experiments; use a bounded hold for long local validation.
- Keep active jobs idle before replacing permanent `dist`; use installers for home configuration and restart clients afterward.
- Retained load evidence lives in `<home>/Git/agents-jobs.worktrees/handoff-review-2026-11-14/.test-tmp`; unlink its `node_modules` junction before removing that worktree.
