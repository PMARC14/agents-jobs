import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { basename, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path';
import { runInNewContext } from 'node:vm';
import { z } from 'zod';
import { SKIP_DIRS, isPrivateRoot } from '../connectors/agy/fileMap.js';

const DEFAULT_RESULTS = 100;
const MAX_RESULTS = 500;
const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_OUTPUT_BYTES = 64 * 1024;
/** The longest footer formatSearch appends, reserved inside the output budget. */
const FOOTER_BYTES = Buffer.byteLength('\ntruncated: false');
const MAX_LINE_CHARS = 500;
const TIMEOUT_MS = 10000;

export const searchSchema = z.object({
  pattern: z.string().min(1).max(1000),
  path: z.string().max(4000).optional(),
  glob: z.string().min(1).max(500).optional(),
  maxResults: z.number().int().positive().default(DEFAULT_RESULTS),
});

export interface SearchResult {
  /** `path:line: text`, with paths relative to the searched root and `/` separators. */
  matches: string[];
  /** True when a result, byte or time cap stopped the search early. */
  truncated: boolean;
}

const WINDOWS = process.platform === 'win32';
// NTFS ignores case and strips trailing dots and spaces, so `.GIT.` and `Node_Modules ` name the skipped folders.
const key = (name: string) => (WINDOWS ? name.replace(/[. ]+$/, '').toLowerCase() : name);
const SKIPPED = new Set([...SKIP_DIRS].map(key));
const isSkipped = (name: string) => SKIPPED.has(key(name));

const escapes = (child: string) =>
  child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child);

/**
 * The folder or file to search, as segments below the real root. Rejects anything outside `cwd`
 * before touching it, then any segment that is a symlink or junction.
 */
function target(cwd: string, root: string, path: string): string[] {
  // An absolute path may name the working folder either as given or fully resolved.
  let child = relative(resolve(cwd), resolve(cwd, path));
  if (escapes(child)) child = relative(root, resolve(root, path));
  if (escapes(child)) throw new Error(`path is outside the working folder: ${path}`);
  const segments = child ? child.split(sep) : [];
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      // Windows may refuse a skipped folder's alias (`.git.`) as missing; say why instead.
      if (isSkipped(segment))
        throw new Error(`path is in a folder that is never searched: ${segment}`);
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`path goes through a symlink or junction: ${path}`);
  }
  return segments;
}

/**
 * Reads a regular file under `root`, or returns undefined. A folder on the way can be swapped for a junction or
 * symlink between listing and reading, so the opened file must be the one at its real path inside `root`.
 */
export function readInside(root: string, file: string): string | undefined {
  const fd = openSync(file, 'r');
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.size > MAX_FILE_BYTES) return undefined;
    const real = realpathSync.native(file);
    if (escapes(relative(root, real))) return undefined;
    const there = lstatSync(real, { bigint: true });
    if (!there.isFile() || there.dev !== opened.dev || there.ino !== opened.ino) return undefined;
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Regex search over the text files under `cwd`, breadth-first and sorted per folder. Never follows
 * symlinks or junctions; skips the file map's folders, binary files and files over 1 MiB.
 */
export function searchFiles(
  cwd: string,
  { pattern, path = '.', glob, maxResults = DEFAULT_RESULTS }: z.input<typeof searchSchema>,
  { timeoutMs = TIMEOUT_MS, home }: { timeoutMs?: number; home?: string } = {}
): SearchResult {
  const expression = new RegExp(pattern);
  const root = realpathSync.native(cwd);
  // Like the file map: a job in the home folder or a drive root never searches it.
  if (isPrivateRoot(root, home) || isPrivateRoot(cwd, home))
    throw new Error('search is off when the working folder is the home folder or a drive root');
  const start = target(cwd, root, path);
  const startPath = join(root, ...start);
  const startStat = lstatSync(startPath);
  // The real path catches names the given one hides (8.3 short names, case); it must stay inside the root.
  const real = relative(root, realpathSync.native(startPath));
  if (escapes(real)) throw new Error(`path is outside the working folder: ${path}`);
  for (const segments of [start, real ? real.split(sep) : []]) {
    const skipped = segments.findIndex(isSkipped);
    // A skipped folder anywhere above the last segment, or a skipped last segment that is a folder.
    if (skipped >= 0 && (skipped < segments.length - 1 || startStat.isDirectory()))
      throw new Error(`path is in a folder that is never searched: ${segments[skipped]}`);
  }

  const limit = Math.min(maxResults, MAX_RESULTS);
  const matches: string[] = [];
  let bytes = 0;
  let truncated = false;

  /** False once a cap is reached. */
  const searchFile = (rel: string): boolean => {
    // A glob without a slash matches the file name in any folder.
    if (glob && !matchesGlob(glob.includes('/') ? rel : basename(rel), glob)) return true;
    let text: string | undefined;
    try {
      const file = join(root, rel);
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return true;
      text = readInside(root, file);
    } catch {
      return true;
    }
    if (text === undefined) return true;
    if (text.includes('\0')) return true;
    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      if (!expression.test(line)) continue;
      const shown = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
      const match = `${rel}:${index + 1}: ${shown}`;
      bytes += Buffer.byteLength(match) + 1;
      if (matches.length >= limit || bytes > MAX_OUTPUT_BYTES - FOOTER_BYTES) {
        truncated = true;
        return false;
      }
      matches.push(match);
    }
    return true;
  };

  const scan = () => {
    if (!startStat.isDirectory()) {
      searchFile(start.join('/'));
      return;
    }
    const queue = [start.join('/')];
    for (let next = 0; next < queue.length; next++) {
      const dir = queue[next];
      let entries;
      try {
        entries = readdirSync(join(root, dir), { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!isSkipped(entry.name)) queue.push(rel);
        } else if (entry.isFile() && !searchFile(rel)) return;
      }
    }
  };

  // A vm timeout also interrupts a backtracking regex, which a clock check between lines cannot.
  try {
    runInNewContext('scan()', { scan }, { timeout: timeoutMs });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
    truncated = true;
  }
  return { matches, truncated };
}

/** Tool result text: the matches, then the truncated flag. */
export function formatSearch({ matches, truncated }: SearchResult): string {
  return `${matches.length ? matches.join('\n') : 'No matches.'}\ntruncated: ${truncated}`;
}
