/** Stable, machine-readable failure reasons a tool error carries in `structuredContent.error.reason`. */
export type JobErrorReason =
  | 'invalid_arguments'
  | 'unknown_tool'
  | 'unknown_job'
  | 'unknown_connector'
  | 'no_session'
  | 'still_reserved'
  | 'not_resumable'
  | 'session_busy'
  | 'path_busy'
  | 'gh_unavailable';

/** Reasons caused by the caller's input map to JSON-RPC Invalid params; the rest to Internal error. */
const INVALID_PARAMS: ReadonlySet<JobErrorReason> = new Set([
  'invalid_arguments',
  'unknown_tool',
  'unknown_job',
  'unknown_connector',
]);

export class JobError extends Error {
  readonly code: number;

  constructor(
    readonly reason: JobErrorReason,
    message: string
  ) {
    super(message);
    this.name = 'JobError';
    this.code = INVALID_PARAMS.has(reason) ? -32602 : -32603;
  }
}
