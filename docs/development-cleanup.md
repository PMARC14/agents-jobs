# Development cleanup

Run this checklist after a development cycle on `agents-jobs`, once its pull requests are merged. Commands are Git Bash unless marked PowerShell. Run them from the main checkout (`~/Git/agents-jobs`) unless a step says otherwise.

## Contents

- [Worktrees](#worktrees)
- [Branches](#branches)
- [Test and review folders](#test-and-review-folders)
- [Stale launchers](#stale-launchers)
- [Old test and review jobs](#old-test-and-review-jobs)
- [Locked folders after a reboot](#locked-folders-after-a-reboot)
- [Wake holds](#wake-holds)
- [Scratch and research files](#scratch-and-research-files)
- [agy hooks](#agy-hooks)
- [Verify](#verify)

## Worktrees

Worktrees live in `~/Git/agents-jobs.worktrees/<topic>`. Their `node_modules` is usually a junction to the main checkout's; unlink it first, so removing the worktree never reaches the main checkout's packages.

```bash
git worktree list
cmd //c rmdir "C:\\Users\\$USERNAME\\Git\\agents-jobs.worktrees\\<topic>\\node_modules"
git worktree remove ../agents-jobs.worktrees/<topic>
git worktree prune
```

`rmdir` without `/s` removes only the junction, never its target. If `git worktree remove` refuses because of untracked files, check them with `git -C ../agents-jobs.worktrees/<topic> status` before adding `--force`.

## Branches

Delete local branches already merged into `origin/main`. Pull requests squash-merge, so also delete branches whose pull request is merged.

```bash
git fetch --prune origin
git branch --merged origin/main | grep -vE '^\*|^\+|\bmain$' | xargs -r git branch -d
gh pr list --state merged --limit 50 --json headRefName --jq '.[].headRefName'
git branch -D <branch>                  # each merged branch from the list above
git push origin --delete <branch>       # if its remote branch still exists
```

Keep `wip/<topic>` branches named in `HANDOFF.md`.

## Test and review folders

`npm test` deletes its own run folder (`.test-tmp/run-*`, which holds the stores, `TEMP` and the launcher) on exit unless `AGENTS_JOBS_KEEP_TEST_TMP=1`. Interrupted runs, older runs and review runs leave folders behind.

```bash
for root in . ../agents-jobs.worktrees/*; do ls -d "$root"/.test-tmp "$root"/.review-* 2>/dev/null; done
rm -rf .test-tmp .review-*              # in each checkout listed, with no test run active
find "${TEMP:-/tmp}" -maxdepth 1 -name 'agents-jobs-test-*' -mtime +0 -exec rm -rf {} +
```

## Stale launchers

`~/.agents-jobs/bin` holds one `jobwrap-<hash>.exe` per launcher source version, and a `jobwrap-<hash>.blocked` verdict when an application-control policy refused it. Delete only files whose hash differs from the current source. Never delete the current launcher: under Smart App Control a new compile may be refused (see [Windows: Smart App Control](agents-jobs.md#windows-smart-app-control)).

```bash
current=$(node --input-type=module -e "const m = await import('./dist/jobs/jobobject.js'); console.log(m.jobWrapperHash())")
: "${current:?hash lookup failed; run this in a built checkout}"
echo "current launcher: jobwrap-$current.exe (keep it)"
find ~/.agents-jobs/bin -maxdepth 1 \( -name 'jobwrap-*.exe' -o -name 'jobwrap-*.blocked' \) ! -name "jobwrap-$current.*" -print
rm ~/.agents-jobs/bin/jobwrap-<old hash>.exe ~/.agents-jobs/bin/jobwrap-<old hash>.blocked   # each stale hash printed above
```

Run the hash command in the checkout the installed server runs (its `dist` is current). Delete only files from the printed list, by name; the list never includes the current hash. A running server keeps its launcher open; a locked file is in use, so leave it.

## Old test and review jobs

Do not delete job folders in `~/.agents-jobs/jobs` by hand: a running server may own them, and their task records and native sessions are pruned with them.

1. List jobs with `agent_list`, and stop any still running from the cycle with `agent_stop`.
2. Terminal jobs expire after `retention.terminalDays` (7 by default) at server start and hourly. To prune sooner, set `"retention": { "terminalDays": 1 }` in `~/.agents-jobs/config.json`, or start the server once with `AGENTS_JOBS_RETENTION_DAYS=1`, then restore the setting.

## Locked folders after a reboot

A folder that would not delete because a process held a file (a launcher, a worker, an editor) usually deletes after a reboot. Unlink any junction inside it first, then remove it:

```bash
cmd //c dir /al /s /b "C:\\path\\to\\folder"     # lists junctions; unlink each with cmd //c rmdir "<junction>"
cmd //c rmdir /s /q "C:\\path\\to\\folder"
```

If it is still locked, find the holder in PowerShell: `Get-Process | Where-Object { $_.Path -like 'C:\path\to\folder*' }`.

## Wake holds

Release the holds you started for the cycle, and check none remain:

```bash
bash ~/.claude/skills/hold/hold.sh status
bash ~/.claude/skills/hold/hold.sh release <label>
```

## Scratch and research files

Delete scratch scripts, experiment folders and decision files the cycle created outside the repo (for example probe scripts in a temp or scratchpad folder). Move research worth keeping to `~/Documents/Research`, and design rationale to [agents-jobs.reasoning.md](agents-jobs.reasoning.md).

```bash
git -C . status --short --ignored | grep -v node_modules
```

## agy hooks

If the cycle changed the hook shim or the hook installer, rebuild and reinstall after the merge:

```bash
git diff --stat <old main>..origin/main -- src/hooks scripts/install-agy-hooks.sh
npm run build
bash scripts/install-agy-hooks.sh
```

## Verify

```bash
git worktree list        # only the main checkout and worktrees still in use
git branch -a            # no merged branches left, local or remote
git status               # clean on main
```
