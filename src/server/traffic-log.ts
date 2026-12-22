import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { mkdirPrivate } from '../jobs/private-fs.js';
import { basename, dirname, join } from 'node:path';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { toMcpError } from './errors.js';

function bounded(value: string, bytes: number): string {
  if (Buffer.byteLength(value) <= bytes) return value;
  return (
    Buffer.from(value)
      .subarray(0, bytes - 4)
      .toString('utf8') + '…'
  );
}

/** Replaces the user's home directory (and any other Users\name profile path) so logs carry no account names. */
export function redactPaths(text: string): string {
  const home = homedir();
  let result = text;
  const slash = String.fromCharCode(92);
  for (const variant of new Set([
    home,
    home.split(slash).join('/'),
    home.split(slash).join(slash + slash),
  ]))
    if (variant) result = result.split(variant).join('~');
  return result
    .replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"']+/gi, '~')
    .replace(/\/(?:home|Users)\/[^/\s"']+/g, '~');
}

/**
 * A log-safe description of an error: no argument values (Zod messages quote them), home paths
 * redacted, a short single-line message and a stack of at most 2 KB.
 */
export function describeError(error: unknown): { error: string; stack?: string } {
  let message: string;
  const issues = (error as { issues?: Array<{ path?: unknown[]; code?: string }> } | undefined)
    ?.issues;
  if (Array.isArray(issues))
    message = `validation failed: ${issues
      .slice(0, 10)
      .map(issue => `${(issue.path ?? []).join('.')}:${issue.code}`)
      .join(', ')}`;
  else {
    message = error instanceof Error ? error.message : String(error);
    message = message.replace(/^(.*?Invalid arguments for [\w-]+):[\s\S]*$/, '$1');
  }
  message = redactPaths(message).replace(/\s+/g, ' ').slice(0, 500);
  // The first stack line repeats the message, which may quote argument values: keep frames only.
  const frames =
    error instanceof Error && error.stack
      ? error.stack.slice(Math.max(0, error.stack.search(/\n\s+at /)))
      : undefined;
  const stack = frames
    ? bounded(`${error instanceof Error ? error.name : 'Error'}${redactPaths(frames)}`, 2048)
    : undefined;
  return { error: message, stack };
}

/** Never serialize worker content into the traffic log, even at full level. */
function safeSummary(message: any, full: boolean) {
  const params = message.params;
  const result = message.result;
  const summary: Record<string, unknown> = {};
  if (params?.name) summary.tool = params.name;
  if (params?.arguments) {
    // One 200-character budget for the entire argument preview, with sensitive
    // values removed before serialization (including nested argument objects).
    const safeKeys = new Set([
      'jobId',
      'qid',
      'cwd',
      'mode',
      'model',
      'effort',
      'label',
      'transport',
      'name',
      'limit',
      'offset',
      'timeoutMin',
      'worktree',
      'remove',
      'decision',
    ]);
    const redact = (key: string, value: unknown) =>
      typeof value === 'string'
        ? safeKeys.has(key)
          ? redactPaths(value).slice(0, 200)
          : `[redacted ${value.length} chars]`
        : value;
    summary.arguments = JSON.stringify(params.arguments, redact).slice(0, 200);
  }
  const body = result ?? params;
  if (body && typeof body === 'object') {
    summary.fields = Object.keys(body).slice(0, full ? 100 : 30);
    for (const key of ['taskId', 'status', 'resultType', 'isError'])
      if (body[key] !== undefined) summary[key] = body[key];
    if (Array.isArray(body.content)) summary.contentBlocks = body.content.length;
    if (Array.isArray(body.tasks))
      summary.tasks = body.tasks.map((task: any) => ({ taskId: task.taskId, status: task.status }));
    if (Array.isArray(body.tools)) summary.tools = body.tools.map((tool: any) => tool.name);
  }
  if (message.error)
    summary.error = {
      code: message.error.code,
      message: redactPaths(
        String(message.error.message ?? '')
          .replace(/^(.*?Invalid arguments for [\w-]+):[\s\S]*$/, '$1')
          .replace(/\s+/g, ' ')
      ).slice(0, 300),
    };
  return summary;
}

/** Exact UTF-8 JSON byte length without allocating a serialized copy of the whole message. */
function jsonStringByteLength(text: string): number {
  let bytes = 2; // quotes
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x22 || code === 0x5c) bytes += 2;
    else if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d)
      bytes += 2;
    else if (code < 0x20) bytes += 6;
    else if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 6; // lone high surrogate becomes \uXXXX
    } else if (code >= 0xdc00 && code <= 0xdfff)
      bytes += 6; // lone low surrogate becomes \uXXXX
    else bytes += 3;
  }
  return bytes;
}

