import { z } from 'zod';
/** agy alone can add local job token tallies; other connectors take no options. */
export const talliesUsageSchema = z.object({
  tallies: z
    .boolean()
    .default(false)
    .describe('Include best-effort token totals from agy jobs in the shared store.'),
});
export const usageSchema = z.object({});
