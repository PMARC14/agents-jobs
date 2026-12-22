import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { JobMeta } from './connector.js';
import { JobError } from './errors.js';
import { runCommand } from './proc.js';
import { safeGitArgs, safeGitEnv } from './worktree.js';

export const MAX_OWNED_PATHS = 50;

export const DEFAULT_CASE_INSENSITIVE =
  process.platform === 'win32' || process.platform === 'darwin';

// Brackets and braces are legal in file names (`[id].tsx`).
const GLOB_CHARS = /[*?]/;
const DRIVE_PREFIX = /^[a-zA-Z]:/;
const CONTROL_CHARS = /[\0\r\n]/;

/**
 * Validates and normalizes one repository-relative path for `ownedPaths`.
 * Rejects empty strings, control characters, globs, absolute paths and `..` segments.
 * Normalizes separators to `/` and collapses redundant slashes and `.` segments; `.` means the whole repository.
 */
export function normalizeOwnedPath(raw: string): string {
  if (typeof raw !== 'string')
    throw new JobError('invalid_arguments', 'ownedPaths entries must be strings');
  if (raw.trim().length === 0)
    throw new JobError('invalid_arguments', 'ownedPaths entries must not be empty');
  if (CONTROL_CHARS.test(raw))
    throw new JobError(
      'invalid_arguments',
      `ownedPaths entry contains invalid control characters: ${JSON.stringify(raw)}`
    );
  if (GLOB_CHARS.test(raw))
    throw new JobError('invalid_arguments', `ownedPaths does not allow glob patterns: ${raw}`);
  if (DRIVE_PREFIX.test(raw) || raw.startsWith('/') || raw.startsWith('\\'))
    throw new JobError(
      'invalid_arguments',
      `ownedPaths must be relative to the repository root, not absolute: ${raw}`
    );
  const parts = raw.replace(/\\/g, '/').split('/');
  const segments: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..')
      throw new JobError(
        'invalid_arguments',
        `ownedPaths must not escape the repository with '..': ${raw}`
      );
    segments.push(part);
  }
  return segments.length ? segments.join('/') : '.';
}

