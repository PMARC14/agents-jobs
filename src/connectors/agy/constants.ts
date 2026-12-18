export const MODELS = {
  GEMINI_4_NEON_LOW: 'gemini-4-neon-low',
  GEMINI_4_NEON_MEDIUM: 'gemini-4-neon-medium',
  GEMINI_4_NEON_HIGH: 'gemini-4-neon-high',
  GEMINI_4_NEON_XHIGH: 'gemini-4-neon-xhigh',
  GEMINI_4_CARBON_LOW: 'gemini-4-carbon-low',
  GEMINI_4_CARBON_MEDIUM: 'gemini-4-carbon-medium',
  GEMINI_4_CARBON_HIGH: 'gemini-4-carbon-high',
  GEMINI_HELIUM_LOW: 'gemini-helium-low',
  GEMINI_HELIUM_MEDIUM: 'gemini-helium-medium',
  GEMINI_HELIUM_HIGH: 'gemini-helium-high',
  GEMINI_HELIUM_XHIGH: 'gemini-helium-xhigh',
  CLAUDE_OPUS_5_5_LOW: 'claude-opus-5-5-low',
  CLAUDE_OPUS_5_5_MEDIUM: 'claude-opus-5-5-medium',
  CLAUDE_OPUS_5_5_HIGH: 'claude-opus-5-5-high',
  CLAUDE_SONNET_5_5_LOW: 'claude-sonnet-5-5-low',
  CLAUDE_SONNET_5_5_MEDIUM: 'claude-sonnet-5-5-medium',
  CLAUDE_SONNET_5_5_HIGH: 'claude-sonnet-5-5-high',
  GPT_OSS_120B_MEDIUM: 'gpt-oss-120b-medium',
  ORCHESTRATOR_CARBON: 'gemini-pro-orchestrator',
  ORCHESTRATOR_NEON: 'gemini-pro-orchestrator-neon',
} as const;

export const DEFAULT_MODEL: string = MODELS.GEMINI_HELIUM_MEDIUM;
export const REVIEW_MODEL: string = MODELS.GEMINI_4_CARBON_HIGH;

export const CLI = {
  COMMANDS: {
    AGY: 'agy',
  },
  FLAGS: {
    // Print mode (non-interactive, required for MCP)
    PRINT: '-p', // also: --print / --prompt
    PRINT_TIMEOUT: '--print-timeout', // Go duration string, e.g. "5m0s" (default 0s: wait for the turn)

    // Model — accepts either column of `agy models` (id or display label)
    MODEL: '--model',

    // Conversations
    CONTINUE: '--continue', // resume the most recent conversation
    CONVERSATION: '--conversation', // resume a previous conversation by ID

    // Workspace
    ADD_DIR: '--add-dir', // add a directory to the workspace (repeatable)

    // Approvals / isolation
    SKIP_PERMISSIONS: '--dangerously-skip-permissions', // auto-approve all tool calls
    SANDBOX: '--sandbox', // run with terminal restrictions

    // Diagnostics
    LOG_FILE: '--log-file', // fallback conversation diagnostics
    HELP: '--help',
    VERSION: '--version',

    // Structured input/output and reasoning controls.
    EFFORT: '--effort', // reasoning effort: low | medium | high | xhigh | max
    OUTPUT_FORMAT: '--output-format', // text | json | stream-json
    INPUT_FORMAT: '--input-format', // text | stream-json
    JSON_SCHEMA: '--json-schema', // enforce structured output
    AGENT: '--agent', // agent for the session (see `agy agents`)
    MODE: '--mode', // accept-edits | auto | plan (omitted = auto, the CLI default; always pass it)
    PROJECT: '--project', // project ID for the session
    NEW_PROJECT: '--new-project',
    DISABLE_SLASH_COMMANDS: '--disable-slash-commands',
  },
  SUBCOMMANDS: {
    MODELS: 'models',
    AGENTS: 'agents',
    CHANGELOG: 'changelog',
    UPDATE: 'update',
    INSTALL: 'install',
    PLUGIN: 'plugin',
  },
  ENV_VARS: {
    AGY_MCP_CWD: 'AGY_MCP_CWD', // Primary: set in MCP client configuration
    PWD: 'PWD',
    INIT_CWD: 'INIT_CWD',
  },
} as const;

/** Auth and config variables (a trailing `*` is a prefix) an `agy` worker, probe or helper call needs; no other worker or `verify` command gets them. */
export const AGY_ENV_PASSTHROUGH = ['GEMINI_*', 'GOOGLE_*', 'AGY_*'] as const; // GEMINI_API_KEY, AGY_ADC_AUTH, GOOGLE_CLOUD_PROJECT, Vertex settings, ...

/** agy starts a detached `--bg-updater` that runs `agy --version` in a new visible console; agents-jobs never needs it. */
export const AGY_NO_AUTO_UPDATE = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } as const;
