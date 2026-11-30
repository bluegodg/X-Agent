import type { ArtifactRef, AuthorizationScope, Entity, EvidenceRef, Principal } from '../shared/ports.js';
import type { WorkerPresetSnapshot } from '../shared/worker-preset.js';
import type { WorkRelationship } from '../policy/index.js';
import type { InputDeliveryFact, InputDeliveryIntent } from '../shared/input-delivery.js';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'idle'
  | 'waiting_input'
  | 'waiting_decision'
  | 'waiting_external'
  | 'waiting_device'
  | 'needs_review'
  | 'completed'
  | 'transferred'
  | 'failed'
  | 'cancel_requested'
  | 'cancelled'
  | 'recoverable';
export interface AcceptanceCriterion {
  id: string;
  description: string;
  kind: 'content' | 'artifact' | 'evidence';
  required: boolean;
  /** Exact deliverable basename when a particular file was requested. */
  artifactName?: string;
}
export function matchesArtifactName(actual: string, required?: string): boolean {
  return required === undefined || actual.replaceAll('\\', '/').split('/').at(-1) === required;
}
/** When the requester wants the Task's finished replies to be released. */
export type ResultDelivery = 'together' | 'independent';
export interface Task extends Entity {
  workspaceRequest?: { id: string; reason: string };
  workerPreset?: WorkerPresetSnapshot;
  title?: string;
  revision: number;
  ownerId: string;
  requesterId: string;
  /** How the applicant was identified at intake. New input is authorized against its own source. */
  requesterRelationship?: WorkRelationship;
  threadId: string;
  workerId: string;
  goal: string;
  status: TaskStatus;
  criteria: AcceptanceCriterion[];
  criteriaRevision: number;
  resultDelivery?: ResultDelivery;
  authorization: AuthorizationScope;
  memoryAuthorizationEpoch?: number;
  preferredHarness: string;
  agentProfileId?: string;
  preferredNodeId?: string;
  currentAssignmentId?: string;
  assignmentEpoch: number;
  repairCount: number;
  result?: TaskResult;
  completedAt?: string;
  completionSource?: 'worker' | 'owner';
  /** Historical independent-assessment fields; new Worker completion does not write them. */
  acceptedAt?: string;
  acceptanceId?: string;
  createdAt: string;
  updatedAt: string;
  error?: string;
  stopConfirmedAssignmentId?: string;
  /** A corrected execution context cannot deliver/accept a result until a fresh Assignment is created. */
  executionContextFence?: { assignmentId: string; reason: string; at: string };
  confirmedProgress: string[];
  origin?: { peerId: string; collaborationId: string; threadId: string };
}
export interface TaskInput extends Entity {
  taskId: string;
  informationId: string;
  actorId: string;
  text: string;
  workerInstruction?: string;
  /** Missing fields on historical rows mean work / route 1 / pending, never native-read-as-handled. */
  role?: 'work' | 'reference';
  deliveryIntent?: InputDeliveryIntent;
  routeRevision?: number;
  parentInformationId?: string;
  disposition?: 'pending' | 'handled' | 'returned';
  dispositionHistory?: Array<
    InputDispositionIdentity & {
      disposition: 'pending' | 'handled' | 'returned';
      source?: 'worker' | 'owner';
      at: string;
    }
  >;
  handback?: InputDispositionIdentity & {
    reason: string;
    remainderText?: string;
    partial: boolean;
    at: string;
  };
  createdAt: string;
  deliveredAssignmentId?: string;
  delivery?: 'accepted' | 'queued' | 'deferred' | 'handled' | 'unconfirmed';
  deliveryHistory?: Array<{
    assignmentId: string;
    stage: 'accepted' | 'queued' | 'deferred' | 'handled' | 'unconfirmed';
    at: string;
    detail?: string;
    applied?: InputDeliveryFact;
  }>;
  /** Native consumption is separate from transport delivery; prior Assignment evidence remains historical. */
  consumptionHistory?: Array<{
    id: string;
    assignmentId: string;
    epoch: number;
    stage: 'queued' | 'read' | 'covered';
    nativeMessageId?: string;
    nativeEntryId?: string;
    coveredByEntryId?: string;
    nodeId?: string;
    sessionRef?: string;
    evidence?: 'native_history' | 'turn_end';
    delivery?: InputDeliveryFact;
    at: string;
  }>;
  /** Exact collaborator material delivered as an input, not an independently accepted result. */
  dependencyResult?: { dependencyId: string; resultRevision: number };
}
export interface InputRouting {
  role?: 'work' | 'reference';
  workerInstruction?: string;
  deliveryIntent?: InputDeliveryIntent;
  resultDelivery?: ResultDelivery;
  routeRevision?: number;
  parentInformationId?: string;
}
export interface InputDispositionIdentity {
  taskId: string;
  inputId: string;
  assignmentId: string;
  epoch: number;
  routeRevision: number;
}
export interface Assignment extends Entity {
  taskId: string;
  workerId: string;
  epoch: number;
  state: 'active' | 'superseded' | 'closed';
  /** The ready submission that closed this dispatch, including while its native loop winds down. */
  readyReplyId?: string;
  harness: string;
  agentProfileId?: string;
  nodeId?: string;
  createdAt: string;
  closedAt?: string;
}
export interface TaskResult {
  /** Host-confirmed native reply identity. */
  replyId?: string;
  assignmentId: string;
  epoch?: number;
  authorizationRevision?: number;
  /** Explicit business coverage claimed by the Worker, independent of native input consumption. */
  handledInputIds?: string[];
  text: string;
  evidenceRefs: EvidenceRef[];
  artifacts: ArtifactRef[];
  unresolved?: string[];
}
export type DecisionKind =
  | 'authorization'
  | 'needs_input'
  | 'needs_decision'
  | 'scope_change'
  | 'acceptance'
  | 'disclosure'
  | 'context_review'
  | 'memory_authorization';
