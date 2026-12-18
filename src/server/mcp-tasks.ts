import {
  existsSync,
  linkSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import type { Readable, Writable } from 'node:stream';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CancelTaskRequestSchema,
  GetTaskRequestSchema,
  GetTaskPayloadRequestSchema,
  ListTasksRequestSchema,
  McpError,
  ErrorCode,
  type JSONRPCMessage,
  type Task,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { JobManager } from '../jobs/manager.js';
import type { JobMeta } from '../jobs/connector.js';
import { atomicWrite } from '../jobs/store.js';
import { mkdirPrivate, PRIVATE_FILE } from '../jobs/private-fs.js';
import { toolRegistry, executeTool } from './registry.js';
import { answeredInput, progressMessage, watchJob, type AnsweredInput } from '../jobs/watch.js';
import { clientAgentTaskMeta, clientWireId } from './client-schemas.js';
import { trafficLog, type TrafficLog } from './traffic-log.js';
import { clientNameForRequest, selfConnectorOf } from './self-connector.js';
import {
  MODERN_PROTOCOL,
  SERVER_INFO,
  SERVER_INFO_META,
  TASK_EXTENSION,
  discoverResult,
  unsupportedVersion,
} from './discover.js';

export { MODERN_PROTOCOL, SERVER_INFO, TASK_EXTENSION, taskCapabilities } from './discover.js';

const VERSION_META = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_META = 'io.modelcontextprotocol/clientCapabilities';
/** 2026-07-28 results that extend CacheableResult and so carry `ttlMs` and `cacheScope`. */
const CACHEABLE = [
  'server/discover',
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
  'resources/read',
];
const MISSING_CLIENT_CAPABILITY = -32021;
const POLL_MS = 15000;
/** How long an unreadable terminal marker is treated as a winner still writing it (or briefly locked) before the json wins. */
const UNREADABLE_MARKER_GRACE_MS = 5000;
/** Whether a request carries the 2026-07-28 protocol version in its `_meta`. */
export const modern = (params: any) => params?._meta?.[VERSION_META] === MODERN_PROTOCOL;
/** Capabilities are per request in 2026-07-28; nothing is inferred from earlier requests. */
const declaresTasks = (params: any) => {
  const extension = params?._meta?.[CLIENT_META]?.extensions?.[TASK_EXTENSION];
  return typeof extension === 'object' && extension !== null && !Array.isArray(extension);
};
const supportsTask = (prefix: string | readonly string[], name: string): boolean =>
  ['agent_follow', 'agent_retry', 'agent_answer', 'agent_message'].includes(name) ||
  (typeof prefix === 'string' ? [prefix] : prefix).some(item => name === `${item}_agent`);

function modernTask(task: Task) {
  const { ttl, pollInterval, ...rest } = task;
  return { resultType: 'task', ...rest, ttlMs: ttl, pollIntervalMs: pollInterval };
}

/** The installed SDK speaks 2025 MCP. Project only modern wire envelopes here;
 * keep dispatch, validation, cancellation and the ordinary stdio path in the SDK. */
export class TaskStdioTransport extends StdioServerTransport {
  private readonly requests = new Map<string | number, { method: string; modern: boolean }>();

  constructor(
    private readonly prefix: string | readonly string[],
    private readonly log: TrafficLog = trafficLog,
    input?: Readable,
    output?: Writable
  ) {
    super(input, output);
  }

  async start() {
    const receive = this.onmessage;
    this.onmessage = message => {
      this.log.message('in', message);
      if ('id' in message && 'method' in message) {
        const error = unsupportedVersion(message.params);
        if (error) {
          void this.send({ jsonrpc: '2.0', id: message.id, error }).catch(sendError =>
            this.onerror?.(sendError)
          );
          return;
        }
        const isModern = message.method === 'server/discover' || modern(message.params);
        this.requests.set(message.id, { method: message.method, modern: isModern });
        // In the new era the per-request client extension grants task permission.
        // Removing it (Claude's allowTask:false path) preserves synchronous behavior.
        const params = message.params;
        if (isModern && message.method === 'tools/call') {
          // The 2025 `task` parameter is not part of the extension: it is ignored, and the
          // per-request extension capability alone grants a task.
          const { task: _ignored, ...rest } = params ?? {};
          message = {
            ...message,
            params:
              supportsTask(this.prefix, String(params?.name)) &&
              // wait: false is for clients without Tasks. A task never blocks the caller, and dropping it
              // would cost a Tasks client its task entry and its wake, so a Tasks client always gets one.
              declaresTasks(params)
                ? { ...rest, task: {} }
                : rest,
          };
        }
      }
      receive?.(message);
    };
    await super.start();
  }

  async send(message: JSONRPCMessage) {
    if ('id' in message && message.id !== undefined && !('method' in message)) {
      const request = this.requests.get(message.id);
      this.requests.delete(message.id);
      if (request?.modern && 'result' in message) {
        let result: any = message.result;
        if (result.task) {
          const { task, ...context } = result;
          result = { ...context, ...modernTask(task) };
        } else {
          result = {
            resultType: 'complete',
            ...(CACHEABLE.includes(request.method) ? { ttlMs: 0, cacheScope: 'private' } : {}),
            ...result,
          };
          if (request.method === 'tools/list') {
            result.tools = result.tools.map(({ execution: _execution, ...tool }: any) => tool);
          }
        }
        result = { ...result, _meta: { [SERVER_INFO_META]: SERVER_INFO, ...result._meta } };
        message = { ...message, result };
      }
    }
    this.log.message('out', message);
    await super.send(message);
  }
}

interface EventTask {
  taskId: string;
  jobId: string;
  connector: string;
  createdAt: number;
  updatedAt: number;
  modern: boolean;
  status: 'working' | 'completed' | 'failed' | 'cancelled';
  statusMessage: string;
  answered: AnsweredInput;
  context: Record<string, unknown>;
  follow?: boolean;
  /** Set only for calls that created a worker (launch, retry, resume); cancelling any other observation must not stop it. */
  cancelWorker?: boolean;
  showReasoning?: boolean;
  result?: CallToolResult;
  error?: string;
}

/** Each task observes one job event. Its persisted result is immutable after completion. */
export function registerMcpTasks(
  server: Server,
  prefix: string | readonly string[],
  managers: JobManager | Record<string, JobManager>,
  discovery: {
    capabilities: Record<string, unknown>;
    instructions?: string;
    pollMs?: number;
    /** Why this client may not stop a worker through tasks/cancel (a read-only client), if it may not. */
    stopRefused?: (params: { _meta?: Record<string, unknown> }) => string | undefined;
  },
  startTool = executeTool,
  registry = toolRegistry,
  writeFile: (file: string, data: string) => void = atomicWrite
) {
  for (const tool of registry) {
    if (supportsTask(prefix, tool.name)) tool.execution = { taskSupport: 'optional' };
  }
  const table: Record<string, JobManager> =
    'store' in managers
      ? {
          [typeof prefix === 'string' ? prefix : (managers as JobManager).connector.id]:
            managers as JobManager,
        }
      : (managers as Record<string, JobManager>);
  const managerFor = (connector: string) => {
    const manager = Object.values(table).find(manager => manager.connector.id === connector);
    if (!manager)
      throw new McpError(ErrorCode.InvalidParams, `Unknown connector: ${connector}`, {
        reason: 'unknown_connector',
      });
    return manager;
  };
  const directory = join(Object.values(table)[0].store.home, 'tasks');
  const records = new Map<string, EventTask>();
  // Notifications use the dialect of the connection that is observing, whichever client created the task.
  let connectionModern: boolean | undefined;
  const observer = (params: any) => (connectionModern = modern(params));
  /** Task methods take loose params so the dialect and capability gates run before validation. */
  const loose = (method: string) =>
    z.object({ method: z.literal(method), params: z.unknown().optional() });
  /** Malformed params are -32602 (the SDK's own schema check would answer -32603). */
  const valid = <T extends { shape: { params: z.ZodType } }>(
    schema: T,
    request: { params?: unknown }
  ): { params: z.output<T['shape']['params']> } => {
    const parsed = schema.shape.params.safeParse(request.params);
    if (!parsed.success)
      throw new McpError(ErrorCode.InvalidParams, `Invalid params: ${parsed.error.message}`);
    return { params: parsed.data as z.output<T['shape']['params']> };
  };
  // Terminal results whose write failed; a later read retries them.
  const unsaved = new Set<string>();
  const watches = new Map<
    string,
    {
      controller: AbortController;
      done: Promise<void>;
      ready: Promise<void>;
      sample?: () => void;
      cancelling: boolean;
      completing: boolean;
      release: () => void;
    }
  >();
  let closed = false;
  const path = (id: string) => {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new McpError(ErrorCode.InvalidParams, 'Invalid task id');
    return join(directory, `${id}.json`);
  };
  const terminalPath = (id: string) => {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new McpError(ErrorCode.InvalidParams, 'Invalid task id');
    return join(directory, `${id}.terminal`);
  };
  let unreadableLogged = false;
  const readTerminal = (id: string): EventTask | undefined => {
    try {
      const record: EventTask = JSON.parse(readFileSync(terminalPath(id), 'utf8'));
      if (record.taskId === id && record.status !== 'working') return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !unreadableLogged) {
        unreadableLogged = true;
        trafficLog.error('tasks/terminal-marker', error); // Present but unusable: the task json stays authoritative.
      }
    }
    return undefined;
  };
  const save = (record: EventTask) => {
    mkdirPrivate(directory);
    writeFile(path(record.taskId), JSON.stringify(record));
    unsaved.delete(record.taskId);
    // Disk is the source for terminal tasks; only active observations are cached.
    if (record.status === 'working') records.set(record.taskId, record);
    else records.delete(record.taskId);
  };
  const keep = (record: EventTask) => {
    unsaved.add(record.taskId);
    records.set(record.taskId, record);
  };
  const adopt = (record: EventTask, winner: EventTask) => {
    delete record.result;
    delete record.error;
    Object.assign(record, winner);
    unsaved.delete(record.taskId);
    records.delete(record.taskId);
  };
  const claimTerminal = (
    candidate: EventTask
  ): { won: true } | { won: false; winner?: EventTask } => {
    const marker = terminalPath(candidate.taskId);
    mkdirPrivate(directory);
    const temp = join(directory, `${candidate.taskId}.${randomUUID()}.tmp`);
    writeFileSync(temp, JSON.stringify(candidate), { flag: 'wx', mode: PRIVATE_FILE });
    try {
      try {
        linkSync(temp, marker);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') return { won: false, winner: readTerminal(candidate.taskId) };
        // Filesystems without hard links: an exclusive create is still an atomic create-if-absent.
        if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV'].includes(code ?? '')) throw error;
        try {
          writeFileSync(marker, JSON.stringify(candidate), { flag: 'wx', mode: PRIVATE_FILE });
        } catch (fallback) {
          if ((fallback as NodeJS.ErrnoException).code !== 'EEXIST') throw fallback;
          return { won: false, winner: readTerminal(candidate.taskId) };
        }
      }
      return { won: true };
    } finally {
      rmSync(temp, { force: true });
    }
  };
  /**
   * Publish a terminal result synchronously using an atomic per-task `.terminal` claim.
   * Exactly one server's terminal record wins; any loser adopts the winner's record without writing.
   * Returns whether this call wrote a new terminal result.
   */
  const settle = (
    record: EventTask,
    next: Partial<EventTask> = {},
    throwOnWriteError = false
  ): boolean => {
    let disk: EventTask;
    try {
      disk = read(record.taskId);
    } catch (error) {
      if (throwOnWriteError) throw error;
      trafficLog.error('tasks/reconcile', error);
      Object.assign(record, next);
      keep(record);
      return false;
    }
    if (disk.status !== 'working') {
      const unwritten = unsaved.has(record.taskId);
      adopt(record, disk);
      if (unwritten) {
        // Our marker won but the task json never caught up; retry that write.
        try {
          save(record);
        } catch (error) {
          trafficLog.error('tasks/save', error);
          keep(record);
        }
      }
      return false;
    }
    const candidate: EventTask = { ...record, ...next };
    let claimed: { won: true } | { won: false; winner?: EventTask };
    try {
      claimed = claimTerminal(candidate);
    } catch (error) {
      if (throwOnWriteError) throw error;
      trafficLog.error('tasks/save', error);
      Object.assign(record, next);
      keep(record);
      return false;
    }
    if (!claimed.won) {
      const winner = claimed.winner ?? readTerminal(record.taskId);
      if (winner) {
        adopt(record, winner);
        return false;
      }
      let reread: EventTask;
      try {
        reread = read(record.taskId);
      } catch (error) {
        if (throwOnWriteError) throw error;
        trafficLog.error('tasks/reconcile', error);
        Object.assign(record, next);
        keep(record);
        return false;
      }
      if (reread.status !== 'working') {
        adopt(record, reread);
        return false;
      }
      // An unreadable marker is ignored by read(), so the task json stays authoritative: write it
      // directly, but only once the marker is old enough that it is not a winner mid-write (the wx
      // fallback creates it before its content lands) or a briefly locked file. Retry until then.
      const markerAge = (() => {
        try {
          return Date.now() - statSync(terminalPath(record.taskId)).mtimeMs;
        } catch {
          return undefined;
        }
      })();
      if (markerAge !== undefined && markerAge < UNREADABLE_MARKER_GRACE_MS) {
        Object.assign(record, next);
        keep(record);
        return false;
      }
      if (!existsSync(terminalPath(record.taskId))) {
        const conflict = new Error(`Task ${record.taskId} already claimed terminal status`);
        if (throwOnWriteError) throw conflict;
        trafficLog.error('tasks/save', conflict);
        Object.assign(record, next);
        keep(record);
        return false;
      }
    }
    try {
      save(candidate);
      Object.assign(record, next);
      return true;
    } catch (error) {
      // Keep the marker: read() prefers it over a working json, so the result is already durable.
      if (throwOnWriteError) throw error;
      trafficLog.error('tasks/save', error);
      Object.assign(record, next);
      keep(record);
      return false;
    }
  };
  const read = (id: string): EventTask => {
    try {
      const record: EventTask = JSON.parse(readFileSync(path(id), 'utf8'));
      if (
        record.taskId === id &&
        Object.values(table).some(manager => manager.connector.id === record.connector)
      ) {
        managerFor(record.connector).store.get(record.jobId);
        if (record.status === 'working') {
          const settled = readTerminal(id);
          if (settled) return settled;
        }
        return record;
      }
    } catch {
      /* Invalid or foreign ids are protocol errors. */
    }
    throw new McpError(ErrorCode.InvalidParams, `Unknown task: ${id}`);
  };
  const load = (id: string) => {
    const cached = records.get(id);
    if (cached && unsaved.has(id)) {
      settle(cached); // Retry the unwritten result; a terminal record on disk wins.
      return cached;
    }
    const record = read(id);
    // Concurrent readers must share one record, or a watch completes only one of them.
    if (cached) {
      if (cached.status === 'working' && record.status !== 'working') {
        Object.assign(cached, record);
        watches.get(id)?.controller.abort();
        if (!watches.has(id)) records.delete(id);
        notify(cached);
      }
      return cached;
    }
    if (record.status === 'working') records.set(id, record);
    return record;
  };
  const base = (record: EventTask): Task => ({
    taskId: record.taskId,
    status: record.status,
    statusMessage: record.statusMessage,
    ttl: null,
    pollInterval: POLL_MS,
    createdAt: new Date(record.createdAt).toISOString(),
    lastUpdatedAt: new Date(record.updatedAt).toISOString(),
  });
  const projection = (record: EventTask) => {
    const { resultType: _type, ...task } = modernTask(base(record));
    return {
      ...task,
      ...(record.status === 'completed' ? { result: record.result } : {}),
      ...(record.status === 'failed' ? { error: { code: -32000, message: record.error } } : {}),
    };
  };
  const notify = (record: EventTask) => {
    if (closed) return;
    void server
      .notification({
        method: 'notifications/tasks/status',
        params: (connectionModern ?? record.modern) ? projection(record) : base(record),
      })
      .catch(error => trafficLog.error('notifications/tasks/status', error));
  };
  const stopsWorker = (record: EventTask) => record.cancelWorker ?? !record.follow;
  const ensureWatch = (record: EventTask) => {
    const manager = managerFor(record.connector);
    let active = watches.get(record.taskId);
    if (active || record.status !== 'working' || closed) return active;
    const controller = new AbortController();
    let ready!: () => void;
    const entry = {
      controller,
      done: Promise.resolve(),
      ready: new Promise<void>(resolve => {
        ready = resolve;
      }),
      sample: undefined as (() => void) | undefined,
      cancelling: false,
      completing: false,
      release: () => {},
    };
    entry.release = () => {
      if (watches.get(record.taskId) !== entry) return;
      watches.delete(record.taskId);
      if (!unsaved.has(record.taskId)) records.delete(record.taskId);
    };
    watches.set(record.taskId, entry);
    const poll = setInterval(() => {
      try {
        load(record.taskId);
      } catch (error) {
        trafficLog.error('tasks/reconcile', error);
      }
    }, discovery.pollMs ?? 1000);
    poll.unref();
    entry.done = watchJob(manager, record.jobId, undefined, {
      unlimited: true,
      onEvent() {
        entry.completing = true;
      },
      onReady(sample) {
        entry.sample = sample;
        ready();
      },
      untilNextEvent: record.answered,
      signal: controller.signal,
      markCollected: record.follow,
      showReasoning: record.showReasoning,
      onProgress(message) {
        try {
          load(record.taskId);
        } catch (error) {
          trafficLog.error('tasks/reconcile', error); // A failed reconciliation read is not an observation failure.
        }
        if (record.status !== 'working' || message === record.statusMessage) return;
        record.statusMessage = message;
        record.updatedAt = Date.now();
        notify(record);
      },
    })
      .then(
        result => {
          const { advisory: _advisory, ...context } = record.context;
          settle(record, {
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ...context,
                    ...result,
                    warning:
                      [context.warning, result.warning].filter(Boolean).join(' ') || undefined,
                  }),
                },
              ],
              isError: false,
            },
            status: entry.cancelling && stopsWorker(record) ? 'cancelled' : 'completed',
            statusMessage: `${record.jobId}: ${result.event ?? 'already delivered'}`,
            updatedAt: Date.now(),
          });
          notify(record);
        },
        error => {
          if (controller.signal.aborted) return; // Reconnect can resume a pending observation.
          const message = error instanceof Error ? error.message : String(error);
          settle(record, {
            status: 'failed',
            error: message,
            statusMessage: `${record.jobId}: ${message}`,
            updatedAt: Date.now(),
          });
          notify(record);
        }
      )
      .catch(error => trafficLog.error('tasks/watch', error))
      .finally(() => {
        ready();
        clearInterval(poll);
        // A cancelling watch stays registered until tasks/cancel has persisted its outcome, so a
        // concurrent read cannot start a new watch that claims the next event for a cancelled task.
        if (!entry.cancelling) entry.release();
      });
    return entry;
  };
  const refresh = async (record: EventTask) => {
    const active = ensureWatch(record);
    if (active) {
      await active.ready;
      active.sample?.();
      // A sibling watch may have claimed the current event. Return this task as working
      // unless this particular watch is assembling a result.
      if (active.completing) await active.done;
    }
    return record;
  };
  const get = async (id: string) => {
    const record = load(id);
    await managerFor(record.connector).initialize?.();
    return refresh(record);
  };
  /** `com.anthropic/agent-task` is a Claude Code extension; other clients get plain task results. */
  const agentMeta = (record: EventTask, job: JobMeta, requestMeta?: Record<string, unknown>) => {
    const name = clientNameForRequest(requestMeta, server.getClientVersion?.()?.name);
    if (selfConnectorOf(name) !== 'claude') return undefined;
    const prefix = Object.keys(table).find(key => table[key].connector.id === job.connector)!;
    return {
      'com.anthropic/agent-task': clientAgentTaskMeta.parse({
        kind: `${prefix}-agent`,
        taskId: record.taskId,
        ...(clientWireId.safeParse(job.sessionId).success ? { sessionId: job.sessionId } : {}),
        modelImmediateResponse:
          `${table[prefix].connector.label} agent "${(job.label ?? 'job').slice(0, 80)}" (${(job.model ?? 'default').slice(0, 80)}, ${job.effort ?? 'default'}, ${job.mode}) is job ${job.id}. Task ${record.taskId} returns its next stop, pause, question or approval to you. Answer questions and approvals with agent_answer using jobId ${job.id}; use agent_message to steer or resume stopped jobs.`
            .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ')
            .slice(0, 20000),
      }),
    };
  };

  server.setRequestHandler(
    z.object({
      method: z.literal('server/discover'),
      params: z.object({}).passthrough().optional(),
    }),
    async () => {
      connectionModern = true;
      // The same reply the entry sends before the server has loaded (see discover.ts).
      return discoverResult(discovery.capabilities, discovery.instructions);
    }
  );
  /** Modern task requests need the extension in their own capabilities; legacy ones pass. */
  const checkTaskRequest = (params: any) => {
    if (modern(params) && !declaresTasks(params))
      throw new McpError(MISSING_CLIENT_CAPABILITY, 'Missing required client capability', {
        requiredCapabilities: { extensions: { [TASK_EXTENSION]: {} } },
      });
  };
  /** SEP-2663 removed these for the extension; the 2025-11-25 dialect keeps them. */
  const legacyOnly = (params: any, method: string) => {
    if (modern(params))
      throw new McpError(
        ErrorCode.MethodNotFound,
        `${method} is not part of the 2026-07-28 Tasks extension`
      );
  };
  server.setRequestHandler(loose('tasks/get'), async raw => {
    checkTaskRequest(raw.params);
    const request = valid(GetTaskRequestSchema, raw);
    observer(request.params); // Before anything can notify
    const record = await get(request.params.taskId);
    return observer(request.params) ? projection(record) : base(record);
  });
  server.setRequestHandler(loose('tasks/result'), async (raw, extra) => {
    legacyOnly(raw.params, 'tasks/result');
    const request = valid(GetTaskPayloadRequestSchema, raw);
    observer(request.params);
    const record = await get(request.params.taskId);
    const active = ensureWatch(record);
    if (active)
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          cleanup();
          reject(new McpError(ErrorCode.InvalidRequest, 'Task result wait cancelled'));
        };
        const cleanup = () => extra.signal.removeEventListener('abort', abort);
        extra.signal.addEventListener('abort', abort, { once: true });
        if (extra.signal.aborted) return abort();
        void active.done.then(
          () => {
            cleanup();
            resolve();
          },
          error => {
            cleanup();
            reject(error);
          }
        );
      });
    if (!record.result)
      throw new McpError(ErrorCode.InternalError, record.error ?? 'Task has no event result');
    return record.result;
  });
  server.setRequestHandler(loose('tasks/cancel'), async raw => {
    checkTaskRequest(raw.params);
    const request = valid(CancelTaskRequestSchema, raw);
    observer(request.params);
    // A modern cancel is an empty acknowledgement; the outcome is read with tasks/get.
    const reply = () => (modern(request.params) ? {} : base(record));
    const record = await get(request.params.taskId);
    if (record.status !== 'working') {
      // SEP-2663 acknowledges any known task, terminal or not; 2025-11-25 rejects a terminal one.
      if (modern(request.params)) return {};
      throw new McpError(ErrorCode.InvalidParams, 'Cannot cancel a terminal task');
    }
    const refused = stopsWorker(record) ? discovery.stopRefused?.(request.params) : undefined;
    if (refused) throw new McpError(ErrorCode.InvalidRequest, refused);
    const active = ensureWatch(record)!;
    active.cancelling = true;
    if (!stopsWorker(record)) {
      // An observation (follow, or an answer or steering ack) ends only its own watch; the worker is not ours to stop.
      try {
        active.controller.abort();
        await active.done;
        // Preserve an already-terminal task (for example, a watch that claimed an event before abort).
        if (
          settle(
            record,
            {
              status: 'cancelled',
              statusMessage: `${record.jobId}: watch cancelled`,
              updatedAt: Date.now(),
            },
            true
          )
        )
          notify(record);
        return reply();
      } finally {
        active.release();
      }
    }
    try {
      await managerFor(record.connector).cancel(record.jobId);
    } catch (error) {
      active.cancelling = false;
      // The watch may have ended while cancelling; release it once it is done either way.
      void active.done.finally(active.release);
      throw error;
    }
    try {
      await active.done;
    } finally {
      active.release();
    }
    return reply();
  });
  // Input reaches a worker through agent_answer, and this server never reports `input_required`,
  // so no inputRequests key is outstanding: a known task's update is acknowledged and its
  // responses ignored, as SEP-2663 requires for unknown keys.
  const UpdateTaskRequestSchema = z.object({
    method: z.literal('tasks/update'),
    params: z
      .object({ taskId: z.string(), inputResponses: z.record(z.string(), z.unknown()) })
      .passthrough(),
  });
  server.setRequestHandler(loose('tasks/update'), async raw => {
    if (!modern(raw.params))
      throw new McpError(
        ErrorCode.MethodNotFound,
        'tasks/update needs the 2026-07-28 Tasks extension'
      );
    checkTaskRequest(raw.params);
    const request = valid(UpdateTaskRequestSchema, raw);
    read(request.params.taskId); // Unknown ids are -32602; a read caches nothing.
    return {};
  });
  server.setRequestHandler(loose('tasks/list'), async raw => {
    legacyOnly(raw.params, 'tasks/list');
    const request = valid(ListTasksRequestSchema, raw);
    observer(request.params);
    await Promise.all(Object.values(table).map(manager => manager.initialize?.()));
    if (request.params?.cursor)
      throw new McpError(ErrorCode.InvalidParams, 'Task list has no further pages');
    const tasks = [];
    const files = existsSync(directory) ? readdirSync(directory) : [];
    for (const file of files.filter(file => file.endsWith('.json'))) {
      let record: EventTask;
      try {
        // Listing reports what is stored (or held by a live watch) and never starts a watch.
        const id = file.slice(0, -5);
        const cached = records.get(id);
        record = cached ?? read(id);
        if (cached) managerFor(cached.connector).store.get(cached.jobId); // Skip tasks whose job is gone.
      } catch {
        continue;
      }
      tasks.push(base(record));
    }
    return { tasks };
  });

  return {
    /** The entry answered server/discover before the server connected (see discover.ts). */
    markModern() {
      connectionModern = true;
    },
    async call(name: string, args: any, requestMeta?: Record<string, unknown>) {
      const requestModern = observer({ _meta: requestMeta });
      const callPrefix = Object.keys(table).find(id => name === `${id}_agent`);
      if (!registry.some(tool => tool.name === name))
        throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`, {
          reason: 'unknown_tool',
        });
      if (!supportsTask(prefix, name))
        throw new McpError(ErrorCode.InvalidParams, `Tool ${name} does not support tasks`);
      let manager = table[callPrefix ?? Object.keys(table)[0]];
      if (!callPrefix && args?.jobId) {
        // The store throws JobError unknown_job or invalid_arguments; the request wrapper maps it.
        manager = managerFor(manager.store.get(String(args.jobId)).connector);
      }
      const tool = registry.find(tool => tool.name === name)!;
      try {
        if (tool.prepareArgs) args = tool.prepareArgs(args);
      } catch (error) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Invalid arguments for ${name}: ${error instanceof Error ? error.message : String(error)}`,
          { reason: 'invalid_arguments' }
        );
      }
      const parsed = tool.zodSchema.safeParse(args);
      if (!parsed.success)
        throw new McpError(
          ErrorCode.InvalidParams,
          `Invalid arguments for ${name}: ${parsed.error.message}`,
          { reason: 'invalid_arguments' }
        );
      await manager.initialize?.();
      const validated = parsed.data;
      const before = name === 'agent_answer' ? manager.store.get(validated.jobId) : undefined;
      const context =
        name === 'agent_follow' ? {} : JSON.parse((await startTool(name, validated)) as string);
      const acknowledgement =
        name === 'agent_message' &&
        context.delivered !== 'resumed' &&
        context.delivered !== 'resume-after-stop';
      const jobId = context.resumedJobId ?? context.jobId ?? validated.jobId;
      const job = manager.store.get(jobId);
      manager = managerFor(job.connector);
      const taskId =
        // A replay shares the original's job; concurrent servers could both pick the job id, so it never gets it.
        context.reused === true ||
        acknowledgement ||
        name === 'agent_answer' ||
        existsSync(path(jobId))
          ? randomUUID()
          : jobId;
      const record: EventTask = {
        taskId,
        jobId,
        connector: job.connector,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        modern: requestModern,
        status: acknowledgement ? 'completed' : 'working',
        statusMessage: acknowledgement
          ? `${jobId}: message ${context.delivered}`
          : progressMessage(manager, job),
        ...(acknowledgement
          ? {
              result: {
                content: [{ type: 'text' as const, text: JSON.stringify(context) }],
                isError: false,
              },
            }
          : {}),
        answered: answeredInput(name, validated, context, before),
        context,
        follow: name === 'agent_follow',
        cancelWorker:
          // An idempotency replay returns the original worker; the replaying task has no right to stop it.
          context.reused !== true &&
          (callPrefix !== undefined ||
            name === 'agent_retry' ||
            (name === 'agent_message' && !acknowledgement) ||
            (name === 'agent_answer' && context.resumedJobId !== undefined)),
        showReasoning: validated.showReasoning,
      };
      save(record);
      const marker = join(manager.store.dir(jobId), 'mcp-task.json');
      if (!existsSync(marker)) atomicWrite(marker, '{}');
      await refresh(record);
      const meta = agentMeta(record, job, requestMeta);
      return {
        task: base(record),
        ...(meta ? { _meta: meta } : {}),
        ...(context.advisory ? { advisory: context.advisory } : {}),
        ...(context.capabilities ? { capabilities: context.capabilities } : {}),
        ...(context.preset ? { preset: context.preset, settings: context.settings } : {}),
        ...(context.warning ? { warning: context.warning } : {}),
      };
    },
    /** Number of task records held in memory (active observations and unwritten results); a test seam. */
    cachedTasks: () => records.size,
    activeWatches: () => watches.size,
    close() {
      closed = true;
      for (const record of [...unsaved].flatMap(id => records.get(id) ?? [])) settle(record); // One best-effort flush of results that never reached disk.
      for (const active of watches.values()) active.controller.abort();
      watches.clear();
      records.clear();
    },
  };
}
