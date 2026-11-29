import { createHash } from 'node:crypto';
import type {
  FeedbackNotice,
  FeedbackService,
  FeedbackDeliveryReceipt,
} from '../../kernel/feedback/index.js';
import type { Information, InformationService } from '../../kernel/information/index.js';
import type { TaskService } from '../../kernel/tasks/index.js';
import type { Clock, Entity, Identity, Repository, UnitOfWork } from '../../kernel/shared/ports.js';
import type { Operation, OperationTransition } from '../../kernel/operations/index.js';
import type { CommunicationMessage, CommunicationService } from '../../communication/index.js';

/** Exact persisted, safe outbound body. A message prefix alone never authorizes a send. */
export interface FeedbackRoute extends Entity {
  noticeId: string;
  peerId: string;
  text: string;
  humanExplanation?: { impact: string; next: string };
  threadId: string;
  location: { kind: 'direct'; id: string };
  audienceIds: string[];
  replyTo?: string;
  createdAt: string;
}
interface FeedbackFlowOptions {
  feedback: FeedbackService;
  information: InformationService;
  tasks: TaskService;
  communication: CommunicationService;
  routes: Repository<FeedbackRoute>;
  identity: Identity;
  clock: Clock;
  uow: UnitOfWork;
  operations(): Operation[];
  onTaskNotice?(notice: FeedbackNotice): void;
}

const capacityWaitCode = 'EXECUTION_CAPACITY_WAITING';

/** Operational records keep diagnostics. Unsolicited private messages describe only the effect on the request. */
function humanExplanation(notice: FeedbackNotice, owner: boolean): { impact: string; next: string } {
  if (notice.code === capacityWaitCode)
    return notice.state === 'resolved'
      ? { impact: '已经开始处理你的请求了。', next: '请等待处理结果。' }
      : { impact: '你的请求还在排队，暂时需要多等一会儿。', next: '无需重新发送。' };
  if (notice.state === 'resolved') return { impact: '此前的问题已经解除。', next: '可以查看原请求的最新进展。' };
  switch (notice.code) {
    case 'CLARIFICATION_UNAVAILABLE':
      return { impact: '这份回答没有对应到待答的问题。', next: '请说明你回答的是哪个问题。' };
    case 'TASK_REFERENCE_UNAVAILABLE':
    case 'INFORMATION_HANDOFF_LIMIT':
      return { impact: '这条消息还没有安排处理。', next: '请说明它属于哪项工作，或者单独说明你希望我做什么。' };
    case 'REFERENCE_DISTRIBUTION_FAILED':
    case 'REFERENCE_DELIVERY_POLICY_INVALID':
      return { impact: '这份参考材料暂未交到对应的工作中。', next: '请确认需要使用它的任务，必要时在原任务里补发材料。' };
    case 'REFERENCE_EXECUTION_UNAVAILABLE':
      return { impact: '这份材料已保存，当前还没有用到它。', next: '可在原工作恢复后继续使用。' };
    case 'REQUIRED_ARTIFACT_MISSING':
      return { impact: '约定的附件尚未交齐。', next: '请以原会话中实际收到的附件为准。' };
    case 'DELIVERY_BODY_TOO_LARGE':
    case 'DELIVERY_ARTIFACTS_TOO_LARGE':
    case 'UNSUPPORTED_ATTACHMENT_TRANSPORT':
      return { impact: '这份内容暂时无法通过当前渠道完整送达。', next: '可以改发简短正文，或选择能接收对应文件的渠道。' };
    case 'DISCLOSURE_WAITING_REVIEW':
      return { impact: '这份内容还没有对外发送。', next: owner ? '请确认允许发送的内容和收件人。' : '请等待授权，或提供可以发送的替代材料。' };
    case 'DISCLOSURE_REJECTED':
      return { impact: '这次发送未获授权，已取消。', next: '如需继续，请提供允许发送的替代内容。' };
    case 'EXECUTION_STOP_UNCONFIRMED':
      return { impact: '停止请求已收到，目前还未确认工作已经停止。', next: '请等待停止结果。' };
    case 'EXECUTION_DEVICE_UNAVAILABLE':
    case 'EXECUTION_DEVICE_UNREACHABLE':
    case 'MIGRATION_DEVICE_UNAVAILABLE':
      return { impact: '当前联系不上处理这项工作的设备。', next: owner ? '请确认设备已联网；恢复后我会核对进度。' : '请等待设备恢复连接。' };
    case 'COM_OUTBOX_DELIVERY_FAILED':
    case 'COM_OUTBOX_DELIVERY_BLOCKED':
    case 'DISCLOSURE_DELIVERY_FAILED':
    case 'COM_RECIPIENT_UNAVAILABLE':
    case 'COM_CHANNEL_UNAVAILABLE':
      return { impact: '消息或附件的送达尚未确认。', next: '请先在原会话核对已收到的内容和收件人，再决定是否补发。' };
    case 'WORKER_EXECUTION_FAILED':
    case 'WORKER_START_FAILED':
      return { impact: '这次工作未能完成。', next: '请核对已有结果，再决定是否继续或重试。' };
    case 'MIGRATION_WORKSPACE_PENDING':
    case 'MIGRATION_EXECUTION_UNCONFIRMED':
      return { impact: '还没有在新设备上继续这项工作。', next: '请等待原有进度和文件核对完毕。' };
    case 'MIGRATION_WORKSPACE_BLOCKED':
      return { impact: '工作文件暂时无法在新设备上使用。', next: '请先处理工作区里的文件提示，再尝试切换设备。' };
  }
  if (notice.state === 'retrying' && !notice.requiresAction)
    return { impact: '这次处理有所延迟。', next: '我会继续尝试，无需重新提交。' };
  if (notice.requiresAction || notice.state === 'failed')
    return { impact: '这次处理暂未顺利完成。', next: owner ? '请到工作台查看对应事项，确认如何继续。' : '请在原会话确认如何继续。' };
  return { impact: '这项工作有进展需要确认。', next: '可以在原会话查看进度。' };
}

