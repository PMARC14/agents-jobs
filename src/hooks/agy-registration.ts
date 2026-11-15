import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';

export const AGY_HOOK_TIMEOUT_SEC = 86400;
export const agyHooksPath = () => join(homedir(), '.gemini', 'config', 'hooks.json');
/** Stable shim outside the checkout, so rebuilding or deleting dist never breaks the registered command. */
export const agyShimPath = () =>
  process.env.AGY_HOOKS_SHIM_PATH || join(homedir(), '.agents-jobs', 'hooks', 'agy-pretool.mjs');
/**
 * agy runs Windows hooks through cmd /c and mangles quoted paths, so Windows registers the
 * installer's .cmd launcher by a path relative to hooks.json (the hook's working directory).
 */
export function agyHookCommand(hooksPath = process.env.AGY_HOOKS_CONFIG_PATH || agyHooksPath()) {
  if (process.platform === 'win32')
    return relative(dirname(hooksPath), agyShimPath().replace(/\.mjs$/, '.cmd'));
  const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
  return `${quote(process.execPath)} ${quote(agyShimPath())}`;
}

export function requireAgyHook(path: string, timeoutMin: number) {
  let hooks: any;
  try {
    hooks = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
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
            handler?.command === agyHookCommand(path) &&
            Number.isSafeInteger(handler.timeout) &&
            handler.timeout >= timeoutMin * 60
        )
    );
  if (!installed)
    throw new Error(
      'agy approvals: on-request requires the PreToolUse hook with a sufficient timeout; run bash scripts/install-agy-hooks.sh (default ceiling 1440 minutes)'
    );
}
