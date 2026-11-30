import type { Entity, Identity, Principal, SourceRef } from '../shared/ports.js';
import type { InputDeliveryIntent } from '../shared/input-delivery.js';

export interface MessageLocation {
  kind: 'direct' | 'group' | 'environment';
  id: string;
  topicId?: string;
  audienceIds: string[];
  targetIds: string[];
}
export interface Information extends Entity {
  actorId: string;
  principal: Principal;
  sourceId: string;
  sourceRef: SourceRef;
  threadId: string;
  originalThreadRef?: string;
  text: string;
  kind: 'message' | 'observation';
  /** The authenticated private instruction authorizing this timer occurrence. */
  calendarOrigin?: { informationId: string; occurrenceAt: string; timeZone: string };
  watchOrigin?: { watchId: string; generation: number };
  observationInvalidated?: true;
  location: MessageLocation;
  taskRef?: string;
  replyTo?: string;
  correlationIds: string[];
  followup: boolean;
  resourceRefs: string[];
  clarificationRef?: string;
  contextThreadId?: string;
  status: 'received' | 'bound' | 'reference' | 'ignored' | 'deferred' | 'clarify' | 'resource' | 'reply_queued' | 'answered';
  /** Answer chosen for the originating conversation. Actual transport receipts belong to communication. */
  replyText?: string;
  /** 这份主人确认实际提交的工作议程目标。 */
  replyAgendaGoalId?: string;
  answeredAt?: string;
  taskId?: string;
  decisionReason?: string;
  deliveryIntent?: InputDeliveryIntent;
  /** Routing can change; the source message and its author never do. */
  routeRevision?: number;
  excludedTaskIds?: string[];
  /** Whole-input ownership transfers with no handled work, reset only by explicit retry. */
  consecutiveFullHandbacks?: number;
  parentInformationId?: string;
  parentTaskId?: string;
  parentInputId?: string;
  createdAt: string;
}
export function isPrivateOwnerMessage(info: Information, { ownerId, agentId }: Identity): boolean {
  const scheduled = info.kind === 'observation' && !!info.calendarOrigin && info.sourceRef.kind === 'calendar-occurrence';
  return (info.kind === 'message' || scheduled) && info.location.kind === 'direct' && info.principal.verified &&
    info.principal.kind === 'owner' && info.actorId === ownerId && info.principal.id === ownerId &&
    (scheduled || info.sourceRef.kind === 'authenticated-communication' || (info.sourceRef.kind === 'message' && info.sourceRef.actorId === ownerId)) &&
    [...info.location.audienceIds, ...info.location.targetIds].every(id => id === ownerId || id === agentId);
}
export interface InformationInput {
  watchOrigin?: Information['watchOrigin'];
  calendarOrigin?: Information['calendarOrigin'];
  principal: Principal;
  sourceId: string;
  text: string;
  threadId?: string;
  sourceRef?: SourceRef;
  location?: MessageLocation;
  taskRef?: string;
  replyTo?: string;
  correlationIds?: string[];
  followup?: boolean;
  observation?: boolean;
  resourceRefs?: string[];
  clarificationRef?: string;
  deliveryIntent?: InputDeliveryIntent;
}
export interface Clarification extends Entity {
  informationId: string;
  requesterId: string;
  question: string;
  state: 'pending' | 'resolved';
  createdAt: string;
  responseInformationId?: string;
  resolvedAt?: string;
}
export interface Thread extends Entity {
  key: string;
  participants: string[];
  createdAt: string;
  updatedAt: string;
}
export interface Subscription extends Entity {
  taskId: string;
  principalId: string;
  threadId?: string;
  correlationId?: string;
  active: boolean;
  role?: 'work' | 'reference';
  deliveryIntent?: InputDeliveryIntent;
  createdAt: string;
}
export interface InformationRouting extends Entity {
  informationId: string;
  taskId: string;
  role: 'work' | 'reference';
  revision: number;
  state: 'active' | 'handled' | 'returned';
  reason: string;
  createdAt: string;
  endedAt?: string;
  inputId?: string;
  deliveryIntent?: InputDeliveryIntent;
  handback?: {
    reason: string;
    assignmentId: string;
    epoch: number;
    remainderText?: string;
  };
}
export interface TaskSummary {
  id: string;
  requesterId: string;
  goal: string;
  status: string;
  threadId: string;
  allowedInputPeers: string[];
  executionKind?: 'managed' | 'external';
}
export interface InformationRoute {
  kind: 'attach' | 'decide';
  explicitWorkReference?: true;
  taskId?: string;
  candidates: TaskSummary[];
  reason: string;
}
