import { z } from 'zod';
import { JobError } from './errors.js';
import { DEFAULT_ROUNDS, MAX_ROUNDS } from './pr.js';
import { exportPatchHtml } from './viewer-page.js';

type ToolSchema = z.ZodType<Record<string, any>>;
import { JobManager, MAX_OWNED_PATHS, MAX_READABLE_JOBS, type StartOptions } from './manager.js';
import { EFFORTS, applyPreset } from './presets.js';

// Structural registry contract keeps this directory independent of either fork.
export interface JobTool {
  name: string;
  title?: string;
  description: string;
  zodSchema: ToolSchema;
  /** Checks and completes raw arguments before the schema strips unknown keys. Servers call it before parsing; a direct `execute` caller passing a preset must call it first. */
  prepareArgs?(args: unknown): unknown;
  execute(args: any, onProgress?: (message: string) => void, signal?: AbortSignal): Promise<string>;
}

const sharedSchemas = new Map<string, ToolSchema>();

const WAIT_HINT =
  'Clients with MCP Tasks: leave wait unset (the task returns at once and wakes you). Clients without: the call returns at once with jobId and state; poll with agent_follow (maxWaitSec below your tool timeout) or agent_status, or pass wait: true to block.';
const SESSION_BUSY_HINT =
  'If a resume returns session_busy, wait for the other job to release the native session, then retry.';
const waitField = z
  .boolean()
  .optional()
  .describe(
    'Clients without MCP Tasks only (Tasks clients always get a task, which never blocks). true blocks until the next stop, pause, question or approval; false or omitted returns at once with jobId and state, then poll with agent_follow or agent_status. Omitted uses the server default (config defaultWait or AGENTS_JOBS_WAIT, otherwise false).'
  );

const EFFORT_NOTE =
  'Reasoning effort; the accepted values depend on the connector (a connector rejects values it does not support).';

/** The options a connector accepts: the full list minus what its `unsupportedOptions` names. */
function supported<const T extends readonly [string, ...string[]]>(
  all: T,
  unsupported: readonly unknown[] = []
): [T[number], ...T[number][]] {
  const values = all.filter(value => !unsupported.includes(value));
  return (values.length ? values : [all[0]]) as [T[number], ...T[number][]];
}

