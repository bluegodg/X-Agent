import type { AuthorizationScope, Clock, IdGenerator, Identity, Principal, SourceRef } from '../shared/ports.js';
import type { CalendarSchedule } from '../shared/calendar.js';
import type { Information, TaskSummary } from '../information/types.js';
import { isPrivateOwnerMessage } from '../information/types.js';
import type { AgendaGoal, AgendaGoalInput, AgendaFeedback } from '../coordinator/agenda.js';
import type { AcceptanceCriterion, ResultDelivery } from '../tasks/types.js';
import { canAcceptWorkInput } from '../tasks/index.js';
import { resolveInputDelivery, type InputDeliveryIntent } from '../shared/input-delivery.js';
import type { PolicyDecision, WorkRelationship } from '../policy/index.js';

export interface ContextDocument {
  id: string;
  text: string;
  sourceRef: SourceRef;
}
export interface ContextReader {
  read(resource: string, authorization: AuthorizationScope): Promise<ContextDocument>;
  query(query: string, authorization: AuthorizationScope): Promise<ContextDocument[]>;
}
export interface LearningSuggestion {
  text: string;
  subjectId: string;
  sourceRefs: SourceRef[];
  key?: string;
}
export type TaskHistorySection = 'overview' | 'inputs' | 'reports' | 'decisions' | 'routing' | 'activity';
export interface TaskHistoryEntry {
  id: string;
  kind: 'request' | 'input' | 'report' | 'decision' | 'routing' | 'activity';
  at: string;
  text: string;
  actorId?: string;
  informationId?: string;
}
export interface TaskHistoryReadReference {
  id: string;
  operation: 'query' | 'read';
  taskIds: string[];
  query?: string;
  taskId?: string;
  section?: TaskHistorySection;
  offset: number;
  limit: number;
  at: string;
  contentHash?: string;
  taskRevisions?: Array<{ taskId: string; revision: number }>;
}
export interface TaskHistoryAccess {
  principal: Principal;
  information: Information;
}
export interface TaskHistoryQueryResult {
  tasks: TaskSummary[];
  attachableTaskIds: string[];
  offset: number;
  limit: number;
  total: number;
  reference: TaskHistoryReadReference;
}
export interface TaskHistoryPage {
  task: TaskSummary;
  attachable: boolean;
  originalRequest?: TaskHistoryEntry;
  section: TaskHistorySection;
  entries: TaskHistoryEntry[];
  offset: number;
  limit: number;
  total: number;
  reference: TaskHistoryReadReference;
}
/** Business history is scoped to the original sender and audience, never to the Router's own identity. */
export interface TaskHistoryReader {
  query(
    input: TaskHistoryAccess & { query: string; offset?: number; limit?: number },
  ): Promise<TaskHistoryQueryResult>;
  readHistory(
    input: TaskHistoryAccess & {
      taskId: string;
      section?: TaskHistorySection;
      offset?: number;
      limit?: number;
    },
  ): Promise<TaskHistoryPage>;
}
/** Unknown and unreadable targets share one public result; infrastructure failures remain retryable errors. */
export class TaskHistoryUnavailableError extends Error {
  constructor() {
    super('Task history is unavailable to this caller');
    this.name = 'TaskHistoryUnavailableError';
  }
}
export interface RecurringScheduleProposal {
  action: 'schedule_recurring';
  schedule: CalendarSchedule;
  instruction: string;
  reason: string;
}
export interface AgentManagementProposal {
  action: 'manage_agents';
  changes: Record<string, unknown>[];
  reason: string;
}
export type OwnerAgendaChange =
  | { kind:'record'; goal:AgendaGoalInput }
  | { kind:'feedback'; goalId:string; revision:number; feedback:AgendaFeedback };