export interface DecisionRequest extends Entity {
  taskId: string;
  kind: DecisionKind;
  question: string;
  recipientId: string;
  status: 'pending' | 'resolved' | 'rejected' | 'cancelled';
  assignmentId?: string;
  /** An open Harness request receives the decision on its original connection. */
  liveNativeRequestId?: string;
  /** The original dialog closed before its answer could be returned. */
  closedNativeRequestId?: string;
  /** The Router referred this native permission request to the authenticated owner. */
  ownerApprovalEscalation?: boolean;
  /** The accepted source answer to this material question, including answers from the question card. */
  answerInformationId?: string;
  /** Trusted execution provenance. Only ordinary Worker material questions follow ready reports. */
  workerIssue?: {
    id: string;
    origin: 'worker_material' | 'native_ui';
    workerId: string;
    blocking: boolean;
    /** Host-owned input boundary when this question was raised; never supplied by the model. */
    afterInputId?: string;
    /** Completion evidence, not a claim that a human supplied a particular answer. */
    resolvedByReportId?: string;
  };
  requestedScope?: Partial<AuthorizationScope>;
  /** Owner review is bound to the exact subsidiary result and task requirements that were assessed. */
  dependencyReview?: { dependencyId: string; resultRevision: number; criteriaRevision: number };
  dependencyIssueId?: string;
  memoryRequest?: {
    query: string;
    purpose: string;
    workerId: string;
    deliveryIds: string[];
    authorizationId: string;
    authorizationRevision: number;
    memoryAuthorizationEpoch: number;
    taskMemoryWasAllowed: boolean;
    policyRuleId?: string;
    approvedAuthorizationRevision?: number;
    approvedPolicyRuleId?: string;
    rejectedAuthorizationRevision?: number;
    approvedMemoryEpoch?: number;
    rejectedMemoryEpoch?: number;
  };
  collaboration?: { id: string; peerId: string; questionId: string; threadId: string; whole: boolean };
  response?: string;
  resolvedBy?: string;
  createdAt: string;
  resolvedAt?: string;
}
export interface Followup extends Entity {
  taskId: string;
  decisionId?: string;
  recipientId: string;
  threadId: string;
  text: string;
  reason: string;
  dueAt?: string;
  /** Submitted to the delivery pipeline. Older records used sent at this same boundary. */
  state: 'suggested' | 'scheduled' | 'submitted' | 'sent' | 'resolved';
  deliveryOperationId?: string;
  createdAt: string;
  sentAt?: string;
}
export interface TaskDependency extends Entity {
  taskId: string;
  peerId: string;
  required: boolean;
  goal: string;
  state:
    'requested' | 'accepted' | 'result_received' | 'verified' | 'rejected' | 'cancel_requested' | 'cancelled';
  result?: string;
  resultRevision?: number;
  supersededByDependencyId?: string;
  assessments?: Array<{
    resultRevision: number;
    criteriaRevision: number;
    outcome: AcceptanceAssessment['outcome'];
    reason: string;
    evidenceRefs: EvidenceRef[];
    source: AcceptanceAssessment['source'];
    createdAt: string;
  }>;
  evidenceRefs: EvidenceRef[];
  createdAt: string;
  updatedAt: string;
  reports?: Array<{ kind: 'accepted' | 'rejected' | 'result' | 'cancelled'; text?: string; at: string }>;
}
export interface AcceptanceAssessment extends Entity {
  taskId: string;
  assignmentId: string;
  criteriaRevision: number;
  outcome: 'pass' | 'revise' | 'needs_input' | 'needs_decision';
  reason: string;
  evidenceRefs: EvidenceRef[];
  createdAt: string;
  source: 'rules' | 'model' | 'owner';
}
export interface TaskReportRecord extends Entity {
  taskId: string;
  assignmentId: string;
  kind: string;
  payload: unknown;
  createdAt: string;
  stale: boolean;
  /** Scope in which this submitted reply became eligible for delivery. */
  readyDelivery?: { criteriaRevision: number; dependencyRevisions: Record<string, number> };
}
export interface CreateTaskInput {
  workspaceRequest?: { id: string; reason: string };
  workerPreset?: WorkerPresetSnapshot;
  title?: string;
  principal: Principal;
  informationId: string;
  threadId: string;
  text: string;
  authorization: AuthorizationScope;
  criteria?: AcceptanceCriterion[];
  harness?: string;
  agentProfileId?: string;
  nodeId?: string;
  origin?: Task['origin'];
  routing?: InputRouting;
}
