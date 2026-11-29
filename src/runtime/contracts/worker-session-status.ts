import { z } from 'zod';

const label = z.string().min(1).max(512);
const count = z.number().int().nonnegative();
const iso = z.string().datetime({ offset: true });
export const workerSessionStatus = z.object({
  model: label.optional(),
  reasoningEffort: label.optional(),
  serviceTier: label.optional(),
  context: z.object({
    usedTokens: count.optional(), windowTokens: count.optional(), usedPercent: z.number().nonnegative().optional(),
    basis: z.enum(['estimate', 'last_request']).optional(),
  }).strict().optional(),
  mcpServers: z.array(z.object({ name: label, status: label }).strict()).max(512).optional(),
  rateLimits: z.object({
    scope: z.enum(['account', 'session']),
    limitId: label.optional(),
    windows: z.array(z.object({
      windowMinutes: z.number().int().positive(), usedPercent: z.number().nonnegative().optional(),
      resetsAt: iso.optional(), status: label.optional(),
    }).strict()).max(32),
  }).strict().optional(),
}).strict();

export const workerSessionSnapshot = z.object({
  revision: z.number().int().positive(),
  values: workerSessionStatus,
  sampledAt: z.partialRecord(workerSessionStatus.keyof(), iso),
}).strict().refine(sample => Object.keys(sample.values).every(key => key in sample.sampledAt), {
  message: 'Each reported session metric requires its native observation time',
});
