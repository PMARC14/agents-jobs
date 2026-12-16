import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Folders and files holding prompts, output, patches and metadata are owner-only on POSIX. */
export const PRIVATE_DIR = 0o700;
export const PRIVATE_FILE = 0o600;

/** `mkdir -p` that creates every missing folder owner-only. Windows ignores the mode. */
export function mkdirPrivate(path: string): void {
  mkdirSync(path, { recursive: true, mode: PRIVATE_DIR });
}

const tightened = new Set<string>();

/** Top-level entries the server and its installers write in the home. Only these are tightened. */
const STORE_ENTRIES = new Set([
  'jobs',
  'cache',
  'logs',
  'tasks',
  'prs',
  'collecting',
  'hooks',
  'lock',
  'bin',
  'installer',
  'config.json',
  'models.json',
  'pauses.json',
  'modern-standby.json',
  'collect-windows.json',
  'empty-hooks',
]);

/** Leftover temp and lock files (`lock.<id>`, `<name>.json.<id>.tmp`) and the macOS lock socket. */
const STORE_PATTERNS = [/^(lock|[a-z-]+\.json)\.[^/]+$/, /^\.agents-jobs-[0-9a-f]{8}\.sock$/];
const isStoreEntry = (name: string) =>
  STORE_ENTRIES.has(name) || STORE_PATTERNS.some(pattern => pattern.test(name));

/**
 * Once per home and process, clears group and other permission bits on a home created before
 * the owner-only rule (or by a looser umask). Symlinks are skipped (chmod would follow them) and
 * so are entries owned by someone else. Only the home folder itself and the top-level entries the
 * server writes are visited, so an unrelated tree under a shared AGENTS_JOBS_HOME is never changed.
 * A symlinked home is resolved first. Returns the changed paths; logs them to stderr. A no-op on Windows.
 */
export function tightenHome(
  home: string,
  log: (message: string) => void = console.error
): string[] {
  if (process.platform === 'win32' || tightened.has(home)) return [];
  tightened.add(home);
  try {
    home = realpathSync(home);
  } catch {
    return [];
  }
  const changed: string[] = [];
  const uid = process.getuid?.();
  const visit = (path: string) => {
    let info;
    try {
      info = lstatSync(path);
    } catch {
      return;
    }
    if (info.isSymbolicLink() || (uid !== undefined && info.uid !== uid)) return;
    if (info.mode & 0o077) {
      try {
        chmodSync(path, info.mode & ~0o077 & 0o7777);
        changed.push(path);
      } catch {
        /* Not ours to change, or gone. */
      }
    }
    if (!info.isDirectory()) return;
    let names: string[];
    try {
      names = readdirSync(path);
    } catch {
      return;
    }
    for (const name of names) visit(join(path, name));
  };
  let names: string[];
  try {
    if (!statSync(home).isDirectory()) return [];
    names = readdirSync(home);
  } catch {
    return [];
  }
  // The home folder itself, without recursing: its other entries may belong to someone else.
  try {
    const info = lstatSync(home);
    if (!info.isSymbolicLink() && (uid === undefined || info.uid === uid) && info.mode & 0o077) {
      chmodSync(home, info.mode & ~0o077 & 0o7777);
      changed.push(home);
    }
  } catch {
    /* Not ours to change. */
  }
  for (const name of names) if (isStoreEntry(name)) visit(join(home, name));
  if (changed.length)
    log(
      `agents-jobs: restricted ${changed.length} path(s) under ${home} to owner-only access (e.g. ${changed.slice(0, 3).join(', ')})`
    );
  return changed;
}
