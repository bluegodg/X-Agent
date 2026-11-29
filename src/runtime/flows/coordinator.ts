import { z } from 'zod';
import { routerInstructions } from '../router-instructions.js';
import type {
  CoordinatorService,
  CoordinationProposal,
  CoordinationAction,
  CoordinatorEvent,
  CoordinatorSession,
  CoordinatorTurn,
} from '../../kernel/coordinator/index.js';
import type { TaskService, TaskReportRecord, Task, TaskResult } from '../../kernel/tasks/index.js';
import type { InformationService, Information } from '../../kernel/information/index.js';
import type { MemoryItem, TaskMemoryCoordinator } from '../../kernel/memory/index.js';
import type { PolicyService } from '../../kernel/policy/index.js';
import type {
  Clock,
  IdGenerator,
  Identity,
  Principal,
  UnitOfWork,
  AuthorizationScope,
} from '../../kernel/shared/ports.js';
import type { OperationRunner } from '../../kernel/operations/index.js';
import type { RuntimeTaskHistoryReader } from './task-history.js';
import type { RuntimeMemoryFlow } from './memory.js';
import type { FeedbackSink } from '../../kernel/shared/feedback.js';
import type { NativePermissionContext, NativePermissionVerdict, NativeUiRequest } from './native-agent.js';
import { renderQqReplyText } from '../shared/qq-reply-text.js';

const common = { taskId: z.string().min(1), reason: z.string().min(1).max(2000) };
const text = z.string().trim().min(1).max(10000);
export interface ReplyReviewInput {
  taskId: string;
  assignmentId: string;
  replyKey: string;
  recipientId: string;
  source?: Information;
  requests: string[];
  verifiedOwner: boolean;
  includesCurrentOwnerRequest: boolean;
  text: string;
  files: string[];
}
const replyDecision = z.discriminatedUnion('action', [
  z.object({ action: z.literal('keep'), verbatim: z.boolean().optional() }).strict(),
  z.object({ action: z.literal('rewrite'), text: z.string().refine(value => !!value.trim()), verbatim: z.boolean().optional() }).strict(),
]);
function parseReplyDecision(output: string) {
  try {
    return replyDecision.parse(JSON.parse(output.replace(/^\s*```(?:json)?\s*/, '').replace(/\s*```\s*$/, '')));
  } catch {
    throw new Error('管家的交付审阅尚无有效结论，需要 keep 或含完整正文的 rewrite。');
  }
}
const proposal = z
  .object({
    summary: z.string().max(10000),
    actions: z
      .array(
        z.discriminatedUnion('kind', [
          z.object({ ...common, kind: z.literal('notice_owner'), text }).strict(),
          z
            .object({
              ...common,
              kind: z.literal('add_input'),
              text,
            })
            .strict(),
          z
            .object({
              ...common,
              kind: z.literal('schedule_followup'),
              text,
              dueAt: z.string().datetime(),
              decisionId: z.string().min(1).max(500).optional(),
            })
            .strict(),
          z
            .object({
              ...common,
              kind: z.literal('request_decision'),
              question: text,
            })
            .strict(),
        ]),
      )
      .max(8),
  })
  .strict();

export interface CoordinatorFlowOptions {
  feedback?: FeedbackSink;
  feedbackNotice?(id: string): unknown;
  coordinator: CoordinatorService;
  tasks: TaskService;
  information: InformationService;
  hasHumanResultDelivery(task: Task, result: TaskResult): boolean;
  operations: OperationRunner;
  history: RuntimeTaskHistoryReader;
  identity: Identity;
  owner: Principal;
  ids: IdGenerator;
  clock: Clock;
  uow: UnitOfWork;
  hash(value: string): string;
  authorization(principal: Principal, audience?: string[]): AuthorizationScope;
  policy: Pick<PolicyService, 'listRules'>;
  memoryCoordinator: Pick<TaskMemoryCoordinator, 'deliveries' | 'invalidations'>;
  memoryFlow: Pick<RuntimeMemoryFlow, 'routerRecall' | 'routerReuse'>;
  contextRead(resource: string, authorization: AuthorizationScope): Promise<unknown>;
  /** Allows custom cognition ports to own routing without silently invoking an unrelated native reviewer. */
  reviewModel?: (input: unknown) => Promise<CoordinationProposal>;
}