function jsonByteLength(value: unknown, seen = new Set<unknown>()): number {
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case 'boolean':
      return value ? 4 : 5;
    case 'number':
      return Number.isFinite(value) ? String(value).length : 4;
    case 'string':
      return jsonStringByteLength(value);
    case 'object': {
      if (seen.has(value)) return 4;
      const toJSON = (value as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === 'function') {
        seen.add(value);
        try {
          return jsonByteLength(toJSON.call(value), seen);
        } finally {
          seen.delete(value);
        }
      }
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          let bytes = 2;
          for (let i = 0; i < value.length; i++) {
            if (i > 0) bytes += 1;
            const item = value[i];
            const kind = typeof item;
            bytes +=
              item === undefined || kind === 'function' || kind === 'symbol'
                ? 4
                : jsonByteLength(item, seen);
          }
          return bytes;
        }
        let bytes = 2;
        let first = true;
        for (const [key, entry] of Object.entries(value)) {
          const kind = typeof entry;
          if (entry === undefined || kind === 'function' || kind === 'symbol') continue;
          if (!first) bytes += 1;
          first = false;
          bytes += jsonStringByteLength(key) + 1 + jsonByteLength(entry, seen);
        }
        return bytes;
      } finally {
        seen.delete(value);
      }
    }
    default:
      return 4;
  }
}

const openLogs = new Set<TrafficLog>();
let exitHookInstalled = false;
function trackOpenLog(log: TrafficLog) {
  openLogs.add(log);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const active of [...openLogs]) active.close();
  });
}

function unlinkIfExists(path: string) {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function renameIfExists(from: string, to: string) {
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export class TrafficLog {
  readonly path: string;
  private fd: number | undefined;
  private size = 0;
  private dirCreated = false;
  constructor(
    connector: string,
    home = process.env.AGENTS_JOBS_HOME || join(homedir(), '.agents-jobs'),
    private readonly maxBytes = 5 * 1024 * 1024,
    private readonly full = process.env.AGENTS_JOBS_DEBUG === 'full'
  ) {
    this.path = join(home, 'logs', `${connector}-${process.pid}.ndjson`);
  }
  private open(): number {
    if (this.fd !== undefined) return this.fd;
    if (!this.dirCreated) {
      mkdirPrivate(dirname(this.path));
      this.dirCreated = true;
    }
    const fd = openSync(this.path, 'a', 0o600);
    this.size = fstatSync(fd).size;
    this.fd = fd;
    trackOpenLog(this);
    return fd;
  }
  private rotate() {
    this.close();
    unlinkIfExists(this.path + '.2');
    renameIfExists(this.path + '.1', this.path + '.2');
    renameIfExists(this.path, this.path + '.1');
    this.open();
  }
  close() {
    openLogs.delete(this);
    if (this.fd === undefined) return;
    const fd = this.fd;
    this.fd = undefined;
    this.size = 0;
    try {
      closeSync(fd);
    } catch {
      /* Already closed. */
    }
  }
  private append(entry: object) {
    try {
      const buf = Buffer.from(JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
      let fd = this.open();
      if (this.size > 0 && this.size + buf.length > this.maxBytes) {
        this.rotate();
        fd = this.fd!;
      }
      let offset = 0;
      while (offset < buf.length) {
        offset += writeSync(fd, buf, offset, buf.length - offset);
      }
      this.size += buf.length;
    } catch (error) {
      this.close();
      this.dirCreated = false;
      // Logging must never break a worker or corrupt the JSON-RPC stdout stream.
      process.stderr.write(`Traffic log write failed: ${(error as Error).message}\n`);
    }
  }
  message(dir: 'in' | 'out', message: any, size?: number) {
    this.append({
      dir,
      method: message.method,
      id: message.id,
      size: size ?? jsonByteLength(message),
      summary: bounded(JSON.stringify(safeSummary(message, this.full)), this.full ? 16384 : 2048),
    });
  }
  error(step: string, error: unknown) {
    this.append({
      dir: 'out',
      method: step,
      size: 0,
      summary: bounded(JSON.stringify(describeError(error)), this.full ? 16384 : 4096),
    });
  }
  /** Delete rotated traffic logs no server has written for maxAgeMs; per-pid files are never reused. */
  prune(maxAgeMs = 3 * 24 * 60 * 60 * 1000, now = Date.now()) {
    const dir = dirname(this.path),
      own = basename(this.path);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(own) || !/^[\w.-]+-\d+\.ndjson(\.[12])?$/.test(name)) continue;
      try {
        if (now - statSync(join(dir, name)).mtimeMs > maxAgeMs) unlinkSync(join(dir, name));
      } catch {
        /* Another server pruned or is writing it. */
      }
    }
  }
  tail(lines: number) {
    // Read at most the three bounded files, oldest first. No worker files are read.
    return ['.2', '.1', '']
      .filter(suffix => existsSync(this.path + suffix))
      .flatMap(suffix =>
        readFileSync(this.path + suffix, 'utf8')
          .trimEnd()
          .split('\n')
      )
      .slice(-lines);
  }
}

export const trafficLog = new TrafficLog('agents');

/** Cover all application request handlers, including task and discovery handlers. */
export function installRequestErrorReporting(server: Server, log = trafficLog) {
  const set = server.setRequestHandler.bind(server);
  server.setRequestHandler = ((schema: any, handler: any) =>
    set(schema, async (request: any, extra: any) => {
      try {
        return await handler(request, extra);
      } catch (error) {
        log.error(request.method, error);
        const mapped = toMcpError(error);
        const code = mapped instanceof McpError ? mapped.code : ErrorCode.InternalError;
        const data =
          mapped instanceof McpError && mapped.data && typeof mapped.data === 'object'
            ? mapped.data
            : {};
        const detail = error instanceof Error ? error.message : String(error);
        throw new McpError(code, `${request.method} handler: ${detail}`, {
          ...data,
          step: request.method,
        });
      }
    })) as Server['setRequestHandler'];
}
