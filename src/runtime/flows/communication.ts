import { z } from 'zod';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { win32 } from 'node:path';
import type { FeedbackSink } from '../../kernel/shared/feedback.js';
import type { WorkRelationship } from '../../kernel/policy/index.js';
import {
  parseMessage,
  InvalidInboxPayloadError,
  type CommunicationMessage,
  type CommunicationService,
  type MessageLocation,
} from '../../communication/index.js';
import type { ExternalOutbound } from '../../adapters/harness/external.js';
import type {
  Entity,
  Repository,
  UnitOfWork,
  Identity,
  Principal,
  AuthorizationScope,
} from '../../kernel/shared/ports.js';
import type { Task, TaskResult, TaskService } from '../../kernel/tasks/index.js';
import {
  canAcceptWorkInput,
  DecisionConflictError,
  TaskRequestDeniedError,
} from '../../kernel/tasks/index.js';
import { isPrivateOwnerMessage, type InformationService, type Clarification, type Information, type InformationInput } from '../../kernel/information/index.js';
import type {
  Operation,
  OperationRunner,
  OperationPayloads,
  OperationAcknowledgement,
} from '../../kernel/operations/index.js';
import type { TaskMemoryCoordinator } from '../../kernel/memory/index.js';
import type { AssignmentExecutionSpec, ExecutionService } from '../../kernel/execution/index.js';
import { isTextArtifact } from '../../kernel/execution/contracts.js';
import type { InformationFlow } from './information.js';
import type { TaskWorkerSelection } from '../task-worker-selection.js';
import type { ReplyReviewInput } from './coordinator.js';
import type { WorkspaceReply } from './workspace-chat.js';
import type { ExternalWorkerGateway } from '../adapters/execution/external-gateway.js';
import { externalTaskRequestPurpose, externalWorkerRequestText } from '../contracts/external-worker.js';
import { legacyRequirementsPrefix, sourceInputForWorker } from '../../kernel/execution/worker-input.js';
import type { ArtifactRef } from '../../kernel/shared/ports.js';
import { parsePeerFeedback } from '../contracts/peer-feedback.js';
import { isQqPeer } from '../shared/qq-reply-text.js';

export interface DeliveryEnvelope extends Entity {
  planId: string;
  taskId: string;
  assignmentId?: string;
  replyId?: string;
  taskInputId?: string;
  recipientId: string;
  threadId: string;
  location: MessageLocation;
  audienceIds: string[];
  replyTo?: string;
  calendarPost?: true;
  privateFiles?: Pick<ArtifactRef, 'id' | 'name' | 'contentHash'>[];
  collaboration?: OperationPayloads['communication.prepare']['collaboration'];
  /** Original business question. decisionId below belongs solely to Q disclosure review. */
  businessQuestionId?: string;
  decisionId?: string;
}
interface ClosedCollaborationRequest extends Entity {
  informationId: string;
  collaborationId: string;
}
const policyRejectionText = 'The receiving Agent declined the collaboration request under its task policy.';
const cancelledBeforeStartText = 'The receiving Agent cancelled the collaboration before starting any work.';
function closedRequestId(type: 'rejected' | 'cancelled', peerId: string, collaborationId: string) {
  return `request-${type}:` + createHash('sha256').update(JSON.stringify([peerId, collaborationId])).digest('hex');
}
const collab = z.object({
  type: z.enum(['request', 'input', 'cancel', 'accepted', 'rejected', 'progress', 'result', 'cancelled']),
  id: z.string().min(1),
  goal: z.string().optional(),
  input: z.string().optional(),
  result: z.string().optional(),
  questionId: z.string().optional(),
  issue: z
    .object({
      id: z.string(),
      kind: z.enum(['needs_input', 'needs_decision', 'scope_change']),
      question: z.string(),
    })
    .optional(),
});
export interface CommunicationFlowOptions {
  communication: CommunicationService;
  tasks: TaskService;
  information: InformationService;
  informationFlow: InformationFlow;
  workerSelection: Pick<TaskWorkerSelection, 'select'>;
  q: TaskMemoryCoordinator;
  operations: OperationRunner;
  metadata: Repository<Entity>;
  uow: UnitOfWork;
  identity: Identity;
  execution: ExecutionService;
  external: ExternalWorkerGateway;
  artifacts?: { get(id: string): ArtifactRef | undefined; text(id: string): Promise<string>; bytes?(id: string): Promise<Uint8Array> };
  feedback?: FeedbackSink;
  onReplyEvidence?(taskId: string, evidenceId: string): void;
  workspaceReply?(informationId: string): WorkspaceReply | undefined;
  isNativeGroupSource?(messageId: string, locationId: string, peerId: string): boolean;
  platformOwnerSource?(messageId: string, locationId: string): { peerId: string; current: boolean; unresolvedQuote?: true } | undefined;
  platformWorkRequester?(messageId: string, locationId: string, actorId: string): WorkRelationship | undefined;
  hasPeerCredential?(peerId: string): boolean;
  resolveOwnerDecision(principal: Principal, decisionId: string, answer: { approved: boolean; response: string }): unknown;
  externalTask(peerId: string, collaborationId: string): string | undefined;
  authorization(principal: Principal, audience?: string[]): AuthorizationScope;
  reviewReply(input: ReplyReviewInput): Promise<string>;
}
/** Business collaboration sits above COM; neither receipts nor friendly wording accept a task. */
export class CommunicationFlow {
  constructor(private options: CommunicationFlowOptions) {}
  agendaNotice(stepId: string, text: string): string {
    const { metadata, identity } = this.options;
    const id = 'notification:' + stepId;
    if (!metadata.get(id)) metadata.save({ id, agendaStepId: stepId, recipientId: identity.ownerId,
      text, at: new Date().toISOString() } as Entity);
    return id;
  }
  replyReceipts(taskId: string, assignmentId: string, replyId?: string) {
    if (!replyId) return [];
    const { metadata, communication } = this.options;
    return communication.listOutbox().flatMap(record => {
      const envelope = metadata.get('disclosure-envelope:' + record.id) as DeliveryEnvelope | undefined;
      if (envelope?.taskId !== taskId || envelope.assignmentId !== assignmentId || envelope.replyId !== replyId) return [];
      return [{ id:record.id, recipientId:envelope.recipientId, state:record.state, receipt:record.transportReceipt }];
    });
  }
  /** Join committed Task results to their own workbench publication or prepared external notification. */
  submittedDeliveries(id: string) {
    const { operations, tasks, metadata } = this.options;
    const taskOperations = operations.list().filter(operation =>
      'taskId' in operation.payload && operation.payload.taskId === id);
    const externalPublications = new Map(taskOperations.flatMap(operation =>
      operation.kind === 'communication.prepare' &&
      !operation.payload.collaboration && !operation.payload.businessQuestionId
        ? [[operation.effectKey, { text: operation.payload.text, at: operation.createdAt }] as const] : []));
    return taskOperations.flatMap((operation) => {
      if (
        operation.kind !== 'notification.publish' ||
        operation.payload.taskId !== id ||
        !operation.payload.assignmentId
      )
        return [];
      const delivery = tasks.committedResultDelivery(
        id,
        operation.payload.assignmentId,
        operation.payload.replyId,
      );
      if (delivery?.deliveryOperationId !== operation.id) return [];
      const { result } = delivery;
      const key = operation.payload.notificationId ?? operation.payload.replyId ?? result.assignmentId;
      const publication = metadata.get('notification:' + id + ':' + key) as
        (Entity & { text: string; at: string }) | undefined;
      const presented = publication ?? externalPublications.get(`notification-disclosure:${id}:${key}`);
      return [
        {
          assignmentId: result.assignmentId,
          ownerVisible: !!publication,
          ...(operation.payload.replyId ? { replyId: operation.payload.replyId } : {}),
          text: presented?.text ?? operation.payload.text,
          artifacts: result.artifacts ?? [],
          evidenceRefs: result.evidenceRefs ?? [],
          acceptedAt: operation.createdAt,
          completedAt: presented?.at ?? operation.createdAt,
          completionSource: operation.payload.completionSource,
          deliveryState: operation.receipt === 'superseded_reply' ? 'superseded' : operation.state,
        },
      ];
    });
  }

  publishedOwnerArtifacts(taskId: string) {
    return this.submittedDeliveries(taskId).flatMap(reply => {
      if (!reply.replyId || !reply.ownerVisible || reply.deliveryState === 'superseded') return [];
      const { replyId, assignmentId } = reply;
      return reply.artifacts.filter(file => file.taskId === taskId && file.assignmentId === assignmentId)
        .map(file => ({ taskId, assignmentId, replyId, artifactId: file.id, name: file.name, contentHash: file.contentHash }));
    });
  }

  artifactReplyDelivered(taskId: string, result: TaskResult, notificationId: string): boolean {
    const { metadata, communication, q } = this.options;
    // Workbench publication is durable before the notification operation itself is acknowledged.
    if (
      metadata.get(`notification:${taskId}:${notificationId}`) ||
      (result.replyId && metadata.get(`notification:${taskId}:${result.replyId}`))
    )
      return true;
    // Older results without a native reply ID used the Assignment as the workbench key.
    if (!result.replyId && metadata.get(`notification:${taskId}:${result.assignmentId}`)) {
      const publish = this.options.operations.list().find((item) => item.effectKey === notificationId);
      if (publish?.state === 'acknowledged' && publish.receipt !== 'superseded_reply') return true;
    }
    const delivered = communication.listOutbox().filter(record => record.state === 'delivered');
    if (result.artifacts.length && delivered.some(record => {
      const receipt = record.transportReceipt;
      const attachments = receipt?.attachments;
      if (!receipt || !['onebot', 'qqbot'].includes(receipt.provider) || !attachments?.length) return false;
      const envelope = metadata.get(`disclosure-envelope:${record.id}`) as DeliveryEnvelope | undefined;
      return envelope?.taskId === taskId && envelope.assignmentId === result.assignmentId &&
        !!result.replyId && envelope.replyId === result.replyId &&
        result.artifacts.every(file => attachments.some(item => item.artifactId === file.id));
    })) return true;
    // Remote collaboration results carry the actual attachment body. A plain message or an
    // approved disclosure that has not reached the peer is not an attachment receipt.
    const deliveredResults = new Set(
      delivered
        .filter((record) => record.message.collaboration?.type === 'result')
        .map((record) => record.id),
    );
    return q.disclosures().some(
      (plan) =>
        plan.taskId === taskId &&
        plan.assignmentId === result.assignmentId &&
        deliveredResults.has(plan.id) &&
        plan.sourceRefs.some(
          (ref) => ref.kind === 'artifact' && result.artifacts.some((artifact) => artifact.id === ref.id),
        ),
    );
  }

