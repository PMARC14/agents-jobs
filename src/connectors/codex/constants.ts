export const MODELS = {
  GPT6_1_SOL: 'gpt-6.1-sol', // Latest workhorse for coding and everyday work (Codex CLI 0.159+)
  GPT6_ASTRA: 'gpt-6-astra', // Frontier intelligence for the most demanding work
  GPT6_SOL: 'gpt-6-sol', // Previous-generation workhorse
  GPT6_LUNA: 'gpt-6-luna', // Fast, affordable model for easier tasks
  GPT5_6_SOL: 'gpt-5.6-sol', // Older-generation workhorse
  GPT5_6_TERRA: 'gpt-5.6-terra', // Older balanced model for straightforward work
  GPT5_6_LUNA: 'gpt-5.6-luna', // Older fast, efficient model
  GPT5_5: 'gpt-5.5', // Legacy; Codex steers callers to gpt-5.6-sol
} as const;
