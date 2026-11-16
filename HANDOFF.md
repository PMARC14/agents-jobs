# Handoff: agents-jobs

The retained Argon code findings are corrected and the Node 26 dependency audit is clean. Local serial and paired-load validation pass.
Installation status and the ready-to-paste Claude prompt are maintained in the shared [Claude handoff](https://github.com/PMARC14/multi-agent/blob/main/docs/CLAUDE-HANDOFF.md).

## Current state

- Permanent checkout: `C:/Users/pmadd/Git/agents-jobs`, `main`; its `dist` is live. Build only in an isolated worktree except during an authorized installation.
- Runtime: [`.nvmrc`](.nvmrc), with matching package engine requirements and Node typings. CI remains Windows-only, weekly/manual with lightweight PR checks: [policy](README.md#ci).
- Behavior: [background agents](docs/agents-jobs.md). Original [Argon report](docs/reviews/2026-11-15-argon-review.md) and [fix dispositions](docs/reviews/2026-11-16-argon-followups.md).
- Companion setup and proposed future work: [hardening and rollout](https://github.com/PMARC14/multi-agent/blob/main/docs/proposals/2026-11-16-hardening-and-rollout.md).

## Validation

- Node 26.13.1 lint and serial suite: 513/513 passed. Two concurrent final-build suites: 513/513 each.
- `npm audit`: zero advisories, including development dependencies.
- Matching-build smoke, installation paths and client restart verification belong in the shared Claude handoff.
- Earlier hosted Windows tests passed 503/503. The subsequent package job was blocked before receiving a runner by account billing/spending settings. Packaging now shares the test runner and passed locally; a green consolidated hosted run remains unverified.

## Remaining gates

1. Verify the real post-restart Claude UI task wake, question/answer and relay continuation using the shared handoff prompt.
2. Resolve GitHub account billing/spending outside repository code, then obtain a green Windows workflow. Do not increase spending automatically.
3. Follow the proposal for clean-machine/rollback, signed-out profiles, standby transitions and later Linux/macOS testing. Other-platform CI stays disabled until requested.
4. Review and prototype supervisor confinement/account contracts before implementing or advertising them. Trusted execution remains unsandboxed.

## Working rules

- Start future fixes from current `origin/main`; use branches and PRs under AGENTS.md.
- Run full suites sequentially except for deliberate paired-load experiments. Use a bounded hold for long local validation.
- Retained original load evidence is in `C:/Users/pmadd/Git/agents-jobs.worktrees/handoff-review-2026-11-14/.test-tmp`. Its dependency directory is a junction; unlink it before worktree removal.
- Use installers for home configuration. Keep active jobs idle before replacing the live build; restart clients afterward.
