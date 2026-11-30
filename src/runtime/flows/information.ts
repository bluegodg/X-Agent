import { createHash } from 'node:crypto';
import { Temporal } from '@js-temporal/polyfill';
import type { RuntimeApi } from '../api-contract.js';
import type { TaskWorkerSelection } from '../task-worker-selection.js';
import type { RouterAgentManagement } from '../router-agent-management.js';
import { TaskReferenceUnavailableError } from '../../kernel/information/index.js';
import { routingConversation } from '../../kernel/decision/index.js';
import { WorkspaceError } from '../../kernel/workspaces/index.js';
import type { AuthorizationScope, Identity, Principal, UnitOfWork } from '../../kernel/shared/ports.js';
import type {
  InformationInput,
  InformationService,
  Clarification,
  Information,
} from '../../kernel/information/index.js';
import type {
  DecisionService,
  DecisionProposal,
  RoutingConversation,
  ContextReader,
  ContextDocument,
} from '../../kernel/decision/index.js';
import { TaskRequestDeniedError, type TaskService } from '../../kernel/tasks/index.js';
import type { OperationRunner } from '../../kernel/operations/index.js';
import { ContextConnector } from '../adapters/context.js';
import { resolveInputDelivery, type InputDeliveryIntent } from '../../kernel/shared/input-delivery.js';
import type { FeedbackSink } from '../../kernel/shared/feedback.js';
import { describeCalendarSchedule, type CalendarSchedule } from '../../kernel/shared/calendar.js';

export interface InformationFlowOptions {
  updateAgenda?(info: Information,change: import('../../kernel/decision/index.js').OwnerAgendaChange):{goalId:string;text:string};
  ownerQuote?(info: Information): RoutingConversation['ownerQuote'];
  agentManagement?: Pick<RouterAgentManagement, 'has' | 'stage' | 'finish'>;
  groupContext?(info: Information): Extract<RoutingConversation, { kind: 'group' }>['group'] | undefined;
  recentTaskReplies?(info: Information): string[];
  isCurrentOwnerSource?(info: Information): boolean;
  observationCurrent?(info: Information): boolean;
  registerCalendar?(sourceInformationId: string, schedule: CalendarSchedule, instruction: string): boolean;
  ownerWorkspace?: {
    select(text:string,id?:string,nodeId?:string): {workspace:{id:string;nodeId:string};reason:string} | undefined;
    candidate(info:Information):boolean;
    handle(info: Information, isCurrent: () => boolean): Promise<boolean>;
  };
  notifyConversationReply?(info: Information): void;
  workerSelection: Pick<TaskWorkerSelection, 'select'>;
  feedback?: FeedbackSink;
  information: InformationService;
  decisions: DecisionService;
  tasks: TaskService;
  operations: OperationRunner;
  identity: Identity;
  uow: UnitOfWork;
  authorization(principal: Principal, audience?: string[]): AuthorizationScope;
  clarificationDelivery?: { send(record: Clarification, original: Information): Promise<void> };
  learning: {
    suggestInformation(info: ReturnType<InformationService['get']>): unknown;
    suggestDecision(info: ReturnType<InformationService['get']>, proposal: DecisionProposal): unknown;
    linkDecisionContext?(taskId: string, deliveryIds: string[]): void;
  };
  onRouting?(event: {
    informationId: string;
    kind: string;
    taskId?: string;
    reason?: string;
    details?: unknown;
  }): void;
}
/** IN/F/R coordination only: each domain keeps its own state transitions. */
export class InformationFlow {
  constructor(private options: InformationFlowOptions) {}

  private sourceStillCurrent(info: Information): boolean {
    if (info.watchOrigin && this.options.observationCurrent?.(info) === false) {
      if (this.options.information.get(info.id).status === 'received')
        this.options.information.recordDisposition(info.id,'stale_observation','观察已被替换、停用或撤销访问。');
      return false;
    }
    if (this.options.isCurrentOwnerSource?.(info) !== false) return true;
    const current = this.options.information.get(info.id);
    if (current.status === 'received' && (current.routeRevision ?? 1) === (info.routeRevision ?? 1))
      this.options.information.recordDisposition(info.id, 'ignore', '原私聊的主人绑定已解除。');
    return false;
  }

