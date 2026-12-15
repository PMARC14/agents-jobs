import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

/** True when an executable with this name is in a PATH directory. */
export function onPath(name: string, pathValue: string = process.env.PATH ?? ''): boolean {
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      /* Try the next directory. */
    }
  }
  return false;
}

/** Resolves the POSIX shell for `verify` once: `bash` when on PATH, otherwise `sh` (Alpine and minimal images). */
export function createPosixShellResolver(
  lookup: (name: string) => boolean = onPath
): () => 'bash' | 'sh' {
  let cached: 'bash' | 'sh' | undefined;
  return () => (cached ??= lookup('bash') ? 'bash' : 'sh');
}
