import { z } from 'zod';

// Wire-compatibility schemas for the MCP task protocol as sent by Claude Code 2.1.319+:
// ids are at most 128 characters of printable ASCII without spaces.
export const clientWireId = z
  .string()
  .max(128)
  .regex(/^[\x21-\x7e]+$/);
const optional = <T extends z.ZodTypeAny>(schema: T) =>
  schema
    .nullish()
    .transform(value => value ?? undefined)
    .optional();
export const clientTaskBase = z.object({
  taskId: clientWireId.min(1),
  status: z.enum(['working', 'input_required', 'completed', 'failed', 'cancelled']),
  statusMessage: optional(z.string()),
  createdAt: optional(z.string()),
  lastUpdatedAt: optional(z.string()),
  ttlMs: optional(z.number()),
  pollIntervalMs: optional(z.number()),
});
const clientInputRequest = z.object({
  method: clientWireId.min(1),
  params: optional(z.record(z.string(), z.unknown())),
});
export const clientInputRequests = z.record(z.string().min(1).max(512), clientInputRequest);
export const clientTaskGet = z.discriminatedUnion('status', [
  clientTaskBase.extend({ status: z.literal('working') }),
  clientTaskBase.extend({
    status: z.literal('input_required'),
    inputRequests: clientInputRequests.nullish().transform(value => value ?? {}),
  }),
  clientTaskBase.extend({
    status: z.literal('completed'),
    result: z
      .record(z.string(), z.unknown())
      .nullish()
      .transform(value => value ?? {}),
  }),
  clientTaskBase.extend({
    status: z.literal('failed'),
    error: z
      .object({
        code: optional(z.number()),
        message: optional(z.string()),
        data: z.unknown().optional(),
      })
      .nullish()
      .transform(value => value ?? {}),
  }),
  clientTaskBase.extend({ status: z.literal('cancelled') }),
]);
export const clientCreateTask = clientTaskBase.extend({ resultType: z.literal('task') });
export const clientAgentTaskMeta = z.object({
  sessionId: optional(clientWireId),
  modelImmediateResponse: optional(z.string().max(20000)),
  taskId: optional(clientWireId),
  merged: optional(z.boolean()),
  kind: optional(
    z
      .string()
      .max(64)
      .regex(/^[\x21-\x7e]+$/)
  ),
});
export const clientTaskNotification = z.object({
  method: z.literal('notifications/tasks/status'),
  params: clientTaskGet,
});

// Spec shapes for MCP 2026-07-28 (schema/2026-07-28/schema.ts) and the Tasks extension
// (ext-tasks schema v2, SEP-2663). Tests hold modern replies to these; the client schemas
// above stay lenient because they mirror what Claude Code accepts.
const specImplementation = z.object({ name: z.string(), version: z.string() }).passthrough();
const specResult = z
  .object({
    resultType: z.string(),
    _meta: z
      .object({ 'io.modelcontextprotocol/serverInfo': specImplementation.optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();
export const specComplete = specResult.extend({ resultType: z.literal('complete') });
export const specDiscoverResult = specComplete.extend({
  supportedVersions: z.array(z.string()).min(1),
  capabilities: z
    .object({
      // Extension keys need a vendor prefix; `tasks` (2025) and `logging` (deprecated) are gone.
      extensions: z.record(z.string().regex(/^[^/\s]+\/[^/\s]+$/), z.object({}).passthrough()),
      tasks: z.never().optional(),
      logging: z.never().optional(),
    })
    .passthrough(),
  instructions: z.string().optional(),
  ttlMs: z.number().int().min(0),
  cacheScope: z.enum(['public', 'private']),
});
const specTask = z.object({
  taskId: z.string().min(1),
  statusMessage: z.string().optional(),
  createdAt: z.string().datetime(),
  lastUpdatedAt: z.string().datetime(),
  ttlMs: z.number().int().nullable(),
  pollIntervalMs: z.number().int().optional(),
});
export const specCreateTaskResult = specResult.extend({
  ...specTask.shape,
  resultType: z.literal('task'),
  status: z.enum(['working', 'input_required', 'completed', 'failed', 'cancelled']),
});
export const specGetTaskResult = z.intersection(
  specComplete,
  z.discriminatedUnion('status', [
    specTask.extend({ status: z.literal('working') }),
    specTask.extend({
      status: z.literal('input_required'),
      inputRequests: z.record(z.string(), z.object({ method: z.string() }).passthrough()),
    }),
    specTask.extend({ status: z.literal('completed'), result: z.record(z.string(), z.unknown()) }),
    specTask.extend({
      status: z.literal('failed'),
      error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }),
    }),
    specTask.extend({ status: z.literal('cancelled') }),
  ])
);
