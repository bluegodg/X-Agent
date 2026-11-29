import type { Entity, EvidenceRef } from '../shared/ports.js';

export interface OperationPayloads {
  'feedback.publish': { noticeId: string };
  'information.decide': { informationId: string; routeRevision?: number };
  'information.ask': { clarificationId: string };
  'execution.start': { taskId: string; assignmentId: string };
  'execution.input': { taskId: string; inputId: string; assignmentId: string };
  'execution.stop': { taskId: string; assignmentId: string; reason: string };
  'task.finalize': { taskId: string; reportId: string };
  'communication.prepare': {
    taskId: string;
    /** Identity of the Worker reply being delivered. */
    replyId?: string;
    /** Original Task question, independent of any disclosure authorization question. */
    businessQuestionId?: string;
    assignmentId?: string;
    sourceInformationId?: string;
    /** Host-only binding for a Task input sent through the collaboration contract. */
    taskInputId?: string;
    recipientId: string;
    audienceIds: string[];
    text: string;
    purpose: string;
    refs: EvidenceRef[];
    threadId: string;
    collaborationId?: string;
    collaboration?: {
      type: 'request' | 'accepted' | 'rejected' | 'progress' | 'result' | 'input' | 'cancel' | 'cancelled';
      id: string;
      goal?: string;
      result?: string;
      input?: string;
      questionId?: string;
      issue?: { id: string; kind: 'needs_input' | 'needs_decision' | 'scope_change'; question: string };
    };
  };
  'communication.deliver': { disclosureId: string };
  'notification.publish': {
    /** A ready Worker reply can reach its recipient before the Task completes. */
    replyId?: string;
    /** Separate coordination notices from a Worker's final result notification. */
    notificationId?: string;
    taskId: string;
    assignmentId?: string;
    sourceInputId?: string;
    recipientId: string;
    text: string;
    /** Original business question supplied to CommunicationFlow.notification. */
    decisionId?: string;
    completionSource?: 'worker' | 'owner';
  };
  'followup.fire': { followupId: string };
  'memory.project': { generationId?: string };
  'memory.candidate': { candidateId: string };
  'memory.result_evidence': { taskId: string; assignmentId: string };
}
export type OperationKind = keyof OperationPayloads;
export interface OperationWait {
  kind: 'disclosure' | 'task_result' | 'assignment_settlement';
  id: string;
}
export type Operation<K extends OperationKind = OperationKind> = K extends OperationKind
  ? Entity & {
      kind: K;
      payload: OperationPayloads[K];
      effectKey: string;
      state: 'pending' | 'running' | 'acknowledged' | 'uncertain' | 'failed' | 'waiting';
      waitingFor?: OperationWait;
      notBefore: string;
      attempts: number;
      createdAt: string;
      updatedAt: string;
      lastError?: string;
      lastFeedbackError?: string;
      lastFeedbackTransition?: 'retrying' | 'failed' | 'uncertain' | 'blocked' | 'recovered';
      receipt?: unknown;
    }
  : never;
export interface OperationAcknowledgement {
  state: 'acknowledged' | 'uncertain' | 'waiting';
  waitingFor?: OperationWait;
  receipt?: unknown;
}
export interface OperationHandler<K extends OperationKind> {
  execute(operation: Operation<K>): Promise<OperationAcknowledgement | void>;
  reconcile?(operation: Operation<K>): Promise<OperationAcknowledgement | 'retry'>;
}