export interface OwnerAgendaProposal { action:'update_agenda'; change:OwnerAgendaChange; reason:string }
export interface OwnerAgendaAccess {
  inspect(offset:number):unknown;
  prepare(input:Record<string,unknown>):OwnerAgendaChange;
}
export type QuotedAgendaGoal = Pick<AgendaGoal, 'id' | 'title' | 'revision' | 'status'>;
/** Prepared changes carry application-owned settings. The routing model cannot commit them. */
export interface OwnerAgentManagement {
  inspect(input: Record<string, unknown>): Promise<unknown>;
  prepareChange(input: Record<string, unknown>): Record<string, unknown>;
}
export interface DecisionProposal {
  action: 'new' | 'attach' | 'worker_status' | 'reply' | 'silent' | 'reference' | 'schedule_recurring' | 'manage_agents' | 'update_agenda';
  change?: OwnerAgendaChange;
  changes?: AgentManagementProposal['changes'];
  schedule?: CalendarSchedule;
  instruction?: string;
  /** Recipient-facing text for a conversational or management answer. */
  text?: string;
  reason: string;
  title?: string;
  complexity?: 'ordinary' | 'complex';
  /** Optional delegation guidance, kept alongside the human requester's original words. */
  workerInstruction?: string;
  taskId?: string;
  goal?: string;
  criteria?: AcceptanceCriterion[];
  questions?: string[];
  learningSuggestions?: LearningSuggestion[];
  /** Trusted application metadata, overwritten from actual recall results after model completion. */
  contextDeliveryIds?: string[];
  /** Trusted records of actual history reads; model-provided values are overwritten. */
  taskHistoryReads?: TaskHistoryReadReference[];
  deliveryIntent?: InputDeliveryIntent;
  resultDelivery?: ResultDelivery;
}
export interface WorkerStatusFilter {
  taskId?: string;
  workerId?: string;
  offset?: number;
  limit?: number;
}
export type WorkerRoutingProposal = Omit<DecisionProposal, 'action'> & { action: 'new' | 'attach' };
interface WorkerStatusAnswer {
  text: string;
  reason: string;
}
export type ConversationAnswer = { action: 'reply'; text: string; reason: string } | { action: 'silent'; reason: string } | RecurringScheduleProposal | AgentManagementProposal | OwnerAgendaProposal;
export interface RequesterAccess {
  relationship: WorkRelationship;
  taskIntake?: PolicyDecision['outcome'];
  readScopes: string[];
  writeScopes: string[];
}
const externalWorkerScope = '这是外部委托。使用来信、本任务工作目录和已明确配发的材料。不要到父目录、其他任务、用户目录或主人私有记忆里找背景，也不要替对方操作机器上的其他进程。现有材料足够就直接办理；只有缺少完成请求所必需的材料才向请求者提问。';
const groupOwnerScope = '这是主人在群里交代的工作，答复会发到原群。使用本次来信和可向全群公开的材料；无需补充就直接交付。不要为找背景去查主人的私人记忆或浏览其他目录。';
export type RoutingConversation = ({ kind: 'direct' } | {
  kind: 'group';
  group: { mentionedSelf: boolean; repliedToSelf: boolean; senderName?: string };
}) & {
  ownerQuote?: { agendaGoal?: QuotedAgendaGoal };
  recentReplies?: string[];
  scheduledWork?: {
    occurrenceAt: string; timeZone: string; weekStartDate: string; weekEndDate: string;
    openCount: number; pendingDecisionCount: number; followupCount: number; weekFollowupCount: number;
    openWork: { id: string; title: string; status: string; updatedAt: string }[];
    pendingDecisions: { taskId: string; question: string }[];
    followups: { taskId: string; text: string; dueAt?: string; inWeek: boolean }[];
  };
};
/** Verified conversational inputs may be answered in their original audience. */
export function routingConversation(
  info: Information,
  identity: Identity,
  group?: Extract<RoutingConversation, { kind: 'group' }>['group'],
): RoutingConversation | undefined {
  if ((info.kind !== 'message' && !info.calendarOrigin) || !info.principal.verified || info.principal.id !== info.actorId ||
      info.taskRef || info.clarificationRef || info.followup || info.deliveryIntent || info.correlationIds.length ||
      info.resourceRefs.length || info.parentInformationId || info.excludedTaskIds?.length) return;
  if (isPrivateOwnerMessage(info, identity)) {
    if (!info.replyTo || info.sourceRef.kind === 'authenticated-communication') return { kind: 'direct' };
    return;
  }
  if (info.principal.kind !== 'human' || info.actorId === identity.ownerId ||
      info.sourceRef.kind !== 'authenticated-communication' || info.sourceRef.actorId !== info.actorId) return;
  if (group && info.location.kind === 'group') return { kind: 'group', group };
  if (info.location.kind === 'direct' && [...info.location.audienceIds, ...info.location.targetIds]
      .every(id => id === info.actorId || id === identity.agentId)) return { kind: 'direct' };
}
export interface RoutingCorrection {
  code: 'INVALID_ROUTING_PROPOSAL' | 'ATTACH_TARGET_REQUIRED' | 'ATTACH_TARGET_UNAVAILABLE';
  message: string;
  previousProposal?: Pick<DecisionProposal, 'action' | 'reason' | 'taskId'>;
}
/** A model contract error can be corrected in R; it is never permission to create a different Task. */
export class RoutingProposalError extends Error {
  constructor(
    readonly code: RoutingCorrection['code'],
    message: string,
    readonly previousProposal?: RoutingCorrection['previousProposal'],
  ) {
    super(message);
    this.name = 'RoutingProposalError';
  }
}
export interface DecisionTools {
  agenda?: OwnerAgendaAccess;
  agentManagement?: OwnerAgentManagement;
  readWorkerStatus?(filter: WorkerStatusFilter): Promise<unknown>;
  readContext(resource: string): Promise<ContextDocument>;
  queryContext(query: string): Promise<ContextDocument[]>;
  recall(query: string, purpose: string): Promise<unknown>;
  findTasks(query: string): Promise<TaskHistoryQueryResult>;
  readTaskHistory(
    taskId: string,
    section?: TaskHistorySection,
    offset?: number,
    limit?: number,
  ): Promise<TaskHistoryPage>;
}
export interface DecisionModel {
  decide(
    input: {
      information: Information;
      candidates: TaskSummary[];
      subscribedTaskId?: string;
      contextId: string;
      correction?: RoutingCorrection;
      conversation?: RoutingConversation;
      scheduleRequestTime?: string;
      requesterAccess?: RequesterAccess;
    },
    tools: DecisionTools,
  ): Promise<DecisionProposal>;
  delivery?(
    input: {
      information: Information;
      task: TaskSummary;
      contextId: string;
      fixedTiming?: InputDeliveryIntent['timing'];
      conversation?: RoutingConversation;
      scheduleRequestTime?: string;
      requesterAccess?: RequesterAccess;
      correction?: RoutingCorrection;
    },
    tools: DecisionTools,
  ): Promise<Partial<InputDeliveryIntent> & Pick<DecisionProposal, 'resultDelivery' | 'workerInstruction'> & {
    workerStatusAnswer?: WorkerStatusAnswer;
    conversationAnswer?: ConversationAnswer;
  }>;
}
export interface DecisionMemoryPort {
  recall(input: {
    requesterId: string;
    contextId: string;
    authorization: AuthorizationScope;
    query: string;
    purpose: string;
  }): Promise<unknown>;
}

