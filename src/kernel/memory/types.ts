import type { Entity, EvidenceRef, Principal, AuthorizationScope } from '../shared/ports.js';

/** acceptance remains readable for records created before Worker-owned completion. */
export type LearningSource = 'owner' | 'information' | 'decision' | 'worker' | 'completion' | 'acceptance';
export type EvidenceKind =
  'owner-confirmed' | 'peer-self-report' | 'reported-task' | 'accepted-task' | 'inferred';
export interface MemoryRef {
  id: string;
  version: number;
  sourceRefs: string[];
}
export interface LearningCandidate extends Entity {
  source: LearningSource;
  key: string;
  text: string;
  subjectId: string;
  evidenceProviderId: string;
  evidenceKind: EvidenceKind;
  sourceRefs: string[];
  purpose: string;
  allowedRecipients: string[];
  internalAccess: boolean;
  taskId?: string;
  assignmentId?: string;
  state: 'pending' | 'accepted' | 'rejected';
  factId?: string;
  factVersion?: number;
  idempotencyKey: string;
  createdAt: string;
  resolvedAt?: string;
  resolution?: string;
}
export interface LearningProposal {
  source: LearningSource;
  principal: Principal;
  authorization: AuthorizationScope;
  key: string;
  text: string;
  sourceRefs: string[];
  purpose?: string;
  subjectId?: string;
  evidenceProviderId?: string;
  evidenceKind?: EvidenceKind;
  allowedRecipients?: string[];
  internalAccess?: boolean;
  explicit?: boolean;
  /** Trusted Host evidence of a committed result-delivery intent, not verification of its content. */
  recordedDelivery?: boolean;
  /** Historical independently assessed records only; new completion records use recordedDelivery. */
  verifiedEvidence?: boolean;
  taskId?: string;
  assignmentId?: string;
  idempotencyKey?: string;
}
export interface MemoryFact extends Entity {
  key: string;
  text: string;
  version: number;
  ownerId: string;
  agentId: string;
  subjectId: string;
  evidenceProviderId: string;
  evidenceKind: EvidenceKind;
  sourceRefs: string[];
  allowedRecipients: string[];
  internalAccess: boolean;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface MemoryVersion extends Entity {
  fact: MemoryFact;
}
export interface MemoryState extends Entity {
  sourceRevision: number;
  activeGenerationId?: string;
  rebuildRequested: boolean;
  projectionCursor?: string;
}
export interface MemoryItem {
  key: string;
  text: string;
  ref: MemoryRef;
}
export type DeliveryStatus =
  'prepared' | 'denied' | 'delivered' | 'unconfirmed' | 'injected' | 'reused' | 'failed';
export interface MemoryDelivery extends Entity {
  requesterId: string;
  role: 'owner' | 'router' | 'worker' | 'recovery';
  taskId?: string;
  assignmentId?: string;
  sessionId?: string;
  executionRecipientId: string;
  audience: string[];
  purpose: string;
  query: string;
  authorizationId: string;
  authorizationRevision: number;
  refs: MemoryRef[];
  status: DeliveryStatus;
  degraded: boolean;
  createdAt: string;
  evidence: Array<{ status: DeliveryStatus; at: string; evidenceRef?: string }>;
  reusedFrom?: string;
  contextRetiredAt?: string;
  contextRetiredBy?: string;
  contextRetirementDecisionId?: string;
  /** Automatic retirement records its policy reason without inventing an owner decision. */
  contextRetirementReason?: string;
}
export interface RecallRequest {
  requesterId: string;
  role: MemoryDelivery['role'];
  taskId?: string;
  assignmentId?: string;
  sessionId?: string;
  executionRecipientId: string;
  audience?: string[];
  purpose: string;
  query: string;
  authorization: AuthorizationScope;
  limit?: number;
}
export interface RecallResult {
  deliveryId: string;
  items: MemoryItem[];
  status: 'prepared' | 'denied';
  degraded: boolean;
}
export interface DisclosureProposal {
  taskId: string;
  assignmentId?: string;
  sessionId?: string;
  requesterId: string;
  recipientIds: string[];
  purpose: string;
  text: string;
  sourceRefs: EvidenceRef[];
  memoryRefs?: MemoryRef[];
  derivedFromDeliveryIds?: string[];
  collaborationId?: string;
  authorization: AuthorizationScope;
  workerOrigin?: boolean;
}
export interface DisclosurePlan extends Entity {
  taskId: string;
  assignmentId?: string;
  requesterId: string;
  recipientIds: string[];
  purpose: string;
  text: string;
  contentHash: string;
  sourceRefs: EvidenceRef[];
  memoryRefs: MemoryRef[];
  collaborationId?: string;
  authorizationId: string;
  authorizationRevision: number;
  state: 'prepared' | 'needs_decision' | 'delivered' | 'failed' | 'cancelled';
  reason?: string;
  createdAt: string;
  deliveryEvidence: Array<{ at: string; stage: string; evidenceRef?: string }>;
  approvalId?: string;
  approvedBy?: string;
  rejectionId?: string;
  rejectedBy?: string;
  replacesDisclosureId?: string;
  supersededByDisclosureId?: string;
}
export interface MemoryInvalidation extends Entity {
  /** Updates supplement a retained context; withdrawals/restrictions retire its authority. */
  kind?: 'update' | 'withdrawal' | 'restriction';
  factId: string;
  invalidatedVersion: number;
  affectedAssignmentIds: string[];
  affectedSessionIds: string[];
  createdAt: string;
}
export interface ProjectionGeneration extends Entity {
  validationCursor?: number;
  state: 'active' | 'building' | 'retired' | 'stale' | 'failed';
  sourceRevision: number;
  snapshot: MemoryRef[];
  createdAt: string;
  activatedAt?: string;
  error?: string;
}
export interface ProjectionOperation extends Entity {
  generationId: string;
  kind: 'upsert' | 'cleanup';
  factId: string;
  factVersion: number;
  sessionId: string;
  content: string;
  state: 'queued' | 'uncertain' | 'accepted' | 'confirmed' | 'obsolete' | 'cleaned';
  acceptedIds: string[];
  attempts: number;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export function asMemoryRef(fact: MemoryFact): MemoryRef {
  return { id: fact.id, version: fact.version, sourceRefs: [...fact.sourceRefs] };
}
