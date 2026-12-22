import { startupConfig, type JobsConfig } from './config.js';
import { readCurrentUsageSnapshot } from './usage-cache.js';

export interface UsageRefreshEntry {
  id: string;
  usage(args: {
    refresh: boolean;
    tallies: boolean;
    automatic?: boolean;
    force?: boolean;
  }): Promise<unknown>;
  /** Optional local presence check so absent CLIs are skipped without counting as failures. */
  isInstalled?: () => boolean;
  /** Optional auth-error matcher so signed-out CLIs are skipped without counting as failures. */
  isSignedOut?: (text: string) => boolean;
}

const isMissingCli = (text: string): boolean =>
  /\bENOENT\b|executable not found in path/i.test(text);

function reasonOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'reason' in value) {
    return String((value as { reason?: unknown }).reason ?? '');
  }
  return '';
}

/**
 * Runs one automatic usage refresh across connectors through the shared cache.
 * Returns 1 only when at least one installed, signed-in connector exists and every such
 * connector failed to refresh. Fresh cached data (a no-op) counts as success.
 */
export async function runUsageRefresh(
  entries: readonly UsageRefreshEntry[],
  options: { force?: boolean; home?: string; config?: JobsConfig } = {}
): Promise<0 | 1> {
  const config = options.config ?? startupConfig();
  const home = options.home ?? config.home;
  const active = entries.filter(
    entry =>
      config.connectors[entry.id]?.enabled !== false &&
      (entry.isInstalled ? entry.isInstalled() : true)
  );
  if (!active.length) return 0;

  const args = {
    refresh: false,
    tallies: false,
    automatic: true,
    ...(options.force ? { force: true } : {}),
  };
  const settled = await Promise.allSettled(active.map(entry => entry.usage(args)));

  let succeeded = 0;
  let failed = 0;
  for (let i = 0; i < active.length; i++) {
    const entry = active[i];
    const outcome = settled[i];
    if (outcome.status === 'rejected') {
      const msg = String((outcome.reason as Error)?.message ?? outcome.reason ?? '');
      const code = (outcome.reason as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || isMissingCli(msg) || entry.isSignedOut?.(msg)) continue;
      failed++;
      continue;
    }

    const current = readCurrentUsageSnapshot(entry.id, home);
    if (current) {
      if (current.ok) {
        succeeded++;
      } else {
        const text = reasonOf(current.raw);
        if (isMissingCli(text) || entry.isSignedOut?.(text)) continue;
        failed++;
      }
      continue;
    }

    const val = outcome.value;
    if (
      val &&
      typeof val === 'object' &&
      (('ok' in val && (val as { ok?: unknown }).ok === false) ||
        ('available' in val && (val as { available?: unknown }).available === false))
    ) {
      const text = reasonOf(val);
      if (isMissingCli(text) || entry.isSignedOut?.(text)) continue;
      failed++;
    } else {
      succeeded++;
    }
  }

  return succeeded === 0 && failed > 0 ? 1 : 0;
}