  private questionPending(
    taskId: string,
    questionId: string,
    recipientId: string,
    seen = new Set<string>(),
  ): boolean {
    if (seen.has(questionId)) return false;
    const visited = new Set([...seen, questionId]);
    let task: ReturnType<TaskService['get']>;
    try {
      task = this.options.tasks.get(taskId);
    } catch {
      return false;
    }
    if (['cancel_requested', 'cancelled'].includes(task.status)) return false;
    const question = this.options.tasks
      .decisions(taskId)
      .find(
        (question) =>
          question.id === questionId &&
          question.taskId === taskId &&
          question.status === 'pending' &&
          question.recipientId === recipientId,
      );
    if (!question) return false;
    if (question.kind !== 'disclosure') return true;
    // An approval prompt is useful only while at least one bound business send is still current.
    // Native-action disclosures have no CommunicationFlow envelope and retain their own lifecycle.
    const parents = (this.options.metadata.list() as DeliveryEnvelope[]).filter(
      (envelope) =>
        envelope.id.startsWith('disclosure-envelope:') &&
        envelope.taskId === taskId &&
        envelope.decisionId === questionId,
    );
    return (
      !parents.length ||
      parents.some((parent) => {
        const envelope = this.envelope(parent.planId)!;
        return (
          !envelope.businessQuestionId ||
          this.questionPending(taskId, envelope.businessQuestionId, envelope.recipientId, visited)
        );
      })
    );
  }
  private preparationQuestion(operation: Operation<'communication.prepare'>): string | undefined {
    const p = operation.payload;
    if (p.businessQuestionId) return p.businessQuestionId;
    // Older durable notification preparations encoded the question in their exact host-owned effect key.
    // Never infer it from a matching body alone: a delayed result can legitimately contain the same words.
    return this.options.tasks
      .decisions(p.taskId)
      .find(
        (question) =>
          operation.effectKey === `notification-disclosure:${p.taskId}:${question.id}` &&
          p.recipientId === question.recipientId &&
          p.text === question.question,
      )?.id;
  }
  private envelope(id: string): DeliveryEnvelope | undefined {
    const o = this.options;
    const envelope = o.metadata.get(`disclosure-envelope:${id}`) as DeliveryEnvelope | undefined;
    if (!envelope || envelope.businessQuestionId) return envelope;
    const prepared = o.metadata
      .list()
      .find(
        (value) => value.id.startsWith('prepared:') && (value as Entity & { planId?: string }).planId === id,
      );
    const operation =
      prepared && o.operations.list().find((value) => value.id === prepared.id.slice('prepared:'.length));
    const questionId =
      operation?.kind === 'communication.prepare' ? this.preparationQuestion(operation) : undefined;
    if (!questionId) return envelope;
    const migrated = { ...envelope, businessQuestionId: questionId };
    o.metadata.save(migrated);
    return migrated;
  }
  private retireQuestion(taskId: string, questionId: string, planId?: string): void {
    const o = this.options;
    o.uow.run(() => {
      if (!planId) {
        for (const parent of (o.metadata.list() as DeliveryEnvelope[]).filter(
          (envelope) =>
            envelope.id.startsWith('disclosure-envelope:') &&
            envelope.taskId === taskId &&
            envelope.decisionId === questionId,
        )) {
          const envelope = this.envelope(parent.planId)!;
          if (
            envelope.businessQuestionId &&
            !this.questionPending(taskId, envelope.businessQuestionId, envelope.recipientId)
          )
            this.retireQuestion(taskId, envelope.businessQuestionId, envelope.planId);
        }
      }
      if (planId) {
        const envelope = this.envelope(planId);
        o.communication.cancelPending(planId);
        const plan = o.q.disclosure(planId);
        if (plan) o.q.cancelDisclosure(planId, 'The original business question is no longer pending');
        if (envelope?.decisionId)
          o.tasks.cancelDisclosureDecision(
            taskId,
            envelope.decisionId,
            'The original business question no longer needs delivery',
          );
        o.feedback?.resolve(`memory:disclosure:${planId}`, '旧发送意图已撤销，已在途递送仍以实际回执为准。');
      }
      const id = `obsolete-question:${planId ?? `${taskId}:${questionId}`}`;
      if (!o.metadata.get(id))
        o.metadata.save({
          id,
          taskId,
          businessQuestionId: questionId,
          ...(planId ? { planId } : {}),
          reason: 'The original business question is no longer pending',
          at: new Date().toISOString(),
        } as Entity);
    });
  }
  private currentQuestion(envelope: DeliveryEnvelope): boolean {
    if (
      !envelope.businessQuestionId ||
      this.questionPending(envelope.taskId, envelope.businessQuestionId, envelope.recipientId)
    )
      return true;
    this.retireQuestion(envelope.taskId, envelope.businessQuestionId, envelope.planId);
    return false;
  }
  private withdrawCollaborationRequest(envelope: DeliveryEnvelope): void {
    const { communication, q, tasks, operations, uow } = this.options;
    const reason = 'The delegating task withdrew this collaboration request';
    uow.run(() => {
      communication.cancelPending(envelope.planId);
      q.cancelDisclosure(envelope.planId, reason);
      if (envelope.decisionId) tasks.cancelDisclosureDecision(envelope.taskId, envelope.decisionId, reason);
      operations.wake({ kind: 'disclosure', id: envelope.planId });
    });
  }
  private resultDisposition(
    binding: { taskId: string; assignmentId?: string; replyId?: string },
    envelope?: DeliveryEnvelope,
  ): OperationAcknowledgement | undefined {
    if (!binding.assignmentId || !binding.replyId) return;
    const { tasks, communication, q, uow } = this.options;
    const state = tasks.readyReplyDeliveryState(binding.taskId, binding.assignmentId, binding.replyId);
    if (state === 'deliverable') return;
    if (state === 'held')
      return { state: 'waiting', waitingFor: { kind: 'task_result', id: binding.taskId } };
    if (envelope) {
      const reason = 'This reply was superseded before delivery';
      uow.run(() => {
        communication.cancelPending(envelope.planId);
        q.cancelDisclosure(envelope.planId, reason);
        if (envelope.decisionId) tasks.cancelDisclosureDecision(binding.taskId, envelope.decisionId, reason);
      });
    }
    return { state: 'acknowledged', receipt: 'superseded_reply' };
  }
  private deferredCollaborationFeedback(
    message: CommunicationMessage,
    code: string,
    explanation: string,
    next: string,
    taskId?: string,
  ): void {
    this.options.feedback?.report({
      key: `com:collaboration:${createHash('sha256')
        .update(message.senderPeerId + '\0' + message.id)
        .digest('hex')
        .slice(0, 32)}`,
      source: 'COM',
      code,
      state: 'waiting',
      severity: 'warning',
      audience: 'both',
      requiresAction: true,
      peerId: message.senderPeerId,
      informationId: message.id,
      taskId,
      message: explanation,
      impact: '这条协作信息已保存，但没有因此启动或恢复执行。',
      next,
    });
  }
  private transportSizeIssue(text: string): string | undefined {
    return text.length > 100_000 || Buffer.byteLength(text) > 300_000
      ? 'The actual deliverable exceeds the communication message limit. Review the artifact locally and author a smaller usable replacement; approving the oversized body cannot deliver it.'
      : undefined;
  }
  private transportFailed(id: string, reason: string, code: 'DELIVERY_BODY_TOO_LARGE' | 'UNSUPPORTED_ATTACHMENT_TRANSPORT' = 'DELIVERY_BODY_TOO_LARGE'): void {
    const o = this.options;
    const plan = o.q.failUnsentDisclosure(id, reason);
    o.feedback?.report({
      key: `communication:${code === 'DELIVERY_BODY_TOO_LARGE' ? 'size' : 'attachment'}:${id}`,
      source: 'COM',
      code,
      state: 'failed',
      severity: 'warning',
      audience: 'both',
      requiresAction: true,
      taskId: plan.taskId,
      assignmentId: plan.assignmentId,
      operationId: id,
      message: code === 'DELIVERY_BODY_TOO_LARGE' ? '交付正文超过当前通信容量，尚未发送。' : '对端通信只支持文本，二进制附件仍保存在本机，尚未发送。',
      impact: '原文、产物和实际接收范围已保留；扩大授权不能解决此限制。',
      next: '中控需要安排较小的可用交付，或采用已授权的文件传输方式。',
    });
  }
  validateInbound(peerId: string, body: unknown) {
    const message = parseMessage(body);
    if (message.senderPeerId !== peerId || message.recipientPeerId !== this.options.identity.agentId)
      throw new Error('Authenticated message binding mismatch');
    if (message.location.kind === 'group') {
      const group = this.options.metadata.get(`group:${message.location.id}`) as
        (Entity & { audienceIds: string[] }) | undefined;
      if (
        !group ||
        !group.audienceIds.includes(peerId) ||
        !group.audienceIds.includes(this.options.identity.agentId) ||
        JSON.stringify([...group.audienceIds].sort()) !== JSON.stringify([...message.audiencePeerIds].sort())
      )
        throw new Error('Group audience is not registered by the owner');
    } else if (message.audiencePeerIds.some((id) => ![peerId, this.options.identity.agentId].includes(id)))
      throw new Error('Direct message claims additional recipients');
    if (message.collaboration?.type === 'feedback') parsePeerFeedback(message);
    return this.options.communication.receive(message, peerId);
  }
  /** Native QQ addresses the whole group, including members who have never spoken to the assistant. */
  private canSendToGroup(locationId: string, peerId: string, audience: string[], replyTo?: string) {
    const o = this.options;
    const actual = [...new Set(audience)].sort();
    if (replyTo && o.isNativeGroupSource?.(replyTo, locationId, peerId))
      return isDeepStrictEqual(actual, [o.identity.agentId, peerId, locationId].sort());
    const registered = o.metadata.get(`group:${locationId}`) as (Entity & { audienceIds: string[] }) | undefined;
    return !!registered && isDeepStrictEqual(actual, [...registered.audienceIds].sort());
  }
  workRelationship(principal: Principal, informationId: string): WorkRelationship | undefined {
    const { information, identity, communication } = this.options;
    let source = information.find(informationId);
    if (!source || !principal.verified || source.actorId !== principal.id || !source.principal.verified ||
        source.principal.kind !== principal.kind || source.principal.id !== principal.id) return;
    const seen = new Set<string>();
    while (source.parentInformationId) {
      if (seen.has(source.id)) return 'noncontact';
      seen.add(source.id);
      const parent = information.find(source.parentInformationId);
      if (!parent || parent.actorId !== principal.id || parent.principal.kind !== principal.kind ||
          !parent.principal.verified || parent.location.id !== source.location.id) return 'noncontact';
      source = parent;
    }
    if (source.calendarOrigin && principal.kind === 'owner')
      return this.currentCalendarSource(source) ? 'owner' : 'noncontact';
    if (source.sourceRef.kind === 'authenticated-communication' && (principal.kind === 'human' || principal.kind === 'owner')) {
      if (source.sourceRef.id !== source.sourceId) return 'noncontact';
      const platform = this.options.platformWorkRequester?.(source.sourceId, source.location.id, principal.id);
      if (platform) return platform;
      if (principal.kind === 'owner' && principal.id === identity.ownerId && source.sourceRef.actorId === principal.id) {
        const peer = communication.getPeer(principal.id);
        if (peer?.kind === 'human' && !peer.replyOnly && this.options.hasPeerCredential?.(principal.id)) {
          const original = this.authenticatedOriginal(source, principal.id);
          if (original && original.threadId === source.originalThreadRef) return 'owner';
        }
      }
      return 'noncontact';
    }
    if (principal.kind === 'owner' && principal.id === identity.ownerId && source.sourceRef.kind === 'message' &&
        source.sourceRef.actorId === identity.ownerId) return 'owner';
  }
  isCurrentOwnerSource(info: Information): boolean {
    if (info.calendarOrigin) return !!this.currentCalendarSource(info);
    if (info.principal.kind !== 'owner' || info.location.kind !== 'direct' || info.sourceRef.kind !== 'authenticated-communication') return true;
    if (!isPrivateOwnerMessage(info, this.options.identity)) return false;
    const binding = this.options.platformOwnerSource?.(info.sourceId, info.location.id);
    return binding ? binding.current && binding.peerId === info.sourceRef.actorId : info.sourceRef.actorId === info.actorId;
  }
  private calendarSource(informationId: string) {
    const o = this.options;
    const source = o.information.find(informationId);
    if (!source || source.kind !== 'message' || source.calendarOrigin || source.sourceRef.kind !== 'authenticated-communication' ||
        source.sourceRef.id !== source.sourceId || !isPrivateOwnerMessage(source, o.identity)) return;
    const binding = o.platformOwnerSource?.(source.sourceId, source.location.id);
    if (!binding?.current || binding.peerId !== source.sourceRef.actorId) return;
    const original = this.authenticatedOriginal(source, o.identity.ownerId);
    if (!original || original.collaboration || original.threadId !== source.originalThreadRef) return;
    return source;
  }
  calendarSourceCurrent(informationId: string): boolean {
    return !!this.calendarSource(informationId);
  }
  private currentCalendarSource(info: Information) {
    if (!info.calendarOrigin || info.sourceRef.kind !== 'calendar-occurrence' || info.kind !== 'observation' ||
        info.sourceRef.actorId !== this.options.identity.agentId || !isPrivateOwnerMessage(info, this.options.identity)) return;
    const source = this.calendarSource(info.calendarOrigin.informationId);
    if (source && isDeepStrictEqual(source.location, info.location)) return source;
  }
  submitCalendarOccurrence(watch: { id: string; sourceInformationId: string; instruction: string; schedule: { timeZone: string } }, occurrenceAt: string): 'submitted' | 'revoked' {
    const source = this.calendarSource(watch.sourceInformationId);
    if (!source) return 'revoked';
    const sourceId = 'calendar:' + watch.id + ':' + occurrenceAt;
    // 隔离每次触发的工作归属。实际投递地址由原指令的私聊绑定提供。
    this.options.informationFlow.receive({
      sourceId, threadId: sourceId, principal: source.principal, text: watch.instruction, observation: true,
      calendarOrigin: { informationId: source.id, occurrenceAt, timeZone: watch.schedule.timeZone }, location: source.location,
      sourceRef: { id: sourceId, actorId: this.options.identity.agentId, kind: 'calendar-occurrence', occurredAt: occurrenceAt },
    });
    return 'submitted';
  }
  isCalendarPost(message: CommunicationMessage): boolean {
    if (message.id.startsWith('conversation-reply:'))
      return !!this.options.information.find(message.id.slice('conversation-reply:'.length))?.calendarOrigin;
    if (message.id.startsWith('clarification:')) {
      const clarification = this.options.information.getClarification(message.id.slice('clarification:'.length));
      return !!this.options.information.find(clarification.informationId)?.calendarOrigin;
    }
    return (this.options.metadata.get('disclosure-envelope:' + message.id) as DeliveryEnvelope | undefined)?.calendarPost === true;
  }
  private conversationReply(info: Information) {
    const o = this.options;
    const owner = info.principal.kind === 'owner' && isPrivateOwnerMessage(info, o.identity);
    const contact = info.principal.kind === 'human' && info.actorId !== o.identity.ownerId;
    const anchor = info.calendarOrigin ? this.currentCalendarSource(info) : info;
    if (!anchor || (!owner && !contact) || info.status !== (owner ? 'answered' : 'reply_queued') || !info.replyText ||
        !info.principal.verified || info.actorId !== info.principal.id || anchor.kind !== 'message' ||
        anchor.sourceRef.kind !== 'authenticated-communication' || anchor.sourceRef.id !== anchor.sourceId ||
        (contact && anchor.sourceRef.actorId !== info.actorId) || !this.isCurrentOwnerSource(anchor))
      throw new Error('The conversation reply requires its original verified human sender');
    const original = this.authenticatedOriginal(anchor, info.actorId);
    if (!original || original.collaboration || original.threadId !== anchor.originalThreadRef)
      throw new Error('The recorded conversation no longer matches the original human message');
    const authorizedAudience = original.location.kind === 'group'
      ? this.canSendToGroup(original.location.id, info.actorId, original.audiencePeerIds, original.id)
      : original.audiencePeerIds.every(id => id === o.identity.agentId || id === info.actorId);
    if (!authorizedAudience) throw new Error('The original conversation audience is unavailable');
    return {
      recipientPeerId: info.actorId, text: info.replyText, threadId: original.threadId, location: original.location,
      audiencePeerIds: original.location.kind === 'group' ? original.audiencePeerIds : [o.identity.agentId, info.actorId],
      targetPeerIds: [info.actorId], replyTo: original.id,
    };
  }
  notifyConversationReply(informationId: string): void {
    const info = this.options.information.get(informationId);
    if (info.sourceRef.kind === 'message' && isPrivateOwnerMessage(info, this.options.identity)) return;
    const { recipientPeerId, ...reply } = this.conversationReply(info);
    this.options.communication.send({ messageId: 'conversation-reply:' + info.id, peerId: recipientPeerId, ...reply });
  }
  /** 只有原账号和原私聊内已获平台回执的回复可以作为主人反馈的引用。 */
  quotedOwnerReply(info: Information): { original?: Information } | undefined {
    const o = this.options;
    if (info.sourceRef.kind !== 'authenticated-communication' || !isPrivateOwnerMessage(info, o.identity)) return;
    const owner = o.platformOwnerSource?.(info.sourceId, info.location.id);
    if (!owner?.current || owner.peerId !== info.sourceRef.actorId) return;
    if (!info.replyTo) return owner.unresolvedQuote ? {} : undefined;
    const incoming = this.authenticatedOriginal(info, o.identity.ownerId);
    if (incoming?.replyTo !== info.replyTo || !info.replyTo.startsWith('conversation-reply:')) return {};
    const quoted = o.communication.getOutgoingMessage(info.replyTo);
    const original = o.information.find(info.replyTo.slice('conversation-reply:'.length));
    if (!quoted || !original || quoted.recipientPeerId !== info.actorId || quoted.senderPeerId !== o.identity.agentId ||
        quoted.threadId !== incoming.threadId || quoted.location.kind !== 'direct' || quoted.location.id !== info.location.id ||
        quoted.replyTo !== original.sourceId || original.status !== 'answered' || !this.isCurrentOwnerSource(original) ||
        original.sourceRef.actorId !== info.sourceRef.actorId) return {};
    return { original };
  }
  async process(message: CommunicationMessage): Promise<void> {
    const o = this.options;
    const peer = o.communication.listPeers().find((p) => p.id === message.senderPeerId);
    if (!peer) throw new Error('Verified peer no longer exists');
    const platformOwner = peer.id === o.identity.ownerId && message.location.kind === 'direct'
      ? o.platformOwnerSource?.(message.id, message.location.id) : undefined;
    if (platformOwner && !platformOwner.current) throw new InvalidInboxPayloadError();
    if (message.collaboration?.type === 'feedback') {
      const payload = parsePeerFeedback(message);
      if (message.location.kind === 'group' && !message.targetPeerIds.includes(o.identity.agentId)) return;
      const key = `peer-feedback:${createHash('sha256')
        .update(peer.id + '\0' + payload.incidentId)
        .digest('hex')
        .slice(0, 32)}`;
      const recoveryWithoutHistory = payload.state === 'resolved' && !o.feedback?.current?.(key);
      o.feedback?.report({
        key,
        source: 'peer_feedback',
        code: 'PEER_RUNTIME_FEEDBACK',
        state: recoveryWithoutHistory ? 'info' : payload.state,
        severity: payload.severity,
        audience: 'owner',
        peerId: peer.id,
        informationId: message.id,
        message: recoveryWithoutHistory
          ? `收到对方的恢复提示（本地没有此前异常记录）：${message.text}`
          : message.text,
        impact: payload.impact,
        next: payload.next,
      });
      return;
    }
    const principal: Principal = {
      id: peer.id,
      kind: peer.id === o.identity.ownerId ? 'owner' : peer.kind,
      verified: true,
    };
    const reply = message.replyTo
      ? (o.metadata.get(`disclosure-envelope:${message.replyTo}`) as DeliveryEnvelope | undefined)
      : undefined;
    const payload = message.collaboration ? collab.parse(message.collaboration) : undefined;
    const clarificationRef = [message.replyTo, message.correlationId]
      .find((ref) => ref?.startsWith('clarification:'))
      ?.slice('clarification:'.length);
    const ownReply = message.replyTo
      ? o.communication
          .listOutbox()
          .find(
            (record) =>
              record.message.id === message.replyTo &&
              record.message.senderPeerId === o.identity.agentId &&
              record.message.location.kind === message.location.kind &&
              record.message.location.id === message.location.id &&
              record.message.location.topicId === message.location.topicId,
          )
      : undefined;
    const knownCollaboration =
      payload &&
      (o.tasks
        .list()
        .some(
          (task) =>
            (task.origin?.peerId === peer.id && task.origin.collaborationId === payload.id) ||
            o.tasks.dependencies(task.id).some((dep) => dep.id === payload.id && dep.peerId === peer.id),
        ) ||
        !!o.externalTask(peer.id, payload.id));
    const explicitlyElsewhere =
      message.location.kind === 'group' &&
      message.targetPeerIds.length > 0 &&
      !message.targetPeerIds.includes(o.identity.agentId);
    const inferredTarget = !explicitlyElsewhere && (!!ownReply || !!knownCollaboration || !!clarificationRef);
    const informationInput: InformationInput = {
      principal,
      sourceId: message.id,
      text:
        payload?.type === 'result' && payload.result && payload.result !== message.text
          ? `${message.text}\n\nStructured collaboration result:\n${payload.result}`
          : message.text,
      sourceRef: {
        id: message.id,
        actorId: platformOwner?.peerId ?? peer.id,
        occurredAt: message.createdAt,
        kind: 'authenticated-communication',
      },
      threadId: message.threadId,
      location: {
        ...message.location,
        audienceIds: message.audiencePeerIds,
        targetIds: inferredTarget
          ? [...new Set([...message.targetPeerIds, o.identity.agentId])]
          : message.targetPeerIds,
      },
      replyTo: message.replyTo,
      taskRef:
        ownReply && reply && o.information.canReference(principal, reply.taskId) ? reply.taskId : undefined,
      correlationIds: message.correlationId ? [message.correlationId] : [],
      clarificationRef,
    };
    const question =
      !payload && reply?.businessQuestionId ? o.tasks.decision(reply.businessQuestionId) : undefined;
    if (peer.kind === 'human' && reply && question?.kind === 'needs_input' && question.workerIssue?.origin === 'worker_material' &&
        !question.liveNativeRequestId && !question.closedNativeRequestId && !question.collaboration && !question.requestedScope) {
      o.uow.run(() => {
        const { information, duplicate } = o.information.receive({ ...informationInput, taskRef: undefined });
        if (duplicate) return;
        const prompt = ownReply?.message;
        if (!prompt || ownReply.state !== 'delivered' ||
            (message.targetPeerIds.length > 0 && !message.targetPeerIds.includes(o.identity.agentId)) ||
            question.taskId !== reply.taskId || question.recipientId !== peer.id || prompt.recipientPeerId !== peer.id ||
            prompt.threadId !== message.threadId || !isDeepStrictEqual([...prompt.audiencePeerIds].sort(), [...message.audiencePeerIds].sort()) ||
            !this.questionPending(question.taskId, question.id, peer.id) || !message.text.trim()) {
          o.information.recordDisposition(information.id, 'ignore', '材料答复与当前待答问题的收件人或原会话不符，或问题已经结束。');
          return;
        }
        try {
          o.tasks.resolveDecision(question.id, principal, { approved: true, response: message.text, informationId: information.id });
          // TaskInput 和问题记录保存原信息编号，提供材料不建立发起工作或订阅的权限。
          o.information.recordDisposition(information.id, 'resource', '已作为指定收件人的答复补充到原问题。');
        } catch (error) {
          if (!(error instanceof TaskRequestDeniedError || error instanceof DecisionConflictError)) throw error;
          o.information.recordDisposition(information.id, 'ignore', error.message);
        }
      });
      return;
    }
    if (question?.ownerApprovalEscalation) {
      const approval = question;
      // A permission answer is control input only when replying to the actual private owner prompt.
      o.uow.run(() => {
        const { information } = o.information.receive(informationInput);
        if (
          !ownReply ||
          principal.kind !== 'owner' ||
          peer.kind !== 'human' ||
          peer.id !== o.identity.ownerId ||
          approval.recipientId !== peer.id ||
          ownReply.message.recipientPeerId !== peer.id ||
          ownReply.message.threadId !== message.threadId ||
          message.location.kind !== 'direct' ||
          (message.targetPeerIds.length > 0 && !message.targetPeerIds.includes(o.identity.agentId)) ||
          message.audiencePeerIds.some((id) => id !== peer.id && id !== o.identity.agentId)
        ) {
          o.information.recordDisposition(
            information.id,
            'ignore',
            'Permission response is outside the bound private owner conversation',
          );
          return;
        }
        const answer = message.text.trim();
        const approved = /^(同意|允许|批准|approve|allow)$/i.test(answer);
        if (!approved && !/^(拒绝|不同意|不允许|deny|reject)$/i.test(answer)) {
          o.information.recordDisposition(
            information.id,
            'defer',
            'Reply to the permission prompt with 同意 or 拒绝',
          );
          return;
        }
        try {
          o.resolveOwnerDecision(principal, approval.id, { approved, response: answer });
          o.information.associateTaskFact(
            information.id,
            approval.taskId,
            'Owner answered the native permission request in its private conversation',
          );
        } catch (error) {
          if (!(error instanceof DecisionConflictError)) throw error;
          o.information.recordDisposition(information.id, 'defer', error.message);
        }
      });
      return;
    }
    const receive = () => {
      const received = o.informationFlow.receive(informationInput);
      let subscribed = false;
      try {
        subscribed = o.information.route(received.information.id).kind === 'attach';
      } catch {
        /* Unavailable references cannot establish a target. */
      }
      const target =
        !explicitlyElsewhere &&
        (message.location.kind !== 'group' ||
          message.targetPeerIds.includes(o.identity.agentId) ||
          !!ownReply ||
          subscribed ||
          !!clarificationRef ||
          !!knownCollaboration);
      return { received, target };
    };
    if (payload?.type === 'request' || payload?.type === 'cancel') {
      o.uow.run(() => {
        // Commit routing and its business disposition together, including the private reply on refusal.
        const { received, target } = receive();
        if (!target) return;
        const existing = o.tasks
          .list()
          .find((task) => task.origin?.peerId === peer.id && task.origin.collaborationId === payload.id);
        if (payload.type === 'cancel') {
          if (existing) {
            o.tasks.requestStop(existing.id, principal);
            o.information.associateTaskFact(received.information.id, existing.id, 'Verified collaboration cancellation request');
          } else if (o.metadata.get(closedRequestId('rejected', peer.id, payload.id))) {
            o.information.recordDisposition(received.information.id, 'ignore', policyRejectionText);
          } else {
            o.information.recordDisposition(received.information.id, 'ignore', cancelledBeforeStartText);
            this.recordClosedRequest('cancelled', peer.id, payload.id, received.information.id);
          }
          return;
        }
        if (o.metadata.get(closedRequestId('cancelled', peer.id, payload.id))) {
          o.information.recordDisposition(received.information.id, 'ignore', cancelledBeforeStartText);
          return;
        }
        if (existing) {
          if (
            !o.tasks
              .inputs(existing.id)
              .some(
                (input) =>
                  input.informationId === received.information.id ||
                  input.text === message.text ||
                  input.text === `Updated materials for the existing collaboration:\n${message.text}`,
              )
          ) {
            if (['completed', 'cancelled', 'failed', 'cancel_requested'].includes(existing.status)) {
              o.information.recordDisposition(
                received.information.id,
                'defer',
                'A late request reusing a collaboration reference does not reopen finished work',
              );
              this.deferredCollaborationFeedback(
                message,
                'COLLABORATION_REQUEST_ALREADY_CLOSED',
                '这条协作请求复用了已经结束或停止的工作引用，未自动重开原工作。',
                '请明确是否需要开展新的工作，或先由有权限的人确认恢复。',
                existing.id,
              );
              return;
            }
            o.tasks.addInput(
              existing.id,
              principal,
              received.information.id,
              `Updated materials for the existing collaboration:\n${message.text}`,
            );
          }
          if (canAcceptWorkInput(existing)) o.information.bind(received.information.id, existing.id);
          else
            o.information.associateTaskFact(
              received.information.id,
              existing.id,
              'Repeated verified collaboration request',
            );
          return;
        }
        if (o.metadata.get(closedRequestId('rejected', peer.id, payload.id))) {
          o.information.recordDisposition(received.information.id, 'ignore', policyRejectionText);
          return;
        }
        let task;
        try {
          task = o.tasks.create({
            principal,
            informationId: received.information.id,
            threadId: received.information.threadId,
            text: payload.goal ?? message.text,
            ...o.workerSelection.select(principal, o.authorization(principal, message.audiencePeerIds)),
            origin: { peerId: peer.id, collaborationId: payload.id, threadId: message.threadId },
          });
        } catch (error) {
          if (!(error instanceof TaskRequestDeniedError)) throw error;
          o.information.recordDisposition(received.information.id, 'ignore', error.message);
          this.recordClosedRequest('rejected', peer.id, payload.id, received.information.id);
          return;
        }
        if (payload.goal && payload.goal !== message.text)
          o.tasks.addInput(task.id, principal, `${received.information.id}:brief`, message.text, {
            role: 'reference',
            parentInformationId: received.information.id,
          });
        o.information.bind(received.information.id, task.id);
      });
      return;
    }
    const { received, target } = receive();
    if (!target || !payload) return;
    const origin = o.tasks
      .list()
      .find((t) => t.origin?.peerId === peer.id && t.origin.collaborationId === payload.id);
    if (origin && payload.type === 'input') {
      const pending = o.tasks
        .decisions(origin.id)
        .filter(
          (d) =>
            d.status === 'pending' &&
            d.kind === 'needs_input' &&
            d.recipientId === peer.id &&
            (!payload.questionId || d.id === payload.questionId),
        );
      if (payload.questionId && pending.length !== 1) {
        o.information.recordDisposition(
          received.information.id,
          'defer',
          'Question reference is unknown, already resolved or not assigned to this peer',
        );
        this.deferredCollaborationFeedback(
          message,
          'COLLABORATION_QUESTION_UNAVAILABLE',
          '这条协作答复未能对应当前可答复的问题，尚未交给执行者。',
          '请核对当前待答问题，或明确说明希望处理的新事项。',
          origin.id,
        );
        return;
      }
      if (['completed', 'cancelled', 'failed', 'cancel_requested'].includes(origin.status)) {
        o.information.recordDisposition(
          received.information.id,
          'defer',
          'A late collaboration input does not reopen a terminal task',
        );
        this.deferredCollaborationFeedback(
          message,
          'COLLABORATION_INPUT_ALREADY_CLOSED',
          '这条协作补充对应的工作已经结束或停止，未自动恢复原工作。',
          '请明确是否需要开展新的工作，或先由有权限的人确认恢复。',
          origin.id,
        );
        return;
      }
      o.uow.run(() => {
        if (pending.length === 1)
          o.tasks.resolveDecision(pending[0]!.id, principal, {
            approved: true,
            response: payload.input ?? message.text,
            informationId: received.information.id,
          });
        else o.tasks.addInput(origin.id, principal, received.information.id, payload.input ?? message.text);
        o.information.bind(received.information.id, origin.id);
      });
      return;
    }
    const dependency = o.tasks
      .list()
      .flatMap((t) => o.tasks.dependencies(t.id))
      .find((d) => d.id === payload.id && d.peerId === peer.id);
    if (payload.type === 'progress' && payload.issue) {
      const taskId = dependency?.taskId ?? o.externalTask(peer.id, payload.id);
      if (taskId) {
        o.tasks.receiveCollaborationIssue(taskId, {
          peerId: peer.id,
          collaborationId: payload.id,
          questionId: payload.issue.id,
          question: payload.issue.question,
          threadId: message.threadId,
          whole: !dependency,
        });
        o.information.associateTaskFact(received.information.id, taskId, 'Verified collaborator issue');
        return;
      }
    }
    if (dependency && ['accepted', 'rejected', 'result', 'cancelled'].includes(payload.type)) {
      o.information.associateTaskFact(
        received.information.id,
        dependency.taskId,
        'Verified collaborator execution fact',
      );
      await o.tasks.receiveDependency(dependency.id, peer.id, {
        kind: payload.type as 'accepted' | 'rejected' | 'result' | 'cancelled',
        text: payload.result ?? message.text,
        evidenceRefs: [
          { id: received.information.id, kind: 'source', sourceId: received.information.sourceRef.id },
        ],
      });
      return;
    }
    const externalTaskId = o.externalTask(peer.id, payload.id);
    if (externalTaskId && ['accepted', 'rejected', 'progress', 'result', 'cancelled'].includes(payload.type))
      o.information.associateTaskFact(
        received.information.id,
        externalTaskId,
        'Verified external Worker execution fact',
      );
    if (
      ['accepted', 'rejected', 'progress', 'result', 'cancelled'].includes(payload.type) &&
      o.external.acceptReport(
        peer.id,
        {
          type: payload.type as 'accepted' | 'rejected' | 'progress' | 'result' | 'cancelled',
          id: payload.id,
          result: payload.result,
          text: message.text,
        },
        [{ id: received.information.id, kind: 'source', sourceId: received.information.sourceRef.id }],
      )
    ) {
      if (!externalTaskId)
        o.information.recordDisposition(
          received.information.id,
          'ignore',
          'External execution fact has been routed to its bound Assignment',
        );
      return;
    }
    // Unrecognized collaboration references never become a new task or a cancellation by text guessing.
    o.information.recordDisposition(
      received.information.id,
      'defer',
      'Unrecognized or unauthorized collaboration reference',
    );
    this.deferredCollaborationFeedback(
      message,
      'COLLABORATION_REFERENCE_UNAVAILABLE',
      '这条消息的协作关联尚未核实，暂未安排执行。',
      '请核对协作来源和引用，或重新发起明确的工作请求。',
    );
  }
  private workspaceReply(informationId: string) {
    const { agentId, ownerId } = this.options.identity;
    const source = this.options.information.get(informationId);
    if (source.sourceRef.kind !== 'authenticated-communication' || source.location.kind !== 'direct' ||
        source.principal.kind !== 'owner' || !source.principal.verified || source.actorId !== ownerId ||
        source.location.audienceIds.some(id => id !== ownerId && id !== agentId)) return;
    const original = this.options.communication.listInbox().find(record =>
      record.message.id === source.sourceId && record.message.senderPeerId === ownerId)?.message;
    if (!original ||
        original.recipientPeerId !== agentId || original.location.kind !== 'direct' ||
        original.threadId !== source.originalThreadRef || original.location.id !== source.location.id ||
        original.location.topicId !== source.location.topicId ||
        original.audiencePeerIds.some(id => id !== ownerId && id !== agentId)) return;
    const stored = this.options.workspaceReply?.(source.id);
    if (!stored || stored.id !== source.id || stored.threadId !== source.threadId || !this.isCurrentOwnerSource(source)) return;
    const lines = [stored.text];
    if (stored.entries?.length) {
      lines.push(...stored.entries.slice(0, 20));
      if (stored.entries.length > 20) lines.push('其余目录项可在主人工作台查看。');
    }
    if (stored.file || stored.artifact) lines.push('请登录主人工作台，在这条工作区答复中下载文件。');
    return {
      recipientPeerId: ownerId, text: lines.join('\n'), threadId: original.threadId,
      location: original.location, targetPeerIds: [ownerId], audiencePeerIds: [agentId, ownerId], replyTo: original.id,
    };
  }
  /** Enqueue with the saved workbench reply in the same Host transaction. */
  notifyWorkspaceReply(informationId: string) {
    const reply = this.workspaceReply(informationId);
    if (!reply) return;
    const { recipientPeerId, ...message } = reply;
    this.options.communication.send({ messageId: 'workspace-reply:' + informationId, peerId: recipientPeerId, ...message });
  }
  async askClarification(record: Clarification, original: Information): Promise<void> {
    const o = this.options;
    const messageId = `clarification:${record.id}`;
    if (record.state !== 'pending') {
      o.communication.cancelPending(messageId);
      return;
    }
    if (original.calendarOrigin) {
      const anchor = this.currentCalendarSource(original);
      if (!anchor) return;
      original = anchor;
    }
    const requester = o.communication.getPeer(record.requesterId);
    if (record.requesterId === o.identity.ownerId && (!requester ||
        (requester.replyOnly && !o.platformOwnerSource?.(original.sourceId, original.location.id)))) {
      o.metadata.save({
        id: `notification:${messageId}`,
        clarificationId: record.id,
        recipientId: record.requesterId,
        text: record.question,
        at: new Date().toISOString(),
      } as Entity);
      return;
    }
    // A clarification carries no work commitment or Task material; keep it private to its verified requester.
    o.communication.send({
      peerId: record.requesterId,
      messageId,
      text: record.question,
      threadId: original.originalThreadRef ?? original.threadId,
      location: { kind: 'direct', id: original.location.kind === 'direct'
        ? original.location.id : [o.identity.agentId, record.requesterId].sort().join(':') },
      targetPeerIds: [record.requesterId],
      audiencePeerIds: [o.identity.agentId, record.requesterId],
      replyTo: original.sourceId,
      correlationId: messageId,
    });
  }
  private disclosureScope(scope: AuthorizationScope, recipientId: string, audienceIds: string[]) {
    const { agentId, ownerId } = this.options.identity;
    if ([recipientId, ...audienceIds].every((id) => id === ownerId || id === agentId)) return undefined;
    return {
      allowExternal: true,
      allowedPeers: [...new Set([...scope.allowedPeers, recipientId])],
      allowedAudience: [...new Set([...scope.allowedAudience, ...audienceIds])],
    };
  }

