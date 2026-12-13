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

/** Top-level entries the store writes in its home. Anything else means the folder is not a dedicated home. */
const STORE_ENTRIES = new Set([
  'jobs', 'cache', 'logs', 'tasks', 'collecting', 'hooks', 'lock',
  'config.json', 'models.json', 'pauses.json', 'modern-standby.json', 'collect-windows.json', 'empty-hooks',
]);

/**
 * Once per home and process, clears group and other permission bits on a home created before
 * the owner-only rule (or by a looser umask). Symlinks are skipped (chmod would follow them) and
 * so are entries owned by someone else. A home holding top-level entries the store does not
 * write is left untouched (it is not a dedicated folder). Returns the changed paths; logs them to
 * stderr. A no-op on Windows.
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
  try {
    if (!statSync(home).isDirectory()) return [];
    const foreign = readdirSync(home).filter(name => !STORE_ENTRIES.has(name));
    if (foreign.length) {
      log(`agents-jobs: not restricting ${home}: it holds entries the store does not own (e.g. ${foreign.slice(0, 3).join(', ')}); use a dedicated AGENTS_JOBS_HOME`);
      return [];
    }
  } catch { return []; }
  visit(home);
  if (changed.length) log(`agents-jobs: restricted ${changed.length} path(s) under ${home} to owner-only access (e.g. ${changed.slice(0, 3).join(', ')})`);
  return changed;
}
