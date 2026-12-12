import { chmodSync, lstatSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Folders and files holding prompts, output, patches and metadata are owner-only on POSIX. */
export const PRIVATE_DIR = 0o700;
export const PRIVATE_FILE = 0o600;

/** `mkdir -p` that creates every missing folder owner-only. Windows ignores the mode. */
export function mkdirPrivate(path: string): void {
  mkdirSync(path, { recursive: true, mode: PRIVATE_DIR });
}

const tightened = new Set<string>();

/**
 * Once per home and process, clears group and other permission bits on a home created before
 * the owner-only rule (or by a looser umask). Symlinks are skipped (chmod would follow them) and
 * so are entries owned by someone else. Returns the changed paths; logs them to stderr. A no-op
 * on Windows.
 */
export function tightenHome(home: string, log: (message: string) => void = console.error): string[] {
  if (process.platform === 'win32' || tightened.has(home)) return [];
  tightened.add(home);
  const changed: string[] = [];
  const uid = process.getuid?.();
  const visit = (path: string) => {
    let info;
    try { info = lstatSync(path); } catch { return; }
    if (info.isSymbolicLink() || (uid !== undefined && info.uid !== uid)) return;
    if (info.mode & 0o077) {
      try {
        chmodSync(path, info.mode & ~0o077 & 0o7777);
        changed.push(path);
      } catch { /* Not ours to change, or gone. */ }
    }
    if (!info.isDirectory()) return;
    let names: string[];
    try { names = readdirSync(path); } catch { return; }
    for (const name of names) visit(join(path, name));
  };
  try { if (!statSync(home).isDirectory()) return []; } catch { return []; }
  visit(home);
  if (changed.length) log(`agents-jobs: restricted ${changed.length} path(s) under ${home} to owner-only access (e.g. ${changed.slice(0, 3).join(', ')})`);
  return changed;
}
