import {
  existsSync,
  lstatSync,
  statSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  readdirSync,
  rmdirSync,
  rmSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, readFile, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { safeSpawn } from './proc.js';
import { readConfig } from './config.js';
import { atomicWrite } from './store.js';
import { mkdirPrivate } from './private-fs.js';
import type { Worktree } from './connector.js';
import { filesFromPatch, parseNumstat, statFromFiles, type PatchFile } from './patch-view.js';

const STRIP_GIT_ENV =
  /^(?:GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_EXTERNAL_DIFF|GIT_CONFIG.*)$/i;

/** Sanitized environment for every server-side Git call (no inherited overrides, prompts, lazy fetches, LFS smudge or system config). */
export function safeGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || STRIP_GIT_ENV.test(key)) continue;
    env[key] = value;
  }
  env.GIT_LFS_SKIP_SMUDGE = '1';
  env.GIT_NO_LAZY_FETCH = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

export interface SafeGitArgsOptions {
  filters?: Iterable<string>;
  gitDir?: string;
  workTree?: string;
  extra?: string[];
}

/** Leading Git options disabling hooks, fsmonitor, untrackedCache, external diff and configured filters. */
export function safeGitArgs(home: string, options: SafeGitArgsOptions = {}): string[] {
  const hooks = join(home, 'empty-hooks');
  mkdirPrivate(hooks);
  const args: string[] = [];
  if (options.gitDir) args.push(`--git-dir=${options.gitDir}`);
  if (options.workTree) args.push(`--work-tree=${options.workTree}`);
  args.push(
    '-c',
    `core.hooksPath=${hooks}`,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.untrackedCache=false',
    '-c',
    'diff.external='
  );
  for (const name of options.filters ?? []) {
    for (const [key, value] of [
      ['smudge', ''],
      ['clean', ''],
      ['process', ''],
      ['required', 'false'],
    ])
      args.push('-c', `filter.${name}.${key}=${value}`);
  }
  if (options.extra) args.push(...options.extra);
  return args;
}

function hardenSubcommand(args: string[]): string[] {
  let i = 0;
  while (i < args.length) {
    if (
      args[i] === '-c' ||
      args[i] === '-C' ||
      args[i] === '--git-dir' ||
      args[i] === '--work-tree'
    ) {
      i += 2;
      continue;
    }
    if (args[i].startsWith('-')) {
      i++;
      continue;
    }
    break;
  }
  const cmd = args[i];
  if (cmd === 'diff' || cmd === 'log') {
    const extra: string[] = [];
    if (!args.includes('--no-ext-diff')) extra.push('--no-ext-diff');
    if (!args.includes('--no-textconv')) extra.push('--no-textconv');
    if (extra.length) return [...args.slice(0, i + 1), ...extra, ...args.slice(i + 1)];
  }
  return args;
}

// One configuration snapshot per operation; even discovery runs with hooks, fsmonitor and LFS disabled.
export async function gitGroup(
  cwd: string,
  home: string,
  options: Omit<SafeGitArgsOptions, 'filters'> & { timeoutMs?: number } = {}
) {
  const { timeoutMs = 600000, ...gitOptions } = options;
  const base = safeGitArgs(home, gitOptions);
  const env = safeGitEnv();
  const run = (dir: string, args: string[], allowMissing = false): Promise<Buffer> =>
    new Promise((resolveResult, reject) => {
      const child = safeSpawn('git', args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
      const out: Buffer[] = [],
        err: Buffer[] = [];
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('git timed out'));
      }, timeoutMs);
      child.stdout?.on('data', (data: Buffer) => out.push(data));
      child.stderr?.on('data', (data: Buffer) => err.push(data));
      child.on('error', error => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', code => {
        clearTimeout(timer);
        if (code === 0 || (allowMissing && code === 1)) resolveResult(Buffer.concat(out));
        else
          reject(
            new Error(
              `git exited ${code}: ${Buffer.concat(err).toString('utf8') || Buffer.concat(out).toString('utf8')}`
            )
          );
      });
    });
  const config = (
    await run(cwd, [...base, 'config', '--null', '--get-regexp', '^filter\\.'], true)
  ).toString('utf8');
  const names = new Set<string>();
  for (const entry of config.split('\0')) {
    const key = entry.split('\n', 1)[0];
    const match = /^filter\.(.+)\.[^.]+$/i.exec(key);
    if (match) {
      if (match[1].includes('='))
        throw new Error(
          `Unsafe Git filter name containing '=': ${match[1]}; remove this filter configuration before worktree operations`
        );
      names.add(match[1]);
    }
  }
  const overrides = safeGitArgs(home, { ...gitOptions, filters: names });
  return {
    buffer: (dir: string, ...args: string[]) => run(dir, [...overrides, ...hardenSubcommand(args)]),
    text: async (dir: string, ...args: string[]) =>
      (await run(dir, [...overrides, ...hardenSubcommand(args)])).toString('utf8').trimEnd(),
  };
}