const important = new Set([
  'needs_recovery',
  'context_fenced',
  'result',
  'needs_input',
  'needs_decision',
  'scope_change',
  'failed',
  'waiting_device',
  'interrupted',
]);
const activeWork = new Set([
  'queued',
  'running',
  'idle',
  'waiting_input',
  'waiting_external',
  'waiting_device',
  'recoverable',
]);
export class CoordinatorFlow {
  private active?: Promise<void>;
  private closed = false;
  constructor(private readonly o: CoordinatorFlowOptions) {}

  async reviewReply(input: ReplyReviewInput): Promise<string> {
    const { source, recipientId } = input;
    const owner = recipientId === this.o.identity.ownerId;
    if (!owner && (!source?.principal.verified || source.principal.kind !== 'human' || source.principal.id !== recipientId))
      throw new Error('缺少收件人的原始请求，无法审阅这份答复。');
    const channelPeer = source?.sourceRef.actorId ?? recipientId;
    const channel = channelPeer.startsWith('im:onebot:') ? 'QQ' : channelPeer.startsWith('im:feishu:') ? '飞书'
      : source?.sourceRef.kind === 'authenticated-communication' ? '消息渠道' : '主人工作台';
    const key = 'reply-review:' + JSON.stringify([input.taskId, input.assignmentId, input.replyKey, recipientId, source?.id]);
    const result = await this.o.coordinator.run({
      kind: 'reply_review', key,
      scopeKey: source ? this.scopeKey(source) : 'owner-main',
      fingerprint: this.fingerprint(source),
      currentFingerprint: () => this.fingerprint(source),
      access: { contextId: key, principal: source?.principal ?? this.o.owner, audienceIds: source?.location.audienceIds ?? [recipientId] },
      tools: [],
      systemPrompt: routerInstructions.replyReview,
      prompt: {
        channel, audience: source?.location.kind === 'group' ? '原群' : owner ? '主人' : '私聊联系人',
        verifiedOwner: input.verifiedOwner,
        runtimeDetails: input.includesCurrentOwnerRequest ? 'only_if_owner_asks' : 'private',
        requests: input.requests, workerReport: input.text, files: input.files,
      },
      validateOutput: parseReplyDecision,
    });
    const decision = parseReplyDecision(result.text);
    const text = decision.action === 'keep' ? input.text : decision.text;
    return channel === 'QQ' && !decision.verbatim ? renderQqReplyText(text, input.files) : text;
  }

  async reviewNativePermission(
    key: string, context: NativePermissionContext, request: NativeUiRequest,
  ): Promise<NativePermissionVerdict> {
    const runReview = (correctFormat: boolean) => this.o.coordinator.run({
      scopeKey: 'owner-main',
      fingerprint: this.fingerprint(),
      currentFingerprint: () => this.fingerprint(),
      key: correctFormat ? key + ':format' : key,
      kind: 'review',
      operation: 'native_permission',
      access: { contextId: key, principal: this.o.owner, audienceIds: [this.o.identity.ownerId] },
      tools: [],
      systemPrompt: routerInstructions.nativePermission,
      prompt: { ...context, permission: request.permission, title: request.title, description: request.message,
        ...(correctFormat && { correction: '上一次输出未通过 JSON 格式校验，尚未批准任何操作。请重新核对此同一请求，完整返回且仅返回 outcome 和 reason。' }) },
    });
    const schema = z.object({
      outcome: z.enum(['approve', 'deny', 'ask_owner']),
      reason: z.string().trim().min(1).max(2000),
    }).strict();
    const readVerdict = async (correctFormat: boolean) => {
      const result = await runReview(correctFormat);
      try {
        const verdict = schema.parse(JSON.parse(result.text.replace(/^\s*```(?:json)?\s*/, '').replace(/\s*```\s*$/, '').trim()));
        return { ...verdict, turnId: result.turnId };
      } catch {
        return { turnId: result.turnId };
      }
    };
    const first = await readVerdict(false);
    if ('outcome' in first) return first;
    const correction = await readVerdict(true);
    if ('outcome' in correction) return correction;
    return { outcome: 'ask_owner', reason: '中控两次输出均未形成有效的权限决定，请主人确认本次操作。', turnId: correction.turnId };
  }