  private isCurrentRequest(id: string, revision: number) {
    const latest = this.options.information.get(id);
    return latest.status === 'received' && (latest.routeRevision ?? 1) === revision && this.sourceStillCurrent(latest);
  }

  private async finishAgentManagement(info: Information, revision: number) {
    const o = this.options;
    const current = () => this.isCurrentRequest(info.id, revision);
    const text = await o.agentManagement!.finish(info.id, revision, current);
    if (text && current()) o.uow.run(() => {
      const reason = '按主人私聊中的要求办理 Agent 设置';
      const reply = o.information.recordConversationReply(info.id, reason, text);
      o.notifyConversationReply?.(reply);
      o.onRouting?.({ informationId: info.id, kind: 'manage_agents', reason });
      o.feedback?.resolve(`information:${info.id}:routing`, '中控已处理本条管理请求。');
    });
  }

  createOwnerTask(
    owner: Principal,
    input: Parameters<RuntimeApi['createTask']>[0],
    sourceRef?: InformationInput['sourceRef'],
  ) {
    const { uow, tasks, information, authorization } = this.options;
    return uow.run(() => {
      const received = this.receive({
        principal: owner,
        sourceId: input.sourceId,
        text: input.text,
        threadId: input.threadId,
        sourceRef,
      });
      const scope = authorization(owner);
      const workspace = this.options.ownerWorkspace?.select(input.text,input.workspaceId,input.nodeId);
      const task = tasks.create({
        principal: owner,
        informationId: received.information.id,
        threadId: received.information.threadId,
        text: input.text,
        ...this.options.workerSelection.select(owner, scope, {
          ...input,
          workspaceNodeId: workspace?.workspace.nodeId,
          requireKnownProfile: true,
        }),
        criteria: input.criteria,
        routing: { resultDelivery: input.resultDelivery },
        ...(workspace && {workspaceRequest:{id:workspace.workspace.id,reason:workspace.reason}}),
      });
      information.bind(received.information.id, task.id);
      return task;
    });
  }

