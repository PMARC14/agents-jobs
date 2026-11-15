import { z, type ZodTypeAny } from 'zod';
import { JobManager, type StartOptions } from './manager.js';

// Structural registry contract keeps this directory independent of either fork.
export interface JobTool {
  name: string;
  title?: string;
  description: string;
  zodSchema: ZodTypeAny;
  execute(args: any, onProgress?: (message: string) => void, signal?: AbortSignal): Promise<string>;
}

const sharedSchemas = new Map<string, ZodTypeAny>();

export function registerJobTools(
  registry: { push(...tools: JobTool[]): unknown; some(predicate: (tool: { name: string }) => boolean): boolean },
  prefix: string,
  manager: JobManager,
  options: {
    watchHeartbeatMs?: number;
    validate?: (args: any) => void;
    managerForJob?: (jobId?: string) => JobManager;
    validateRetry?: (manager: JobManager, args: any) => void;
  } = {}
): void {
  const jobId = z
    .string()
    .min(1)
    .describe(
      'Job ID returned by agent or agent_retry. Jobs persist across client reconnects.'
    );
  const add = (
    name: string,
    description: string,
    schema: ZodTypeAny,
    execute: (
      manager: JobManager,
      args: any,
      onProgress?: (message: string) => void,
      signal?: AbortSignal
    ) => Promise<unknown>
  ) => {
    if (name !== 'agent' && registry.some(tool => tool.name === name)) return;
    if (!sharedSchemas.has(name)) sharedSchemas.set(name, schema);
    schema = sharedSchemas.get(name)!;
    registry.push({
      name: name === 'agent' ? `${prefix}_agent` : name,
      title: name === 'agent' ? `${prefix === 'codex' ? 'Codex' : prefix} agent` : `Agent: ${name.slice('agent_'.length)}`,
      description,
      zodSchema: schema,
      execute: async (args, onProgress, signal) => {
        const parsed = schema.parse(args);
        if (name === 'agent') options.validate?.(parsed);
        const selected = name === 'agent' ? manager : (options.managerForJob?.(parsed.jobId) ?? manager);
        if (name === 'agent_retry') options.validateRetry?.(selected, parsed);
        await selected.initialize();
        return JSON.stringify(await execute(selected, parsed, onProgress, signal));
      },
    });
  };
  add(
    'agent',
    `Launch a background ${prefix === 'codex' ? 'Codex' : prefix} agent. Returns an MCP task when supported; otherwise waits until it stops, pauses, or needs input. Default mode is read; full mode bypasses approvals and sandboxing and must be explicitly requested. Use agent_status or agent_result to check completion.${prefix === 'codex' ? ` Use transport: app-server to message it mid-work with agent_message; exec agents can answer pending questions but cannot otherwise be steered.` : ''}`,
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
            "read: inspect only; write: edit in workspace sandbox; trusted: edit and run commands with no sandbox (needed for bash/npm tests on Windows), for worktree jobs on the user's own repos; full: explicitly bypass all sandboxing and approvals."
          ),
        model: z
          .string()
          .optional()
          .describe('Explicit CLI model; omitted uses the configured default.'),
        effort: z
          .enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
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
        resumeSession: z
          .string()
          .optional()
          .describe('Native CLI session ID to resume, from an earlier result.'),

          transport: z.enum(['exec', 'app-server']).optional().describe('Use app-server for steering and interactive approvals; omitted uses the configured default (app-server).'),
          approvalTimeoutMin: z.number().positive().default(30),
          approvals: z.enum(['never', 'on-request']).default('never').describe('never preserves headless permissions; on-request uses Codex native approvals or experimental agy hooks, where a missing hook is detected after one tool call runs; use Codex for approval-dependent work.'),

        idempotencyKey: z.string().min(1).optional(),
        category: z.string().min(1).optional().describe('Recorded category label (for example frontier-review).'),
        handoff: z.object({
          summary: z.string().min(1).max(20000),
          transcriptPath: z.string().min(1).optional().describe('Existing local file the worker may read for detail; read-only, never copied.'),
        }).optional().describe('Hand-off from Claude Code: the summary is prepended to the prompt and the job records handoffFrom: claude.'),
        handoffFrom: z.string().min(1).optional().describe('Stopped, paused or failed job to continue. Another connector gets a compact hand-off summary; the same connector resumes its native session.'),
        stallTimeoutMin: z.number().min(0).default(10),
        onStall: z.enum(['report', 'kill']).default('report'),
        verify: z.string().min(1).optional().describe('Shell command to run after successful completion.'),
        verifyTimeoutMin: z.number().positive().default(10),
        timeoutMin: z
          .number()
          .positive()
          .default(120)
          .describe('Wall-clock limit in minutes; timeout kills the whole process tree.'),
      })
      .refine(args => (args.prompt === undefined) !== (args.promptFile === undefined), {
        message: 'Provide exactly one of prompt or promptFile',
      }),
    (manager, args) => manager.start(args as StartOptions)
  );
  add(
    'agent_status',
    'Read compact job state, capabilities, sequence and last activity; verbose adds stderr and recent events. With no ID, lists live jobs across the common store.',
    z.object({ jobId: jobId.optional(), verbose: z.boolean().default(false) }),
    (manager, args) => manager.status(args.jobId, args.verbose)
  );
  add(
    'agent_result',
    'Get final text (up to 20,000 characters), full file path, session ID and diagnostics. Optional wait is limited to 10 seconds.',
    z.object({
      jobId,
      includeReasoning: z.boolean().default(false),
      handoff: z.boolean().default(false).describe('Return a compact hand-off (about 2 KB: state, work done, files changed, open questions, resume line) for Claude Code to continue the work.'),
      waitSec: z
        .number()
        .min(0)
        .max(10)
        .default(0)
        .describe('Seconds to wait for a quick job, 0 to poll immediately.'),
    }),
    async (manager, args) => {
      if (!args.handoff) return manager.result(args.jobId, args.waitSec, args.includeReasoning, { markCollected: true });
      const { state, seq, capabilities, connector } = await manager.result(args.jobId, args.waitSec, false, { markCollected: true });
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
        showReasoning: args.showReasoning,
        signal,
        heartbeatMs: options.watchHeartbeatMs,
      })
  );
  add(
    'agent_message',
    `Steer a running agent and return immediately, or resume a stopped or question-expired session as a new job like agent_resume. Resumes return a task when supported; otherwise wait for the next event. Answer pending questions or approvals with agent_answer. Optional mode, model, effort and timeoutMin apply only when resuming. Queued agents must start or stop first.`,
    z.object({
      jobId,
      message: z
        .string()
        .min(1)
        .refine(message => message.trim().length > 0, 'Message must not be blank')
        .describe('Steering instructions or a follow-up prompt for a stopped session.'),
      mode: z.enum(['read', 'write', 'trusted', 'full']).optional(),
      model: z.string().optional(),
      effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']).optional(),
      timeoutMin: z.number().positive().optional(),
    }),
    async (manager, { jobId, message, ...overrides }) => {
      const job = manager.store.get(jobId);
      const expiredQuestion = job.state === 'paused' && job.reason === 'question_expired';
      if ((job.awaitingInput && !expiredQuestion) || job.pendingApproval)
        throw new Error(`Job needs input; use agent_answer (qid ${job.awaitingInput?.qid ?? job.pendingApproval!.id})`);
      if (job.state === 'queued') throw new Error('Queued agents must start or stop before they can be messaged');
      if (job.state !== 'running') return { ...await manager.send(jobId, message, overrides), delivered: 'resumed' };
      return { ...await manager.steer(jobId, message), jobId };
    }
  );
  add(
    'agent_resume',
    'Resume a stopped agent session as a new follow-up job. Inherits the session and job settings unless overridden. Returns an MCP task when supported; otherwise waits until the new job stops, pauses, or needs input.',
    z.object({
      jobId,
      message: z.string().min(1)
        .refine(message => message.trim().length > 0, 'Message must not be blank')
        .describe('Follow-up instructions for the stopped session.'),
      mode: z.enum(['read', 'write', 'trusted', 'full']).optional(),
      model: z.string().optional(),
      effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']).optional(),
      timeoutMin: z.number().positive().optional(),
    }),
    (manager, { jobId, message, ...overrides }) => manager.send(jobId, message, overrides)
  );
  add(
    'agent_answer',
    `Answer an agent question with answer and optional qid, or a pending approval with decision. Returns a new task when supported; otherwise blocks until the next stop, pause, question or approval. Inspect awaitingInput/pendingApproval in agent_status first.`,
    z.object({ jobId, decision: z.enum(['accept', 'acceptForSession', 'decline', 'cancel']).optional(), answer: z.string().trim().min(1).max(20000).optional(), qid: z.string().optional() })
      .refine(args => (args.decision === undefined) !== (args.answer === undefined), { message: 'Provide exactly one of answer or decision' }),
    async (manager, args) => {
      const response = await manager.respond(args.jobId, args.answer !== undefined ? { answer: args.answer, qid: args.qid } : args.decision);
      return { ...response, ...(response.resumedJobId ? { jobId: response.resumedJobId } : {}) };
    }
  );
  add(
    'agent_stop',
    'Cancel an owned job and kill its process tree. Waits up to 33 seconds on Windows (13 elsewhere) for termination; reports kill-failed if termination cannot be confirmed. Another server cannot cancel your job.',
    z.object({ jobId }),
    (manager, args) => manager.cancel(args.jobId)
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
        .enum(['final', 'stdout', 'stderr', 'patch', 'prompt', 'verify', 'reasoning', 'notes'])
        .describe('Saved output or full original prompt to read.'),
      offset: z.number().int().min(0).default(0).describe('Zero-based character offset.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(20000)
        .default(20000)
        .describe('Page size, at most 20,000 characters.'),
    }),
    (manager, args) => manager.read(args.jobId, args.name, args.offset, args.limit)
  );
  add(
    'agent_retry',
    'Create a new queued job from a paused, lost or failed job using its saved full prompt. Returns an MCP task when supported; otherwise waits until the new job stops, pauses, or needs input. Optionally choose a different model or hand off to another connector; it must be enabled to pick up the job.',
    z.object({
      jobId,
      model: z.string().optional().describe('Explicit replacement model.'),
      connector: z
        .string()
        .optional()
        .describe(
          'Optional target connector ID for a handoff. Omitted stays on this connector.'
        ),
    }),
    (manager, args) => manager.requeue(args.jobId, args.model, args.connector)
  );
  add(
    'agent_collect',
    'Collect stopped worktree changes, including new/binary files and worker commits. Saves patch.diff before any removal. Returns diff stat, patch path and removal errors; includePatch adds capped patch text.',
    z.object({
      jobId,
      includePatch: z.boolean().default(false),
      remove: z
        .enum(['none', 'worktree', 'worktree+branch'])
        .default('none')
        .describe('What to remove AFTER saving the patch. none preserves the worktree and branch.'),
    }),
    async (manager, args) => {
      const { patch, ...result } = await manager.collect(args.jobId, args.remove);
      return { ...result, ...(args.includePatch ? { patch } : {}) };
    }
  );
}