  scopeKey(information: Information): string {
    const { identity, hash } = this.o;
    const { principal, location } = information;
    if (
      principal.kind === 'owner' && principal.verified && principal.id === identity.ownerId && information.actorId === identity.ownerId &&
      location.kind !== 'group' &&
      [...location.audienceIds, ...location.targetIds].every((id) => id === identity.ownerId || id === identity.agentId)
    )
      return 'owner-main';
    return `scope:${hash(JSON.stringify([principal.id, location.kind, location.id, location.topicId ?? '', [...location.audienceIds].sort()]))}`;
  }

  fingerprint(information?: Information): string {
    const { identity, owner, authorization, coordinator, memoryCoordinator, policy, hash } = this.o;
    const principal = information?.principal ?? owner;
    const scopeKey = information ? this.scopeKey(information) : 'owner-main';
    const externalMembers = (ids: string[]) =>
      ids.filter((id) => id !== identity.ownerId && id !== identity.agentId);
    const scopedAudience = externalMembers(information?.location.audienceIds ?? []).sort();
    const {
      id: _id,
      allowedNodes: _allowedNodes,
      nativeAgent: _nativeAgent,
      ...scope
    } = authorization(principal, scopedAudience);
    const snapshot = coordinator.snapshot();
    const session = snapshot.sessions.find((entry) => entry.scopeKey === scopeKey);
    const turns = snapshot.turns.filter((turn) => turn.sessionId === session?.id);
    const contexts = new Set(turns.map((turn) => turn.access?.contextId).filter((id): id is string => !!id));
    const refs = memoryCoordinator
      .deliveries()
      .filter(
        (delivery) => delivery.role === 'router' && !!delivery.sessionId && contexts.has(delivery.sessionId),
      )
      .flatMap((delivery) => delivery.refs);
    const facts = {
      scope,
      policy: policy.listRules().filter((rule) => [principal.id, '*'].includes(rule.principalId)),
      invalidations: memoryCoordinator
        .invalidations()
        .filter(
          (entry) =>
            entry.kind !== 'update' &&
            refs.some((ref) => ref.id === entry.factId && ref.version <= entry.invalidatedVersion),
        )
        .map((entry) => [entry.id, entry.factId, entry.invalidatedVersion]),
    };
    const canonical = hash(JSON.stringify(facts));
    if (!session || session.fingerprint === canonical || scopedAudience.length < 2) return canonical;
    // Legacy generations used the first turn's original member order. Reuse only the exact current facts.
    const firstAccess = turns.find((turn) => turn.generation === session.generation && turn.access)?.access;
    if (firstAccess) {
      const allowedAudience = externalMembers(firstAccess.audienceIds);
      if (
        JSON.stringify([...allowedAudience].sort()) === JSON.stringify(scopedAudience) &&
        hash(JSON.stringify({ ...facts, scope: { ...scope, allowedAudience } })) === session.fingerprint
      )
        return session.fingerprint;
    }
    return canonical;
  }

