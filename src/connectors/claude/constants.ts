export const CLAUDE_EXE = 'claude';
export const DEFAULT_MODEL = 'sonnet';
export const MODEL_ALIASES = ['opus', 'sonnet', 'haiku'] as const;

/** Bridge tools every non-full job may call without a permission prompt. */
export const BRIDGE_TOOLS = [
  'mcp__agent_bridge__ask_orchestrator',
  'mcp__agent_bridge__report_progress',
] as const;
