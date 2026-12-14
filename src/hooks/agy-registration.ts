import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

export const AGY_HOOK_TIMEOUT_SEC = 86400;
export const agyHooksPath = () =>
  resolve(process.env.AGY_HOOKS_CONFIG_PATH || join(homedir(), '.gemini', 'config', 'hooks.json'));
/** Stable shim outside the checkout, so rebuilding or deleting dist never breaks the registered command. */
export const agyShimPath = () =>
  resolve(process.env.AGY_HOOKS_SHIM_PATH || join(homedir(), '.agents-jobs', 'hooks', 'agy-pretool.mjs'));
/**
 * agy runs Windows hooks through cmd /c and mangles quoted paths, so Windows registers the
 * installer's .cmd launcher by a path relative to hooks.json (the hook's working directory).
 */
export function agyHookCommand(hooksPath = agyHooksPath()) {
  const resolvedHooks = resolve(hooksPath);
  if (process.platform === 'win32')
    return relative(dirname(resolvedHooks), agyShimPath().replace(/\.mjs$/, '.cmd'));
  const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
  return `${quote(process.execPath)} ${quote(agyShimPath())}`;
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

function hookFilesRunnable(resolvedHooksPath: string, command: string): boolean {
  const shim = agyShimPath();
  if (!isRunnableFile(shim)) return false;
  if (process.platform === 'win32') {
    const launcher = resolve(dirname(resolvedHooksPath), command);
    return isRunnableFile(launcher);
  }
  return isRunnableFile(process.execPath, constants.X_OK);
}

export function requireAgyHook(path: string, timeoutMin: number) {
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
            handler?.command === agyHookCommand(resolvedPath) &&
            Number.isSafeInteger(handler.timeout) &&
            handler.timeout >= timeoutMin * 60 &&
            hookFilesRunnable(resolvedPath, handler.command)
        )
    );
  if (!installed)
    throw new Error(
      'agy PreToolUse hook (with runnable launcher, shim and sufficient timeout) is required for on-request approvals and for read jobs when other MCP servers are configured; run bash scripts/install-agy-hooks.sh (default ceiling 1440 minutes)'
    );
}