  async prepareContext(session: CoordinatorSession, turn: CoordinatorTurn): Promise<MemoryItem[] | void> {
    if (!turn.access || session.scopeKey.startsWith('group-conversation:') || session.scopeKey.startsWith('human-conversation:')) return;
    const { coordinator, memoryCoordinator, memoryFlow, identity, authorization } = this.o;
    const turns = coordinator
      .snapshot()
      .turns.filter((entry) => entry.sessionId === session.id && entry.generation === session.generation);
    const contexts = new Set(
      turns
        .filter((entry) => entry.id !== turn.id)
        .map((entry) => entry.access?.contextId)
        .filter((id): id is string => !!id),
    );
    const inherited = new Map(
      memoryCoordinator
        .deliveries()
        .filter(
          (delivery) =>
            delivery.role === 'router' &&
            !!delivery.sessionId &&
            contexts.has(delivery.sessionId) &&
            !['denied', 'failed'].includes(delivery.status) &&
            delivery.refs.length,
        )
        .map((delivery) => [JSON.stringify(delivery.refs), delivery]),
    );
    const completedContexts = new Set(
      turns.filter((entry) => entry.state === 'completed').map((entry) => entry.access?.contextId),
    );
    const known = new Set(
      [...inherited.values()]
        .filter((delivery) => completedContexts.has(delivery.sessionId))
        .flatMap((delivery) => delivery.refs.map((ref) => `${ref.id}@${ref.version}`)),
    );
    const updates = new Map<string, MemoryItem>();
    for (const delivery of inherited.values()) {
      const refreshed = await memoryFlow.routerReuse(
        {
          requesterId: identity.agentId,
          contextId: turn.access.contextId,
          authorization: authorization(turn.access.principal, turn.access.audienceIds),
          query: delivery.query,
          purpose: 'Reuse memory in persistent coordinator Session generation',
        },
        delivery.id,
      );
      for (const item of refreshed.items)
        if (!known.has(`${item.ref.id}@${item.ref.version}`))
          updates.set(`${item.ref.id}@${item.ref.version}`, item);
    }
    return [...updates.values()];
  }