  receive(input: InformationInput) {
    return this.options.uow.run(() => {
      const received = this.options.information.receive(input);
      if (!received.duplicate) {
        const group = this.options.groupContext?.(received.information);
        if (
          input.location?.kind === 'group' &&
          !group &&
          input.location.targetIds.length &&
          !input.location.targetIds.includes(this.options.identity.agentId)
        ) {
          this.options.information.recordDisposition(
            received.information.id,
            'ignore',
            'Group message explicitly addresses another recipient',
          );
          return received;
        }
        if (input.clarificationRef) {
          try {
            this.options.information.resolveClarification(input.clarificationRef, received.information.id);
          } catch {
            this.options.information.recordDisposition(
              received.information.id,
              'defer',
              'Clarification reference is unavailable, answered or belongs to another requester',
            );
            this.options.feedback?.report({
              key: `information:${received.information.id}:routing`,
              source: 'information',
              code: 'CLARIFICATION_UNAVAILABLE',
              state: 'waiting',
              severity: 'warning',
              informationId: received.information.id,
              audience: 'both',
              requiresAction: true,
              message: '这条回复未能关联到有效的待澄清问题。',
              impact: '消息已保存，但没有继续原工作。',
              next: '请确认要回答的问题，或重新说明希望处理的内容。',
            });
            return received;
          }
        }
        this.options.learning.suggestInformation(received.information);
        if (!group && !received.information.watchOrigin && !this.options.ownerWorkspace?.candidate(received.information) &&
            !this.options.decisions.canAnswerWorkerStatus(received.information))
          this.deliverReferences(received.information);
        this.enqueueDecision(received.information);
      }
      return received;
    });
  }
  private enqueueDecision(info: Information): void {
    const revision = info.routeRevision ?? 1;
    this.options.operations.enqueue(
      'information.decide',
      { informationId: info.id, routeRevision: revision },
      revision === 1 ? `information:${info.id}` : `information:${info.id}:v${revision}`,
    );
  }
  retry(id: string): Information {
    return this.options.uow.run(() => {
      const info = this.options.information.requeue(id);
      this.enqueueDecision(info);
      return info;
    });
  }
  reference(
    taskId: string,
    input: InformationInput | { informationId: string },
    reason: string,
    subscribe = false,
    deliveryIntent?: InputDeliveryIntent,
  ) {
    return this.registerReference(taskId, input, reason, subscribe, deliveryIntent, true);
  }
  private registerReference(
    taskId: string,
    input: InformationInput | { informationId: string },
    reason: string,
    subscribe: boolean,
    intent: InputDeliveryIntent | undefined,
    referenceOnly: boolean,
  ) {
    const o = this.options;
    return o.uow.run(() => {
      const info =
        'informationId' in input
          ? o.information.get(input.informationId)
          : o.information.receive(input).information;
      const record = o.information.addReference(info.id, taskId, reason, subscribe, intent);
      const deliveryIntent = record.deliveryIntent ?? resolveInputDelivery('reference', intent);
      o.tasks.addInput(taskId, info.principal, info.id, info.text, {
        role: 'reference',
        routeRevision: record.revision,
        parentInformationId: info.parentInformationId,
        deliveryIntent,
      });
      if (referenceOnly) o.information.markReferenceOnly(info.id);
      o.onRouting?.({
        informationId: info.id,
        taskId,
        kind: 'reference',
        reason,
        details: { deliveryIntent },
      });
      o.feedback?.resolve(`reference:${info.id}:${taskId}`, '此前未能登记的参考信息已交给目标工作。');
      return { information: o.information.get(info.id), routing: record };
    });
  }
  handback(input: {
    taskId: string;
    inputId: string;

    assignmentId: string;
    epoch: number;
    routeRevision: number;
    reason: string;
    remainderText?: string;
  }) {
    const o = this.options;
    return o.uow.run(() => {
      const received = o.tasks.inputs(input.taskId).find((item) => item.id === input.inputId);
      if (!received) throw new Error('Handback input is unavailable');
      const wasReturned = !!received.handback;
      let reroute: Information;
      if (input.remainderText)
        reroute = o.information.deriveRemainder(
          received.informationId,
          input.taskId,
          input.inputId,
          input.remainderText,
        );
      else reroute = o.information.get(received.informationId);
      o.tasks.returnInput(input);
      if (wasReturned) return { informationId: reroute.id, state: 'returned', duplicate: true };
      if (!input.remainderText) reroute = o.information.release(received.informationId, input);
      if (reroute.status === 'deferred') this.reportHandoffLimit(reroute);
      else this.enqueueDecision(reroute);
      o.onRouting?.({
        informationId: reroute.id,
        taskId: input.taskId,
        kind: 'handback',
        reason: input.reason,
        details: {
          sourceInformationId: received.informationId,
          routeRevision: reroute.routeRevision,
          assignmentId: input.assignmentId,
          remainderText: input.remainderText,
        },
      });
      return {
        informationId: reroute.id,
        routeRevision: reroute.routeRevision,
        state: 'returned',
        duplicate: false,
      };
    });
  }
  syncDispositions(): void {
    const o = this.options;
    o.uow.run(() => {
      const routes = o.information
        .routingHistory()
        .filter((route) => route.role === 'work' && route.state === 'active');
      if (!routes.length) return;
      // One active work owner per Information. Match all three identifiers across handbacks.
      const active = new Map(routes.map((route) => [route.informationId, route]));
      for (const input of o.tasks.handledInputs()) {
        const route = active.get(input.informationId);
        if (route?.taskId === input.taskId && route.revision === (input.routeRevision ?? 1))
          o.information.markHandled(route.informationId, route.taskId, route.revision);
      }
    });
  }
  async decide(id: string, expectedRevision?: number): Promise<void> {
    const o = this.options;
    let info = o.information.get(id);
    if (!info || info.status !== 'received') return;
    if (expectedRevision !== undefined && (info.routeRevision ?? 1) !== expectedRevision) return;
    if (!this.sourceStillCurrent(info)) return;
    const revision = info.routeRevision ?? 1;
    if (o.agentManagement?.has(id, revision)) {
      await this.finishAgentManagement(info, revision);
      return;
    }
    const group = o.groupContext?.(info);
    if (o.ownerWorkspace?.candidate(info)) {
      const isCurrent = () => this.isCurrentRequest(id, revision);
      if (await o.ownerWorkspace.handle(info, isCurrent) || !isCurrent()) return;
      if (!group && !o.decisions.canAnswerWorkerStatus(info)) this.deliverReferences(info);
    }
    if (o.information.handoffLimitReached(id)) {
      o.uow.run(() => {
        const paused = o.information.recordDisposition(
          id,
          'defer',
          'Repeated whole-input handbacks need attention',
        );
        this.reportHandoffLimit(paused);
      });
      return;
    }
    const context = o.information.clarificationContext(id);
    info = context.information;
    let route: ReturnType<InformationService['route']>;
    try {
      route = o.information.route(id);
    } catch (error) {
      if (!(error instanceof TaskReferenceUnavailableError)) throw error;
      o.information.recordDisposition(
        id,
        'defer',
        'The task reference is unavailable to this verified sender',
      );
      o.feedback?.report({
        key: `information:${id}:routing`,
        source: 'information',
        code: 'TASK_REFERENCE_UNAVAILABLE',
        state: 'waiting',
        severity: 'warning',
        informationId: id,
        audience: 'both',
        requiresAction: true,
        message: '无法确认这条消息指定的工作。',
        impact: '消息已保存，尚未派给 Worker；目标可能不可用或不在当前访问范围。',
        next: '请检查目标工作，或重新说明这条消息需要交给谁处理。',
      });
      return;
    }
    if (
      info.location.kind === 'group' &&
      !group &&
      !info.location.targetIds.includes(o.identity.agentId) &&
      (info.location.targetIds.length > 0 || (route.kind !== 'attach' && !info.clarificationRef))
    ) {
      o.information.recordDisposition(id, 'ignore', 'Group message is not addressed to this Agent');
      return;
    }
    const publicOwner = info.principal.kind === 'owner' && info.location.kind === 'group';
    const workAuthorization = o.authorization(info.principal, group || publicOwner ? info.location.audienceIds : undefined);
    const conversation = !route.explicitWorkReference ? routingConversation(info, o.identity, group) : undefined;
    if (conversation?.kind === 'direct' && info.principal.kind === 'owner')
      conversation.ownerQuote = o.ownerQuote?.(info);
    if (conversation && info.calendarOrigin) {
      const { occurrenceAt, timeZone } = info.calendarOrigin;
      const day = Temporal.Instant.from(occurrenceAt).toZonedDateTimeISO(timeZone).toPlainDate();
      const start = day.subtract({ days: day.dayOfWeek - 1 });
      const weekStart = start.toZonedDateTime(timeZone).epochMilliseconds;
      const nextWeek = start.add({ days: 7 }).toZonedDateTime(timeZone).epochMilliseconds;
      const inWeek = (dueAt?: string) => !!dueAt && Date.parse(dueAt) >= weekStart && Date.parse(dueAt) < nextWeek;
      const open = o.tasks.list().filter(task => task.requesterId === o.identity.ownerId &&
        !['completed', 'transferred', 'cancelled', 'cancel_requested', 'failed'].includes(task.status))
        .sort((first, second) => second.updatedAt.localeCompare(first.updatedAt));
      const pending = o.tasks.decisions().filter(item => item.recipientId === o.identity.ownerId && item.status === 'pending');
      const followups = o.tasks.followups().filter(item => item.recipientId === o.identity.ownerId && item.state === 'scheduled')
        .sort((first, second) => Number(inWeek(second.dueAt)) - Number(inWeek(first.dueAt)) ||
          (first.dueAt ?? '').localeCompare(second.dueAt ?? ''));
      conversation.scheduledWork = {
        occurrenceAt, timeZone, weekStartDate: start.toString(), weekEndDate: start.add({ days: 6 }).toString(),
        openCount: open.length, pendingDecisionCount: pending.length, followupCount: followups.length,
        weekFollowupCount: followups.filter(item => inWeek(item.dueAt)).length,
        openWork: open.slice(0, 100).map(task => ({
          id: task.id, title: (task.title || task.goal).slice(0, 240), status: task.status, updatedAt: task.updatedAt,
        })),
        pendingDecisions: pending.slice(0, 100).map(item => ({ taskId: item.taskId, question: item.question.slice(0, 240) })),
        followups: followups.slice(0, 100).map(item => ({
          taskId: item.taskId, text: item.text.slice(0, 240), dueAt: item.dueAt, inWeek: inWeek(item.dueAt),
        })),
      };
    }
    if (conversation && info.principal.kind === 'human') {
      const replies = o.recentTaskReplies?.(info);
      if (replies?.length) conversation.recentReplies = replies;
    }
    let proposal: DecisionProposal;
    if (route.kind === 'attach' && info.watchOrigin) {
      proposal = await o.decisions.assessSubscribedObservation(info,route.candidates.find(task => task.id === route.taskId)!,workAuthorization);
      const current = o.information.route(id);
      if (current.kind !== 'attach' || current.taskId !== route.taskId) throw new Error('观察的工作订阅已变更，需要按当前事实重新判断。');
    } else if (route.kind === 'attach') {
      const { conversationAnswer, workerStatusAnswer, ...delivery } = await o.decisions.delivery(
        info, route.candidates.find(task => task.id === route.taskId)!, workAuthorization, conversation);
      proposal = conversationAnswer ?? (workerStatusAnswer ? { action: 'worker_status', ...workerStatusAnswer }
        : { action: 'attach', taskId: route.taskId, reason: route.reason, ...delivery });
    } else {
      proposal = await o.decisions.propose(info, route.candidates, workAuthorization, conversation);
    }
    if (!this.sourceStillCurrent(info)) return;
    if (proposal.action === 'reference' && info.watchOrigin) {
      o.uow.run(() => {
        if (!this.isCurrentRequest(id,revision)) return;
        if (proposal.taskId) this.reference(proposal.taskId,{informationId:id},proposal.reason);
        else o.information.recordDisposition(id,'resource',proposal.reason);
        this.deliverReferences(info);
        o.onRouting?.({ informationId:id,kind:'reference',taskId:proposal.taskId,reason:proposal.reason });
      });
      return;
    }
    if (proposal.action === 'manage_agents') {
      if (!o.agentManagement || !proposal.changes?.length) throw new Error('Missing prepared Agent settings');
      o.agentManagement.stage(id, revision, proposal.changes);
      await this.finishAgentManagement(info, revision);
      return;
    }
    if (proposal.action === 'reply' || proposal.action === 'silent' || proposal.action === 'worker_status' ||
        proposal.action === 'schedule_recurring' || proposal.action === 'update_agenda') {
      o.uow.run(() => {
        const current = o.information.get(id);
        if (current.status !== 'received' || (current.routeRevision ?? 1) !== revision) return;
        if (proposal.action === 'silent') o.information.recordDisposition(id, 'ignore', proposal.reason);
        else {
          let text = proposal.text;
          let agendaGoalId: string | undefined;
          if (proposal.action === 'update_agenda') {
            if (!proposal.change || !o.updateAgenda) throw new Error('议程变更信息不完整。');
            const confirmation = o.updateAgenda(info,proposal.change);
            text = confirmation.text;
            agendaGoalId = confirmation.goalId;
          }
          if (proposal.action === 'schedule_recurring') {
            if (!proposal.schedule || !proposal.instruction) throw new Error('Incomplete calendar action');
            const saved = o.registerCalendar?.(id, proposal.schedule, proposal.instruction);
            text = saved
              ? `已记下。${describeCalendarSchedule(proposal.schedule)}执行「${proposal.instruction}」，结果发回这个私聊。`
              : '只有已绑定的主人可以在自己的私聊中安排定时任务。';
          }
          const reply = o.information.recordConversationReply(id, proposal.reason, text!, agendaGoalId);
          o.notifyConversationReply?.(reply);
        }
        o.onRouting?.({ informationId: id, kind: proposal.action, reason: proposal.reason });
        o.feedback?.resolve(`information:${id}:routing`, '中控已处理本条会话消息。');
      });
      return;
    }
    if (proposal.action !== 'new' && (proposal.action !== 'attach' || !proposal.taskId?.trim()))
      throw new Error('A complete routing destination is required before registering work');
    this.registerWork(info, revision, () => {
      if (
        o.information.get(id)?.status !== 'received' ||
        (o.information.get(id)?.routeRevision ?? 1) !== revision
      )
        return;
      o.learning.suggestDecision(info, proposal);
      if (proposal.action === 'attach' && proposal.taskId) {
        const taskInput = o.tasks.addInput(proposal.taskId, info.principal, info.id, info.text, {
          role: 'work',
          workerInstruction: proposal.workerInstruction,
          routeRevision: revision,
          parentInformationId: info.parentInformationId,
          deliveryIntent: proposal.deliveryIntent,
          resultDelivery: info.kind === 'message' ? proposal.resultDelivery : undefined,
        });
        o.learning.linkDecisionContext?.(proposal.taskId, proposal.contextDeliveryIds ?? []);
        o.information.bind(info.id, proposal.taskId, {
          reason: proposal.reason,
          inputId: taskInput.id,
          deliveryIntent: taskInput.deliveryIntent,
        });
        if (revision === 1)
          for (const original of context.originals ?? (context.original ? [context.original] : []))
            if (!original.taskId || original.taskId === proposal.taskId)
              o.information.bind(original.id, proposal.taskId);
        this.recordDecision(info, proposal, proposal.taskId);
        o.feedback?.resolve(`information:${id}:routing`, '消息已完成归属判断，继续交给 Worker 处理。');
        this.deliverReferences(info);
        return;
      }
      const scope = workAuthorization;
      let binding;
      let workspace;
      try {
        if (info.principal.kind === 'owner' && info.principal.verified && info.principal.id === o.identity.ownerId && info.location.kind === 'direct') {
          // Only the owner's words can select a workspace. The clarification itself may list several locations.
          const locationRequest = [...context.originals ?? [],o.information.get(id)].map(message=>message.text).join('\n');
          const selectionReply = context.original ? o.information.get(id).text : undefined;
          workspace = (selectionReply && o.ownerWorkspace?.select('工作区 '+selectionReply))
            || o.ownerWorkspace?.select(locationRequest);
        }
        binding = o.workerSelection.select(info.principal, scope, {
          complexity: proposal.complexity,
          workspaceNodeId: workspace?.workspace.nodeId,
        });
      } catch (error) {
        if (!(error instanceof WorkspaceError)) throw error;
        const question=o.information.requestClarification(id,error.message);
        o.operations.enqueue('information.ask',{clarificationId:question.id},'clarification:'+question.id);
        return;
      }
      const task = o.tasks.create({
        principal: info.principal,
        ...binding,
        title: proposal.title,
        ...(workspace && {workspaceRequest:{id:workspace.workspace.id,reason:workspace.reason}}),
        informationId: info.id,
        threadId: info.threadId,
        text: info.text,
        routing: {
          role: 'work',
          workerInstruction: proposal.workerInstruction,
          routeRevision: revision,
          parentInformationId: info.parentInformationId,
          deliveryIntent: proposal.deliveryIntent,
          resultDelivery: info.kind === 'message' ? proposal.resultDelivery : undefined,
        },
      });
      o.learning.linkDecisionContext?.(task.id, proposal.contextDeliveryIds ?? []);
      o.information.bind(info.id, task.id, {
        reason: proposal.reason,
        deliveryIntent: proposal.deliveryIntent,
      });
      if (revision === 1)
        for (const original of context.originals ?? (context.original ? [context.original] : []))
          if (!original.taskId || original.taskId === task.id) o.information.bind(original.id, task.id);
      this.recordDecision(info, proposal, task.id);
      o.feedback?.resolve(`information:${id}:routing`, '消息已完成归属判断，继续交给 Worker 处理。');
      this.deliverReferences(info);
    });
  }

