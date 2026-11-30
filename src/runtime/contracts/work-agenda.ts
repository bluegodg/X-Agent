import { z } from 'zod';
import { artifactBasename } from './task-criteria.js';

const label = z.string().trim().min(1).max(500);
const description = z.string().trim().min(1).max(5000);
export const agendaGoalSchema = z
  .object({
    kind: z.enum(['goal', 'commitment']).default('goal'),
    title: label,
    success: description,
    delivery: z.object({ files: z.array(artifactBasename).max(32) }).strict().optional(),
    allowWork: z.boolean().default(false),
    communication: z.enum(['private', 'digest', 'immediate']).default('private'),
    dueAt: z.iso.datetime().optional(),
    taskIds: z.array(label).max(32).optional(),
    revision: z.number().int().positive().optional(),
  })
  .strict();
export const agendaChoiceSchema = z
  .object({
    kind: z.enum(['prepare', 'suggest', 'wait', 'start_task', 'add_input', 'notify', 'ask', 'complete']),
    goalId: label,
    text: description,
    reason: description,
    expected: description,
    evidence: z.array(label).max(16),
    taskId: label.optional(),
    checkAt: z.iso.datetime().optional(),
  })
  .strict();
export const agendaFeedbackSchema = z
  .object({
    revision: z.number().int().positive(),
    kind: z.enum(['accept', 'reject', 'later', 'cancel', 'complete', 'digest', 'answer']),
    text: description.optional(),
    until: z.iso.datetime().optional(),
    stepId: label.optional(),
  })
  .strict();
export const ownerAgendaCommand = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('inspect'), offset: z.number().int().nonnegative().optional() }).strict(),
  z
    .object({ kind: z.literal('record'), goal: agendaGoalSchema.omit({ revision: true, taskIds: true }) })
    .strict(),
  z
    .object({
      kind: z.literal('feedback'),
      goalId: label,
      feedback: agendaFeedbackSchema.omit({ revision: true }),
    })
    .strict(),
]);
export const ownerAgendaChange = z.discriminatedUnion('kind', [
  ownerAgendaCommand.options[1],
  ownerAgendaCommand.options[2].extend({ revision: z.number().int().positive() }),
]);
