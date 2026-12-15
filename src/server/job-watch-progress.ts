import type { ToolArguments } from './types.js';
import { ProgressReporter } from './progress.js';
import { executeTool } from './registry.js';
import type { JobManager } from '../jobs/manager.js';
import { answeredInput } from '../jobs/watch.js';

/** Calls without a task must stay pending so the client can deliver their next wake. */
export function needsJobWatch(name: string) {
  return /_agent$/.test(name) || /^agent_(?:follow|retry|answer|message)$/.test(name);
}

/** Watch tools supply their own heartbeat instead of the server's generic keepalive. */
export async function executeJobWatch(
  name: string,
  args: ToolArguments,
  options: {
    progressToken?: string | number;
    signal: AbortSignal;
    /** Present for implicit waits; explicit follow already watches in its tool handler. */
    manager?: JobManager;
    managerForJob?: (jobId: string) => JobManager;
    notify: (params: {
      progressToken: string | number;
      progress: number;
      message?: string;
    }) => Promise<void>;
  }
) {
  let active = true;
  const reporter = new ProgressReporter(options.progressToken, async params => {
    if (active && !options.signal.aborted) await options.notify(params);
  });
  try {
    const onProgress =
      options.progressToken === undefined
        ? undefined
        : (message: string) => {
            // A broken notification transport must not affect the watched job or leave its wait hanging.
            void reporter.send(message).catch(() => {});
          };
    const manager = options.manager;
    const implicit = manager && !name.endsWith('agent_follow');
    if (implicit) await manager.initialize();
    const previous =
      implicit && name.endsWith('agent_answer') && typeof (args as any).jobId === 'string'
        ? manager.store.get((args as any).jobId)
        : undefined;
    const result = await executeTool(name, args, onProgress, options.signal);
    if (!implicit) return result;
    const advanced = JSON.parse(result as string);
    if (
      name.endsWith('agent_message') &&
      advanced.delivered !== 'resumed' &&
      advanced.delivered !== 'resume-after-stop'
    )
      return result;
    const jobId = advanced.resumedJobId ?? advanced.jobId ?? (args as any).jobId;
    // Explicit wait wins over the server default (config defaultWait / AGENTS_JOBS_WAIT); unset returns at once
    // (clients without Tasks then poll with agent_follow). Tasks clients never reach here: they always get a task.
    const wait = (args as any).wait ?? manager.config?.defaultWait ?? false;
    if (wait === false) {
      let state = advanced.state;
      if (state === undefined) {
        try {
          state = (options.managerForJob?.(jobId) ?? manager).store.get(jobId).state;
        } catch {
          /* The caller still gets the jobId. */
        }
      }
      return JSON.stringify({ ...advanced, jobId, ...(state !== undefined ? { state } : {}) });
    }
    const watched = await (options.managerForJob?.(jobId) ?? manager).watch(jobId, undefined, {
      unlimited: true,
      untilNextEvent: answeredInput(name, args as any, advanced, previous),
      onProgress,
      signal: options.signal,
    });
    return JSON.stringify({
      ...advanced,
      ...watched,
      warning: [advanced.warning, watched.warning].filter(Boolean).join(' ') || undefined,
    });
  } finally {
    active = false;
  }
}