  ensureDisclosureDecision(id: string): string | undefined {
    const o = this.options;
    const plan = o.q.disclosure(id);
    if (!plan || plan.state !== 'needs_decision') return;
    const envelope = this.envelope(id);
    if (!envelope) throw new Error('No transport context for disclosure');
    if (!this.currentQuestion(envelope)) return;
    o.feedback?.report({
      key: `memory:disclosure:${id}`,
      source: 'COM',
      code: 'DISCLOSURE_WAITING_REVIEW',
      state: 'waiting',
      severity: 'warning',
      audience: 'owner',
      requiresAction: true,
      taskId: plan.taskId,
      assignmentId: plan.assignmentId,
      operationId: id,
      message: '一项对外发送正在等待确认，尚未递送。',
      impact: '依赖这条消息的协作或交付暂未推进。',
      next: '请在待决定事项中确认当前范围，或提供已授权的替代内容。',
    });
    return o.uow.run(() => {
      const current = envelope.decisionId
        ? o.tasks.decisions(plan.taskId).find((d) => d.id === envelope.decisionId)
        : undefined;
      if (current?.status === 'pending') return current.id;
      const task = o.tasks.get(plan.taskId);
      const decision = o.tasks.requestDisclosureDecision(
        plan.taskId,
        `Review held disclosure ${plan.id}: ${plan.reason ?? 'authorization changed'}. If its memory versions changed, replace the body rather than approving old facts.`,
        this.disclosureScope(task.authorization, envelope.recipientId, envelope.audienceIds),
      );
      o.metadata.save({ ...envelope, decisionId: decision.id } as DeliveryEnvelope);
      return decision.id;
    });
  }
  approveDisclosure(id: string) {
    const o = this.options;
    const plan = o.q.disclosure(id);
    if (!plan) throw new Error('Disclosure not found');
    if (plan.rejectionId)
      throw new DecisionConflictError('Conflicting response: this disclosure was already rejected.');
    if (plan.state === 'delivered' && plan.approvalId) return plan;
    const envelope = this.envelope(id);
    // Retiring an obsolete send must survive the caller-facing approval error.
    if (envelope && !this.currentQuestion(envelope))
      throw new Error('The original business question is no longer pending');
    return o.uow.run(() => {
      if (plan.state === 'prepared') {
        const ready = o.q.readyDisclosure(id);
        if (ready) {
          o.communication.retryPending(id);
          o.operations.wake({ kind: 'disclosure', id });
          return ready;
        }
      }
      const decisionId = this.ensureDisclosureDecision(id);
      if (!decisionId) throw new Error('No pending disclosure decision');
      o.tasks.resolveDecision(
        decisionId,
        { id: o.identity.ownerId, kind: 'owner', verified: true },
        { approved: true },
      );
      this.resolveDisclosure(decisionId);
      const ready = o.q.readyDisclosure(id);
      if (!ready) this.ensureDisclosureDecision(id);
      else o.communication.retryPending(id);
      return ready ?? o.q.disclosure(id);
    });
  }
  replaceDisclosure(
    id: string,
    input: { text: string; memoryRefs?: Array<{ id: string; version: number }>; direct?: boolean },
  ) {
    const o = this.options;
    if (this.transportSizeIssue(input.text))
      throw new Error('Reviewed replacement exceeds the communication message limit');
    const envelope = this.envelope(id);
    if (envelope && !this.currentQuestion(envelope))
      throw new Error('The original business question is no longer pending');
    return o.uow.run(() => {
      const old = o.q.disclosure(id);
      if (!old || !envelope) throw new Error('Disclosure not found');
      const owner = { id: o.identity.ownerId, kind: 'owner' as const, verified: true };
      const task = o.tasks.get(old.taskId);
      const direct = input.direct ?? true;
      const audience = direct ? [envelope.recipientId] : envelope.audienceIds;
      if (!direct && envelope.location.kind === 'group') {
        if (!this.canSendToGroup(envelope.location.id, envelope.recipientId,
          [o.identity.agentId, ...audience], envelope.replyTo))
          throw new Error('The group audience changed; use a private reviewed replacement');
      }
      const decision = o.tasks.requestDisclosureDecision(
        task.id,
        `Owner-authored replacement for ${id}: ${input.text}`,
        this.disclosureScope(task.authorization, envelope.recipientId, audience),
      );
      o.tasks.resolveDecision(decision.id, owner, { approved: true, response: JSON.stringify(input) });
      const replacement = o.q.replaceDisclosure(
        id,
        owner,
        {
          text: input.text,
          memoryRefs: input.memoryRefs,
          recipientIds: [...new Set([envelope.recipientId, ...audience])],
        },
        decision.id,
      );
      if (envelope.decisionId) {
        const previous = o.tasks.decisions(task.id).find((d) => d.id === envelope.decisionId);
        if (previous?.status === 'pending')
          o.tasks.resolveDecision(previous.id, owner, {
            approved: false,
            response: `Replaced by ${replacement.id}`,
          });
      }
      o.communication.cancelPending(id);
      const collaboration = envelope.collaboration
        ? {
            ...envelope.collaboration,
            ...(envelope.collaboration.type === 'request' && envelope.collaboration.goal
              ? { goal: input.text }
              : {}),
            ...(envelope.collaboration.type === 'result' ? { result: input.text } : {}),
            ...(envelope.collaboration.type === 'input' ? { input: input.text } : {}),
            ...(envelope.collaboration.issue
              ? { issue: { ...envelope.collaboration.issue, question: input.text } }
              : {}),
          }
        : undefined;
      o.metadata.save({
        ...envelope,
        id: `disclosure-envelope:${replacement.id}`,
        planId: replacement.id,
        audienceIds: audience,
        location: direct
          ? { kind: 'direct', id: [o.identity.agentId, envelope.recipientId].sort().join(':') }
          : envelope.location,
        collaboration,
        privateFiles: undefined,
        decisionId: decision.id,
      } as DeliveryEnvelope);
      o.operations.enqueue(
        'communication.deliver',
        { disclosureId: replacement.id },
        `disclosure-delivery:${replacement.id}`,
      );
      this.ensureDisclosureDecision(replacement.id);
      o.operations.wake({ kind: 'disclosure', id });
      return replacement;
    });
  }
  private routing(taskId: string, recipientId: string, threadId: string, sourceInformationId?: string) {
    const records = this.options.information.list();
    let source = sourceInformationId
      ? records.find((i) => i.id === sourceInformationId && i.principal.id === recipientId)
      : records.find((i) => i.taskId === taskId && i.principal.id === recipientId);
    const seen = new Set<string>();
    while (source?.parentInformationId && !seen.has(source.id)) {
      seen.add(source.id);
      const parent = records.find(
        (i) => i.id === source!.parentInformationId && i.principal.id === recipientId,
      );
      if (!parent) break;
      source = parent;
    }
    const address = source?.calendarOrigin ? this.currentCalendarSource(source) : source;
    if (source?.calendarOrigin && !address) throw new Error('Original scheduled conversation authorization is unavailable');
    return {
      threadId: address?.originalThreadRef ?? threadId,
      replyTo: address?.sourceId,
      ...(source?.calendarOrigin && { calendarPost: true as const }),
      location: source
        ? { kind: source.location.kind, id: source.location.id, topicId: source.location.topicId }
        : { kind: 'direct' as const, id: [this.options.identity.agentId, recipientId].sort().join(':') },
      audience: source?.location.kind === 'group' ? source.location.audienceIds : [recipientId],
    };
  }
  /** Only a previously authenticated inbound message grants a reply route; a registered account alone does not. */
  authenticatedOriginal(source: Information, recipientId: string): CommunicationMessage | undefined {
    const message = this.options.communication.getIncomingMessage(recipientId, source.sourceId);
    return message &&
      message.recipientPeerId === this.options.identity.agentId && message.location.kind === source.location.kind &&
      message.location.id === source.location.id && message.location.topicId === source.location.topicId &&
      isDeepStrictEqual([...message.audiencePeerIds].sort(), [...source.location.audienceIds].sort()) ? message : undefined;
  }
  /** 已由通信通道送到当前会话的任务答复，供主会话理解后续发言。 */
  recentTaskReplies(info: Information): string[] {
    const o = this.options;
    if (info.kind !== 'message' || info.sourceRef.kind !== 'authenticated-communication' || info.sourceRef.id !== info.sourceId ||
        !info.principal.verified || info.principal.id !== info.actorId || !this.isCurrentOwnerSource(info) ||
        (info.principal.kind !== 'human' && info.principal.kind !== 'owner')) return [];
    const incoming = this.authenticatedOriginal(info, info.actorId);
    if (!incoming || incoming.collaboration || incoming.threadId !== info.originalThreadRef) return [];
    const group = incoming.location.kind === 'group';
    if (group && !o.isNativeGroupSource?.(incoming.id, incoming.location.id, info.actorId)) return [];
    const recent = o.communication.listOutbox()
      .filter(({ state, message }) => state === 'delivered' && !message.collaboration && message.replyTo &&
        message.senderPeerId === o.identity.agentId && message.threadId === incoming.threadId &&
        isDeepStrictEqual(message.location, incoming.location) && (group
          ? o.isNativeGroupSource?.(message.replyTo, message.location.id, message.recipientPeerId) &&
            this.canSendToGroup(message.location.id, message.recipientPeerId, message.audiencePeerIds, message.replyTo)
          : message.recipientPeerId === info.actorId && message.audiencePeerIds.every(id => id === info.actorId || id === o.identity.agentId)))
      .sort((first, second) => (first.deliveredAt ?? '').localeCompare(second.deliveredAt ?? '')).reverse();
    const texts: string[] = [];
    for (const { message } of recent) {
      const envelope = o.metadata.get(`disclosure-envelope:${message.id}`) as DeliveryEnvelope | undefined;
      if (!envelope || envelope.businessQuestionId || envelope.collaboration) continue;
      if (!envelope.replyId) {
        // 较早的整项结果只用派工编号交付。核对该次结果实际准备的发件，避免把同一派工的提醒当作答复。
        const assignment = o.q.disclosure(message.id)?.assignmentId;
        if (!assignment) continue;
        const preparation = o.operations.list().find(op => op.kind === 'communication.prepare' &&
          op.effectKey === `notification-disclosure:${envelope.taskId}:${assignment}`);
        const prepared = preparation
          ? o.metadata.get('prepared:' + preparation.id) as (Entity & { planId: string }) | undefined : undefined;
        if (prepared?.planId !== message.id || !o.tasks.committedResultDelivery(envelope.taskId, assignment)) continue;
      }
      texts.push(message.text.length <= 1200 ? message.text : message.text.slice(0, 1199) + '…');
      if (texts.length === 3) break;
    }
    return texts.reverse();
  }
  private verifiedCommunicationSource(
    source: Information | undefined,
    recipientId: string,
  ): Information | undefined {
    const o = this.options;
    const seen = new Set<string>();
    while (source?.parentInformationId && !seen.has(source.id)) {
      seen.add(source.id);
      const parent = o.information.list().find((item) => item.id === source!.parentInformationId);
      if (!parent || parent.principal.id !== recipientId) return undefined;
      source = parent;
    }
    if (source?.calendarOrigin)
      return source.principal.id === recipientId && this.currentCalendarSource(source) ? source : undefined;
    if (
      !source ||
      source.principal.id !== recipientId ||
      source.sourceRef.kind !== 'authenticated-communication'
    )
      return undefined;
    const received = this.authenticatedOriginal(source, recipientId);
    return received && o.communication.listPeers().some((peer) => peer.id === recipientId)
      ? source
      : undefined;
  }
  private legacyExternalWork(
    message: Pick<
      OperationPayloads['communication.prepare'],
      'taskId' | 'purpose' | 'text' | 'taskInputId' | 'collaboration'
    >,
  ) {
    const { taskId, purpose, text, taskInputId, collaboration } = message;
    if (purpose === 'External Worker request' && collaboration?.type === 'request')
      return {
        text: externalWorkerRequestText(taskId, text),
        collaboration: { type: 'request' as const, id: collaboration.id },
      };
    if (
      purpose === 'External Worker input' &&
      collaboration?.type === 'input' &&
      collaboration.input === text &&
      taskInputId &&
      text.startsWith(legacyRequirementsPrefix)
    ) {
      const source = this.options.tasks
        .inputs(taskId)
        .find((input) => input.id === taskInputId && input.text === text);
      if (source) {
        const projected = sourceInputForWorker(taskId, source).text;
        if (projected !== text)
          return { text: projected, collaboration: { ...collaboration, input: projected } };
      }
    }
  }
  async prepare(operation: Operation<'communication.prepare'>): Promise<OperationAcknowledgement | void> {
    const o = this.options;
    const p = operation.payload;
    const task = o.tasks.get(p.taskId);
    if (p.collaboration?.type === 'request' && ['cancel_requested', 'cancelled'].includes(task.status)) return;
    const existing = o.metadata.get(`prepared:${operation.id}`) as (Entity & { planId: string }) | undefined;
    const businessQuestionId = this.preparationQuestion(operation);
    if (businessQuestionId && !this.questionPending(p.taskId, businessQuestionId, p.recipientId)) {
      this.retireQuestion(p.taskId, businessQuestionId, existing?.planId);
      return;
    }
    if (existing) return;
    const disposition = this.resultDisposition(p);
    if (disposition) return disposition;
    // Transfer the actual accepted deliverable through Q, never a sender-local file path alone.
    const projected = this.legacyExternalWork(p);
    let text = projected?.text ?? p.text;
    let unsupportedAttachment: string | undefined;
    const refs = [...p.refs];
    const acceptedResult = p.assignmentId
      ? o.tasks.submittedResult(task.id, p.assignmentId, p.replyId)
      : task.result;
    if (
      p.collaboration?.type === 'result' &&
      acceptedResult &&
      acceptedResult.assignmentId === p.assignmentId &&
      acceptedResult.artifacts.length
    ) {
      if (!o.artifacts) throw new Error('Accepted artifact delivery is not configured');
      const sections: string[] = [];
      for (const ref of acceptedResult.artifacts) {
        const actual = o.artifacts.get(ref.id);
        if (
          !actual ||
          actual.taskId !== task.id ||
          actual.assignmentId !== p.assignmentId ||
          actual.contentHash !== ref.contentHash
        )
          throw new Error('Accepted delivery artifact ownership or version changed');
        if (!refs.some((item) => item.id === actual.id && item.kind === 'artifact'))
          refs.push({ id: actual.id, kind: 'artifact' });
        if (!isTextArtifact(actual.mediaType)) {
          unsupportedAttachment = `Peer message transport does not support the binary attachment ${actual.name}`;
          continue;
        }
        const body = await o.artifacts.text(actual.id);
        sections.push(`Delivered artifact: ${actual.name}\n${body}`);
      }
      text = `${text}\n\n${sections.join('\n\n')}`;
    }
    const collaboration =
      p.collaboration?.type === 'result'
        ? { ...p.collaboration, result: text }
        : (projected?.collaboration ?? p.collaboration);
    const nativeApproval =
      businessQuestionId && o.tasks.decision(businessQuestionId)?.ownerApprovalEscalation;
    // A group or peer request can prompt the owner privately, without carrying the group's thread or audience.
    const route =
      nativeApproval && !p.sourceInformationId
        ? {
            threadId: p.threadId,
            location: {
              kind: 'direct' as const,
              id: [o.identity.agentId, o.identity.ownerId].sort().join(':'),
            },
            audience: [o.identity.ownerId],
            replyTo: undefined,
          }
        : this.routing(p.taskId, p.recipientId, p.threadId, p.sourceInformationId);
    const audience = route.location.kind === 'group' ? route.audience : p.audienceIds;
    const platformPeerId = route.replyTo && p.recipientId === o.identity.ownerId
      ? o.platformOwnerSource?.(route.replyTo, route.location.id)?.peerId : undefined;
    const privateFiles = !p.collaboration && !businessQuestionId && p.replyId && route.location.kind === 'direct' &&
      isQqPeer(platformPeerId ?? p.recipientId) && acceptedResult?.replyId === p.replyId
      ? acceptedResult.artifacts.map(file => {
          if (file.taskId !== task.id || file.assignmentId !== p.assignmentId)
            throw new Error('Private reply attachment does not belong to this result');
          if (!refs.some(ref => ref.kind === 'artifact' && ref.id === file.id)) refs.push({ kind: 'artifact', id: file.id });
          const name = win32.basename(file.name).replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/, '');
          return { id: file.id, name: name || 'attachment', contentHash: file.contentHash };
        })
      : [];
    const currentExecution = p.assignmentId
      ? o.execution
          .listExecutions(task.id)
          .find((dispatchExecution) => dispatchExecution.id === p.assignmentId)
      : undefined;
    const sessionAssignments = new Set(
      o.execution
        .listExecutions(task.id)
        .filter(
          (dispatchExecution) =>
            dispatchExecution.id === p.assignmentId ||
            (currentExecution?.session &&
              dispatchExecution.session &&
              JSON.stringify(dispatchExecution.session) === JSON.stringify(currentExecution.session)),
        )
        .map((dispatchExecution) => dispatchExecution.id),
    );
    const lineage = o.q
      .deliveries()
      .filter(
        (delivery) =>
          delivery.taskId === task.id &&
          !!delivery.assignmentId &&
          sessionAssignments.has(delivery.assignmentId),
      )
      .map((delivery) => delivery.id);
    return o.uow.run(() => {
      // Collecting an external deliverable's attachments may have yielded to a changed request.
      if (p.collaboration?.type === 'result' && acceptedResult?.artifacts.length) {
        const updated = this.resultDisposition(p);
        if (updated) return updated;
      }
      if (businessQuestionId && !this.questionPending(p.taskId, businessQuestionId, p.recipientId)) {
        this.retireQuestion(p.taskId, businessQuestionId);
        return;
      }
      if (p.collaboration?.type === 'cancel') {
        // Stop retries of the original request. An in-flight copy can still reach the peer.
        for (const plan of o.q.disclosures()) {
          if (plan.taskId !== task.id || plan.collaborationId !== p.collaboration.id ||
              ['delivered', 'failed', 'cancelled'].includes(plan.state)) continue;
          const request = this.envelope(plan.id);
          if (request?.recipientId === p.recipientId && request.collaboration?.type === 'request')
            this.withdrawCollaborationRequest(request);
        }
      }
      const plan = o.q.prepareDisclosure({
        taskId: task.id,
        assignmentId: p.assignmentId,
        requesterId: o.identity.agentId,
        recipientIds: [...new Set([p.recipientId, ...audience])],
        purpose: p.purpose === 'External Worker request' && projected ? externalTaskRequestPurpose : p.purpose,
        text,
        sourceRefs: refs,
        derivedFromDeliveryIds: lineage,
        authorization: task.authorization,
        collaborationId: p.collaborationId,
        workerOrigin: !!p.assignmentId,
      });
      let decisionId: string | undefined;
      const sizeIssue = this.transportSizeIssue(text);
      if (plan.state === 'needs_decision' && !sizeIssue && !unsupportedAttachment) {
        const decision = o.tasks.requestDisclosureDecision(
          task.id,
          `Approve disclosure ${plan.id}: ${plan.reason ?? 'additional permission required'}`,
          this.disclosureScope(task.authorization, p.recipientId, audience),
        );
        decisionId = decision.id;
      }
      o.metadata.save({
        id: `disclosure-envelope:${plan.id}`,
        planId: plan.id,
        taskId: task.id,
        ...(p.replyId ? { assignmentId: p.assignmentId, replyId: p.replyId } : {}),
        taskInputId: p.taskInputId,
        recipientId: p.recipientId,
        threadId: route.threadId,
        location: route.location,
        audienceIds: audience,
        replyTo: route.replyTo,
        ...('calendarPost' in route && route.calendarPost && { calendarPost: true }),
        ...(privateFiles.length && { privateFiles }),
        collaboration,
        businessQuestionId,
        decisionId,
      } as DeliveryEnvelope);
      o.metadata.save({ id: `prepared:${operation.id}`, planId: plan.id } as Entity);
      if (unsupportedAttachment) return this.transportFailed(plan.id, unsupportedAttachment, 'UNSUPPORTED_ATTACHMENT_TRANSPORT');
      if (sizeIssue) this.transportFailed(plan.id, sizeIssue);
      o.operations.enqueue(
        'communication.deliver',
        { disclosureId: plan.id },
        `disclosure-delivery:${plan.id}`,
      );
    });
  }
  async deliver(id: string): Promise<OperationAcknowledgement | void> {
    const o = this.options;
    const envelope = this.envelope(id);
    if (envelope && !this.currentQuestion(envelope)) return;
    const stored = o.q.disclosure(id);
    if (stored?.state === 'failed' || stored?.state === 'delivered' || stored?.state === 'cancelled') return;
    if (envelope?.replyId) {
      const disposition = this.resultDisposition(envelope, envelope);
      if (disposition) return disposition;
    }
    const sizeIssue = stored && this.transportSizeIssue(stored.text);
    if (sizeIssue) {
      this.transportFailed(id, sizeIssue);
      return;
    }
    const plan = o.q.readyDisclosure(id);
    if (!plan) {
      this.ensureDisclosureDecision(id);
      return { state: 'waiting', waitingFor: { kind: 'disclosure', id } };
    }
    if (!envelope) throw new Error('No transport context for disclosure');
    const recipient = o.communication.getPeer(envelope.recipientId);
    if (envelope.recipientId === o.identity.ownerId && (!recipient || (recipient.replyOnly &&
        !(envelope.replyTo && o.platformOwnerSource?.(envelope.replyTo, envelope.location.id))))) {
      o.uow.run(() => {
        o.metadata.save({
          id: `notification:${id}`,
          taskId: envelope.taskId,
          recipientId: envelope.recipientId,
          text: plan.text,
          decisionId: envelope.decisionId,
          businessQuestionId: envelope.businessQuestionId,
          at: new Date().toISOString(),
        } as Entity);
        o.q.confirmDisclosure(id, { stage: 'received', evidenceRef: `owner-ui:${id}` });
      });
      return;
    }
    // The exact persisted plan text is the sole sending path, including paraphrased Worker output.
    const message = o.communication.send({
      peerId: envelope.recipientId,
      messageId: id,
      text: plan.text,
      threadId: envelope.threadId,
      location: envelope.location,
      targetPeerIds: [envelope.recipientId],
      audiencePeerIds: [...new Set([o.identity.agentId, ...envelope.audienceIds])],
      replyTo: envelope.replyTo,
      correlationId: envelope.taskId,
      collaboration: envelope.collaboration,
    });
    o.q.confirmDisclosure(id, { stage: 'enqueued', evidenceRef: message.id });
  }
  privateReplyFiles(message: CommunicationMessage) {
    const envelope = this.options.metadata.get(`disclosure-envelope:${message.id}`) as DeliveryEnvelope | undefined;
    if (!envelope?.privateFiles?.length) return [];
    const checkDelivery = () => {
      if (message.senderPeerId !== this.options.identity.agentId || !isDeepStrictEqual(message.targetPeerIds, [envelope.recipientId]) ||
          envelope.recipientId !== message.recipientPeerId || envelope.replyTo !== message.replyTo ||
          envelope.threadId !== message.threadId || envelope.location.topicId !== message.location.topicId ||
          envelope.location.kind !== 'direct' || message.location.kind !== 'direct' ||
          envelope.location.id !== message.location.id || this.preflight(message) === false)
        throw new Error('Private reply is no longer deliverable');
    };
    checkDelivery();
    const artifacts = this.options.artifacts;
    const checkFile = (file: NonNullable<DeliveryEnvelope['privateFiles']>[number]) => {
      const ref = artifacts?.get(file.id);
      if (!ref || ref.taskId !== envelope.taskId || ref.assignmentId !== envelope.assignmentId ||
          ref.contentHash !== file.contentHash ||
          !this.options.q.disclosure(message.id)?.sourceRefs.some(item => item.kind === 'artifact' && item.id === file.id))
        throw new Error('Private attachment differs from its authorized reply');
    };
    return envelope.privateFiles.map(file => {
      checkFile(file);
      return {
        id: file.id, name: file.name,
        read: async () => {
          checkDelivery();
          checkFile(file);
          if (!artifacts?.bytes) throw new Error('Private attachment content is unavailable');
          const bytes = await artifacts.bytes(file.id);
          checkDelivery();
          return bytes;
        },
      };
    });
  }
  private recordClosedRequest(type: 'rejected' | 'cancelled', peerId: string, collaborationId: string, informationId: string) {
    const id = closedRequestId(type, peerId, collaborationId);
    if (this.options.metadata.get(id)) return;
    const record: ClosedCollaborationRequest = { id, informationId, collaborationId };
    this.options.metadata.save(record);
    const { recipientPeerId, ...reply } = this.closedRequestReply(record);
    this.options.communication.send({ messageId: id, peerId: recipientPeerId, ...reply });
  }
  private closedRequestReply(record: ClosedCollaborationRequest) {
    const source = this.options.information.get(record.informationId);
    const self = this.options.identity.agentId;
    const requester = source.actorId;
    const cancelled = record.id.startsWith('request-cancelled:');
    return {
      recipientPeerId: requester,
      text: cancelled ? cancelledBeforeStartText : policyRejectionText,
      threadId: source.originalThreadRef ?? source.threadId,
      location: {
        kind: 'direct' as const,
        id: source.location.kind === 'direct' ? source.location.id : [self, requester].sort().join(':'),
        ...(source.location.kind === 'direct' && source.location.topicId
          ? { topicId: source.location.topicId }
          : {}),
      },
      targetPeerIds: [requester],
      audiencePeerIds: [self, requester],
      replyTo: source.sourceId,
      correlationId: record.collaborationId,
      collaboration: { type: cancelled ? 'cancelled' : 'rejected', id: record.collaborationId },
    };
  }
  preflight(message: CommunicationMessage): void | false {
    const o = this.options;
    if (message.id.startsWith('conversation-reply:') || message.id.startsWith('group-reply:') || message.id.startsWith('worker-status:')) {
      const { id, senderPeerId, createdAt, ...actual } = message;
      const source = o.information.get(id.slice(id.indexOf(':') + 1));
      const expected = this.conversationReply(source);
      if ((id.startsWith('group-reply:') && source.location.kind !== 'group') ||
          (id.startsWith('worker-status:') && !isPrivateOwnerMessage(source, o.identity)) ||
          senderPeerId !== o.identity.agentId || !isDeepStrictEqual(actual, expected))
        throw new Error('Outbound conversation reply differs from its recorded audience, source or text');
      return;
    }
    if (message.id.startsWith('workspace-reply:')) {
      const { id, senderPeerId, createdAt, ...actual } = message;
      const expected = this.workspaceReply(id.slice('workspace-reply:'.length));
      if (!expected || senderPeerId !== o.identity.agentId || !isDeepStrictEqual(actual, expected))
        throw new Error('Private owner reply differs from its recorded destination or content');
      return;
    }
    if (message.id.startsWith('request-rejected:') || message.id.startsWith('request-cancelled:')) {
      const { id, senderPeerId, createdAt, ...reply } = message;
      const record = o.metadata.get(id) as ClosedCollaborationRequest | undefined;
      if (
        !record ||
        senderPeerId !== o.identity.agentId ||
        !isDeepStrictEqual(reply, this.closedRequestReply(record))
      )
        throw new Error('Collaboration outcome does not match its recorded private reply');
      return;
    }
    if (message.id.startsWith('clarification:')) {
      const id = message.id.slice('clarification:'.length);
      const record = o.information.getClarification(id);
      if (record.state !== 'pending') {
        o.communication.cancelPending(message.id);
        throw new Error('Clarification has already been answered');
      }
      if (
        message.text !== record.question ||
        message.recipientPeerId !== record.requesterId ||
        message.location.kind !== 'direct' ||
        message.audiencePeerIds.some((peer) => ![o.identity.agentId, record.requesterId].includes(peer))
      )
        throw new Error('Clarification transport binding changed');
      return;
    }
    const envelope = this.envelope(message.id);
    if (envelope?.collaboration?.type === 'request' &&
        ['cancel_requested', 'cancelled'].includes(o.tasks.get(envelope.taskId).status)) {
      this.withdrawCollaborationRequest(envelope);
      return false;
    }
    if (envelope && !this.currentQuestion(envelope))
      throw new Error('The original business question is no longer pending');
    if (
      envelope?.businessQuestionId &&
      o.tasks.decision(envelope.businessQuestionId)?.ownerApprovalEscalation &&
      (message.recipientPeerId !== o.identity.ownerId ||
        message.location.kind !== 'direct' ||
        !o.communication.listPeers().some((peer) => peer.id === o.identity.ownerId && peer.kind === 'human'))
    ) {
      o.communication.cancelPending(message.id);
      throw new Error('Native permission request no longer has a private owner channel');
    }
    if (envelope?.replyId && this.resultDisposition(envelope, envelope)) return false;
    const plan = o.q.readyDisclosure(message.id);
    if (!plan || plan.text !== message.text) {
      this.ensureDisclosureDecision(message.id);
      throw new Error('Current disclosure permission does not allow this transport attempt');
    }
    if (
      envelope &&
      this.legacyExternalWork({
        taskId: plan.taskId,
        purpose: plan.purpose,
        text: plan.text,
        taskInputId: envelope.taskInputId,
        collaboration: envelope.collaboration,
      })
    ) {
      // The old exact body has already passed disclosure review. A replacement must carry its own review and identity.
      o.uow.run(() => {
        o.communication.cancelPending(message.id);
        const stage = plan.purpose === 'External Worker request' && !envelope.collaboration?.goal
          ? 'withheld_host_input_metadata' : 'withheld_host_task_goal';
        o.q.confirmDisclosure(message.id, { stage, failed: true });
      });
      return false;
    }
    const actual = message.audiencePeerIds.filter((id) => id !== o.identity.agentId);
    if (
      actual.some((id) => !plan.recipientIds.includes(id)) ||
      !plan.recipientIds.includes(message.recipientPeerId)
    )
      throw new Error('Transport audience differs from the persisted disclosure');
    if (message.location.kind === 'group') {
      if (!this.canSendToGroup(message.location.id, message.recipientPeerId, message.audiencePeerIds, message.replyTo)) {
        o.q.holdDisclosure(
          message.id,
          'Group visibility changed before actual delivery; use a private reviewed replacement',
        );
        this.ensureDisclosureDecision(message.id);
        throw new Error('Group visibility changed before actual delivery');
      }
    }
  }
  syncReceipts() {
    const o = this.options;
    const outbox = o.communication.listOutbox();
    for (const record of outbox.filter((record) => record.state === 'failed')) {
      const plan = o.q.disclosure(record.id);
      if (plan && !['delivered', 'cancelled', 'failed'].includes(plan.state))
        o.q.confirmDisclosure(plan.id, {
          stage: 'transport_failed',
          evidenceRef: record.id,
          failed: true,
          notify: false,
        });
    }
    for (const record of outbox.filter((r) => r.state === 'delivered')) {
      const plan = o.q.disclosure(record.id);
      if (plan && plan.state !== 'delivered')
        o.uow.run(() => {
          o.q.confirmDisclosure(plan.id, {
            stage: record.transportReceipt ? 'transport_accepted' : 'received',
            evidenceRef: record.id,
          });
          if (plan.assignmentId) o.onReplyEvidence?.(plan.taskId,record.id);
          if (
            (record.message.collaboration?.type === 'result' || record.transportReceipt?.attachments?.length) &&
            plan.sourceRefs.some((ref) => ref.kind === 'artifact')
          )
            o.tasks.artifactDeliveryConfirmed(plan.taskId);
        });
      const envelope = o.metadata.get(`disclosure-envelope:${record.id}`) as DeliveryEnvelope | undefined;
      const collaboration = record.message.collaboration;
      if (
        !plan?.assignmentId ||
        !envelope?.taskInputId ||
        collaboration?.type !== 'input' ||
        typeof collaboration.id !== 'string'
      )
        continue;
      const input = o.tasks.input(envelope.taskInputId);
      const question = !!collaboration.questionId && o.tasks
        .decisions(envelope.taskId)
        .find(
          (item) =>
            item.status === 'resolved' &&
            item.collaboration?.whole &&
            item.collaboration.peerId === record.message.recipientPeerId &&
            item.collaboration.id === collaboration.id &&
            item.collaboration.questionId === collaboration.questionId,
        );
      if (
        !input || input.taskId !== envelope.taskId ||
        (collaboration.questionId && (!question || input.actorId !== question.resolvedBy)) ||
        input.text !== (collaboration.input ?? record.message.text)
      )
        continue;
      o.external.noteInputDelivered(plan.assignmentId, record.message.recipientPeerId, collaboration.id, {
        inputId: input.id,
        messageId: record.id,
        deliveredAt: record.deliveredAt!,
      });
    }
  }
  /** A committed human delivery already has its own pre-send Router review. */
  hasHumanResultDelivery(task: Task, result: TaskResult): boolean {
    const notice = this.options.operations.list().find(op => op.kind === 'notification.publish' &&
      op.payload.taskId === task.id && op.payload.assignmentId === result.assignmentId &&
      op.payload.replyId === result.replyId && !!op.payload.completionSource);
    if (notice?.kind !== 'notification.publish') return false;
    const source = this.notificationSource(task.id, notice.payload.sourceInputId);
    return this.reviewsRecipient(task, source?.principal.id ?? notice.payload.recipientId);
  }

  private reviewsRecipient(task: Task, recipientId: string): boolean {
    return task.origin?.peerId !== recipientId && (recipientId === this.options.identity.ownerId ||
      this.options.communication.getPeer(recipientId)?.kind === 'human');
  }

  private notificationSource(taskId: string, sourceInputId?: string, records?: Information[]): Information | undefined {
    if (!sourceInputId) return;
    const input = this.options.tasks.inputs(taskId).find(item => item.id === sourceInputId && item.disposition === 'handled');
    // Some task inputs (such as a decision answer) have no corresponding Information.
    return input && (records ?? this.options.information.list()).find(info => info.id === input.informationId);
  }

  async notification(
    taskId: string,
    recipientId: string,
    text: string,
    businessQuestionId?: string,
    assignmentId?: string,
    sourceInputId?: string,
    notificationId?: string,
    replyId?: string,
  ): Promise<OperationAcknowledgement | void> {
    const o = this.options;
    const task = o.tasks.get(taskId);
    const disposition = this.resultDisposition({ taskId, assignmentId, replyId });
    if (disposition) {
      // A restart can replay publish after the owner's visible notification was committed.
      if (notificationId && o.metadata.get(`notification:${taskId}:${notificationId}`)) return;
      return disposition;
    }
    if (businessQuestionId && !this.questionPending(taskId, businessQuestionId, recipientId)) {
      this.retireQuestion(taskId, businessQuestionId);
      return;
    }
    const sourceRecords = o.information.list();
    let sourceInfo = businessQuestionId ? undefined : this.notificationSource(taskId, sourceInputId, sourceRecords);
    if (sourceInfo) recipientId = sourceInfo.principal.id;
    const result = assignmentId ? o.tasks.submittedResult(taskId, assignmentId, replyId) : task.result;
    const ownerRecipient = recipientId === o.identity.ownerId;
    const reviewHumanResult = !!assignmentId && !businessQuestionId && this.reviewsRecipient(task, recipientId);
    if (reviewHumanResult) {
      if (!result) throw new Error('找不到这次派工已提交的答复，无法审阅交付。');
      const covered = new Set(result.handledInputIds ?? []);
      const work = o.tasks.inputs(taskId).filter(input =>
        input.actorId === recipientId && (input.role ?? 'work') === 'work' && input.disposition !== 'returned');
      const history = work.flatMap(input => {
        const record = sourceRecords.find(info => info.id === input.informationId && info.principal.id === recipientId);
        return record ? [{ input, record }] : [];
      });
      const related = history.filter(({ input }) => covered.size ? covered.has(input.id) : input.deliveredAssignmentId === assignmentId)
        .map(({ record }) => record);
      const publicationId = notificationId ?? replyId ?? assignmentId;
      const published = ownerRecipient
        ? o.metadata.get(`notification:${taskId}:${publicationId}`) as (Entity & { text: string; sourceInformationId?: string }) | undefined
        : undefined;
      const prepared = o.operations.list().find(operation =>
        operation.effectKey === `notification-disclosure:${taskId}:${publicationId}`);
      if (prepared?.kind === 'communication.prepare' && prepared.payload.recipientId === recipientId &&
          (!ownerRecipient || published)) return;
      const candidates = related.length ? related : history.length ? history.map(({ record }) => record) :
        sourceRecords.filter(info => info.taskId === taskId && info.principal.id === recipientId && info.status === 'bound');
      const latest = candidates.at(-1);
      const sameConversation = (left: Information, right: Information) =>
        (left.originalThreadRef ?? left.threadId) === (right.originalThreadRef ?? right.threadId) &&
        left.location.kind === right.location.kind && left.location.id === right.location.id &&
        left.location.topicId === right.location.topicId &&
        JSON.stringify([...left.location.audienceIds].sort()) === JSON.stringify([...right.location.audienceIds].sort());
      const unambiguous = latest && candidates.every(info => sameConversation(info, latest));
      const selected = published
        ? sourceRecords.find(info => info.id === published.sourceInformationId && info.principal.id === recipientId)
        : sourceInfo ?? (unambiguous ? latest : undefined);
      if (!selected && latest && !ownerRecipient)
        throw new Error('这份答复关联了多个来源会话，无法确定应回到哪一个会话。');
      const verifiedSource = this.verifiedCommunicationSource(selected, recipientId);
      const source = verifiedSource ?? selected;
      const requests = related.filter(info => source && sameConversation(info, source));
      // An older request may locate the original chat, but cannot authorize discussion of the runtime for a new reply.
      const verifiedOwner = ownerRecipient && !!source && isPrivateOwnerMessage(source, o.identity) &&
        ((!source.calendarOrigin && source.sourceRef.kind !== 'authenticated-communication') || !!verifiedSource);
      const includesCurrentOwnerRequest = verifiedOwner && covered.size > 0 &&
        requests.length > 0 && requests.every(info => isPrivateOwnerMessage(info, o.identity));
      const committedText = published?.text ?? (prepared && prepared.kind === 'communication.prepare' &&
        prepared.payload.recipientId === recipientId ? prepared.payload.text : undefined);
      const reviewSource = source?.calendarOrigin ? this.currentCalendarSource(source) : source;
      text = committedText ?? await o.reviewReply({
        taskId, assignmentId, replyKey: replyId ?? notificationId ?? assignmentId, recipientId, source: reviewSource,
        verifiedOwner, includesCurrentOwnerRequest,
        requests: requests.length ? requests.map(info => info.text) : source ? [source.text] : ownerRecipient && task.requesterId === recipientId ? [task.goal] : [],
        text: result.text, files: result.artifacts.map(file => file.name),
      });
      const afterReview = this.resultDisposition({ taskId, assignmentId, replyId });
      if (afterReview) return afterReview;
      sourceInfo = selected === sourceInfo || published ? selected : verifiedSource;
    }
    if (recipientId === o.identity.ownerId) {
      o.uow.run(() => {
        const id = `notification:${taskId}:${notificationId ?? businessQuestionId ?? replyId ?? assignmentId ?? (task.currentAssignmentId && o.execution.executionForAssignment(task.currentAssignmentId)?.id) ?? 'initial'}`;
        if (o.metadata.get(id)) return;
        o.metadata.save({
          id,
          taskId,
          recipientId,
          text,
          decisionId: businessQuestionId,
          businessQuestionId,
          sourceInformationId: sourceInfo?.id,
          threadId: sourceInfo?.threadId ?? task.threadId,
          at: new Date().toISOString(),
        } as Entity);
        if (assignmentId && replyId && !businessQuestionId) o.onReplyEvidence?.(taskId,id);
        if (result?.artifacts.length && assignmentId && !businessQuestionId)
          o.tasks.artifactDeliveryConfirmed(taskId);
      });
      if (businessQuestionId) {
        const question = o.tasks.decisions(taskId).find((item) => item.id === businessQuestionId);
        if (question?.ownerApprovalEscalation) {
          const inputs = o.tasks
            .inputs(taskId)
            .filter(
              (input) =>
                (input.role ?? 'work') === 'work' &&
                input.disposition !== 'returned' &&
                input.createdAt <= question.createdAt,
            );
          const original =
            inputs.findLast((input) => input.deliveredAssignmentId === question.assignmentId) ?? inputs[0];
          const candidate = sourceRecords.find((info) => info.id === original?.informationId);
          const source = candidate && this.verifiedCommunicationSource(candidate, candidate.actorId);
          const ownerPeer = o.communication
            .listPeers()
            .find((peer) => peer.id === o.identity.ownerId && peer.kind === 'human');
          if (!source || !ownerPeer) return;
          const privateSource =
            source.actorId === ownerPeer.id &&
            source.location.kind === 'direct' &&
            source.location.audienceIds.every((id) => id === ownerPeer.id || id === o.identity.agentId);
          if (!privateSource && !ownerPeer.endpoint) return;
          o.operations.enqueue(
            'communication.prepare',
            {
              taskId,
              businessQuestionId,
              recipientId: ownerPeer.id,
              audienceIds: [ownerPeer.id],
              text: text + '\n请直接回复本条消息「同意」或「拒绝」。',
              purpose: 'Request owner approval for a native Worker permission',
              refs: [],
              sourceInformationId: privateSource ? source.id : undefined,
              threadId: privateSource
                ? (source.originalThreadRef ?? source.threadId)
                : 'approval:' + businessQuestionId,
            },
            'notification-disclosure:' + taskId + ':' + businessQuestionId,
          );
          return;
        }
        const bound =
          question?.kind === 'disclosure' &&
          (o.metadata.list() as DeliveryEnvelope[]).find(
            (item) =>
              item.id.startsWith('disclosure-envelope:') &&
              item.taskId === taskId &&
              item.decisionId === question.id &&
              o.q.disclosures().some((plan) => plan.id === item.planId && plan.taskId === taskId),
          );
        if (bound) {
          // Host approval notices already have a private control-plane feedback path.
          // Cloning them as Worker disclosures would inherit the very stale context under review.
          this.ensureDisclosureDecision(bound.planId);
          return;
        }
      }
      // A reviewed owner reply without a verified external origin belongs in the workbench alone.
      if (reviewHumanResult && !sourceInfo) return;
      const resultInputIds = new Set(result?.handledInputIds ?? []);
      const candidate =
        sourceInfo ??
        o.tasks
          .inputs(task.id)
          .filter(
            (input) =>
              input.actorId === recipientId &&
              (input.role ?? 'work') === 'work' &&
              input.disposition !== 'returned' &&
              (!resultInputIds.size || resultInputIds.has(input.id)),
          )
          .at(-1);
      const candidateInfo =
        candidate && 'informationId' in candidate
          ? sourceRecords.find((item) => item.id === candidate.informationId)
          : (candidate as Information | undefined);
      sourceInfo = this.verifiedCommunicationSource(candidateInfo, recipientId);
      if (!sourceInfo) return;
      // Authorization and memory questions may contain private context; a group request is not permission to publish those details.
      if (businessQuestionId && sourceInfo.location.kind === 'group') return;
    }
    if (!sourceInfo && task.origin && task.status === 'completed') return; // T emitted the completed collaboration result separately.
    const question = businessQuestionId
      ? o.tasks.decisions(taskId).find((d) => d.id === businessQuestionId)
      : undefined;
    const forwardedOrigin =
      sourceInfo && !sourceInfo.parentInformationId
        ? o.information.routingHistory(sourceInfo.id).find((route) => route.state === 'returned')
        : undefined;
    const origin =
      forwardedOrigin && o.tasks.inputs(forwardedOrigin.taskId)[0]?.informationId === sourceInfo?.id
        ? o.tasks.get(forwardedOrigin.taskId).origin
        : undefined;
    const resultCollaboration = origin?.peerId === recipientId ? origin : undefined;
    // Older queued notifications used the native reply ID as their disclosure key.
    const replyNotificationId = replyId ? (notificationId ?? replyId) : undefined;
    let effectKey = `notification-disclosure:${taskId}:${businessQuestionId ?? replyNotificationId ?? assignmentId ?? result?.assignmentId ?? 'initial'}`;
    if (resultCollaboration && forwardedOrigin) {
      if (task.status !== 'completed')
        return { state: 'waiting', waitingFor: { kind: 'task_result', id: taskId } };
      // The destination may also have private work. Only consider committed replies routed to this input.
      const operations = o.operations.list();
      const latest = operations.findLast((operation) => {
        if (operation.kind !== 'notification.publish') return false;
        const notice = operation.payload;
        return (
          notice.taskId === taskId &&
          notice.sourceInputId === sourceInputId &&
          !!notice.completionSource &&
          (!notice.replyId ||
            (!!notice.assignmentId &&
              o.tasks.readyReplyDeliveryState(taskId, notice.assignmentId, notice.replyId) === 'deliverable'))
        );
      });
      if (
        latest?.kind !== 'notification.publish' ||
        latest.payload.assignmentId !== assignmentId ||
        latest.payload.replyId !== replyId
      )
        return;
      // A previously queued result, including one recorded before per-delegation keys, owns the response.
      if (
        operations.some(
          (operation) =>
            operation.kind === 'communication.prepare' &&
            operation.payload.recipientId === recipientId &&
            operation.payload.collaboration?.type === 'result' &&
            operation.payload.collaboration.id === resultCollaboration.collaborationId,
        )
      )
        return;
      effectKey = `delegated-result:${forwardedOrigin.taskId}`;
    }
    o.operations.enqueue(
      'communication.prepare',
      {
        taskId,
        businessQuestionId,
        assignmentId:
          assignmentId ??
          (task.currentAssignmentId && o.execution.executionForAssignment(task.currentAssignmentId)?.id),
        ...(replyId ? { replyId } : {}),
        sourceInformationId: sourceInfo?.id,
        recipientId,
        audienceIds: [recipientId],
        text,
        purpose: question ? 'Request missing information or decision' : 'Deliver Worker-reported result',
        refs: result?.evidenceRefs ?? [],
        threadId: sourceInfo?.originalThreadRef ?? task.threadId,
        ...(resultCollaboration
          ? {
              collaborationId: resultCollaboration.collaborationId,
              collaboration: {
                type: 'result' as const,
                id: resultCollaboration.collaborationId,
                result: text,
              },
            }
          : !sourceInfo && task.origin
            ? {
                collaborationId: task.origin.collaborationId,
                collaboration: {
                  type: 'progress' as const,
                  id: task.origin.collaborationId,
                  ...(question
                    ? {
                        issue: {
                          id: question.id,
                          kind:
                            question.kind === 'needs_input'
                              ? ('needs_input' as const)
                              : question.kind === 'scope_change'
                                ? ('scope_change' as const)
                                : ('needs_decision' as const),
                          question: question.question,
                        },
                      }
                    : {}),
                },
              }
            : {}),
      },
      effectKey,
    );
  }
  async sendExternal(spec: AssignmentExecutionSpec, payload: ExternalOutbound) {
    this.options.operations.enqueue(
      'communication.prepare',
      {
        taskId: spec.taskId,
        assignmentId: spec.assignmentId,
        taskInputId: payload.taskInputId,
        recipientId: payload.peerId,
        audienceIds: [payload.peerId],
        text: payload.text,
        purpose: payload.collaboration.type === 'request' ? externalTaskRequestPurpose : `External Worker ${payload.collaboration.type}`,
        refs: spec.memory.map((m) => ({ id: m.id, version: m.version, kind: 'memory' as const })),
        threadId: payload.threadId,
        collaborationId: payload.collaboration.id,
        collaboration: payload.collaboration,
      },
      `external-message:${payload.messageId}`,
    );
  }
  resolveDisclosure(decisionId: string) {
    const o = this.options;
    const record = (o.metadata.list() as DeliveryEnvelope[]).find(
      (e) => e.id.startsWith('disclosure-envelope:') && e.decisionId === decisionId,
    );
    const envelope = record && this.envelope(record.planId);
    if (!envelope) return;
    const decision = o.tasks.decisions(envelope.taskId).find((item) => item.id === decisionId);
    if (decision?.status !== 'resolved' && decision?.status !== 'rejected') return;
    if (!this.currentQuestion(envelope)) return;
    if (decision.status === 'resolved') {
      o.q.approveDisclosure(
        envelope.planId,
        { id: o.identity.ownerId, kind: 'owner', verified: true },
        decisionId,
      );
      if (o.q.readyDisclosure(envelope.planId)) o.communication.retryPending(envelope.planId);
    } else {
      o.q.rejectDisclosure(
        envelope.planId,
        { id: o.identity.ownerId, kind: 'owner', verified: true },
        decisionId,
      );
      o.communication.cancelPending(envelope.planId);
    }
    o.operations.wake({ kind: 'disclosure', id: envelope.planId });
  }
  /** Reconcile only resolved business waits after restart; never send from recovery. */
  resumeWaitingDeliveries(): void {
    const o = this.options;
    for (const operation of o.operations.list()) {
      if (operation.state !== 'waiting' || !operation.waitingFor) continue;
      if (operation.waitingFor.kind === 'task_result') {
        // After restart the ordinary handler rechecks the persisted Task and reply.
        o.operations.wake(operation.waitingFor);
        continue;
      }
      if (operation.waitingFor.kind !== 'disclosure') continue;
      const id = operation.waitingFor.id;
      const plan = o.q.disclosure(id);
      if (plan && plan.state !== 'needs_decision') o.operations.wake({ kind: 'disclosure', id });
    }
  }
}
