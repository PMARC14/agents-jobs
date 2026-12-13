Fixtures for the claude connector parser (Claude Code 2.1.331, shape captured 2026-11-24; values synthetic).

- claude-turn.ndjson is one stream-json turn: system/init, assistant, rate_limit_event (allowed), result/success. Shapes only, with synthetic ids and numbers, with the init line trimmed to the keys the parser reads (the real line also has tools, mcp_servers, cwd, and more).
- claude-rate-limit-rejected.json and claude-rate-limit-warning.json are the live rate_limit_event line with `status` changed to `rejected` / `allowed_warning` (five_hour window carries the status). A real rejection has not been captured yet; replace when one is.
- claude-usage.txt is the `result` text of `claude -p /usage --no-session-persistence --output-format json`, shortened after the second window line. claude-usage-session-only.txt drops the weekly line.
- claude-resume-notification.ndjson is a trimmed resumed run (fake cwd and ids): a `task_notification` (`unfinished_at_resume`), a synthetic `result` with `origin.kind: task-notification` and `num_turns: 0`, then the real turn, which ends mid-stream with no `result` (the CLI exited 0 after stdin closed).
