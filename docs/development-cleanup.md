# Development cleanup

Run each PowerShell block as a unit from the main checkout after the cycle's pull requests merge. Stop active tests first.

## Worktrees

Review `git worktree list`. Replace `topic` with the finished worktree's name. The block unlinks a `node_modules` junction without traversing its target and verifies removal before calling Git.

```powershell
& {
  git worktree list
  $tree = (Resolve-Path -LiteralPath '../agents-jobs.worktrees/topic' -ErrorAction Stop).Path
  $modules = Join-Path $tree 'node_modules'
  $link = Get-ChildItem -Force -LiteralPath $tree -ErrorAction Stop | Where-Object Name -eq 'node_modules'
  if ($link) {
    if ($link.LinkType -ne 'Junction') { throw 'Inspect node_modules manually' }
    [IO.Directory]::Delete($modules)
  }
  if (Get-ChildItem -Force -LiteralPath $tree -ErrorAction Stop | Where-Object Name -eq 'node_modules') {
    throw 'node_modules is still present'
  }
  git worktree remove -- "$tree"
}
```

If Git refuses removal, inspect the worktree for unsaved changes and untracked files. Resolve locks and rerun the checks after a reboot if needed. Keep the main checkout's packages.

## Branches

Use the same repository for GitHub CLI and `origin`. Replace `81` with one merged PR number. Run after removing its worktree. Only delete local and remote branches that still point at the merged PR's head commit. Keep `main` and every branch named in `HANDOFF.md`.

```powershell
& {
  $pr = gh pr view 81 --json state,baseRefName,isCrossRepository,headRefName,headRefOid | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or $pr.state -ne 'MERGED' -or $pr.baseRefName -ne 'main' -or $pr.isCrossRepository) {
    throw 'Expected a merged PR from this repository into main'
  }
  $name = $pr.headRefName
  $oid = $pr.headRefOid
  if (!$name -or $name -eq 'main' -or $oid -notmatch '^[0-9a-f]{40}$') { throw 'Protected or unknown branch' }
  if (Test-Path -LiteralPath HANDOFF.md) {
    if (Select-String -LiteralPath HANDOFF.md -SimpleMatch $name -ErrorAction Stop) { throw 'Named in HANDOFF.md' }
  }
  $ref = "refs/heads/$name"
  if ((git rev-parse --verify --quiet $ref) -eq $oid) { git branch -D -- "$name" }
  $remote = git ls-remote --heads origin $ref
  if ($LASTEXITCODE -eq 0 -and $remote -eq "$oid`t$ref") {
    git push "--force-with-lease=${ref}:$oid" origin ":$ref"
  }
}
```

## Stale launchers

Run in the installed server's checkout with its current `dist` and launcher environment. The block lists stale files for review. Delete only listed files, by exact name. Leave locked files and any launcher needed by another installation.

```powershell
& {
  $current = node --input-type=module -e "import { jobWrapperHash } from './dist/jobs/jobobject.js'; console.log(jobWrapperHash())"
  if ($LASTEXITCODE -ne 0 -or $current -isnot [string] -or $current -notmatch '^[0-9a-f]{8}$') {
    throw 'Cannot identify the installed launcher'
  }
  $bin = node --input-type=module -e "import { jobWrapperDir } from './dist/jobs/jobobject.js'; console.log(jobWrapperDir())"
  if ($LASTEXITCODE -ne 0 -or !$bin) { throw 'Cannot locate launcher folder' }
  Get-ChildItem -File -LiteralPath $bin | Where-Object {
    $_.Name -match '^jobwrap-([0-9a-f]{8})\.(exe|blocked)$' -and $Matches[1] -ne $current
  } | Select-Object -ExpandProperty FullName
}
```

Keep the current launcher and all temporary compiler files. See [Windows application control](agents-jobs.md#windows-smart-app-control).

## Test and review folders

The test runner removes its own `aj-*` directory under `os.tmpdir()` on normal exit unless `AGENTS_JOBS_KEEP_TEST_TMP=1`. Inspect leftovers from interrupted tests, review folders and scratch scripts. Remove only directories you created and have verified are inactive and free of junctions. Move useful research to `~/Documents/Research` and design rationale to [agents-jobs.reasoning.md](agents-jobs.reasoning.md).

## Old jobs and wake holds

List jobs with `agent_list`. Stop finished experiments with `agent_stop`. Leave job directories to retention pruning, which runs at startup and hourly. Release only the wake holds you started and check their status.

## Verify

Follow [Update a live installation](agents-jobs.md#update-a-live-installation) for the build and agy hooks. Check the remaining worktrees, branches and working tree.

```powershell
git worktree list
git branch -a
git status
```
