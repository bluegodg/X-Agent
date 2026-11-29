import type { Entity } from '../shared/ports.js';
import type { FeedbackSignal } from '../shared/feedback.js';
export type { FeedbackSignal, FeedbackSink } from '../shared/feedback.js';

export interface FeedbackIncident extends Entity, FeedbackSignal {
  episode: number;
  occurrences: number;
  episodeOccurrences: number;
  firstSeenAt: string;
  episodeStartedAt: string;
  lastSeenAt: string;
  changedAt: string;
  resolvedAt?: string;
  latestNoticeId?: string;
}

/** An immutable transport fact. Local visibility/readAt never implies remote delivery. */
export interface FeedbackDeliveryReceipt {
  id: string;
  recipientId: string;
  state: 'queued' | 'delivered' | 'blocked';
  messageId?: string;
  channelId?: string;
  at: string;
  code?: string;
}

export interface FeedbackNotice extends Entity, FeedbackSignal {
  incidentId: string;
  episode: number;
  createdAt: string;
  readAt?: string;
  deliveries: FeedbackDeliveryReceipt[];
}
