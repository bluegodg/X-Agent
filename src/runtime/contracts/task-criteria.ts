import { z } from 'zod';

export const artifactBasename = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(/^[^/\\\x00-\x1f]+$/);
export const taskCriteria = z
  .array(
    z
      .object({
        id: z.string().min(1).max(500),
        description: z.string().trim().min(1).max(200_000),
        kind: z.enum(['content', 'artifact', 'evidence']),
        required: z.boolean(),
        artifactName: artifactBasename.optional(),
      })
      .strict(),
  )
  .min(1)
  .max(50);
