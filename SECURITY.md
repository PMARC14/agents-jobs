# Security policy

Vulnerability reporting and execution-mode boundaries for `agents-jobs`.

## Reporting a vulnerability

Report suspected vulnerabilities through GitHub private vulnerability reporting on this repository rather than opening a public issue. Include reproduction steps, affected files or commits, and any proof-of-concept details.

## Supported versions

| Branch / Release | Supported |
| --- | --- |
| Latest `main` | Yes |
| Older commits and forks | No |

## Execution boundaries

- Default `mode` is `read` (sandboxed/plan); `write` keeps CLI workspace sandboxing.
- `trusted` runs agy `accept-edits` without CLI sandboxing (for Windows MSYS2/Git Bash compatibility); `full` bypasses permission checks and sandboxing. Both `trusted` and `full` run unsandboxed.
- Supervisor confinement and multi-account isolation are not implemented.
- Workers receive `AGENT_JOB_ID`, `AGENTS_JOBS_HOME` and inherited process environment variables unless isolated externally.
