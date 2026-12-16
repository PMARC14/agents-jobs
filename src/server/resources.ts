import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { Logger } from './logger.js';
import { modern } from './mcp-tasks.js';
import { JobError } from '../jobs/errors.js';
import type { JobMeta } from '../jobs/connector.js';
import type { JobFile, JobStore } from '../jobs/store.js';
import {
  filesFromPatch,
  findSection,
  sectionText,
  splitPatch,
  statFromFiles,
} from '../jobs/patch-view.js';

/** Read-only `agents://` resources over saved job files. Reads never collect, claim events or write. */

export const RESOURCE_CAP = 65536;
/** Jobs offered by `resources/list` and the `agents://jobs` index. */
export const RECENT_JOBS = 25;
const PAGE_SIZE = 50;
/** 2025-11-25 recommends -32002 for a missing resource; 2026-07-28 uses invalid params. */
const NOT_FOUND_LEGACY = -32002;
const ARTIFACTS = ['status', 'stat', 'patch', 'final'] as const;
type Artifact = (typeof ARTIFACTS)[number];

/** Private and never cached: job data changes while it runs. Sent in both protocol dialects. */
const FRESH = { ttlMs: 0, cacheScope: 'private' } as const;

const MIME: Record<Artifact, string> = {
  status: 'application/json',
  stat: 'text/plain',
  patch: 'text/x-diff',
  final: 'text/plain',
};

export const resourceTemplates = [
  ...ARTIFACTS.map(name => ({
    uriTemplate: `agents://jobs/{id}/${name}`,
    name: `job-${name}`,
    description: `Read-only ${name} of one job.`,
    mimeType: MIME[name],
  })),
  {
    uriTemplate: 'agents://jobs/{id}/patch/{file}',
    name: 'job-patch-file',
    description:
      'One file of a job patch; file is the percent-encoded path from the patch headers.',
    mimeType: 'text/x-diff',
  },
];

/** Same ceiling as agent_read's patch viewer for anything that parses a whole patch. */
const PATCH_READ_LIMIT = 64 * 1024 * 1024;
const FILE_SEGMENT_MAX = 1024;
/** Longest string any projected job field may carry. */
const FIELD_MAX = 200;

/** Thrown for a missing job, artifact or file; the handler picks the JSON-RPC code for the dialect. */
export class ResourceNotFound extends Error {}

const notFound = (message = 'Resource not found') => new ResourceNotFound(message);
const invalid = (message: string) => new McpError(ErrorCode.InvalidParams, message);
const clip = (value: string | undefined, max = FIELD_MAX) =>
  value !== undefined && value.length > max ? `${value.slice(0, max)}...` : value;

const footer = (id: string, name: string, total: number | undefined, file?: string) =>
  `\n\n[truncated at ${RESOURCE_CAP}${total === undefined ? '' : ` of ${total}`} characters; ` +
  `read the saved file with agent_read {jobId: "${id}", name: "${name}", ${file === undefined ? '' : `file: ${JSON.stringify(file)}, `}offset: ${RESOURCE_CAP}}]`;

function cap(text: string, id: string, name: string, file?: string): string {
  return text.length <= RESOURCE_CAP
    ? text
    : text.slice(0, RESOURCE_CAP) + footer(id, name, text.length, file);
}

/**
 * First RESOURCE_CAP characters of a saved file through one descriptor, with a footer when more
 * follows. The exact total is reported only when the whole file was within reach of that one read.
 */
function readHead(store: JobStore, id: string, name: JobFile): string {
  let fd: number;
  try {
    fd = openSync(store.path(id, name), 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw notFound();
    throw error;
  }
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, 4 * (RESOURCE_CAP + 1)));
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, length).toString('utf8');
    if (text.length <= RESOURCE_CAP && length >= size) return text;
    const head = text.slice(0, RESOURCE_CAP);
    return head + footer(id, name, length >= size ? text.length : undefined);
  } finally {
    closeSync(fd);
  }
}