function privateCorrespondence(information: Information): boolean {
  return (
    information.kind === 'message' &&
    information.location.kind === 'direct' &&
    information.principal.verified &&
    information.principal.kind === 'human' &&
    information.sourceRef.kind === 'authenticated-communication'
  );
}

/** R proposes; readonly capabilities prevent it from silently taking T's decisions. */
export class DecisionService {
  constructor(
    private readonly options: {
      model: DecisionModel;
      context: ContextReader;
      memory: DecisionMemoryPort;
      identity: Identity;
      ids: IdGenerator;
      taskHistory?: TaskHistoryReader;
      workRelationship?(principal: Principal, informationId: string): WorkRelationship | undefined;
      taskIntake?(principal: Principal, relationship: WorkRelationship): PolicyDecision['outcome'];
      readWorkerStatus?(filter: WorkerStatusFilter): unknown;
      ownerAgentManagement?(): OwnerAgentManagement;
      ownerAgenda?(goal?: QuotedAgendaGoal): OwnerAgendaAccess;
      canScheduleRecurring?(information: Information): boolean;
      clock?: Clock;
      /** false is a reliable idle observation; unknown remains a real Router decision. */
      executionBusy?(taskId: string): boolean | undefined;
    },
  ) {}
  canAnswerWorkerStatus(info: Information): boolean {
    return Boolean(this.options.readWorkerStatus && isPrivateOwnerMessage(info, this.options.identity) &&
      !info.taskRef && !info.replyTo && !info.followup && !info.deliveryIntent && !info.parentInformationId && !info.clarificationRef);
  }
  async propose(
    information: Information,
    candidates: TaskSummary[],
    authorization: AuthorizationScope,
    conversation?: RoutingConversation,
  ): Promise<DecisionProposal> {
    return this.evaluate(information, candidates, authorization,
      (input, tools) => this.options.model.decide(input, tools), this.canAnswerWorkerStatus(information), conversation);
  }
  async assessSubscribedObservation(information: Information, target: TaskSummary, authorization: AuthorizationScope) {
    // The subscription already owns work. Cognition decides whether this change calls for work at all.
    return this.evaluate(information,[target],authorization,async (input,tools) => {
      const disposition = await this.options.model.decide({...input,subscribedTaskId:target.id},tools);
      if (disposition.action === 'silent') return disposition;
      if (disposition.action === 'reference') return {...disposition,taskId:target.id};
      if (disposition.action === 'new' || (disposition.action === 'attach' && disposition.taskId === target.id))
        return {...disposition,action:'attach',taskId:target.id};
      throw new RoutingProposalError('INVALID_ROUTING_PROPOSAL','Assess this change for its subscribed task, as work, reference or silent.');
    });
  }
  async delivery(
    information: Information,
    task: TaskSummary,
    authorization: AuthorizationScope,
    conversation?: RoutingConversation,
  ): Promise<{
    deliveryIntent: InputDeliveryIntent;
    resultDelivery?: ResultDelivery;
    workerInstruction?: string;
    workerStatusAnswer?: WorkerStatusAnswer;
    conversationAnswer?: ConversationAnswer;
    contextDeliveryIds: string[];
    taskHistoryReads: TaskHistoryReadReference[];
  }> {
    const idle = this.options.executionBusy?.(task.id) === false;
    const humanRequest = this.options.workRelationship?.(information.principal, information.id);
    const externalHuman = humanRequest === 'contact' || humanRequest === 'noncontact';
    const ownerStatus = this.canAnswerWorkerStatus(information);
    const fixedIntent =
      idle || information.deliveryIntent || ((ownerStatus || conversation || externalHuman) && task.executionKind === 'external')
        ? resolveInputDelivery('work', information.deliveryIntent) : undefined;
    if (task.executionKind === 'external' && !fixedIntent)
      return {
        deliveryIntent: resolveInputDelivery('work', {
          reason: 'External peer receives ordinary supplemental messages and owns native scheduling',
        }),
        contextDeliveryIds: [],
        taskHistoryReads: [],
      };
    if (
      (fixedIntent && !privateCorrespondence(information) && !ownerStatus && !conversation && !externalHuman) ||
      information.kind === 'observation' ||
      (task.executionKind === 'external' && !ownerStatus && !conversation && !externalHuman) ||
      !this.options.model.delivery
    )
      return {
        deliveryIntent: resolveInputDelivery('work', information.deliveryIntent),
        contextDeliveryIds: [],
        taskHistoryReads: [],
      };
    const proposal = await this.evaluate(information, [task], authorization, async (input, tools) => {
      const visible = input.candidates.find((candidate) => candidate.id === task.id);
      if (!visible && externalHuman && information.sourceRef.kind === 'authenticated-communication' &&
          information.sourceId === information.sourceRef.id && !information.parentInformationId)
        return { action: 'reply', reason: 'The original sender has no readable work target',
          text: '我无法按这条消息继续办理原来的委托。' };
      if (!visible)
        return { action: 'new', reason: 'No readable target context; retain the default work timing' };
      const intent = await this.options.model.delivery!(
        {
          information,
          task: visible,
          contextId: input.contextId,
          ...(fixedIntent && { fixedTiming: fixedIntent.timing }),
          ...(input.conversation && { conversation: input.conversation }),
          ...(input.scheduleRequestTime && { scheduleRequestTime: input.scheduleRequestTime }),
          ...(input.requesterAccess && { requesterAccess: input.requesterAccess }),
          ...(input.correction && { correction: input.correction }),
        },
        tools,
      );
      if (intent.workerStatusAnswer) return { action: 'worker_status', ...intent.workerStatusAnswer };
      if (intent.conversationAnswer) return intent.conversationAnswer;
      return {
        action: 'attach',
        taskId: task.id,
        reason: 'Prepare delivery to the established work owner',
        deliveryIntent: fixedIntent ?? resolveInputDelivery('work', { ...intent, source: 'router' }),
        resultDelivery: intent.resultDelivery,
        workerInstruction: intent.workerInstruction,
      };
    }, ownerStatus, conversation);
    return {
      deliveryIntent: fixedIntent ?? proposal.deliveryIntent ?? resolveInputDelivery('work'),
      ...(proposal.action === 'worker_status' && { workerStatusAnswer: { text: proposal.text!, reason: proposal.reason } }),
      ...(proposal.action === 'reply' && { conversationAnswer: { action: 'reply', text: proposal.text!, reason: proposal.reason } }),
      ...(proposal.action === 'silent' && { conversationAnswer: { action: 'silent', reason: proposal.reason } }),
      ...(proposal.action === 'manage_agents' && proposal.changes && {
        conversationAnswer: { action: 'manage_agents', changes: proposal.changes, reason: proposal.reason },
      }),
      ...(proposal.action === 'update_agenda' && proposal.change && {
        conversationAnswer: { action:'update_agenda',change:proposal.change,reason:proposal.reason },
      }),
      ...(proposal.action === 'schedule_recurring' && proposal.schedule && proposal.instruction && {
        conversationAnswer: { action: 'schedule_recurring', schedule: proposal.schedule, instruction: proposal.instruction, reason: proposal.reason },
      }),
      resultDelivery: proposal.resultDelivery,
      ...(proposal.workerInstruction && { workerInstruction: proposal.workerInstruction }),
      contextDeliveryIds: proposal.contextDeliveryIds ?? [],
      taskHistoryReads: proposal.taskHistoryReads ?? [],
    };
  }
  private async evaluate(
    information: Information,
    candidates: TaskSummary[],
    authorization: AuthorizationScope,
    decide: DecisionModel['decide'],
    ownerStatus = false,
    conversation?: RoutingConversation,
  ): Promise<DecisionProposal> {
    if (conversation && (conversation.kind !== information.location.kind ||
      !routingConversation(information, this.options.identity, conversation.kind === 'group' ? conversation.group : undefined)))
      conversation = undefined;
    const relationship = this.options.workRelationship?.(information.principal, information.id);
    const canSchedule = conversation?.kind === 'direct' && !conversation.ownerQuote?.agendaGoal &&
      isPrivateOwnerMessage(information, this.options.identity) &&
      information.sourceRef.kind === 'authenticated-communication' &&
      this.options.canScheduleRecurring?.(information);
    const publicConversation = (!!conversation || (!!relationship && information.sourceRef.kind === 'authenticated-communication')) &&
      !isPrivateOwnerMessage(information, this.options.identity);
    const requesterAccess = relationship && { relationship, taskIntake: this.options.taskIntake?.(information.principal, relationship),
      readScopes: authorization.readScopes, writeScopes: authorization.writeScopes };
    const externalOriginal = !!relationship && relationship !== 'owner' && information.sourceRef.kind === 'authenticated-communication' &&
      information.sourceRef.id === information.sourceId && !information.parentInformationId;
    let contextId = this.options.ids.next();
    const contextDeliveryIds = new Set<string>();
    const taskHistoryReads: TaskHistoryReadReference[] = [];
    const excluded = new Set(
      (information as Information & { excludedTaskIds?: string[] }).excludedTaskIds ?? [],
    );
    const initialCandidates = candidates.filter((task) => !excluded.has(task.id) && canAcceptWorkInput(task) &&
      (!publicConversation || task.threadId === information.threadId));
    const knownTasks = new Map<string, TaskSummary>();
    if (!publicConversation && information.principal.verified && information.principal.id === this.options.identity.ownerId)
      for (const task of initialCandidates) knownTasks.set(task.id, task);
    else if (this.options.taskHistory) {
      for (const task of initialCandidates) {
        try {
          const view = await this.options.taskHistory.readHistory({
            taskId: task.id,
            section: 'overview',
            offset: 0,
            limit: 8,
            principal: information.principal,
            information,
          });
          if (view.task.id !== task.id) continue;
          taskHistoryReads.push(view.reference);
          if (view.attachable && canAcceptWorkInput(view.task)) knownTasks.set(task.id, view.task);
        } catch (error) {
          if (!(error instanceof TaskHistoryUnavailableError)) throw error;
          // A right to contribute input never grants a private canonical goal or history to R.
        }
      }
    }
    const ownerChat = conversation?.kind === 'direct' && information.kind === 'message' &&
      isPrivateOwnerMessage(information, this.options.identity);
    const directInstruction = ownerChat && !information.replyTo && !conversation?.ownerQuote;
    const quotedGoal = ownerChat ? conversation?.ownerQuote?.agendaGoal : undefined;
    const management = directInstruction ? this.options.ownerAgentManagement?.() : undefined;
    const agenda = directInstruction || quotedGoal ? this.options.ownerAgenda?.(quotedGoal) : undefined;
    let usedManagement = false;
    let statusRead = false;
    let statusReadFailure: { error: unknown } | undefined;
    const tools: DecisionTools = {
      ...(agenda && {agenda}),
      ...(management && { agentManagement: {
        inspect: (input) => { usedManagement = true; return management.inspect(input); },
        prepareChange: (input) => {
          usedManagement = true;
          return management.prepareChange(input);
        },
      } }),
      ...(ownerStatus && {
        readWorkerStatus: async (filter: WorkerStatusFilter) => {
          try {
            const result = await this.options.readWorkerStatus!(filter);
            statusRead = true;
            return result;
          } catch (error) {
            statusReadFailure = { error };
            throw error;
          }
        },
      }),
      findTasks: async (query) => {
        if (!this.options.taskHistory) throw new Error('Task history is unavailable');
        const result = await this.options.taskHistory.query({
          query,
          principal: information.principal,
          information,
        });
        const tasks = result.tasks.filter((task) => !excluded.has(task.id));
        const attachableTaskIds = tasks
          .filter((task) => result.attachableTaskIds.includes(task.id) && canAcceptWorkInput(task))
          .map((task) => task.id);
        for (const task of tasks)
          if (attachableTaskIds.includes(task.id)) knownTasks.set(task.id, task);
          else knownTasks.delete(task.id);
        const reference = { ...result.reference, taskIds: tasks.map((task) => task.id) };
        taskHistoryReads.push(reference);
        return {
          ...result,
          tasks,
          attachableTaskIds,
          reference,
        };
      },
      readTaskHistory: async (taskId, section, offset, limit) => {
        if (!this.options.taskHistory) throw new Error('Task history is unavailable');
        const result = await this.options.taskHistory.readHistory({
          taskId,
          section,
          offset,
          limit,
          principal: information.principal,
          information,
        });
        if (result.task.id !== taskId) throw new Error('Task history response belongs to another Task');
        const attachable = result.attachable && !excluded.has(taskId) && canAcceptWorkInput(result.task);
        if (attachable) knownTasks.set(result.task.id, result.task);
        else knownTasks.delete(result.task.id);
        taskHistoryReads.push(result.reference);
        return { ...result, attachable };
      },
      readContext: (resource) => this.options.context.read(resource, authorization),
      queryContext: (query) => this.options.context.query(query, authorization),
      recall: async (query, purpose) => {
        const result = await this.options.memory.recall({
          requesterId: this.options.identity.agentId,
          contextId,
          authorization,
          query,
          purpose,
        });
        if (
          result &&
          typeof result === 'object' &&
          'deliveryId' in result &&
          typeof result.deliveryId === 'string'
        )
          contextDeliveryIds.add(result.deliveryId);
        return result;
      },
    };
    let correction: RoutingCorrection | undefined;
    // One immediate correction keeps normal traffic at one routing request. The durable
    // operation runner owns any later retry/backoff and its public failure boundary.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const proposal = await decide(
          {
            information,
            candidates: [...knownTasks.values()],
            contextId,
            ...(correction ? { correction } : {}),
            ...(conversation && { conversation }),
            ...(canSchedule && { scheduleRequestTime: this.options.clock?.now() ?? information.createdAt }),
            ...(requesterAccess && { requesterAccess }),
          },
          tools,
        );
        if (statusReadFailure) throw statusReadFailure.error;
        if (information.kind === 'observation' && information.watchOrigin && information.principal.verified &&
            information.principal.id === this.options.identity.ownerId && information.sourceRef.actorId === this.options.identity.agentId &&
            proposal?.reason?.trim()) {
          if (proposal.action === 'silent') return {action:'silent',reason:proposal.reason};
          if (proposal.action === 'reference' && (!proposal.taskId || knownTasks.has(proposal.taskId)))
            return {action:'reference',taskId:proposal.taskId,reason:proposal.reason};
        }
        // The adapter returns the actual tool decision, including when it replays a completed Router turn.
        if (management && proposal?.action === 'manage_agents' && proposal.changes?.length)
          return proposal;
        if (agenda && proposal?.action === 'update_agenda' && proposal.change &&
            (!quotedGoal || (proposal.change.kind === 'feedback' && proposal.change.goalId === quotedGoal.id))) return proposal;
        if (canSchedule && proposal?.action === 'schedule_recurring' && proposal.schedule && proposal.instruction?.trim() && proposal.reason?.trim())
          return { action: 'schedule_recurring', schedule: proposal.schedule, instruction: proposal.instruction.trim(), reason: proposal.reason };
        if (proposal?.action === 'worker_status' && statusRead && proposal.text?.trim() && proposal.reason?.trim())
          return { action: 'worker_status', text: proposal.text.trim(), reason: proposal.reason };
        if ((conversation || externalOriginal) && !statusRead && proposal?.reason?.trim()) {
          if (proposal.action === 'reply' && proposal.text?.trim())
            return { action: 'reply', text: proposal.text.trim(), reason: proposal.reason.trim() };
          if (conversation && !usedManagement && proposal.action === 'silent')
            return { action: 'silent', reason: proposal.reason.trim() };
        }
        if (
          !proposal ||
          statusRead || usedManagement ||
          typeof proposal.reason !== 'string' ||
          !proposal.reason.trim() ||
          !['new', 'attach'].includes(proposal.action)
        )
          throw new RoutingProposalError(
            'INVALID_ROUTING_PROPOSAL',
            ownerStatus
              ? 'For a Worker status question call read_worker_status in this turn and answer with worker_status, text and reason. After this read, do not delegate. For ordinary work choose new or attach.'
              : 'Decision model returned an invalid proposal',
          );
        if (proposal.action === 'attach') {
          if (typeof proposal.taskId !== 'string' || !proposal.taskId.trim())
            throw new RoutingProposalError(
              'ATTACH_TARGET_REQUIRED',
              'attach requires a complete taskId field; a target mentioned only in reason cannot be executed',
              proposal,
            );
          const id = proposal.taskId;
          if (!excluded.has(id) && (!publicConversation || knownTasks.has(id)) && this.options.taskHistory) {
            try {
              // A remembered ID is a useful proposal, not a grant. Recheck with the
              // original caller and audience; the model need not perform a redundant read.
              const current = await this.options.taskHistory.readHistory({
                taskId: id,
                section: 'overview',
                offset: 0,
                limit: 1,
                principal: information.principal,
                information,
              });
              if (current.task.id !== id) throw new Error('Task history response belongs to another Task');
              taskHistoryReads.push(current.reference);
              if (current.attachable && canAcceptWorkInput(current.task)) knownTasks.set(id, current.task);
              else knownTasks.delete(id);
            } catch (error) {
              if (!(error instanceof TaskHistoryUnavailableError)) throw error;
              knownTasks.delete(id);
            }
          }
          if (excluded.has(id) || !knownTasks.has(id))
            throw new RoutingProposalError(
              'ATTACH_TARGET_UNAVAILABLE',
              'The proposed taskId is unavailable for this information. Check current readable tasks or explicitly choose new when the work is genuinely independent.',
              proposal,
            );
        }
        const deliveryIntent = resolveInputDelivery(
          'work',
          information.deliveryIntent ??
            (proposal.deliveryIntent ? { ...proposal.deliveryIntent, source: 'router' } : undefined),
        );
        const { workerInstruction, ...routing } = proposal;
        const humanMessage = information.kind === 'message' && information.location.kind !== 'environment' &&
          information.principal.verified && ['owner', 'human'].includes(information.principal.kind);
        const directions = humanMessage ? workerInstruction?.trim() : undefined;
        const instruction = [
          directions && directions !== information.text.trim() ? directions : undefined,
          humanMessage && (relationship === 'contact' || relationship === 'noncontact') ? externalWorkerScope : undefined,
          humanMessage && relationship === 'owner' && information.location.kind === 'group' ? groupOwnerScope : undefined,
        ].filter(Boolean).join('\n');
        return {
          ...routing,
          ...(instruction && { workerInstruction: instruction }),
          action: proposal.action,
          contextDeliveryIds: [...contextDeliveryIds],
          taskHistoryReads,
          deliveryIntent,
        };
      } catch (error) {
        if (!(error instanceof RoutingProposalError) || attempt === 1) throw error;
        correction = {
          code: error.code,
          message: error.message,
          ...(error.previousProposal
            ? {
                previousProposal: {
                  action: error.previousProposal.action,
                  reason: error.previousProposal.reason,
                  ...(error.previousProposal.taskId ? { taskId: error.previousProposal.taskId } : {}),
                },
              }
            : {}),
        };
        // The completed bad turn remains recorded. A fresh key avoids replaying its
        // cached text while continuing the same persistent coordination Session.
        contextId = `${this.options.ids.next()}:correction`;
      }
    }
    throw new Error('Routing correction did not produce a proposal');
  }
}