function canonicalPath(path: string): string {
  const abs = resolve(path);
  let resolved = abs;
  try {
    resolved = realpathSync.native ? realpathSync.native(abs) : realpathSync(abs);
  } catch {
    /* Path may not exist on disk (e.g., deleted target or mocked test); fall back to resolve(). */
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True only when `<worktree>/.git` is a regular file pointing to the server-recorded Git directory. */
export function verifyWorktreeGitFile(worktreePath: string, recordedGitDir: string): boolean {
  const dotGit = join(worktreePath, '.git');
  let stat;
  try {
    stat = lstatSync(dotGit);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return false;
  let content: string;
  try {
    content = readFileSync(dotGit, 'utf8');
  } catch {
    return false;
  }
  const match = /^gitdir:[ \t]*(.+?)[ \t]*\r?\n?$/.exec(content);
  if (!match) return false;
  return canonicalPath(resolve(worktreePath, match[1])) === canonicalPath(recordedGitDir);
}

/** Resolve the worktree's Git dir from the server's own record (never from `<worktree>/.git`). */
async function resolveWorktreeGitDir(worktree: Worktree, home: string): Promise<string> {
  if (worktree.gitDir) return worktree.gitDir;
  const rootGroup = await gitGroup(worktree.root, home);
  const commonDir = resolve(
    worktree.root,
    await rootGroup.text(worktree.root, 'rev-parse', '--git-common-dir')
  );
  const worktreesDir = join(commonDir, 'worktrees');
  const expectedPath = canonicalPath(worktree.path);
  let found: string | undefined;
  try {
    for (const entry of readdirSync(worktreesDir)) {
      const candidate = join(worktreesDir, entry);
      try {
        const pointer = readFileSync(join(candidate, 'gitdir'), 'utf8').trim();
        if (pointer && canonicalPath(dirname(resolve(candidate, pointer))) === expectedPath) {
          found = candidate;
          break;
        }
      } catch {
        /* Ignore unreadable or non-worktree entries. */
      }
    }
  } catch {
    /* Fall back to the conventional name if worktrees/ cannot be listed. */
  }
  worktree.gitDir = found ?? join(worktreesDir, basename(worktree.path));
  return worktree.gitDir;
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// Walk only ordinary directories. A junction/symlink is unlinked as a single entry;
// never recurse through it or delete its target (which may be outside the worktree).
function unlinkWorktreeLinks(path: string): void {
  let entry;
  try {
    entry = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (entry.isSymbolicLink()) {
    rmSync(path, { recursive: false, force: true });
  } else if (entry.isDirectory()) {
    for (const name of readdirSync(path)) unlinkWorktreeLinks(join(path, name));
  }
}

// Remove only empty ordinary directories bottom-up, never following links or deleting real files.
function removeEmptyDirs(path: string): void {
  let entry;
  try {
    entry = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!entry.isDirectory() || entry.isSymbolicLink()) return;
  for (const name of readdirSync(path)) removeEmptyDirs(join(path, name));
  if (readdirSync(path).length === 0) rmdirSync(path);
}

async function removeWorktree(
  group: Awaited<ReturnType<typeof gitGroup>>,
  root: string,
  path: string
) {
  unlinkWorktreeLinks(path);
  try {
    try {
      await group.text(root, 'worktree', 'remove', '--force', path);
    } catch {
      await group.text(root, '-c', 'core.longpaths=true', 'worktree', 'remove', '--force', path);
    }
  } catch (error) {
    if (!/is not a working tree/i.test(String(error))) throw error;
    unlinkWorktreeLinks(path);
    removeEmptyDirs(path);
    if (pathExists(path)) throw error;
    return;
  }
  // Git can unregister the worktree while leaving a directory holding a junction or empty folders.
  unlinkWorktreeLinks(path);
  removeEmptyDirs(path);
}

/** Removes a worktree and branch this server just created and has not recorded in any job. */
export async function discardWorktree(worktree: Worktree, home = readConfig().home): Promise<void> {
  const group = await gitGroup(worktree.root, home);
  await removeWorktree(group, worktree.root, worktree.path).catch(() => undefined);
  await group.text(worktree.root, 'branch', '-D', worktree.branch).catch(() => undefined);
  await group.text(worktree.root, 'worktree', 'prune').catch(() => undefined);
}

export function sanitizeLabel(label = 'job'): string {
  return (
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/g, '') || 'job'
  );
}

export async function createWorktree(
  cwd: string,
  label: string | undefined,
  id: string,
  connector: string,
  home = readConfig().home
): Promise<Worktree> {
  const group = await gitGroup(cwd, home);
  const git = (...args: string[]) => group.text(cwd, ...args);
  const root = await git('rev-parse', '--show-toplevel');
  const baseSha = await git('rev-parse', 'HEAD');
  const dirty = await git('status', '--porcelain');
  const name = `${sanitizeLabel(label)}-${id}`;
  const branch = `${sanitizeLabel(connector)}/${name}`;
  const commonDir = resolve(cwd, await git('rev-parse', '--git-common-dir'));
  let path = join(`${root}.worktrees`, name);
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch {
    path = join(commonDir, 'agents-jobs-worktrees', name);
    mkdirSync(dirname(path), { recursive: true });
  }
  const branchExisted = !!(await group
    .text(root, 'rev-parse', '--verify', `refs/heads/${branch}`)
    .catch(() => undefined));
  const cleanup = async (target: string) => {
    await removeWorktree(group, root, target).catch(() => undefined);
    if (!branchExisted) await group.text(root, 'branch', '-D', branch).catch(() => undefined);
    await group.text(root, 'worktree', 'prune').catch(() => undefined);
  };
  const addAndCheckout = async (target: string, addArgs: string[]): Promise<string> => {
    await group.text(
      root,
      '-c',
      'core.sparseCheckout=false',
      '-c',
      'submodule.recurse=false',
      'worktree',
      'add',
      '--no-checkout',
      ...addArgs
    );
    const gitDir = resolve(target, await group.text(target, 'rev-parse', '--absolute-git-dir'));
    await group.text(
      target,
      `--git-dir=${gitDir}`,
      `--work-tree=${target}`,
      '-c',
      'core.sparseCheckout=false',
      '-c',
      'submodule.recurse=false',
      'checkout',
      '-f',
      branch
    );
    return gitDir;
  };
  let gitDir: string;
  try {
    gitDir = await addAndCheckout(path, [path, '-b', branch, baseSha]);
  } catch (error) {
    await cleanup(path);
    // Only filesystem/access failures should use the alternate location.
    if (
      !/permission|access.*denied|(?:cannot|could not|unable to).*(?:creat|mkdir)|read-only/i.test(
        String(error)
      )
    )
      throw error;
    path = join(commonDir, 'agents-jobs-worktrees', name);
    mkdirSync(dirname(path), { recursive: true });
    const existing = await group
      .text(root, 'rev-parse', '--verify', `refs/heads/${branch}`)
      .catch(() => undefined);
    if (existing && existing !== baseSha) throw error;
    try {
      gitDir = await addAndCheckout(
        path,
        existing ? [path, branch] : [path, '-b', branch, baseSha]
      );
    } catch (fallbackError) {
      await cleanup(path);
      throw fallbackError;
    }
  }
  return {
    root,
    path,
    gitDir,
    branch,
    baseSha,
    warning: dirty
      ? 'The main checkout has uncommitted changes; they are not included in this worktree.'
      : undefined,
  };
}

const MAX_FILES = 200;

export async function collectWorktree(
  worktree: Worktree,
  patchPath: string,
  remove: 'none' | 'worktree' | 'worktree+branch',
  home = readConfig().home
) {
  if (worktree.removed) throw new Error(`Worktree already removed; saved patch: ${patchPath}`);
  const gitDir = await resolveWorktreeGitDir(worktree, home);
  const removalMarker = `${patchPath}.removal-attempted`;
  const previousRemoval = existsSync(removalMarker);
  let snapshot: Record<string, string> | undefined;
  let worktreeGroup: Awaited<ReturnType<typeof gitGroup>> | undefined;
  let raw: Buffer;
  let stat: string;
  let fileList: PatchFile[] | undefined;
  let gitDirTampered = false;
  const filesPath = join(dirname(patchPath), 'files.json');
  if (previousRemoval) {
    // A failed Git removal may already have deleted tracked files, or even .git.
    // The durable marker also protects retries after a server restart.
    raw = readFileSync(patchPath);
    const marker = JSON.parse(readFileSync(removalMarker, 'utf8'));
    stat = marker.stat;
    snapshot = marker.snapshot;
    gitDirTampered = Boolean(marker.gitDirTampered);
    try {
      fileList = JSON.parse(readFileSync(filesPath, 'utf8')) as PatchFile[];
    } catch {
      /* Collected before files.json existed; derived from the patch below. */
    }
  } else {
    gitDirTampered = !verifyWorktreeGitFile(worktree.path, gitDir);
    worktreeGroup = await gitGroup(worktree.path, home, {
      gitDir,
      workTree: worktree.path,
      extra: ['-c', 'core.sparseCheckout=false'],
    });
    await worktreeGroup.text(worktree.path, 'add', '-A');
    raw = await worktreeGroup.buffer(
      worktree.path,
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--binary',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--cached',
      worktree.baseSha
    );
    atomicWrite(patchPath, raw);
    // Viewer data is best effort: a failure here must not fail a collect whose patch is already saved.
    try {
      fileList = parseNumstat(
        (
          await worktreeGroup.buffer(
            worktree.path,
            'diff',
            '--no-ext-diff',
            '--no-textconv',
            '--no-color',
            '--numstat',
            '-z',
            '--cached',
            worktree.baseSha
          )
        ).toString('utf8')
      );
    } catch {
      fileList = undefined;
    }
    // One format for new and old jobs: full paths, numstat-style, derived from the same list.
    stat = statFromFiles(fileList ?? filesFromPatch(raw.toString('utf8')));
    atomicWrite(join(dirname(patchPath), 'stat.txt'), stat);
    if (fileList) atomicWrite(filesPath, JSON.stringify(fileList));
  }
  const patch = raw.toString('utf8').trimEnd();
  const allFiles = fileList ?? filesFromPatch(patch);
  let removalError: string | undefined;
  if (remove !== 'none') {
    try {
      if (previousRemoval && existsSync(worktree.path)) {
        if (!snapshot)
          throw new Error(
            'Cannot safely retry removal without a snapshot; preserve newer edits and remove the worktree manually'
          );
        worktreeGroup = await gitGroup(worktree.path, home, {
          gitDir,
          workTree: worktree.path,
          extra: ['-c', 'core.sparseCheckout=false'],
        });
        const current = await collectionSnapshot(worktreeGroup, worktree.path);
        // Partial deletion and later worker edits are indistinguishable; either needs manual inspection.
        if (
          Object.keys(current).length !== Object.keys(snapshot).length ||
          Object.entries(current).some(([path, hash]) => snapshot![path] !== hash)
        )
          throw new Error(
            'Worktree changed after the saved patch; preserve newer edits before removing it manually'
          );
      }
      if (!previousRemoval) {
        snapshot = await collectionSnapshot(worktreeGroup!, worktree.path);
        atomicWrite(
          removalMarker,
          JSON.stringify({ stat, snapshot, ...(gitDirTampered ? { gitDirTampered: true } : {}) })
        );
      }
      const rootGroup = await gitGroup(worktree.root, home);
      await removeWorktree(rootGroup, worktree.root, worktree.path);
      worktree.removed = true;
      if (remove === 'worktree+branch')
        await rootGroup.text(worktree.root, 'branch', '-D', worktree.branch);
    } catch (error) {
      removalError = String(error);
    }
  }
  return {
    stat: stat.slice(0, 20000),
    patch: patch.slice(0, 20000),
    truncated: patch.length > 20000,
    patchPath,
    files: allFiles.slice(0, MAX_FILES),
    fileCount: allFiles.length,
    ...(allFiles.length > MAX_FILES ? { filesTruncated: true } : {}),
    removed: worktree.removed ?? false,
    removalError,
    ...(gitDirTampered
      ? {
          gitDirTampered: true,
          warning:
            'Worktree .git file was modified or does not match the recorded Git directory; collected using the recorded Git directory.',
        }
      : {}),
  };
}

/** Snapshot tracked and untracked source files without traversing ignored dependency trees or links. */
async function collectionSnapshot(
  group: Awaited<ReturnType<typeof gitGroup>>,
  path: string
): Promise<Record<string, string>> {
  const files = await group.buffer(
    path,
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard'
  );
  const snapshot: Record<string, string> = Object.create(null);
  for (const name of files.toString('utf8').split('\0').filter(Boolean)) {
    const file = join(path, name);
    try {
      const entry = lstatSync(file);
      const content = entry.isSymbolicLink()
        ? `link:${readlinkSync(file)}`
        : entry.isFile()
          ? readFileSync(file)
          : 'directory';
      snapshot[name] = createHash('sha256').update(content).digest('hex');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return snapshot;
}

/** `v: 2` entries are `<status code>:<content hash>`; older baselines stored size and mtime. */
export interface MainCheckoutState {
  v?: 2;
  head: string;
  entries: Record<string, string>;
}

const CLEAN = 'clean';
/** Files above this size stamp by size and mtime; the rule depends on the file alone, so stamps stay comparable. */
const HASH_FILE_LIMIT = 8 * 1024 * 1024;

/**
 * SHA-256 of a file's bytes (or link target), read asynchronously so the caller's time bound can fire.
 * `gone` when missing, `outside` when a link or junction in a parent folder leads out of the checkout,
 * `unreadable:<code>` on other errors, and `size:<bytes>:<mtime>` above the size limit.
 */
async function contentStamp(realRoot: string, file: string): Promise<string> {
  const fold = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path);
  try {
    const parent = fold(await realpath(dirname(file)));
    const base = fold(realRoot);
    if (parent !== base && !parent.startsWith(base.endsWith(sep) ? base : base + sep))
      return 'outside';
    const entry = await lstat(file);
    if (entry.isSymbolicLink())
      return createHash('sha256')
        .update(`link:${await readlink(file)}`)
        .digest('hex');
    if (!entry.isFile()) return 'directory';
    if (entry.size > HASH_FILE_LIMIT) return `size:${entry.size}:${entry.mtimeMs}`;
    return createHash('sha256')
      .update(await readFile(file))
      .digest('hex');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? 'gone' : `unreadable:${code ?? 'error'}`;
  }
}

/**
 * HEAD plus every dirty path of a checkout, stamped by content. `alsoStamp` names paths to stamp
 * even when status no longer lists them (a baseline's dirty paths), marked `clean`. A rename or
 * copy records its source path too.
 */
export async function mainCheckoutState(
  root: string,
  home = readConfig().home,
  alsoStamp: readonly string[] = []
): Promise<MainCheckoutState & { v: 2 }> {
  const group = await gitGroup(root, home);
  const head = await group.text(root, 'rev-parse', 'HEAD').catch(() => '');
  const raw = (await group.buffer(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'))
    .toString('utf8')
    .split('\0');
  const realRoot = await realpath(root);
  const entries: Record<string, string> = Object.create(null);
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (item.length < 4) continue;
    const code = item.slice(0, 2);
    const path = item.slice(3);
    // The original path follows a rename or copy, staged or not (either status column).
    const source = /[RC]/.test(code) ? `${raw[++i]}>` : '';
    entries[path] = `${code}:${source}${await contentStamp(realRoot, join(root, path))}`;
  }
  for (const path of alsoStamp)
    entries[path] ??= `${CLEAN}:${await contentStamp(realRoot, join(root, path))}`;
  return { v: 2, head, entries };
}

/**
 * Paths whose state differs between two snapshots. An unstaged modification that status stopped listing
 * counts only if its content changed: git can list content-identical files as modified until its index refreshes.
 * A baseline from an older version compares HEAD only.
 */
export function diffMainCheckout(before: MainCheckoutState, after: MainCheckoutState) {
  const headMoved = before.head !== after.head;
  if (before.v !== 2 || after.v !== 2) return { changed: [], headMoved };
  const content = (entry: string) => entry.slice(entry.indexOf(':') + 1);
  // Baselines are read back with JSON.parse: look up own keys only, so `toString` is a path, not a method.
  const own = (entries: Record<string, string>, path: string) =>
    Object.hasOwn(entries, path) && typeof entries[path] === 'string' ? entries[path] : undefined;
  // Only a stamp made from the bytes proves content unchanged; `outside` and `unreadable:` never read them.
  const read = (stamp: string) => stamp !== 'outside' && !stamp.startsWith('unreadable:');
  const changed = [...new Set([...Object.keys(before.entries), ...Object.keys(after.entries)])]
    .filter(path => {
      const was = own(before.entries, path);
      const now = own(after.entries, path);
      if (was === now) return false;
      // Only an unstaged modification (` M`) can be a stale-index artifact; staged work that vanished is a change.
      if (was?.startsWith(' M:') && now?.startsWith(`${CLEAN}:`) && read(content(was)))
        return content(was) !== content(now);
      return true;
    })
    .sort();
  return { changed, headMoved };
}