/** A whole saved file for parsing; over the viewer's ceiling it is refused, never clipped. */
function readWhole(store: JobStore, id: string, name: JobFile): string {
  let fd: number;
  try {
    fd = openSync(store.path(id, name), 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw notFound();
    throw error;
  }
  try {
    const size = fstatSync(fd).size;
    if (size > PATCH_READ_LIMIT)
      throw invalid(
        `The saved ${name} is larger than ${PATCH_READ_LIMIT} bytes; page it with agent_read {jobId: "${id}", name: "${name}"}`
      );
    const buffer = Buffer.alloc(size);
    const length = readSync(fd, buffer, 0, size, 0);
    return buffer.subarray(0, length).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

// Resource reads.

/** The fixed URI grammar. Anything else is rejected before the store is touched. */
export function parseUri(
  uri: string
): { kind: 'index' } | { kind: 'job'; id: string; artifact: Artifact; file?: string } {
  if (uri === 'agents://jobs') return { kind: 'index' };
  // `file` is exactly one percent-encoded path segment: no raw slash, space, `?` or `#`.
  const match = new RegExp(
    `^agents://jobs/([A-Za-z0-9-]{1,128})/(status|stat|patch|final)(?:/([A-Za-z0-9._~%!$&'()*+,;=:@-]{1,${FILE_SEGMENT_MAX}}))?$`
  ).exec(uri);
  if (!match || (match[3] !== undefined && match[2] !== 'patch'))
    throw invalid(`Unsupported resource URI: ${uri.slice(0, 100)}`);
  let file: string | undefined;
  if (match[3] !== undefined) {
    try {
      file = decodeURIComponent(match[3]);
    } catch {
      throw invalid('Malformed percent-encoding in file.');
    }
    if (!file || file.includes('\0')) throw invalid('Invalid file in resource URI.');
  }
  return { kind: 'job', id: match[1]!, artifact: match[2] as Artifact, file };
}

function statusOf(job: JobMeta) {
  return {
    jobId: job.id,
    connector: clip(job.connector),
    label: clip(job.label),
    state: clip(job.state),
    reason: clip(job.reason),
    failureReason: clip(job.failureReason),
    mode: clip(job.mode),
    model: clip(job.model),
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    seq: job.seq ?? 0,
    exitCode: job.exitCode,
    verify: job.verify && {
      passed: job.verify.passed,
      exitCode: job.verify.exitCode,
      timedOut: job.verify.timedOut,
    },
    worktreeEscape: job.worktreeEscape ? true : undefined,
    awaitingInput: job.awaitingInput ? true : undefined,
    pendingApproval: job.pendingApproval ? true : undefined,
  };
}

function loadJob(store: JobStore, id: string): JobMeta {
  try {
    return store.get(id); // Validates the id and demands an exact-case match.
  } catch (error) {
    if (error instanceof JobError)
      throw error.reason === 'unknown_job'
        ? notFound(`Unknown job: ${id}`)
        : invalid(`Invalid job id: ${id}`);
    throw error;
  }
}

/** Valid JSON within the read cap: whole job entries are dropped from the end, never text. */
function boundedJson(items: unknown[]): string {
  let kept = items;
  let text = JSON.stringify(kept, null, 2);
  while (text.length > RESOURCE_CAP && kept.length > 0) {
    kept = kept.slice(0, Math.floor(kept.length / 2));
    text = JSON.stringify(kept, null, 2);
  }
  return text;
}

async function readResourceUnchecked(store: JobStore, uri: string) {
  const parsed = parseUri(uri);
  const done = (mimeType: string, text: string) => ({
    contents: [{ uri, mimeType, text }],
    ...FRESH,
  });
  if (parsed.kind === 'index')
    return done('application/json', boundedJson(store.list().slice(0, RECENT_JOBS).map(statusOf)));
  const { id, artifact, file } = parsed;
  const job = loadJob(store, id);
  if (artifact === 'status') return done(MIME.status, JSON.stringify(statusOf(job), null, 2));
  if (artifact === 'final') return done(MIME.final, readHead(store, id, 'final'));
  if (file !== undefined) {
    const section = findSection(splitPatch(readWhole(store, id, 'patch')), file);
    if (!section) throw notFound(`No such file in the patch of job ${id}`);
    return done(MIME.patch, cap(sectionText(section), id, 'patch', section.path));
  }
  // The whole patch is served raw so the footer offset lines up with agent_read name: 'patch'.
  if (artifact === 'patch') return done(MIME.patch, readHead(store, id, 'patch'));
  // stat: the saved stat.txt first; the patch is parsed only when there is none.
  let saved: string | undefined;
  try {
    saved = readHead(store, id, 'stat');
  } catch (error) {
    if (!(error instanceof ResourceNotFound)) throw error;
  }
  if (saved) return done(MIME.stat, saved);
  return done(
    MIME.stat,
    cap(statFromFiles(filesFromPatch(readWhole(store, id, 'patch'))), id, 'stat')
  );
}

/** Logs the real failure server-side; the client sees a generic message with no paths. */
export async function readResource(store: JobStore, uri: string) {
  try {
    return await readResourceUnchecked(store, uri);
  } catch (error) {
    if (error instanceof ResourceNotFound || error instanceof McpError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw notFound();
    Logger.error(`resources/read ${uri.slice(0, 100)} failed:`, error);
    throw new McpError(ErrorCode.InternalError, 'The resource could not be read.');
  }
}

function sizeOf(store: JobStore, id: string, name: 'final' | 'patch'): number {
  try {
    return statSync(store.path(id, name)).size;
  } catch {
    return 0;
  }
}

function listUnchecked(store: JobStore, cursor?: string) {
  let start = 0;
  if (cursor !== undefined) {
    if (!/^[0-9]{1,6}$/.test(cursor)) throw invalid('Invalid cursor.');
    start = Number(cursor);
  }
  const resources: { uri: string; name: string; description?: string; mimeType: string }[] = [
    {
      uri: 'agents://jobs',
      name: 'jobs',
      description: `The ${RECENT_JOBS} most recent jobs.`,
      mimeType: 'application/json',
    },
  ];
  // peek() shares one scan for a couple of seconds, so paging does not rescan the store.
  for (const job of store.peek().slice(0, RECENT_JOBS)) {
    const label = job.label ? `${clip(job.label, 80)} (${job.id})` : job.id;
    const add = (artifact: Artifact) =>
      resources.push({
        uri: `agents://jobs/${job.id}/${artifact}`,
        name: `${label} ${artifact}`,
        mimeType: MIME[artifact],
      });
    add('status');
    if (sizeOf(store, job.id, 'final') > 0) add('final');
    if (sizeOf(store, job.id, 'patch') > 0) {
      add('stat');
      add('patch');
    }
  }
  const end = start + PAGE_SIZE;
  return {
    resources: resources.slice(start, end),
    ...(end < resources.length ? { nextCursor: String(end) } : {}),
    ...FRESH,
  };
}

/** Same sanitizing as reads: a store failure is logged here and never reaches the client or traffic log. */
export function listResources(store: JobStore, cursor?: string) {
  try {
    return listUnchecked(store, cursor);
  } catch (error) {
    if (error instanceof McpError) throw error;
    Logger.error('resources/list failed:', error);
    throw new McpError(ErrorCode.InternalError, 'The resource list could not be read.');
  }
}

/** Advertises nothing but `resources: {}`: no subscribe and no listChanged. */
export function registerResources(server: Server, store: JobStore) {
  server.setRequestHandler(ListResourcesRequestSchema, async request =>
    listResources(store, request.params?.cursor)
  );
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates,
    ...FRESH,
  }));
  server.setRequestHandler(ReadResourceRequestSchema, async request => {
    try {
      return await readResource(store, request.params.uri);
    } catch (error) {
      if (!(error instanceof ResourceNotFound)) throw error;
      throw new McpError(
        modern(request.params) ? ErrorCode.InvalidParams : NOT_FOUND_LEGACY,
        error.message
      );
    }
  });
}
