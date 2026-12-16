import { PassThrough, type Readable, type Writable } from 'node:stream';

// Node built-ins only: the entry loads this before the MCP SDK and the job modules, so a cold
// start answers `server/discover` inside a client's probe bound (about 3 s in Claude Code 2.1.347).

export const MODERN_PROTOCOL = '2026-07-28';
export const TASK_EXTENSION = 'io.modelcontextprotocol/tasks';
export const SERVER_INFO_META = 'io.modelcontextprotocol/serverInfo';
export const SERVER_INFO = { name: 'agents', version: '3.0.0' };
export const taskCapabilities = { list: {}, cancel: {}, requests: { tools: { call: {} } } };
/** The server's capabilities as `initialize` (2025-11-25) reports them. */
export const SERVER_CAPABILITIES = {
  tools: {},
  logging: {},
  resources: {},
  tasks: taskCapabilities,
};

/** The 2026-07-28 form: the extension replaces the 2025 `tasks` capability, and logging is deprecated (SEP-2577). */
export function modernCapabilities(capabilities: Record<string, unknown>) {
  const { tasks: _tasks, logging: _logging, ...rest } = capabilities;
  return { ...rest, extensions: { [TASK_EXTENSION]: {} } };
}

/** The complete `server/discover` result as it goes on the wire. */
export function discoverResult(
  capabilities: Record<string, unknown> = SERVER_CAPABILITIES,
  instructions?: string
) {
  return {
    resultType: 'complete',
    ttlMs: 0,
    cacheScope: 'private',
    supportedVersions: [MODERN_PROTOCOL],
    capabilities: modernCapabilities(capabilities),
    ...(instructions ? { instructions } : {}),
    _meta: { [SERVER_INFO_META]: SERVER_INFO },
  };
}

export interface EarlyInput {
  /** Every byte read so far that was not an answered discover, then the rest of the input. */
  input: Readable;
  /** Discover requests answered before the server connected, with their replies, for the traffic log. */
  answered: { request: unknown; reply: unknown }[];
}

let early: (() => EarlyInput) | undefined;

/**
 * Answer `server/discover` from the first byte of input until the server takes over the stream.
 * Other messages wait, in order, for the server. Resolves once the first message has been handled
 * (or after `firstMessageMs`): loading the server blocks the event loop, so a discover that
 * arrives during the load would wait for all of it.
 */
export function startEarlyDiscover(
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  firstMessageMs = 1000
): Promise<void> {
  let firstMessage!: () => void;
  const ready = new Promise<void>(resolve => {
    firstMessage = resolve;
    setTimeout(resolve, firstMessageMs).unref();
  });
  let buffered = Buffer.alloc(0);
  const answered: EarlyInput['answered'] = [];
  const onData = (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    let start = 0;
    const kept: Buffer[] = [];
    for (let end; (end = buffered.indexOf(0x0a, start)) >= 0; start = end + 1) {
      const line = buffered.subarray(start, end + 1);
      let request: any;
      try {
        request = JSON.parse(line.toString('utf8'));
      } catch {
        /* The server reports malformed input. */
      }
      if (request?.method === 'server/discover' && request.id !== undefined) {
        const reply = { jsonrpc: '2.0', id: request.id, result: discoverResult() };
        output.write(JSON.stringify(reply) + '\n');
        answered.push({ request, reply });
      } else kept.push(line);
      firstMessage();
    }
    buffered = Buffer.concat([...kept, buffered.subarray(start)]);
  };
  input.on('data', onData);
  early = () => {
    input.off('data', onData);
    const rest = new PassThrough();
    rest.write(buffered);
    // An input that ended while the server loaded ends the handed-over stream too.
    if (input.readableEnded) rest.end();
    else input.pipe(rest);
    early = undefined;
    return { input: rest, answered };
  };
  return ready;
}

/** Hand the input stream to the server; undefined when nothing read it early. */
export function takeEarlyInput(): EarlyInput | undefined {
  return early?.();
}