  private registerWork(info: Information, revision: number, work: () => void): void {
    const o = this.options;
    try {
      o.uow.run(work);
    } catch (error) {
      if (!(error instanceof TaskRequestDeniedError)) throw error;
      o.uow.run(() => {
        const current = o.information.get(info.id);
        if (current.status !== 'received' || (current.routeRevision ?? 1) !== revision) return;
        if (current.principal.kind === 'human' && current.sourceRef.kind === 'authenticated-communication' &&
            current.sourceId === current.sourceRef.id && current.kind === 'message') {
            const reply = o.information.recordConversationReply(current.id, error.message, error.requesterMessage);
          o.notifyConversationReply?.(reply);
        } else o.information.recordDisposition(current.id, 'ignore', error.message);
        o.onRouting?.({ informationId: current.id, kind: 'denied', reason: error.message });
        o.feedback?.resolve(`information:${current.id}:routing`, '已按当前策略处理这条请求。');
      });
    }
  }
  private reportHandoffLimit(info: Information): void {
    this.options.feedback?.report({
      key: `information:${info.id}:routing`,
      source: 'information',
      code: 'INFORMATION_HANDOFF_LIMIT',
      state: 'waiting',
      severity: 'warning',
      informationId: info.id,
      audience: 'both',
      requiresAction: true,
      message: '这条信息已多次被整条交回，自动重新派工已暂停。',
      impact: '原信息和交接记录已保留；尚未找到持续负责的 Worker，系统不会继续反复新建任务。',
      next: '请明确这条信息应如何处理，或检查后显式重试。其它工作会继续。',
    });
  }
  private recordDecision(info: Information, proposal: DecisionProposal, taskId: string): void {
    this.options.onRouting?.({
      informationId: info.id,
      taskId,
      kind: 'assigned',
      reason: proposal.reason,
      details: {
        routeRevision: info.routeRevision ?? 1,
        ...(proposal.action === 'new' && proposal.complexity && { complexity: proposal.complexity }),
        taskHistoryReads: proposal.taskHistoryReads ?? [],
        deliveryIntent: proposal.deliveryIntent,
        ...(proposal.resultDelivery && info.kind === 'message'
          ? { resultDelivery: proposal.resultDelivery }
          : {}),
      },
    });
  }
  private deliverReferences(info: Information): void {
    const targets = this.options.information.referenceDeliveries(info.id, (check) => {
      const key = `reference-policy:${check.subscriptionId}`;
      if (check.valid) {
        this.options.feedback?.resolve(
          key,
          '参考订阅的投递配置已恢复有效；实际分发仍按目标任务和执行状态处理。',
        );
        return;
      }
      this.options.feedback?.report({
        key,
        source: 'information',
        code: 'REFERENCE_DELIVERY_POLICY_INVALID',
        state: 'waiting',
        severity: 'warning',
        taskId: check.taskId,
        audience: 'owner',
        message: '一项参考订阅的投递配置无效，本次未通过这项订阅分发。',
        impact: '主要归属和其它有效分发继续；这项参考订阅不能证明接收者已经知情。',
        next: '请检查这项参考订阅的投递配置；系统不会猜测替代模式或因此唤醒 Worker。',
        requiresAction: true,
      });
      this.options.onRouting?.({
        informationId: info.id,
        taskId: check.taskId,
        kind: 'reference_failed',
        reason: 'Stored reference delivery policy is invalid',
        details: { subscriptionId: check.subscriptionId },
      });
    });
    for (const { task, deliveryIntent } of targets)
      if (task.id !== this.options.information.get(info.id).taskId) {
        try {
          this.registerReference(
            task.id,
            { informationId: info.id },
            'Authorized reference subscription',
            false,
            deliveryIntent,
            false,
          );
        } catch (error) {
          this.options.feedback?.report({
            key: `reference:${info.id}:${task.id}`,
            source: 'information',
            code: 'REFERENCE_DISTRIBUTION_FAILED',
            state: 'failed',
            severity: 'warning',
            informationId: info.id,
            taskId: task.id,
            audience: 'owner',
            message: '一份参考信息未能登记给目标工作。',
            impact: '主要工作仍会继续，但该接收者没有收到这份参考，不能假定它已经知情。',
            next: '请检查参考关系和目标工作；问题解决后可以重新提供这份参考。',
            requiresAction: true,
          });
          this.options.onRouting?.({
            informationId: info.id,
            taskId: task.id,
            kind: 'reference_failed',
            reason: error instanceof Error ? error.message : 'Reference target is unavailable',
          });
        }
      }
  }
  async ask(id: string): Promise<void> {
    const record = this.options.information.getClarification(id);
    if (record.state !== 'pending') return;
    if (!this.options.clarificationDelivery) throw new Error('Clarification delivery is unavailable');
    await this.options.clarificationDelivery.send(record, this.options.information.get(record.informationId));
  }
}

