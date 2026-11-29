import { z } from 'zod';
import { InvalidInboxPayloadError, type CommunicationMessage } from '../../communication/index.js';

/** Upper-layer diagnostic protocol; COM only owns its envelope and delivery facts. */
export const peerFeedbackPayload = z
  .object({
    type: z.literal('feedback'),
    incidentId: z
      .string()
      .min(1)
      .max(500)
      .refine((value) => value.trim().length > 0),
    code: z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/),
    state: z.enum(['waiting', 'retrying', 'failed', 'degraded', 'resolved', 'info']),
    severity: z.enum(['info', 'warning', 'error']),
    impact: z.string().trim().min(1).max(4000),
    next: z.string().trim().min(1).max(4000),
  })
  .strict();

/** Shared by HTTP admission and durable message application, including older Inbox rows. */
export const peerFeedbackContent = z.object({
  id: z.string().startsWith('feedback:').max(500),
  text: z.string().trim().min(1).max(4000),
  collaboration: peerFeedbackPayload,
});

export function parsePeerFeedback(message: CommunicationMessage) {
  const result = peerFeedbackContent.safeParse(message);
  if (!result.success) throw new InvalidInboxPayloadError();
  return result.data.collaboration;
}
