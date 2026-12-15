import type { Connector } from './connector.js';
import type { JobStore } from './store.js';

function activityLine(connector: Connector | undefined, line: string): string | undefined {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    // A truncated JSON event may expose raw reasoning.
    return /^[{\[]/.test(line) || line.endsWith('"}}') ? undefined : line || undefined;
  }
  if (connector?.activity) return connector.activity(event);
  const data = event as {
    item?: { type?: unknown; text?: unknown; summary?: unknown };
    summary?: unknown;
    message?: unknown;
    type?: unknown;
  } | null;
  if (data?.item?.type === 'reasoning') return 'reasoning';
  const fields = [data?.item?.text, data?.item?.summary, data?.summary, data?.message, data?.type];
  return fields.find((value): value is string => typeof value === 'string');
}

export function stdoutActivity(
  connector: Connector | undefined,
  store: JobStore,
  jobId: string
): string {
  const lines = store.tail(jobId, 'stdout', 20, true).split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    const summary = activityLine(connector, lines[index].trim());
    if (typeof summary === 'string') return summary;
  }
  return '';
}
