import { z } from 'zod';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
/** Connector IDs a preset model map may name (src/connectors/index.ts; a test keeps them in step). */
export const CONNECTOR_IDS = ['codex', 'agy', 'claude'] as const;

/** A named set of launch options from config.json `presets`. `full` is never allowed. */
export const presetSchema = z
  .object({
    mode: z.enum(['read', 'write', 'trusted'], {
      error: 'mode must be read, write or trusted (a preset may not set full)',
    }),
    model: z.union([z.string().min(1), z.partialRecord(z.enum(CONNECTOR_IDS), z.string().min(1))]),
    effort: z.enum(EFFORTS),
    worktree: z.boolean(),
    commits: z.boolean(),
    approvals: z.enum(['never', 'on-request']),
    approvalTimeoutMin: z.number().positive(),
    timeoutMin: z.number().positive(),
    maxToolCalls: z.number().int().positive(),
    stallTimeoutMin: z.number().min(0),
    onStall: z.enum(['report', 'kill']),
    verify: z.string().min(1),
    verifyTimeoutMin: z.number().positive(),
    category: z.string().min(1),
    promptPrefix: z.string().min(1),
  })
  .partial()
  .strict();

export type Preset = z.infer<typeof presetSchema>;

/** Validates config.json `presets`. Never throws: a bad preset is dropped and described in `issues`. */
export function loadPresets(raw: unknown): { presets: Record<string, Preset>; issues: string[] } {
  // No prototype: a preset named like an Object.prototype key stays an ordinary entry.
  const presets: Record<string, Preset> = Object.create(null);
  const issues: string[] = [];
  if (raw === undefined) return { presets, issues };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return { presets, issues: ['presets: must be an object of named presets; all ignored'] };
  for (const [name, value] of Object.entries(raw)) {
    if (name === '__proto__') {
      issues.push('preset __proto__: reserved name; dropped');
      continue;
    }
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
      issues.push(`preset ${name}: name must be 1-64 letters, digits, - or _; dropped`);
      continue;
    }
    const parsed = presetSchema.safeParse(value);
    if (parsed.success) {
      presets[name] = parsed.data;
      if (parsed.data.verify && parsed.data.mode !== 'trusted')
        issues.push(
          `preset ${name}: verify needs mode trusted; launches fail unless they pass mode trusted or full`
        );
    } else
      issues.push(
        `preset ${name}: ${parsed.error.issues
          .map(issue => (issue.path.length ? `${issue.path.join('.')}: ` : '') + issue.message)
          .join(', ')}; dropped`
      );
  }
  return { presets, issues };
}

/** Fills launch options the caller left unset from the preset. Idempotent; `promptPrefix` is applied by the manager. */
export function applyPreset(
  args: Record<string, unknown>,
  preset: Preset,
  connectorId: string
): Record<string, unknown> {
  const { promptPrefix: _prefix, model, ...options } = preset;
  const mapped =
    typeof model === 'string'
      ? model
      : (model as Record<string, string> | undefined)?.[connectorId];
  const resolved = { ...options, ...(mapped ? { model: mapped } : {}) };
  const merged = { ...args };
  for (const [key, value] of Object.entries(resolved))
    if (merged[key] === undefined) merged[key] = value;
  return merged;
}
