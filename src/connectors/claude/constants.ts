export const CLAUDE_EXE = 'claude';
export const DEFAULT_MODEL = 'sonnet';
export const MODEL_ALIASES = ['fable', 'opus', 'sonnet', 'haiku'] as const;
/** One plain token starting with a letter or digit: aliases, `[1m]` suffixes, full and provider model IDs. */
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:[\]@-]*$/;
/** Other vendors' model IDs: `claude` cannot run these, so reject them before launch. */
export const FOREIGN_MODEL_PATTERN = /^(gpt|gemini)-/i;

/**
 * Auth and config variables a `claude` worker needs, which `workerEnv` would otherwise strip with its
 * `CLAUDE*`/`ANTHROPIC_` deny prefixes (a trailing `*` is a prefix). Nested-session markers such as
 * `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` and `CLAUDE_CODE_SSE_PORT` are not listed, so they stay stripped.
 */
export const CLAUDE_ENV_PASSTHROUGH = [
  'ANTHROPIC_*', // API key, auth token, base URL, Vertex/Bedrock/Foundry endpoints and model overrides
  'CLAUDE_CODE_USE_*', // CLAUDE_CODE_USE_BEDROCK, _VERTEX, _FOUNDRY
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
  'CLAUDE_CODE_SKIP_VERTEX_AUTH',
  'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_GIT_BASH_PATH',
  'CLAUDE_CONFIG_DIR',
  'IS_SANDBOX', // lets `--dangerously-skip-permissions` run as root in a container
  'CLOUD_ML_REGION',
  'VERTEX_REGION_*',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_PROFILE',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
] as const;

/** The bridge tool Claude Code calls for each permission prompt when approvals are on-request. */
export const APPROVAL_TOOL = 'mcp__agent_bridge__approve';
/** Allowed only for a job granted readable jobs. */
export const READ_JOB_TOOL = 'mcp__agent_bridge__read_job';
/** Bridge tools every non-full job may call without a permission prompt. */
export const BRIDGE_TOOLS = [
  'mcp__agent_bridge__ask_orchestrator',
  'mcp__agent_bridge__report_progress',
] as const;
