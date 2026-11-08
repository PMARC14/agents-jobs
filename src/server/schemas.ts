import { z } from 'zod';
export const usageSchema = z.object({
  refresh: z
    .boolean()
    .default(false)
    .describe('Compatibility flag; shared cache and failure backoff always apply.'),
  tallies: z
    .boolean()
    .default(false)
    .describe('Include job token totals when supported by the connector.'),
});
