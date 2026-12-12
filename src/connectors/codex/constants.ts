export const MODELS = {
  GPT6_2_SOL: 'gpt-6.2-sol', // Go-to workhorse for coding and everyday work (Codex CLI 0.171+)
  GPT6_3_ASTRA: 'gpt-6.3-astra', // Most capable model for complex work (Codex CLI 0.177+)
  GPT6_2_ASTRA: 'gpt-6.2-astra', // Previous frontier model (Codex CLI 0.171+)
  GPT6_1_TERRA: 'gpt-6.1-terra', // Efficient; visual understanding and computer use
  GPT6_1_SOL: 'gpt-6.1-sol', // Previous-generation workhorse
  GPT6_ASTRA: 'gpt-6-astra', // Previous-generation frontier model
  GPT6_SOL: 'gpt-6-sol', // Previous-generation workhorse
  GPT6_LUNA: 'gpt-6-luna', // Fast, affordable model for easier tasks
  GPT5_6_SOL: 'gpt-5.6-sol', // Older-generation workhorse
  GPT5_6_TERRA: 'gpt-5.6-terra', // Older balanced model for straightforward work
  GPT5_6_LUNA: 'gpt-5.6-luna', // Older fast, efficient model
  GPT5_5: 'gpt-5.5', // Legacy; Codex steers callers to gpt-5.6-sol
} as const;

/** Auth and config variables (a trailing `*` is a prefix) a `codex` worker, probe or helper call needs; no other worker or `verify` command gets them. */
export const CODEX_ENV_PASSTHROUGH = ['CODEX_*', 'OPENAI_*'] as const; // CODEX_HOME, CODEX_API_KEY, OPENAI_API_KEY, OPENAI_BASE_URL, ...
