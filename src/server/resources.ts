import { readFileSync, statSync } from 'node:fs';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { JobError } from '../jobs/errors.js';
import type { JobMeta } from '../jobs/connector.js';
import type { JobStore } from '../jobs/store.js';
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
const NOT_FOUND = -32002;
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

const footer = (id: string, name: string, total: number, file?: string) =>
  `\n\n[truncated at ${RESOURCE_CAP} of ${total} characters; ` +
  `read the saved file with agent_read {jobId: "${id}", name: "${name}", ${file === undefined ? '' : `file: ${JSON.stringify(file)}, `}offset: ${RESOURCE_CAP}}]`;

function cap(text: string, id: string, name: string, file?: string): string {
  return text.length <= RESOURCE_CAP
    ? text
    : text.slice(0, RESOURCE_CAP) + footer(id, name, text.length, file);
}

/** Same ceiling as agent_read's patch viewer. */
const PATCH_READ_LIMIT = 64 * 1024 * 1024;

function readPatch(store: JobStore, id: string): string {
  const path = store.path(id, 'patch');
  if (statSync(path).size > PATCH_READ_LIMIT)
    throw new McpError(
      ErrorCode.InvalidRequest,
      `patch.diff is larger than ${PATCH_READ_LIMIT} bytes; page it with agent_read {jobId: "${id}", name: "patch"}`
    );
  return readFileSync(path, 'utf8');
}

// Resource reads.

const notFound = (message: string) => new McpError(NOT_FOUND, message);

/** The fixed URI grammar. Anything else is rejected before the store is touched. */
export function parseUri(
  uri: string
): { kind: 'index' } | { kind: 'job'; id: string; artifact: Artifact; file?: string } {
  if (uri === 'agents://jobs') return { kind: 'index' };
  const match =
    /^agents:\/\/jobs\/([A-Za-z0-9-]{1,128})\/(status|stat|patch|final)(?:\/([^?#]+))?$/.exec(uri);
  if (!match || (match[3] !== undefined && match[2] !== 'patch'))
    throw new McpError(ErrorCode.InvalidParams, `Unsupported resource URI: ${uri.slice(0, 200)}`);
  let file: string | undefined;
  if (match[3] !== undefined) {
    try {
      file = decodeURIComponent(match[3]);
    } catch {
      throw new McpError(ErrorCode.InvalidParams, 'Malformed percent-encoding in file.');
    }
    if (!file || file.includes('\0'))
      throw new McpError(ErrorCode.InvalidParams, 'Invalid file in resource URI.');
  }
  return { kind: 'job', id: match[1]!, artifact: match[2] as Artifact, file };
}

function statusOf(job: JobMeta) {
  return {
    jobId: job.id,
    connector: job.connector,
    label: job.label,
    state: job.state,
    reason: job.reason,
    failureReason: job.failureReason,
    mode: job.mode,
    model: job.model,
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
        : new McpError(ErrorCode.InvalidParams, `Invalid job id: ${id}`);
    throw error;
  }
}

export async function readResource(store: JobStore, uri: string) {
  const parsed = parseUri(uri);
  const done = (mimeType: string, text: string) => ({
    contents: [{ uri, mimeType, text }],
    ...FRESH,
  });
  if (parsed.kind === 'index')
    return done(
      'application/json',
      JSON.stringify(store.list().slice(0, RECENT_JOBS).map(statusOf), null, 2)
    );
  const { id, artifact, file } = parsed;
  const job = loadJob(store, id);
  if (artifact === 'status') return done(MIME.status, JSON.stringify(statusOf(job), null, 2));
  if (artifact === 'final') {
    const page = await store.page(id, 'final', 0, RESOURCE_CAP);
    return done(
      MIME.final,
      page.total > RESOURCE_CAP ? page.text + footer(id, 'final', page.total) : page.text
    );
  }
  const patch = readPatch(store, id);
  const sections = splitPatch(patch);
  if (file !== undefined) {
    const section = findSection(sections, file);
    if (!section) throw notFound(`No such file in the patch of job ${id}`);
    return done(MIME.patch, cap(sectionText(section), id, 'patch', section.path));
  }
  if (artifact === 'stat') {
    let saved = '';
    try {
      saved = readFileSync(store.path(id, 'stat'), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return done(MIME.stat, cap(saved || statFromFiles(filesFromPatch(patch)), id, 'stat'));
  }
  const body = sections.length ? sections.map(sectionText).join('\n') : patch;
  return done(MIME.patch, cap(body, id, 'patch'));
}

function sizeOf(store: JobStore, id: string, name: 'final' | 'patch'): number {
  try {
    return statSync(store.path(id, name)).size;
  } catch {
    return 0;
  }
}

export function listResources(store: JobStore, cursor?: string) {
  const resources: { uri: string; name: string; description?: string; mimeType: string }[] = [
    {
      uri: 'agents://jobs',
      name: 'jobs',
      description: `The ${RECENT_JOBS} most recent jobs.`,
      mimeType: 'application/json',
    },
  ];
  for (const job of store.list().slice(0, RECENT_JOBS)) {
    const label = job.label ? `${job.label} (${job.id})` : job.id;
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
  let start = 0;
  if (cursor !== undefined) {
    if (!/^[0-9]{1,6}$/.test(cursor))
      throw new McpError(ErrorCode.InvalidParams, 'Invalid cursor.');
    start = Number(cursor);
  }
  const end = start + PAGE_SIZE;
  return {
    resources: resources.slice(start, end),
    ...(end < resources.length ? { nextCursor: String(end) } : {}),
    ...FRESH,
  };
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
  server.setRequestHandler(ReadResourceRequestSchema, async request =>
    readResource(store, request.params.uri)
  );
}
