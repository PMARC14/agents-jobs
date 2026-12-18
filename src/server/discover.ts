import { PassThrough, type Readable, type Writable } from 'node:stream';

// Node built-ins only: the entry loads this before the MCP SDK and the job modules, so a cold
// start answers `server/discover` inside a client's probe bound (about 3 s in Claude Code 2.1.347).

export const MODERN_PROTOCOL = '2026-07-28';
export const TASK_EXTENSION = 'io.modelcontextprotocol/tasks';
export const APPS_EXTENSION = 'io.modelcontextprotocol/ui';
export const SERVER_INFO_META = 'io.modelcontextprotocol/serverInfo';
export const SERVER_INFO = { name: 'agents', version: '3.0.0' };
export const taskCapabilities = { list: {}, cancel: {}, requests: { tools: { call: {} } } };
/** The server's capabilities as `initialize` (2025-11-25) reports them. */
export const SERVER_CAPABILITIES = {
  tools: {},
  logging: {},
  resources: {},
  tasks: taskCapabilities,
  extensions: { [APPS_EXTENSION]: {} },
};

/** The 2026-07-28 form: the extension replaces the 2025 `tasks` capability, and logging is deprecated (SEP-2577). */
export function modernCapabilities(capabilities: Record<string, unknown>) {
  const { tasks: _tasks, logging: _logging, extensions, ...rest } = capabilities;
  return {
    ...rest,
    extensions: { ...(extensions as Record<string, object>), [TASK_EXTENSION]: {} },
  };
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

/** Every protocol version this server accepts in a request's `_meta`: 2026-07-28 and the SDK's 2025 dialect versions. */
export const KNOWN_PROTOCOLS = [
  MODERN_PROTOCOL,
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
];
const VERSION_META = 'io.modelcontextprotocol/protocolVersion';
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/**
 * The -32022 error for a request whose `_meta` names a protocol version this server does not
 * speak; undefined for a known version or none (2025 clients send none).
 */
export function unsupportedVersion(params: any) {
  const requested = params?._meta?.[VERSION_META];
  if (requested === undefined || KNOWN_PROTOCOLS.includes(requested)) return undefined;
  return {
    code: UNSUPPORTED_PROTOCOL_VERSION,
    message: 'Unsupported protocol version',
    data: { supported: KNOWN_PROTOCOLS, requested },
  };
}

export interface EarlyInput {
  /** Every byte read so far that was not an answered discover, then the rest of the input. */
  input: Readable;
  /** Discover requests answered before the server connected, with their replies, for the traffic log. */
  answered: { request: unknown; reply: unknown }[];
  /**
   * Stop reading the original input once the server has closed its transport: the SDK pauses only
   * the stream it was given, so without this the original input keeps the process alive.
   */
  release(): void;
}

let early: (() => EarlyInput) | undefined;

/**
 * Answer `server/discover` from the first byte of input until the server takes over the stream.
 * Other messages wait, in order, for the server. Resolves once the first message has been handled,
 * the input ends or fails, or after `firstMessageMs`: module loading runs in long synchronous
 * stretches, so a discover that arrives during the load could wait for most of it.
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
  /** Complete lines to pass on, as received (CRLF and all), in order. */
  const kept: Buffer[] = [];
  /** Pieces of the line still waiting for its newline. */
  let partial: Buffer[] = [];
  const answered: EarlyInput['answered'] = [];
  let ended = false;
  let closed = false;
  let failure: Error | undefined;
  let outputBroken = false;
  let rest: PassThrough | undefined;
  let replaying = false;
  let released = false;
  const reply = (message: object) => {
    if (outputBroken) return;
    try {
      output.write(JSON.stringify(message) + '\n');
    } catch {
      outputBroken = true;
    }
  };
  const onLine = (line: Buffer) => {
    let request: any;
    try {
      request = JSON.parse(line.toString('utf8'));
    } catch {
      /* The server reports malformed input. */
    }
    const id = request?.id;
    if (
      request?.method === 'server/discover' &&
      (typeof id === 'string' || typeof id === 'number')
    ) {
      const error = unsupportedVersion(request.params);
      const message = error
        ? { jsonrpc: '2.0', id, error }
        : { jsonrpc: '2.0', id, result: discoverResult() };
      reply(message);
      answered.push({ request, reply: message });
    } else kept.push(line);
    firstMessage();
  };
  const onData = (chunk: Buffer) => {
    // Only the new chunk is scanned; a line is joined and parsed once, when its newline arrives.
    let start = 0;
    for (let end; (end = chunk.indexOf(0x0a, start)) >= 0; start = end + 1) {
      const piece = chunk.subarray(start, end + 1);
      onLine(partial.length ? Buffer.concat([...partial, piece]) : piece);
      partial = [];
    }
    if (start < chunk.length) partial.push(chunk.subarray(start));
  };
  const onEnd = () => {
    ended = true;
    firstMessage();
  };
  // An input that closes without an end (or fails) still ends the server's stream, so it disconnects.
  const onClose = () => {
    closed = true;
    firstMessage();
    if (rest && !replaying && !released && !ended && !rest.writableEnded) rest.end();
  };
  const onError = (error: Error) => {
    failure = error;
    firstMessage();
    if (!released) rest?.destroy(error);
  };
  const onOutputError = () => {
    outputBroken = true;
  };
  input.on('data', onData);
  input.once('end', onEnd);
  input.once('close', onClose);
  input.on('error', onError);
  output.on('error', onOutputError);
  early = () => {
    early = undefined;
    input.off('data', onData);
    input.pause(); // Nothing is read while the buffered bytes are replayed.
    output.off('error', onOutputError);
    const stream = (rest = new PassThrough());
    // The transport listens for errors only while connected; a forwarded error never goes unhandled.
    stream.on('error', () => undefined);
    replaying = true;
    void (async () => {
      // Replay in order, respecting the reader's backpressure.
      for (const piece of [...kept, ...partial]) {
        if (stream.destroyed) return;
        if (!stream.write(piece))
          await new Promise<void>(resolve => {
            const done = () => {
              stream.off('drain', done);
              stream.off('close', done);
              resolve();
            };
            stream.on('drain', done);
            stream.on('close', done);
          });
      }
      kept.length = 0;
      partial = [];
      replaying = false;
      if (released) return;
      if (failure) stream.destroy(failure);
      else if (ended || closed || outputBroken) stream.end();
      else input.pipe(stream);
    })();
    const release = () => {
      if (released) return;
      released = true;
      input.unpipe(stream);
      input.pause();
      stream.destroy();
    };
    return { input: stream, answered, release };
  };
  return ready;
}

/** Hand the input stream to the server; undefined when nothing read it early. */
export function takeEarlyInput(): EarlyInput | undefined {
  return early?.();
}
