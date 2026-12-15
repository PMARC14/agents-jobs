import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

export const AGY_HOOK_TIMEOUT_SEC = 86400;
export const agyHooksPath = () =>
  resolve(process.env.AGY_HOOKS_CONFIG_PATH || join(homedir(), '.gemini', 'config', 'hooks.json'));
/** Stable shim outside the checkout, so rebuilding or deleting dist never breaks the registered command. */
export const agyShimPath = () =>
  resolve(
    process.env.AGY_HOOKS_SHIM_PATH || join(homedir(), '.agents-jobs', 'hooks', 'agy-pretool.mjs')
  );
/**
 * agy runs Windows hooks through cmd /c and mangles quoted paths, so Windows registers the
 * installer's .cmd launcher by a path relative to hooks.json (the hook's working directory).
 */
export function agyHookCommand(
  hooksPath = agyHooksPath(),
  platform: NodeJS.Platform = process.platform,
  execPath = process.execPath
) {
  const resolvedHooks = resolve(hooksPath);
  if (platform === 'win32')
    return relative(dirname(resolvedHooks), agyShimPath().replace(/\.mjs$/, '.cmd'));
  const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
  return `${quote(execPath)} ${quote(agyShimPath())}`;
}

export interface HookValidationDeps {
  platform?: NodeJS.Platform;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
}

function isRunnableFile(path: string, mode = constants.R_OK): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}

function parsePosixCommand(command: string): [string, string] | undefined {
  const tokens: string[] = [];
  let i = 0;
  while (i < command.length) {
    while (i < command.length && (command[i] === ' ' || command[i] === '\t')) i++;
    if (i >= command.length) break;
    let token = '';
    while (i < command.length && command[i] !== ' ' && command[i] !== '\t') {
      const ch = command[i];
      if (ch === "'") {
        i++;
        const end = command.indexOf("'", i);
        if (end === -1) return undefined;
        token += command.slice(i, end);
        i = end + 1;
      } else if (ch === '"') {
        i++;
        while (i < command.length && command[i] !== '"') {
          if (command[i] === '$' || command[i] === '`') return undefined;
          if (
            command[i] === '\\' &&
            i + 1 < command.length &&
            ['"', '\\', '$', '`'].includes(command[i + 1])
          )
            i++;
          token += command[i++];
        }
        if (i >= command.length) return undefined;
        i++;
      } else {
        if (/[;&|<>()$`*?[\]~#\r\n\0]/.test(ch)) return undefined;
        if (ch === '\\') {
          if (i + 1 >= command.length) return undefined;
          i++;
        }
        token += command[i++];
      }
    }
    tokens.push(token);
    if (tokens.length > 2) return undefined;
  }
  return tokens.length === 2 ? [tokens[0], tokens[1]] : undefined;
}

function isManagedNode(
  nodePath: string,
  execPath = process.execPath,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  let realNode: string;
  try {
    realNode = realpathSync(nodePath);
  } catch {
    return false;
  }
  try {
    if (realNode === realpathSync(execPath)) return true;
  } catch {
    /* Fall through to fnm/nvm alias check if execPath cannot be resolved. */
  }
  const normNode = resolve(nodePath).replace(/\\/g, '/');
  const normReal = realNode.replace(/\\/g, '/');
  if (!/\/node$/.test(normNode) || !/\/node$/.test(normReal)) return false;
  // Only the version managers' own roots count, as given and as resolved (a symlinked home or tmp).
  const home = env.HOME || homedir();
  const roots = (dirs: Array<string | undefined>) =>
    dirs
      .filter((dir): dir is string => !!dir)
      .flatMap(dir => {
        const base = resolve(dir);
        let real = base;
        try {
          real = realpathSync(base);
        } catch {
          /* Missing root: nothing under it resolves either. */
        }
        return [...new Set([base, real])].map(
          path => path.replace(/\\/g, '/').replace(/\/+$/, '') + '/'
        );
      });
  const within = (file: string, bases: string[], layout: RegExp) =>
    bases.some(base => file.startsWith(base) && layout.test(file.slice(base.length)));
  const fnmRoots = roots([
    env.FNM_DIR,
    env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, 'fnm') : undefined,
    join(home, '.local', 'share', 'fnm'),
    join(home, 'Library', 'Application Support', 'fnm'),
    join(home, '.fnm'),
  ]);
  const nvmRoots = roots([env.NVM_DIR, join(home, '.nvm')]);
  const isFnm =
    within(normNode, fnmRoots, /^aliases\/[^/]+\/bin\/node$/) ||
    within(normReal, fnmRoots, /^node-versions\/[^/]+\/installation\/bin\/node$/);
  const isNvm =
    (env.NVM_SYMLINK ? resolve(nodePath) === resolve(env.NVM_SYMLINK, 'node') : false) ||
    within(normNode, nvmRoots, /^(?:current|alias\/[^/]+|versions\/node\/[^/]+)\/bin\/node$/) ||
    within(normReal, nvmRoots, /^versions\/node\/[^/]+\/bin\/node$/);
  return isFnm || isNvm;
}

function validHookCommand(
  resolvedHooksPath: string,
  command: string,
  platform: NodeJS.Platform,
  execPath: string,
  env: NodeJS.ProcessEnv
): boolean {
  const expectedShim = agyShimPath();
  if (!isRunnableFile(expectedShim)) return false;
  if (platform === 'win32') {
    if (command !== agyHookCommand(resolvedHooksPath, platform, execPath)) return false;
    return isRunnableFile(resolve(dirname(resolvedHooksPath), command));
  }
  const parsed = parsePosixCommand(command);
  if (!parsed) return false;
  const [rawNode, rawShim] = parsed;
  const nodePath = resolve(dirname(resolvedHooksPath), rawNode);
  const shimPath = resolve(dirname(resolvedHooksPath), rawShim);
  if (!isRunnableFile(shimPath)) return false;
  try {
    if (realpathSync(shimPath) !== realpathSync(expectedShim)) return false;
  } catch {
    return false;
  }
  // X_OK is checked on every platform (Windows treats it as an existence check).
  return isRunnableFile(nodePath, constants.X_OK) && isManagedNode(nodePath, execPath, env);
}

export function requireAgyHook(path: string, timeoutMin: number, deps?: HookValidationDeps) {
  const platform = deps?.platform ?? process.platform;
  const execPath = deps?.execPath ?? process.execPath;
  const env = deps?.env ?? process.env;
  const resolvedPath = resolve(path);
  let hooks: any;
  try {
    hooks = JSON.parse(readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    /* report below */
  }
  const entry = hooks?.['agents-jobs-approvals'];
  const handlers = entry?.enabled === false ? undefined : entry?.PreToolUse;
  const installed =
    Array.isArray(handlers) &&
    handlers.some(
      (group: any) =>
        group?.matcher === '*' &&
        Array.isArray(group.hooks) &&
        group.hooks.some(
          (handler: any) =>
            (handler?.type === undefined || handler.type === 'command') &&
            typeof handler?.command === 'string' &&
            Number.isSafeInteger(handler.timeout) &&
            handler.timeout >= timeoutMin * 60 &&
            validHookCommand(resolvedPath, handler.command, platform, execPath, env)
        )
    );
  if (!installed)
    throw new Error(
      'agy PreToolUse hook (with runnable launcher, shim and sufficient timeout) is required for on-request approvals and for read jobs when other MCP servers are configured; run bash scripts/install-agy-hooks.sh (default ceiling 1440 minutes)'
    );
}