/** Validates, normalizes and deduplicates an `ownedPaths` list. Empty list returns `undefined`. */
export function normalizeOwnedPaths(
  paths: readonly string[],
  caseInsensitive = DEFAULT_CASE_INSENSITIVE
): string[] | undefined {
  if (!Array.isArray(paths))
    throw new JobError('invalid_arguments', 'ownedPaths must be an array of strings');
  if (paths.length > MAX_OWNED_PATHS)
    throw new JobError(
      'invalid_arguments',
      `ownedPaths accepts at most ${MAX_OWNED_PATHS} entries`
    );
  if (paths.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of paths) {
    const normalized = normalizeOwnedPath(entry);
    const key = caseInsensitive ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

/** True when two normalized repo-relative paths are equal or one is a whole-segment prefix of the other. */
export function pathsOverlap(
  a: string,
  b: string,
  caseInsensitive = DEFAULT_CASE_INSENSITIVE
): boolean {
  const normA = caseInsensitive ? a.toLowerCase() : a;
  const normB = caseInsensitive ? b.toLowerCase() : b;
  if (normA === '.' || normB === '.') return true;
  if (normA === normB) return true;
  return normA.startsWith(`${normB}/`) || normB.startsWith(`${normA}/`);
}

export interface PathOverlap {
  requested: string;
  existing: string;
}

export function findPathOverlaps(
  requested: readonly string[],
  existing: readonly string[],
  caseInsensitive = DEFAULT_CASE_INSENSITIVE
): PathOverlap[] {
  const overlaps: PathOverlap[] = [];
  const seen = new Set<string>();
  for (const a of requested) {
    for (const b of existing) {
      if (!pathsOverlap(a, b, caseInsensitive)) continue;
      const key = `${a}\0${b}`;
      if (seen.has(key)) continue;
      seen.add(key);
      overlaps.push({ requested: a, existing: b });
    }
  }
  return overlaps;
}

/** Live jobs that hold their declared `ownedPaths`: queued, running, paused that can still resume, or reserved. */
export function holdsOwnedPaths(
  job: Pick<JobMeta, 'state' | 'reserved' | 'pauseCleared'>
): boolean {
  if (job.reserved) return true;
  if (job.state === 'queued' || job.state === 'running') return true;
  if (job.state === 'paused' && !job.pauseCleared) return true;
  return false;
}

/** Canonical repository path for equality checks (resolves symlinks/junctions; lowercases on Windows/macOS). */
export function canonicalRepoPath(
  path: string,
  caseInsensitive = DEFAULT_CASE_INSENSITIVE
): string {
  const abs = resolve(path);
  let real = abs;
  try {
    real = realpathSync.native ? realpathSync.native(abs) : realpathSync(abs);
  } catch {
    /* Path may not exist on disk (e.g. a synthetic record); fall back to resolve(). */
  }
  return caseInsensitive ? real.toLowerCase() : real;
}

export function sameRepo(
  a: string | undefined,
  b: string | undefined,
  caseInsensitive = DEFAULT_CASE_INSENSITIVE
): boolean {
  if (!a || !b) return false;
  return (caseInsensitive ? a.toLowerCase() : a) === (caseInsensitive ? b.toLowerCase() : b);
}

/** Resolves the canonical git common directory for `cwd`. Run before taking the scheduler lock. */
export async function resolveGitCommonDir(
  cwd: string,
  home: string,
  caseInsensitive = DEFAULT_CASE_INSENSITIVE
): Promise<string> {
  const absCwd = resolve(cwd);
  let dirOk = false;
  try {
    dirOk = statSync(absCwd).isDirectory();
  } catch {
    dirOk = false;
  }
  if (!dirOk)
    throw new JobError(
      'invalid_arguments',
      `ownedPaths requires an existing git repository directory: ${cwd}`
    );
  let raw: string;
  try {
    raw = (
      await runCommand(
        'git',
        [...safeGitArgs(home), 'rev-parse', '--git-common-dir'],
        absCwd,
        15_000,
        safeGitEnv()
      )
    ).trim();
  } catch (error) {
    const detail = error instanceof Error ? error.message.trim() : String(error);
    throw new JobError(
      'invalid_arguments',
      `Could not determine git repository for ownedPaths in ${cwd}${detail ? `: ${detail}` : ''}`
    );
  }
  if (!raw)
    throw new JobError(
      'invalid_arguments',
      `Could not determine git repository for ownedPaths in ${cwd}`
    );
  return canonicalRepoPath(resolve(absCwd, raw), caseInsensitive);
}

function formatOverlap({ requested, existing }: PathOverlap, caseInsensitive: boolean): string {
  const same = caseInsensitive
    ? requested.toLowerCase() === existing.toLowerCase()
    : requested === existing;
  return same ? requested : `${requested} (overlaps ${existing})`;
}

/** Throws `JobError('path_busy', ...)` when any live job in the same repo overlaps `requested`. */
export function assertPathsFree(
  jobs: readonly JobMeta[],
  repo: string,
  requested: readonly string[],
  excludeIds: ReadonlySet<string> = new Set(),
  caseInsensitive = DEFAULT_CASE_INSENSITIVE
): void {
  if (!requested.length) return;
  for (const other of jobs) {
    if (excludeIds.has(other.id)) continue;
    if (!holdsOwnedPaths(other)) continue;
    if (!other.ownedPaths?.length || !sameRepo(other.ownedPathsRepo, repo, caseInsensitive))
      continue;
    const overlaps = findPathOverlaps(requested, other.ownedPaths, caseInsensitive);
    if (!overlaps.length) continue;
    const label = other.label ? ` (${other.label})` : '';
    const listed = overlaps.slice(0, 10).map(item => formatOverlap(item, caseInsensitive));
    const suffix = overlaps.length > 10 ? `, +${overlaps.length - 10} more` : '';
    throw new JobError(
      'path_busy',
      `Owned paths overlap live job ${other.id}${label}: ${listed.join(', ')}${suffix}`
    );
  }
}