/** Reads authorized context and keeps the source and content identity of each document. */
export class ConnectorContextReader implements ContextReader {
  constructor(
    private connector: ContextConnector,
    private identity: Identity,
    private onRead?: (document: ContextDocument, resource: string) => void,
  ) {}
  async read(resource: string, authorization: AuthorizationScope): Promise<ContextDocument> {
    const text = /^https?:\/\//.test(resource)
      ? await this.connector.http(resource, authorization)
      : await this.connector.read(resource.replace(/^files:inbox\/?/, ''), authorization);
    const id = createHash('sha256').update(resource).update(text).digest('hex');
    const document = {
      id,
      text,
      sourceRef: {
        id,
        actorId: this.identity.agentId,
        occurredAt: new Date().toISOString(),
        kind: `connector:${resource}`,
      },
    };
    this.onRead?.(document, resource);
    return document;
  }
  async query(query: string, authorization: AuthorizationScope): Promise<ContextDocument[]> {
    if (/^https?:\/\//.test(query)) return [await this.read(query, authorization)];
    const documents: ContextDocument[] = [];
    for await (const entry of this.scanFiles(query, authorization, 50)) {
      if (entry.document) documents.push(entry.document);
      if (documents.length === 8) break;
    }
    return documents;
  }
  async *scanFiles(
    query: string,
    authorization: AuthorizationScope,
    limit = Infinity,
  ): AsyncGenerator<{ resource: string; document?: ContextDocument; unreadable?: true }> {
    const paths = await this.connector.list('.', authorization, limit);
    const needle = query.toLocaleLowerCase();
    for (const path of paths) {
      if (path.endsWith('/')) continue;
      const resource = 'files:inbox/' + path;
      try {
        const document = await this.read(resource, authorization);
        yield {
          resource,
          document:
            !needle || (path + '\n' + document.text).toLocaleLowerCase().includes(needle)
              ? document
              : undefined,
        };
      } catch {
        yield { resource, unreadable: true };
      }
    }
  }
}