export function registerJobTools(
  registry: {
    push(...tools: JobTool[]): unknown;
    some(predicate: (tool: { name: string }) => boolean): boolean;
  },
  prefix: string,
  manager: JobManager,
  options: {
    watchHeartbeatMs?: number;
    validate?: (args: any) => void;
    managerForJob?: (jobId?: string) => JobManager;
    /** A handoff retry runs on the target connector's manager, so this server owns the new job. */
    managerForConnector?: (id: string) => JobManager | undefined;
    validateRetry?: (manager: JobManager, args: any) => void;
    /** Registered connector IDs: `agent_retry.connector` accepts only these. */
    connectorIds?: readonly [string, ...string[]];
    /** A nested server inside a worker: its job id, stamped as `parentJobId` on every launch. */
    parentJobId?: string;
  } = {}
): void {
  /** The only transport, for a connector that has one (set once the connector's options are known). */
  let single: string | undefined;
  // A connector with one transport has no transport option; refuse any other value instead of silently dropping it.
  const checkTransport = (args: unknown) => {
    const value =
      args && typeof args === 'object' ? (args as { transport?: unknown }).transport : undefined;
    if (single && value !== undefined && value !== single)
      throw new JobError(
        'invalid_arguments',
        `${connector.id} does not support transport: ${String(value)}`
      );
  };
  const presets = manager.config?.presets ?? {};
  const presetNames = Object.keys(presets);
  /** Prefixes an argument error of a preset launch with the preset's name; other failures pass unchanged. */
  const blame = (preset: unknown, error: unknown) => {
    if (preset !== undefined && error instanceof JobError && error.reason === 'invalid_arguments')
      error.message = `preset ${String(preset)}: ${error.message}`;
    return error;
  };
  const checkUnsupported = (args: unknown) => {
    if (!args || typeof args !== 'object') return;
    const raw = args as Record<string, unknown>;
    const transport =
      raw.transport === 'exec' || raw.transport === 'app-server'
        ? raw.transport
        : (manager.config?.connectors?.[connector.id]?.defaultTransport ??
          connector.defaultTransport ??
          'exec');
    const byTransport = connector.unsupportedOptionsFor?.({ transport }) ?? {};
    const all = { ...connector.unsupportedOptions, ...byTransport };
    for (const [option, values] of Object.entries(all)) {
      if (raw[option] !== undefined && values.includes('*'))
        throw new JobError(
          'invalid_arguments',
          `${connector.id} does not support ${option}${byTransport[option]?.includes('*') ? ` with transport ${transport}` : ''}`
        );
    }
  };
  /**
   * Runs before parsing on every server path. Without a preset it only checks transport. With one, the
   * preset fills the options left unset, then the merged launch is checked (schema, transport,
   * connector options) with errors attributed to the preset. Idempotent.
   */
  const prepareLaunch = (args: unknown) => {
    const raw = args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined;
    if (raw?.preset === undefined) {
      checkTransport(args);
      checkUnsupported(args);
      return args;
    }
    const name = raw.preset;
    if (typeof name !== 'string' || !Object.hasOwn(presets, name))
      throw new JobError(
        'invalid_arguments',
        `Unknown preset: ${String(name)}${presetNames.length ? ` (configured: ${presetNames.join(', ')})` : ' (none configured)'}`
      );
    const merged = applyPreset(raw, presets[name], connector.id);
    try {
      const parsed = launchSchema.safeParse(merged);
      if (!parsed.success)
        throw new JobError(
          'invalid_arguments',
          parsed.error.issues
            .map(issue => (issue.path.length ? `${issue.path.join('.')}: ` : '') + issue.message)
            .join(', ')
        );
      checkTransport(merged);
      checkUnsupported(merged);
      options.validate?.(parsed.data);
    } catch (error) {
      throw blame(name, error);
    }
    return merged;
  };
  let launchSchema: ToolSchema;
  const jobId = z
    .string()
    .min(1)
    .describe('Job ID returned by agent or agent_retry. Jobs persist across client reconnects.');
  const { connector } = manager;
  const { label } = connector;
  const add = (
    name: string,
    description: string,
    schema: ToolSchema,
    execute: (
      manager: JobManager,
      args: any,
      onProgress?: (message: string) => void,
      signal?: AbortSignal
    ) => Promise<unknown>
  ) => {
    if (name !== 'agent' && registry.some(tool => tool.name === name)) return;
    if (name === 'agent') launchSchema = schema;
    // The launch schema is per connector; every other tool shares one schema across connectors.
    if (name !== 'agent') {
      // agent_retry's connector enum depends on the registered connectors, so key it by them.
      const key =
        name === 'agent_retry' && options.connectorIds
          ? `${name}:${options.connectorIds.join(',')}`
          : name;
      if (!sharedSchemas.has(key)) sharedSchemas.set(key, schema);
      schema = sharedSchemas.get(key)!;
    }
    registry.push({
      name: name === 'agent' ? `${prefix}_agent` : name,
      title: name === 'agent' ? `${label} agent` : `Agent: ${name.slice('agent_'.length)}`,
      description,
      zodSchema: schema,
      ...(name === 'agent' ? { prepareArgs: prepareLaunch } : {}),
      execute: async (args, onProgress, signal) => {
        const parsed = schema.parse(args);
        // A preset launch was checked by prepareArgs, which every server path calls before parsing.
        if (name === 'agent' && parsed.preset === undefined) {
          checkTransport(args);
          checkUnsupported(args);
          options.validate?.(parsed);
        }
        let selected =
          name === 'agent'
            ? manager
            : parsed.jobId
              ? (options.managerForJob?.(parsed.jobId) ?? manager)
              : manager;
        if (name === 'agent_retry') {
          options.validateRetry?.(selected, parsed);
          if (parsed.connector)
            selected = options.managerForConnector?.(parsed.connector) ?? selected;
        }
        await selected.initialize();
        // wait only steers the server-side watch; it never reaches the manager.
        const { wait: _wait, ...forwarded } = parsed;
        return JSON.stringify(await execute(selected, forwarded, onProgress, signal));
      },
    });
  };
  const unsupported = connector.unsupportedOptions ?? {};
  const transports = supported(['exec', 'app-server'] as const, unsupported.transport);
  single = transports.length === 1 ? transports[0] : undefined;
  const approvalValues = supported(['never', 'on-request'] as const, unsupported.approvals);
  const approvalsText =
    approvalValues.length === 1
      ? 'never preserves headless permissions. This connector has no interactive approvals; use a mode that fits the work.'
      : connector.capabilities?.approvals === 'native'
        ? `never preserves headless permissions; on-request uses ${label} native approvals${transports.includes('app-server') ? ' on the app-server transport' : ''}.`
        : 'never preserves headless permissions; on-request is experimental and uses approval hooks, where a missing hook is detected after one tool call runs; prefer a connector with native approvals for approval-dependent work.';
  add(
    'agent',
    `Launch a background ${label} agent. Returns an MCP task when supported; otherwise returns at once with jobId and state (wait: true blocks until it stops, pauses, or needs input). ${WAIT_HINT} ${SESSION_BUSY_HINT} ownedPaths is a coordination declaration, not a sandbox; overlapping live jobs in the same repository are refused with path_busy. Default mode is read; full mode bypasses approvals and sandboxing and must be explicitly requested. Use agent_status or agent_result to check completion.${transports.includes('app-server') ? ` Use transport: app-server to message it mid-work with agent_message; exec agents can answer pending questions but cannot otherwise be steered.` : ''}`,
    z
      .object({
        prompt: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Full instructions, sent to the CLI through stdin. Supply prompt OR promptFile.'
          ),
        promptFile: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Server-local UTF-8 prompt file; use instead of prompt for large instructions.'
          ),
        cwd: z
          .string()
          .min(1)
          .describe('Absolute working directory. Resume runs in this directory too.'),
        mode: z
          .enum(['read', 'write', 'trusted', 'full'])
          .default('read')
          .describe(
            `read: inspect only; write: ${connector.unsandboxedWrite ? 'edit and run commands with no sandbox, the same as trusted (this connector has no OS sandbox)' : 'edit in workspace sandbox'}; trusted: edit and run commands with no sandbox (needed for bash/npm tests on Windows), for worktree jobs on the user's own repos; full: explicitly bypass all sandboxing and approvals.`
          ),
        model: z
          .string()
          .optional()
          .describe('Explicit CLI model; omitted uses the configured default.'),
        effort: z
          .enum(supported(EFFORTS, unsupported.effort))
          .optional()
          .describe('Requested model reasoning effort.'),
        label: z
          .string()
          .optional()
          .describe(
            'Human-readable job/worktree label; sanitized to at most 40 lowercase letters, digits and hyphens.'
          ),
        worktree: z
          .boolean()
          .default(false)
          .describe(
            'Create an isolated git worktree based on HEAD. Uncommitted main-checkout changes are excluded.'
          ),
        commits: z
          .boolean()
          .default(false)
          .describe(
            'With worktree: the worker may commit, so the server omits its do-not-commit line. agent_collect captures commits since the base.'
          ),
        resumeSession: z
          .string()
          .optional()
          .describe('Native CLI session ID to resume, from an earlier result.'),

        // A connector with one transport gets no transport option.
        ...(transports.length > 1
          ? {
              transport: z
                .enum(transports)
                .optional()
                .describe(
                  `Use app-server for steering and interactive approvals; omitted uses the configured default (${connector.defaultTransport ?? 'exec'}).`
                ),
            }
          : {}),
        approvalTimeoutMin: z.number().positive().default(30),
        approvals: z.enum(approvalValues).default('never').describe(approvalsText),

        wait: waitField,
        idempotencyKey: z.string().min(1).optional(),
        category: z
          .string()
          .min(1)
          .optional()
          .describe('Recorded category label (for example frontier-review).'),
        handoff: z
          .object({
            summary: z.string().min(1).max(20000),
            transcriptPath: z
              .string()
              .min(1)
              .optional()
              .describe(
                'Existing local file the worker may read for detail; read-only, never copied.'
              ),
          })
          .optional()
          .describe(
            'Hand-off from the orchestrator (the agent or client launching this job): the summary is prepended to the prompt and the job records handoffFrom: orchestrator.'
          ),
        handoffFrom: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Stopped, paused or failed job to continue. Another connector gets a compact hand-off summary; the same connector resumes its native session.'
          ),
        stallTimeoutMin: z.number().min(0).default(15),
        onStall: z.enum(['report', 'kill']).default('report'),
        verify: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Shell command to run on the host after successful completion. It is unsandboxed, so it requires mode trusted or full; read and write jobs reject it.'
          ),
        verifyTimeoutMin: z.number().positive().default(10),
        timeoutMin: z
          .number()
          .positive()
          .default(120)
          .describe('Wall-clock limit in minutes; timeout kills the whole process tree.'),
        ...(!unsupported.maxToolCalls?.includes('*')
          ? {
              maxToolCalls: z
                .number()
                .int()
                .positive()
                .optional()
                .describe(
                  `Stop the job once distinct tool calls exceed this count (reason: limit_reached). Keeps partial output and the worktree; resume with agent_message.${transports.includes('exec') && connector.unsupportedOptionsFor?.({ transport: 'exec' }).maxToolCalls?.includes('*') ? ' Supported on app-server only.' : ''}`
                ),
            }
          : {}),
        ...(presetNames.length
          ? {
              preset: z
                .enum(presetNames as [string, ...string[]])
                .optional()
                .describe(
                  'Named launch preset from config.json presets; it fills the options this call leaves unset. Explicit arguments win.'
                ),
            }
          : {}),
        readableJobs: z
          .array(z.string().regex(/^[a-zA-Z0-9-]{1,128}$/, 'Invalid jobId'))
          .max(MAX_READABLE_JOBS)
          .optional()
          .describe(
            `Existing jobs (at most ${MAX_READABLE_JOBS}) this worker may review through its read-only bridge tool read_job: status, stat, patch and final text, never prompts or raw output.`
          ),
        ownedPaths: z
          .array(z.string().min(1, 'ownedPaths entries must not be empty'))
          .max(MAX_OWNED_PATHS)
          .optional()
          .describe(
            `Files or folders (at most ${MAX_OWNED_PATHS}), relative to the repository root, that this job intends to edit ('.' means the whole repository; no absolute paths, '..' escapes, empty strings or globs). Coordination declaration only, not a sandbox: overlaps with another live job in the same repository are refused with path_busy.`
          ),
      })
      .refine(args => (args.prompt === undefined) !== (args.promptFile === undefined), {
        message: 'Provide exactly one of prompt or promptFile',
      }),
    async (manager, args) => {
      const promptPrefix = args.preset ? presets[args.preset]?.promptPrefix : undefined;
      try {
        return await manager.start({
          ...args,
          ...(promptPrefix ? { promptPrefix } : {}),
          ...(options.parentJobId ? { parentJobId: options.parentJobId } : {}),
        } as StartOptions);
      } catch (error) {
        throw blame(args.preset, error);
      }
    }
  );
  add(
    'agent_status',
    'Read compact job state, capabilities, sequence and last activity; verbose adds stderr and recent events. A queued job with reason session_busy waits for another job to release its native session. With no ID, lists live jobs across the common store.',
    z.object({ jobId: jobId.optional(), verbose: z.boolean().default(false) }),
    (manager, args) => manager.status(args.jobId, args.verbose)
  );
  add(
    'agent_result',
    'Get final text (up to 20,000 characters), full file path, session ID and diagnostics. Optional wait is limited to 10 seconds.',
    z.object({
      jobId,
      includeReasoning: z.boolean().default(false),
      handoff: z
        .boolean()
        .default(false)
        .describe(
          'Return a compact hand-off (about 2 KB: state, work done, files changed, open questions, resume line) for the orchestrator to continue the work.'
        ),
      waitSec: z
        .number()
        .min(0)
        .max(10)
        .default(0)
        .describe('Seconds to wait for a quick job, 0 to poll immediately.'),
    }),
    async (manager, args) => {
      if (!args.handoff)
        return manager.result(args.jobId, args.waitSec, args.includeReasoning, {
          markCollected: true,
        });
      const { state, seq, capabilities, connector } = await manager.result(
        args.jobId,
        args.waitSec,
        false,
        { markCollected: true }
      );
      return { ...(await manager.handoffResult(args.jobId)), state, seq, capabilities, connector };
    }
  );
  add(
    'agent_follow',
    'Follow an agent until its next stop, pause, question or approval, with progress every 20 seconds and on state changes. Returns event, jobId, state and input details. Cancelling the follow leaves the agent running. Explicit waits retain maxWaitSec.',
    z.object({
      jobId,
      showReasoning: z.boolean().default(false),
      maxWaitSec: z
        .number()
        .min(0)
        .max(7200)
        .default(1800)
        .describe('Maximum seconds to watch, default 1800, at most 7200.'),
    }),
    (manager, args, onProgress, signal) =>
      manager.watch(args.jobId, args.maxWaitSec, {
        onProgress,
        untilNextEvent: {},
        markCollected: true,
        surfaceClaimed: true,
        showReasoning: args.showReasoning,
        signal,
        heartbeatMs: options.watchHeartbeatMs,
      })
  );
  add(
    'agent_message',
    `Steer a running agent and return immediately, or resume a stopped or question-expired session as a new follow-up job (inheriting its session and settings unless overridden). Resumes return a task when supported; otherwise they return at once with the new jobId (wait: true blocks for the next event). ${WAIT_HINT} ${SESSION_BUSY_HINT} Answer pending questions or approvals with agent_answer. Optional mode, model, effort and timeoutMin apply only when resuming. Queued agents must start or stop first.`,
    z.object({
      jobId,
      message: z
        .string()
        .min(1)
        .refine(message => message.trim().length > 0, 'Message must not be blank')
        .describe('Steering instructions or a follow-up prompt for a stopped session.'),
      wait: waitField,
      mode: z.enum(['read', 'write', 'trusted', 'full']).optional(),
      model: z.string().optional(),
      effort: z.enum(EFFORTS).optional().describe(EFFORT_NOTE),
      timeoutMin: z.number().positive().optional(),
    }),
    (manager, { jobId, message, ...overrides }) => manager.message(jobId, message, overrides)
  );
  add(
    'agent_answer',
    `Answer an agent question with answer and optional qid, or a pending approval with decision and the approvalId from pendingApproval (a stale or missing id is refused). Returns a new task when supported; otherwise returns at once (wait: true blocks until the next stop, pause, question or approval). ${WAIT_HINT} ${SESSION_BUSY_HINT} Inspect awaitingInput/pendingApproval in agent_status first.`,
    z
      .object({
        jobId,
        wait: waitField,
        decision: z.enum(['accept', 'acceptForSession', 'decline', 'cancel']).optional(),
        approvalId: z
          .union([z.string(), z.number()])
          .optional()
          .describe(
            'id from pendingApproval in agent_status; required with decision while an approval is pending, refused if it is not the current one'
          ),
        answer: z.string().trim().min(1).max(20000).optional(),
        qid: z.string().optional(),
      })
      .refine(args => (args.decision === undefined) !== (args.answer === undefined), {
        message: 'Provide exactly one of answer or decision',
      }),
    async (manager, args) => {
      const response = await manager.respond(
        args.jobId,
        args.answer !== undefined ? { answer: args.answer, qid: args.qid } : args.decision,
        args.approvalId,
        args.qid
      );
      return { ...response, ...(response.resumedJobId ? { jobId: response.resumedJobId } : {}) };
    }
  );
  add(
    'agent_stop',
    'Cancel an owned job and kill its process tree. Waits up to 33 seconds on Windows (13 elsewhere) for termination; reports kill-failed if termination cannot be confirmed. Another server cannot cancel your job. cascade: true first stops its live child jobs (launched by the worker), deepest first.',
    z.object({
      jobId,
      cascade: z
        .boolean()
        .default(false)
        .describe('Also stop live descendant jobs, deepest first, before this one.'),
    }),
    async (manager, args) => {
      if (!args.cascade) return manager.cancel(args.jobId);
      // Refuse before touching children when the job itself cannot be stopped from here.
      const parentDone = await manager.assertCancellable(args.jobId);
      // Children first: a child's owner is the nested server inside the parent's process tree.
      // Passes repeat (bounded) so children launched while stopping are stopped too.
      const children: { jobId: string; state?: unknown; error?: string }[] = [];
      const tried = new Set<string>();
      for (let pass = 0; pass < 3; pass++) {
        const pending = manager.liveDescendants(args.jobId).filter(id => !tried.has(id));
        if (!pending.length) break;
        for (const id of pending) {
          tried.add(id);
          try {
            const current = manager.store.get(id);
            // Ended on its own since the scan: nothing to stop, whoever owns it.
            if (
              ['completed', 'failed', 'killed', 'lost'].includes(current.state) &&
              !current.reserved
            ) {
              children.push({ jobId: id, state: current.state });
              continue;
            }
            const owner = options.managerForJob?.(id) ?? manager;
            const stopped = (await owner.cancel(id)) as { state?: unknown };
            children.push({ jobId: id, state: stopped.state });
          } catch (error) {
            children.push({ jobId: id, error: (error as Error).message });
          }
        }
      }
      try {
        // The job may have ended on its own while its children were stopped.
        const parent = manager.store.get(args.jobId);
        const ended =
          ['completed', 'failed', 'killed', 'lost'].includes(parent.state) && !parent.reserved;
        if (parentDone || ended)
          return { ...((await manager.status(args.jobId)) as object), cascade: children };
        return { ...((await manager.cancel(args.jobId)) as object), cascade: children };
      } catch (error) {
        return { jobId: args.jobId, error: (error as Error).message, cascade: children };
      }
    }
  );
  add(
    'agent_list',
    'List recent jobs in the shared store, newest first, including all connectors.',
    z.object({
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(50)
        .describe('Maximum number of recent jobs to return.'),
    }),
    (manager, args) => manager.list(args.limit)
  );
  add(
    'agent_read',
    'Read a page of a saved job file when the client cannot access server-local paths. Offsets and limits count characters.',
    z.object({
      jobId,
      name: z
        .enum([
          'final',
          'stdout',
          'stderr',
          'patch',
          'stat',
          'prompt',
          'verify',
          'reasoning',
          'notes',
        ])
        .describe(
          "Saved output or full original prompt to read. 'stat' is the per-file change list saved by agent_collect."
        ),
      file: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Repo-relative path; with name 'patch', pages only that file's section of the saved patch (a binary file is a one-line note)."
        ),
      offset: z.number().int().min(0).default(0).describe('Zero-based character offset.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(20000)
        .default(20000)
        .describe('Page size, at most 20,000 characters.'),
    }),
    (manager, args) => manager.read(args.jobId, args.name, args.offset, args.limit, args.file)
  );
  add(
    'agent_retry',
    `Create a new queued job from a paused, lost or failed job using its saved full prompt. Returns an MCP task when supported; otherwise returns at once with the new jobId (wait: true blocks until it stops, pauses, or needs input). ${WAIT_HINT} ${SESSION_BUSY_HINT} Optionally choose a different model or hand off to another connector; it must be enabled to pick up the job.`,
    z.object({
      jobId,
      wait: waitField,
      model: z.string().optional().describe('Explicit replacement model.'),
      connector: (options.connectorIds ? z.enum(options.connectorIds) : z.string())
        .optional()
        .describe('Optional target connector ID for a handoff. Omitted stays on this connector.'),
    }),
    (manager, args) => manager.requeue(args.jobId, args.model, args.connector)
  );
  add(
    'agent_collect',
    'Collect stopped worktree changes, including new/binary files and worker commits. Saves patch.diff before any removal. Returns diff stat, changed files (at most 200), patch path and removal errors; includePatch adds capped patch text. Page one file later with agent_read with name patch and file.',
    z.object({
      jobId,
      includePatch: z.boolean().default(false),
      exportHtml: z
        .boolean()
        .default(false)
        .describe(
          'Also write patch.html, a standalone read-only page of the patch and final text, beside the saved patch and return its path as htmlPath. Nothing opens it.'
        ),
      remove: z
        .enum(['none', 'worktree', 'worktree+branch'])
        .default('none')
        .describe('What to remove AFTER saving the patch. none preserves the worktree and branch.'),
    }),
    async (manager, args) => {
      const { patch, ...result } = await manager.collect(args.jobId, args.remove);
      let html: object = {};
      if (args.exportHtml)
        try {
          html = exportPatchHtml(manager.store, args.jobId);
        } catch (error) {
          html = { htmlError: (error as Error).message }; // The patch itself is already saved.
        }
      return { ...result, ...html, ...(args.includePatch ? { patch } : {}) };
    }
  );
  add(
    'agent_pr_feedback',
    'Read new GitHub PR review comments and failed checks through gh and resume the stopped worker that wrote the PR, once per call. Deduplicates by persisted PR cursor and never pushes or creates PRs. Pass dryRun: true to preview the prompt without resuming.',
    z.object({
      jobId,
      pr: z
        .string()
        .min(1)
        .describe('GitHub pull request URL (https://<host>/<owner>/<repo>/pull/<number>).'),
      dryRun: z
        .boolean()
        .default(false)
        .describe(
          'Read the PR and return the feedback summary and follow-up prompt without creating or resuming a job.'
        ),
      maxRounds: z
        .number()
        .int()
        .min(1)
        .max(MAX_ROUNDS)
        .optional()
        .describe(
          `Maximum feedback rounds for this PR (default ${DEFAULT_ROUNDS}, at most ${MAX_ROUNDS}).`
        ),
    }),
    (manager, args) => manager.prFeedback(args)
  );
}
