import { z } from 'zod';

export const workspaceObservationFields = {
  workspace: z
    .object({
      id: z.string().min(1).max(500),
      nodeId: z.string().min(1).max(500),
      rootPath: z.string().min(1).max(16_000),
      confirmedAt: z.string().datetime(),
    })
    .optional(),
  workspaceFiles: z
    .array(
      z.object({
        toolCallId: z.string().min(1).max(500),
        path: z.string().min(1).max(4096),
        at: z.string().datetime(),
        version: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      }),
    )
    .optional(),
};