  capture(report: TaskReportRecord): void {
    if (report.stale || !important.has(report.kind)) return;
    if (
      report.kind === 'needs_recovery' &&
      [
        'idle',
        'waiting_input',
        'waiting_decision',
        'cancel_requested',
        'cancelled',
        'completed',
        'transferred',
        'failed',
      ].includes(this.o.tasks.get(report.taskId).status)
    )
      return;
    this.o.coordinator.enqueue({
      eventKey: `report:${report.id}`,
      kind: report.kind,
      taskId: report.taskId,
      reportId: report.id,
    });
  }
  review(taskId?: string) {
    if (taskId) this.o.tasks.get(taskId);
    return this.o.coordinator.enqueue({
      eventKey: `owner-review:${this.o.ids.next()}`,
      kind: 'owner_review',
      taskId,
    });
  }
  kick(): void {
    if (this.closed || this.active || (!this.o.coordinator.enabled && !this.o.reviewModel)) return;
    for (const event of this.o.coordinator.pending()) {
      const reason = this.skipReason(event);
      if (reason) this.o.coordinator.completeEvent(event.id, undefined, reason);
    }
    const events = this.o.coordinator.nextBatch();
    if (!events.length) return;
    this.active = this.process(events.map((event) => event.id))
      .catch(() => {})
      .finally(() => {
        this.active = undefined;
      });
  }
  async drain(): Promise<void> {
    await this.active;
  }
  private skipReason(event: CoordinatorEvent): string | undefined {
    if (!event.taskId || !event.reportId) return;
    const task = this.o.tasks.get(event.taskId);
    const report = this.o.tasks.reportRecords(task.id).find((record) => record.id === event.reportId);
    if (!report) return;
    const superseded = 'The source issue or execution has already been superseded.';
    if (report.stale || (report.kind === 'needs_recovery' && task.status === 'idle')) return superseded;
    if (['needs_input', 'needs_decision', 'scope_change'].includes(report.kind)) {
      const payload = report.payload as { question?: string; workerIssue?: { id: string } };
      const pending = this.o.tasks
        .decisions(task.id)
        .some(
          (decision) =>
            decision.status === 'pending' &&
            decision.kind === report.kind &&
            decision.assignmentId === report.assignmentId &&
            decision.question === payload.question &&
            (!payload.workerIssue || decision.workerIssue?.id === payload.workerIssue.id),
        );
      return pending ? undefined : superseded;
    }
    if (report.assignmentId !== task.currentAssignmentId) return superseded;
    if (report.kind === 'result' && task.status === 'completed' && !task.origin && task.result &&
        this.o.hasHumanResultDelivery(task, task.result))
      return '任务已完成，面向收件人的答复由交付前审阅处理。';
  }
  private relevantState(task: Task): string {
    return JSON.stringify({
      goal: task.goal,
      completed: task.status === 'completed',
      criteriaRevision: task.criteriaRevision,
      authorization: task.authorization,
      assignmentId: task.currentAssignmentId,
      workerId: task.workerId,
      latestWorkInputId: this.o.tasks
        .inputs(task.id)
        .filter((input) => (input.role ?? 'work') === 'work')
        .at(-1)?.id,
      decisions: this.o.tasks
        .blockingDecisions(task.id)
        .map((decision) => decision.id)
        .sort(),
    });
  }
  private async process(ids: string[]): Promise<void> {
    const o = this.o;
    const events = o.uow.run(() => ids.map((id) => o.coordinator.startEvent(id)));
    const event = events[0]!;
    try {
      const fingerprint = this.fingerprint();
      const input = {
        ...this.input(event),
        events,
        reports: events.flatMap((source) => {
          if (!source.taskId || !source.reportId) return [];
          const report = o.tasks.reportRecords(source.taskId).find((record) => record.id === source.reportId);
          return report ? [report] : [];
        }),
      };
      const snapshots = new Map(o.tasks.list().map((task) => [task.id, this.relevantState(task)]));
      let output: CoordinationProposal;
      let turnId: string | undefined;
      if (o.reviewModel) output = proposal.parse(await o.reviewModel(input));
      else {
        const contextId = `coordinator-review:${event.id}:${event.attempts}`;
        const historyAccess = { principal: o.owner, information: this.ownerInformation(contextId) };
        const tools = [
          {
            name: 'find_tasks',
            description: '按关键词查当前可见工作及其状态，空查询列近期任务。需要采取协调动作时另按当前任务的授权判断。',
            schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
            execute: async (value: Record<string, unknown>) =>
              o.history.query({ ...historyAccess, query: String(value.query) }),
          },
          {
            name: 'read_task_history',
            description: '按真实 taskId 读取任务的原请求、输入、报告、未决事项或归属记录。用业务记录核对当前是否仍需跟进。',
            schema: {
              type: 'object',
              properties: {
                taskId: { type: 'string' },
                section: { type: 'string', enum: ['overview', 'inputs', 'reports', 'decisions', 'routing', 'activity'] },
              },
              required: ['taskId'],
            },
            execute: async (value: Record<string, unknown>) =>
              o.history.readHistory({
                ...historyAccess,
                taskId: String(value.taskId),
                section: value.section as 'overview' | undefined,
              }),
          },
          {
            name: 'read_context',
            description: '已知材料位置时读取主人授权的文件或站点，返回正文与来源引用。用它核对会改变本次协调安排的事实。',
            schema: { type: 'object', properties: { resource: { type: 'string' } }, required: ['resource'] },
            execute: async (value: Record<string, unknown>) =>
              o.contextRead(String(value.resource), o.authorization(o.owner)),
          },
          {
            name: 'recall_context',
            description: '当前材料缺少会影响安排的长期背景时召回记忆。宿主登记本次用途与配发，请依据返回的状态和实际条目判断。',
            schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
            execute: async (value: Record<string, unknown>) =>
              o.memoryFlow.routerRecall({
                requesterId: o.identity.agentId,
                contextId,
                authorization: o.authorization(o.owner),
                query: String(value.query),
                purpose: 'Persistent coordinator report review',
              }),
          },
        ];
        const result = await o.coordinator.run({
          scopeKey: 'owner-main',
          fingerprint,
          key: `review:${event.id}:${event.attempts}`,
          kind: 'review',
          access: { contextId, principal: o.owner, audienceIds: [] },
          currentFingerprint: () => this.fingerprint(),
          tools,
          systemPrompt: routerInstructions.review,
          prompt: {
            ...input,
            contextId,
            responseSchema: z.toJSONSchema(proposal),
            formatReminder:
              '输出一个JSON对象。actions每项必须使用kind字段，不能使用action或type。示例：{"summary":"按主人约定安排跟进","actions":[{"kind":"schedule_followup","taskId":"从board选择","text":"提醒内容","dueAt":"实际未来ISO时间","reason":"原主人请求中的依据"}]}。无必要安排则actions=[]。',
          },
        });
        turnId = result.turnId;
        output = proposal.parse(
          JSON.parse(
            result.text
              .replace(/^\s*```(?:json)?\s*/, '')
              .replace(/\s*```\s*$/, '')
              .trim(),
          ),
        );
      }
      if (this.fingerprint() !== fingerprint)
        throw new Error('Coordinator context changed before applying its proposal');
      o.uow.run(() => {
        for (const [index, action] of output.actions.entries()) this.apply(event, index, action, snapshots);
        for (const source of events) {
          o.coordinator.completeEvent(source.id, turnId, output.summary);
          o.feedback?.resolve(`coordinator:event:${source.id}`, '中控已重新完成这次协调。');
        }
      });
    } catch (error) {
      for (const source of events) o.coordinator.failEvent(source.id, error);
      o.feedback?.report({
        key: `coordinator:event:${event.id}`,
        source: 'coordinator',
        code: 'COORDINATION_FAILED',
        state: event.attempts >= 3 ? 'failed' : 'retrying',
        severity: event.attempts >= 3 ? 'error' : 'warning',
        taskId: event.taskId,
        audience: 'owner',
        requiresAction: event.attempts >= 3,
        message: '中控的一次协调未能完成。',
        impact: '这次协调尚未形成可靠的新安排，已有任务按其实际状态保留。',
        next:
          event.attempts >= 3
            ? '可以检查模型或配置后重新请求中控查看近况；此提示不依赖模型才能显示。'
            : '系统会重试协调，恢复或最终未完成时会继续更新提示。',
      });
    }
  }
  private input(event: CoordinatorEvent) {
    const o = this.o;
    const task = event.taskId ? o.tasks.get(event.taskId) : undefined;
    const report =
      task && event.reportId
        ? o.tasks.reportRecords(task.id).find((entry) => entry.id === event.reportId)
        : undefined;
    return {
      now: o.clock.now(),
      event,
      report,
      feedback: event.feedbackId ? o.feedbackNotice?.(event.feedbackId) : undefined,
      sourceTask: task
        ? {
            id: task.id,
            goal: task.goal,
            requesterId: task.requesterId,
            authorization: task.authorization,
            inputs: o.tasks.inputs(task.id).slice(-8),
            decisions: o.tasks.decisions(task.id),
            followups: o.tasks.followups(task.id),
          }
        : undefined,
      board: o.tasks
        .list()
        .slice(-100)
        .map((entry) => ({
          id: entry.id,
          goal: entry.goal,
          status: entry.status,
          requesterId: entry.requesterId,
          privateOwnerWork: this.privateOwnerWork(entry),
          decisions: o.tasks.blockingDecisions(entry.id).map((d) => ({ id: d.id, question: d.question })),
          followups: o.tasks
            .followups(entry.id)
            .filter((f) => f.state === 'scheduled' || f.state === 'suggested'),
        })),
    };
  }
  private privateOwnerWork(task: Task): boolean {
    return (
      task.requesterId === this.o.identity.ownerId &&
      !task.origin &&
      task.authorization.allowedAudience.every((id) =>
        [this.o.identity.ownerId, this.o.identity.agentId].includes(id),
      )
    );
  }
  private apply(
    event: CoordinatorEvent,
    index: number,
    action: CoordinationAction,
    snapshots: Map<string, string>,
  ): void {
    const o = this.o;
    const key = `coordination:${event.id}:${index}`;
    if (o.coordinator.action(key)) return;
    try {
      o.uow.run(() => {
        const task = o.tasks.get(action.taskId);
        if (snapshots.get(task.id) !== this.relevantState(task))
          throw new Error('Task changed since coordination; keep current business facts');
        let result: unknown;
        if (action.kind === 'notice_owner') {
          result = o.operations.enqueue(
            'notification.publish',
            { taskId: task.id, recipientId: o.identity.ownerId, text: action.text, notificationId: key },
            key,
          );
        } else {
          if (
            !this.privateOwnerWork(task) ||
            !activeWork.has(task.status) ||
            o.tasks.blockingDecisions(task.id).some((d) => d.kind !== 'needs_input')
          )
            throw new Error('Coordinator cannot mutate stopped, finished, shared or non-owner work');
          if (action.kind === 'add_input') {
            const received = o.information.receive({
              principal: o.owner,
              sourceId: key,
              text: action.text,
              taskRef: task.id,
              threadId: key,
              sourceRef: {
                id: event.id,
                actorId: o.owner.id,
                occurredAt: o.clock.now(),
                kind: 'coordination',
              },
            });
            const input = o.tasks.addInput(task.id, o.owner, received.information.id, action.text);
            o.information.bind(received.information.id, task.id, {
              subscribe: false,
              inputId: input.id,
              reason: action.reason,
            });
            result = { inputId: input.id };
          } else if (action.kind === 'schedule_followup') {
            const delay = Date.parse(action.dueAt) - Date.parse(o.clock.now());
            if (event.kind === 'followup' || delay < 5000 || delay > 7 * 86400000)
              throw new Error('Follow-up must be a bounded future arrangement, not a self-renewing timer');
            const pending = o.tasks
              .followups(task.id)
              .filter((followup) => followup.state === 'scheduled' || followup.state === 'suggested');
            const same = pending.find(
              (followup) =>
                followup.recipientId === o.identity.ownerId &&
                followup.text === action.text &&
                followup.decisionId === action.decisionId &&
                followup.state === 'scheduled',
            );
            if (same) {
              o.coordinator.recordAction({
                id: o.ids.next(),
                actionKey: key,
                eventId: event.id,
                kind: action.kind,
                taskId: task.id,
                status: 'applied',
                reason: 'Existing identical follow-up retained',
                result: same,
                createdAt: o.clock.now(),
              });
              return;
            }
            if (pending.length >= 3) throw new Error('Task already has enough pending follow-ups');
            result = o.tasks.scheduleFollowup(task.id, o.owner, {
              recipientId: o.identity.ownerId,
              text: action.text,
              dueAt: action.dueAt,
              decisionId: action.decisionId,
            });
          } else result = o.tasks.requestCoordinationDecision(task.id, o.owner, action.question);
        }
        o.coordinator.recordAction({
          id: o.ids.next(),
          actionKey: key,
          eventId: event.id,
          kind: action.kind,
          taskId: task.id,
          status: 'applied',
          reason: action.reason,
          result,
          createdAt: o.clock.now(),
        });
        snapshots.set(task.id, this.relevantState(o.tasks.get(task.id)));
      });
    } catch (error) {
      o.coordinator.recordAction({
        id: o.ids.next(),
        actionKey: key,
        eventId: event.id,
        kind: action.kind,
        taskId: action.taskId,
        status: 'rejected',
        reason: error instanceof Error ? error.message : String(error),
        createdAt: o.clock.now(),
      });
      const reason = error instanceof Error ? error.message : '';
      const explanation =
        reason === 'Task changed since coordination; keep current business facts'
          ? '任务状态已变化，本次协调安排未应用。'
          : reason === 'Coordinator cannot mutate stopped, finished, shared or non-owner work'
            ? '本次协调安排不符合当前任务状态或允许范围，未应用。'
            : '中控提出的一项安排未能应用。';
      o.feedback?.report({
        key: `coordinator:action:${key}`,
        source: 'coordinator',
        code: 'COORDINATION_ACTION_REJECTED',
        state: 'info',
        severity: 'warning',
        taskId: action.taskId,
        audience: 'owner',
        message: explanation,
        impact: '该项安排没有改变任务，不能把建议生成当成已经执行。',
        next: '中控会以实际业务状态为准；如仍需该安排，可重新请求协调或明确调整任务。',
        requiresAction: false,
      });
    }
  }
  private ownerInformation(id: string): Information {
    const o = this.o;
    return {
      id,
      actorId: o.owner.id,
      principal: o.owner,
      sourceId: id,
      sourceRef: { id, actorId: o.owner.id, kind: 'coordination', occurredAt: o.clock.now() },
      threadId: 'owner-main',
      text: 'Internal coordination review',
      kind: 'observation',
      location: {
        kind: 'direct',
        id: o.owner.id,
        audienceIds: [o.owner.id],
        targetIds: [o.identity.agentId],
      },
      correlationIds: [],
      resourceRefs: [],
      followup: false,
      status: 'received',
      createdAt: o.clock.now(),
    };
  }
  async close() {
    this.closed = true;
    await this.active;
  }
}
