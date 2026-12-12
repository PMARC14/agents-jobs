import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/** Folders never listed or searched: VCS data, dependencies, build output and caches. */
export const SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'dist',
  'build',
  'out',
  'bin',
  'obj',
  '.godot',
  '.import',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.next',
  '.nuxt',
  'target',
  'coverage',
  '.cache',
]);

export interface FileMapOptions {
  readonly maxEntries?: number;
  readonly maxDepth?: number;
}

/**
 * Relative file paths under `root`, breadth-first and sorted per folder, for agy read-mode
 * prompts: agy 1.5.15 has no directory-listing tool and read mode denies shell commands, so
 * without a map a read job cannot discover files. Symlinks and junctions are not followed.
 */
export function listFiles(
  root: string,
  { maxEntries = 1500, maxDepth = 8 }: FileMapOptions = {}
): { files: string[]; truncated: boolean } {
  const files: string[] = [];
  let truncated = false;
  let queue: Array<{ abs: string; rel: string }> = [{ abs: root, rel: '' }];
  for (let depth = 0; depth <= maxDepth && queue.length; depth++) {
    const next: typeof queue = [];
    for (const dir of queue) {
      let entries;
      try {
        entries = readdirSync(dir.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        const rel = dir.rel ? `${dir.rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) next.push({ abs: join(dir.abs, entry.name), rel });
        } else if (entry.isFile()) {
          if (files.length >= maxEntries) {
            truncated = true;
            return { files, truncated };
          }
          files.push(rel);
        }
      }
    }
    queue = next;
    if (depth === maxDepth && queue.length) truncated = true;
  }
  return { files, truncated };
}

/** True for the home folder or a filesystem root, which are never listed into a prompt. */
export function isPrivateRoot(dir: string, home = homedir()): boolean {
  const full = resolve(dir);
  const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  return fold(full) === fold(resolve(home)) || dirname(full) === full;
}

/** Prompt section listing the working folder's files, or '' when nothing can or may be listed. */
export function fileMapSection(root: string, options?: FileMapOptions): string {
  if (isPrivateRoot(root)) return '';
  const { files, truncated } = listFiles(root, options);
  if (!files.length) return '';
  const note = truncated ? ' (truncated; ask the orchestrator for other paths)' : '';
  return (
    `Files under the working folder ${root}${note}. There is no directory-listing tool: ` +
    `open files from this list with read_file (relative to the working folder).\n` +
    files.join('\n') +
    '\n\n'
  );
}
