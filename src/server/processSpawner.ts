import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { readFileSync, statSync } from 'fs';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'path';
import { safeSpawn } from '../jobs/proc.js';

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Resolve npm shims to their script; prompts and settings never enter a shell. */
export function resolveExecutable(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env
): { command: string; args: string[] } {
  let executable = command;
  if (process.platform === 'win32') {
    const extensions = extname(command) ? [''] : ['.exe', '.com', '.cmd', '.bat'];
    if (isAbsolute(command) || /[\\/]/.test(command)) {
      const candidates = extensions.map(ext => resolve(command + ext));
      executable = candidates.find(candidate => isRegularFile(candidate)) ?? command;
    } else {
      const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path');
      const dirs = (env[pathKey ?? 'PATH'] ?? '').split(delimiter);
      let found: string | undefined;
      for (const rawDir of dirs) {
        const dir = rawDir.replace(/^"|"$/g, '').trim();
        if (!dir) continue;
        for (const ext of extensions) {
          const candidate = join(dir, command + ext);
          if (isRegularFile(candidate)) {
            found = candidate;
            break;
          }
        }
        if (found) break;
      }
      executable = found ?? command;
    }
  }
  if (/\.(cmd|bat)$/i.test(executable)) {
    const shim = readFileSync(executable, 'utf8');
    const target = [...shim.matchAll(/"([^"\r\n]+\.(?:[cm]?js))"/gi)]
      .map(match => match[1].replace(/%~?dp0%?/gi, dirname(executable) + '/'))
      .find(script => !script.includes('%') && isRegularFile(script));
    if (!target)
      throw new Error(`Cannot resolve npm shim ${executable} to a JavaScript entry point.`);
    return { command: process.execPath, args: [target, ...args] };
  }
  return { command: executable, args };
}

export function spawnCommand(command: string, args: string[], options: SpawnOptions): ChildProcess {
  const resolved = resolveExecutable(command, args, options.env);
  return safeSpawn(resolved.command, resolved.args, options, true);
}