// Keep the first minute of normal queuing visible in the workbench before notifying the requester.
export function feedbackPublishAt(notice: FeedbackNotice): string | undefined {
  if (notice.code === capacityWaitCode && notice.state === 'retrying')
    return new Date(Date.parse(notice.createdAt) + 60_000).toISOString();
}

/** Delivers public operational facts, without invoking an LLM or changing work/authorization. */
export class FeedbackFlow {
  constructor(private readonly o: FeedbackFlowOptions) {}
  operationChanged(operation: Operation, transition: OperationTransition): void {
    const o = this.o;
    if (operation.kind === 'feedback.publish') return;
    if (operation.kind === 'execution.start' && transition === 'retrying') {
      const wait = o.feedback.incident(`task:${operation.payload.taskId}:execution`);
      // The dispatch attempt and its capacity notice already describe this wait in the workbench.
      if (
        wait?.code === capacityWaitCode &&
        wait.state === 'retrying' &&
        wait.assignmentId === operation.payload.assignmentId &&
        o.tasks.get(operation.payload.taskId).status === 'queued'
      )
        return;
    }
    const payload = operation.payload;
    const informationId = 'informationId' in payload ? payload.informationId : undefined;
    const taskId = 'taskId' in payload ? payload.taskId : undefined;
    const routing = operation.kind === 'information.decide';
    const key = routing ? `information:${informationId}:routing` : `operation:${operation.id}`;
    if (transition === 'recovered') {
      if (routing) {
        const info = o.information.get(informationId!);
        if (!['bound', 'reference'].includes(info.status)) return;
      }
      o.feedback.resolve(
        key,
        routing ? '消息已完成归属处理，继续交给 Worker。' : '此前受阻的后台操作已完成当前处理阶段。',
      );
      return;
    }
    const failed = transition === 'failed',
      blocked = transition === 'blocked';
    o.feedback.report({
      key,
      source: 'operations',
      operationId: operation.id,
      informationId,
      taskId,
      code: routing
        ? failed
          ? 'ROUTING_FAILED'
          : 'ROUTING_RETRYING'
        : `OPERATION_${transition.toUpperCase()}`,
      state: failed ? 'failed' : blocked || transition === 'uncertain' ? 'waiting' : 'retrying',
      severity: failed || operation.attempts >= 3 ? 'error' : 'warning',
      audience: routing ? 'both' : 'owner',
      requiresAction: failed || blocked,
      message: routing
        ? failed
          ? '这条消息暂未安排执行，归属或投递时机判断连续失败。'
          : '这条消息的安排暂时遇到问题。'
        : blocked
          ? '一个后台操作缺少可继续执行或核对的能力。'
          : failed
            ? '一个后台操作未能完成。'
            : transition === 'uncertain'
              ? '上一次后台操作的结果尚未确认。'
              : '一个后台操作正在重试。',
      impact: routing
        ? '原消息已保存，不能把已受理当成 Worker 已经开始处理。'
        : '相关处理或交付可能延迟；当前任务和实际执行状态仍按各自记录保留。',
      next: failed
        ? '请查看对应提示和处理记录；问题解决后可明确重试。'
        : blocked
          ? '请检查当前运行能力及配置，恢复后再继续该操作。'
          : transition === 'uncertain'
            ? '系统将先核对实际结果，未确认前不会盲目重复执行。'
            : '系统会按退避策略继续尝试，恢复或需要进一步处理时会更新提示。',
    });
  }
  private source(notice: FeedbackNotice): Information | undefined {
    const all = this.o.information.list();
    if (notice.source === 'COM' && notice.peerId && notice.informationId) {
      const inbound = this.inbound(notice);
      if (!inbound) return undefined;
      return all.find(
        (info) =>
          info.sourceRef.kind === 'authenticated-communication' &&
          info.sourceRef.id === inbound.id &&
          info.actorId === inbound.senderPeerId &&
          info.location.kind === inbound.location.kind &&
          info.location.id === inbound.location.id &&
          info.location.topicId === inbound.location.topicId &&
          JSON.stringify(info.location.audienceIds.slice().sort()) ===
            JSON.stringify(inbound.audiencePeerIds.slice().sort()),
      );
    }
    const direct = all.find(
      (info) => info.id === notice.informationId && (!notice.peerId || info.actorId === notice.peerId),
    );
    if (direct) return direct;
    const matching = all.filter(
      (info) => info.sourceId === notice.informationId && (!notice.peerId || info.actorId === notice.peerId),
    );
    if (matching.length === 1) return matching[0];
    if (notice.taskId) {
      const task = this.o.tasks.get(notice.taskId);
      const inputs = this.o.tasks.inputs(task.id).filter((input) => (input.role ?? 'work') === 'work');
      for (const input of inputs.slice().reverse()) {
        const info = all.find(
          (entry) => entry.id === input.informationId && entry.actorId === task.requesterId,
        );
        if (info) return info;
      }
    }
    return undefined;
  }
  private inbound(notice: FeedbackNotice): CommunicationMessage | undefined {
    const entries = this.o.communication
      .listInbox()
      .filter(
        (entry) =>
          entry.message.id === notice.informationId &&
          entry.message.senderPeerId === notice.peerId &&
          entry.message.recipientPeerId === this.o.identity.agentId,
      );
    return entries.length === 1 ? entries[0].message : undefined;
  }
  private targetIds(notice: FeedbackNotice, source?: Information): string[] {
    const audience = notice.audience ?? 'owner';
    const ids: string[] = audience === 'requester' ? [] : [this.o.identity.ownerId];
    if (audience !== 'owner') {
      const requester = source?.principal.verified ? source.principal.id : this.inbound(notice)?.senderPeerId;
      if (requester) ids.push(requester);
    }
    return [...new Set(ids)].filter((id) => id !== this.o.identity.agentId);
  }
  private receipt(noticeId: string, id: string, fields: Omit<FeedbackDeliveryReceipt, 'id' | 'at'>): void {
    if (this.o.feedback.notice(noticeId)?.deliveries.some((receipt) => receipt.id === id)) return;
    this.o.feedback.recordDelivery(noticeId, { id, ...fields, at: this.o.clock.now() });
  }
  private currentForDelivery(notice: FeedbackNotice): boolean {
    if (this.o.feedback.incident(notice.key)?.latestNoticeId !== notice.id) return false;
    if (notice.code !== capacityWaitCode || !notice.taskId) return true;
    const task = this.o.tasks.get(notice.taskId);
    if (notice.assignmentId && task.currentAssignmentId !== notice.assignmentId) return false;
    return notice.state === 'resolved' ? task.status === 'running' : task.status === 'queued';
  }
  private receivedCapacityWait(notice: FeedbackNotice, peerId: string): boolean {
    return this.o.communication.listOutbox().some(({ state, message }) => {
      const update = message.collaboration;
      if (
        state !== 'delivered' || message.recipientPeerId !== peerId || update?.type !== 'feedback' ||
        update.code !== capacityWaitCode || update.state !== 'retrying' || update.incidentId !== notice.incidentId
      )
        return false;
      const route = this.o.routes.get(message.id);
      const waiting = route && this.o.feedback.notice(route.noticeId);
      return waiting?.episode === notice.episode && waiting.assignmentId === notice.assignmentId;
    });
  }
  publish(noticeId: string): void {
    const o = this.o;
    const notice = o.feedback.notice(noticeId);
    if (!notice) throw new Error('Feedback notice not found');
    o.uow.run(() => {
      const source = this.source(notice);
      const origin = this.inbound(notice);
      // Peer feedback is an informational fact for the owner's workbench, never another work request or echo.
      if (notice.source === 'peer_feedback') return;
      // Only Inbox processing failures/recovery stay local. Explicit control notices may still use this source route.
      if (
        notice.source === 'COM' &&
        ['COM_INBOX_PROCESSING_RETRY', 'COM_INBOX_PROCESSING_FAILED'].includes(notice.code) &&
        origin?.collaboration?.type === 'feedback'
      )
        return;
      for (const peerId of this.targetIds(notice, source)) {
        if (
          notice.code === capacityWaitCode &&
          notice.state === 'resolved' &&
          !this.receivedCapacityWait(notice, peerId)
        )
          continue;
        const peer = o.communication.listPeers().find((peer) => peer.id === peerId);
        if (!peer) {
          if (
            peerId !== o.identity.ownerId ||
            origin?.senderPeerId === peerId ||
            source?.sourceRef.kind === 'authenticated-communication'
          )
            this.receipt(notice.id, `missing-peer:${peerId}`, {
              recipientId: peerId,
              state: 'blocked',
              code: 'PEER_UNAVAILABLE',
            });
          continue; // A local owner without an external endpoint uses the durable workbench entry.
        }
        if (peerId === o.identity.ownerId && peer.kind !== 'human') continue;
        if (peer.replyOnly && !(source?.sourceRef.kind === 'authenticated-communication' &&
            source.principal.id === peerId && source.location.kind === 'direct') &&
            !(origin?.senderPeerId === peerId && origin.location.kind === 'direct')) continue;
        const id = `feedback:${notice.id}:${createHash('sha256').update(peerId).digest('hex').slice(0, 16)}`;
        if (!this.currentForDelivery(notice)) {
          o.communication.cancelPending(id);
          this.receipt(notice.id, `${id}:superseded`, {
            recipientId: peerId,
            messageId: id,
            state: 'blocked',
            code: 'SUPERSEDED',
          });
          continue;
        }
        const channel = o.communication.listChannels().find((channel) => channel.peerId === peerId);
        // Operational diagnostics are private, even when the original request came from a group.
        const location = {
          kind: 'direct' as const,
          id:
            source?.principal.id === peerId && source.location.kind === 'direct'
              ? source.location.id
              : origin?.senderPeerId === peerId && origin.location.kind === 'direct'
                ? origin.location.id
                : [o.identity.agentId, peerId].sort().join(':'),
        };
        const existing = o.routes.get(id);
        const explanation = existing?.humanExplanation ?? (peer.kind === 'human' && !o.communication.getOutgoingMessage(id)
          ? humanExplanation(notice, peerId === o.identity.ownerId) : undefined);
        const route: FeedbackRoute = existing ?? {
          id,
          noticeId: notice.id,
          peerId,
          text: notice.code === capacityWaitCode
            ? humanExplanation(notice, false).impact
            : `${notice.message}\n影响：${notice.impact}\n接下来：${notice.next}${notice.requiresAction ? '\n需要你关注或处理。' : ''}`,
          threadId:
            source?.originalThreadRef ??
            source?.threadId ??
            origin?.threadId ??
            `feedback:${notice.incidentId}`,
          location,
          audienceIds: [o.identity.agentId, peerId],
          ...(source?.principal.id === peerId && source.location.kind === 'direct'
            ? { replyTo: source.sourceRef.id }
            : {}),
          ...(!source && origin?.senderPeerId === peerId && origin.location.kind === 'direct'
            ? { replyTo: origin.id }
            : {}),
          createdAt: o.clock.now(),
        };
        if (explanation) {
          route.humanExplanation = explanation;
          route.text = notice.code === capacityWaitCode ? explanation.impact : explanation.impact + explanation.next;
        }
        o.routes.save(route);
        if (channel?.state === 'closed') {
          this.receipt(notice.id, `${id}:closed`, {
            recipientId: peerId,
            channelId: channel.id,
            messageId: id,
            state: 'blocked',
            code: 'CHANNEL_CLOSED',
          });
          continue;
        }
        o.communication.send({
          peerId,
          messageId: route.id,
          text: route.text,
          threadId: route.threadId,
          location: route.location,
          audiencePeerIds: route.audienceIds,
          targetPeerIds: [peerId],
          replyTo: route.replyTo,
          collaboration: {
            type: 'feedback',
            incidentId: notice.incidentId,
            code: notice.code,
            state: notice.state,
            severity: notice.severity,
            impact: explanation?.impact ?? notice.impact,
            next: explanation?.next ?? notice.next,
          },
        });
        const actualChannel = o.communication.listChannels().find((channel) => channel.peerId === peerId);
        this.receipt(notice.id, `${id}:queued`, {
          recipientId: peerId,
          channelId: actualChannel?.id,
          messageId: id,
          state: 'queued',
        });
      }
      o.onTaskNotice?.(notice);
    });
  }
  preflight(message: CommunicationMessage): false | void {
    const o = this.o,
      route = o.routes.get(message.id);
    if (
      !route ||
      message.senderPeerId !== o.identity.agentId ||
      message.recipientPeerId !== route.peerId ||
      message.text !== route.text ||
      message.threadId !== route.threadId ||
      message.replyTo !== route.replyTo ||
      message.location.kind !== route.location.kind ||
      message.location.id !== route.location.id ||
      JSON.stringify(message.audiencePeerIds.slice().sort()) !==
        JSON.stringify(route.audienceIds.slice().sort()) ||
      JSON.stringify(message.targetPeerIds) !== JSON.stringify([route.peerId]) ||
      message.correlationId !== undefined ||
      message.location.topicId !== undefined
    )
      throw new Error('Feedback transport differs from its persisted private route');
    const notice = o.feedback.notice(route.noticeId);
    if (!notice || !this.currentForDelivery(notice)) {
      o.communication.cancelPending(message.id);
      throw new Error('Feedback has been superseded by a newer runtime state');
    }
    const payload = message.collaboration;
    const expected = {
      type: 'feedback',
      incidentId: notice.incidentId,
      code: notice.code,
      state: notice.state,
      severity: notice.severity,
      impact: route.humanExplanation?.impact ?? notice.impact,
      next: route.humanExplanation?.next ?? notice.next,
    };
    if (
      !payload ||
      Object.keys(payload).length !== Object.keys(expected).length ||
      Object.entries(expected).some(([key, value]) => payload[key] !== value)
    )
      throw new Error('Feedback payload differs from its persisted public explanation');
    if (!route.humanExplanation && o.communication.getPeer(route.peerId)?.kind === 'human') {
      // Previously queued diagnostic copy is immutable. Keep it in the workbench, without reissuing it under a new ID.
      o.communication.cancelPending(message.id);
      return false;
    }
  }
  syncDeliveries(): void {
    const o = this.o;
    for (const route of o.routes.list()) {
      const notice = o.feedback.notice(route.noticeId);
      if (!notice) continue;
      const outbox = o.communication.listOutbox().find((entry) => entry.message.id === route.id);
      if (!outbox) {
        const peer = o.communication.listPeers().find((peer) => peer.id === route.peerId);
        const channel = o.communication.listChannels().find((channel) => channel.peerId === route.peerId);
        if (
          peer &&
          channel?.state !== 'closed' &&
          this.currentForDelivery(notice)
        )
          this.publish(notice.id);
        continue;
      }
      if (outbox.state === 'delivered')
        this.receipt(notice.id, `${route.id}:delivered`, {
          recipientId: route.peerId,
          messageId: route.id,
          channelId: outbox.channelId,
          state: 'delivered',
        });
      else if (outbox.state === 'cancelled')
        this.receipt(notice.id, `${route.id}:cancelled`, {
          recipientId: route.peerId,
          messageId: route.id,
          channelId: outbox.channelId,
          state: 'blocked',
          code: !this.currentForDelivery(notice) ? 'SUPERSEDED' : 'CANCELLED',
        });
      else if (outbox.state === 'failed')
        this.receipt(notice.id, `${route.id}:failed`, {
          recipientId: route.peerId,
          messageId: route.id,
          channelId: outbox.channelId,
          state: 'blocked',
          code: 'TRANSPORT_FAILED',
        });
      else {
        const channel = o.communication.listChannels().find((channel) => channel.id === outbox.channelId);
        const peer = o.communication.listPeers().find((peer) => peer.id === route.peerId);
        const code = !peer
          ? 'PEER_UNAVAILABLE'
          : channel?.state !== 'open'
            ? 'CHANNEL_CLOSED'
            : outbox.lastFailure?.kind === 'blocked'
              ? 'TRANSPORT_BLOCKED'
              : outbox.lastError
                ? 'TRANSPORT_RETRYING'
                : undefined;
        if (code)
          this.receipt(notice.id, `${route.id}:blocked:${code}`, {
            recipientId: route.peerId,
            messageId: route.id,
            channelId: outbox.channelId,
            state: 'blocked',
            code,
          });
      }
    }
    for (const notice of o.feedback.snapshot().notices) {
      if (!this.currentForDelivery(notice) || notice.source === 'peer_feedback')
        continue;
      const waiting = notice.deliveries.some(
        (receipt) => receipt.state === 'blocked' && receipt.code === 'PEER_UNAVAILABLE',
      );
      if (
        waiting &&
        this.targetIds(notice, this.source(notice)).some((id) =>
          o.communication.listPeers().some((peer) => peer.id === id),
        )
      )
        this.publish(notice.id);
    }
    for (const operation of o.operations())
      if (operation.kind === 'feedback.publish' && operation.lastError) {
        const notice = o.feedback.notice(operation.payload.noticeId);
        if (notice)
          this.receipt(notice.id, `${operation.id}:publish-blocked`, {
            recipientId: o.identity.ownerId,
            state: 'blocked',
            code: 'PUBLISH_RETRYING',
          });
      }
  }
}
