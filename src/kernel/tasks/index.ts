import type {
  AuthorizationScope,
  Clock,
  IdGenerator,
  Identity,
  Principal,
  Repository,
  UnitOfWork,
} from '../shared/ports.js';
import { PolicyService, type WorkRelationship } from '../policy/index.js';
import { OperationRunner } from '../operations/index.js';
import { canAcceptWorkInput } from './input-policy.js';
import { matchesArtifactName } from './types.js';
import type { FeedbackSink } from '../shared/feedback.js';
import {
  resolveInputDelivery,
  type InputDeliveryFact,
  type InputDeliveryIntent,
} from '../shared/input-delivery.js';
import type {
  AcceptanceAssessment,
  Assignment,
  CreateTaskInput,
  DecisionKind,
  DecisionRequest,
  Followup,
  InputDispositionIdentity,
  InputRouting,
  Task,
  TaskDependency,
  TaskInput,
  TaskReportRecord,
  TaskResult,
  TaskStatus,
} from './types.js';
export * from './types.js';
export { canAcceptWorkInput } from './input-policy.js';

export interface TaskRepositories {
  tasks: Repository<Task>;
  inputs: Repository<TaskInput>;
  assignments: Repository<Assignment>;
  decisions: Repository<DecisionRequest>;
  followups: Repository<Followup>;
  dependencies: Repository<TaskDependency>;
  assessments: Repository<AcceptanceAssessment>;
  reports: Repository<TaskReportRecord>;
}
export interface TaskServiceOptions {
  feedback?: FeedbackSink;
  /** Durable observer port; invoked inside the same business transaction. */
  onReport?(report: TaskReportRecord): void;
  onWorkFact?(taskId: string, key: string): void;
  /** Confirm that an earlier attachment reply reached its destination. */
  artifactReplyDelivered?(taskId: string, result: TaskResult, notificationId: string): boolean;
  repos: TaskRepositories;
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  identity: Identity;
  operations: OperationRunner;
  policy: PolicyService;
  workRelationship?(principal: Principal, informationId: string): WorkRelationship | undefined;
  defaultHarness?: string;
}
const terminal = new Set<TaskStatus>(['completed', 'transferred', 'failed', 'cancelled']);
const missingRequiredArtifact = '任务要求交付附件，目前尚未提交或交付所需附件。';

export class TaskNotFoundError extends Error {}
export class TaskRequestDeniedError extends Error {
  constructor(message: string, readonly requesterMessage = '我可以和你聊天。按照目前的授权，我无法替你办理这项请求。') {
    super(message);
  }
}
export class DecisionConflictError extends Error {}

/** Task management owns work and dispatch decisions; the execution service publishes native facts. */
export class TaskService {
  constructor(private readonly options: TaskServiceOptions) {}
  get(id: string): Task {
    const task = this.options.repos.tasks.get(id);
    if (!task) throw new TaskNotFoundError('Task not found');
    return task;
  }
  list(): Task[] {
    return this.options.repos.tasks.list();
  }
  settlement(task: Task): 'open' | 'completed' | 'ended_without_completion' {
    if (task.status === 'completed') return 'completed';
    return terminal.has(task.status) ? 'ended_without_completion' : 'open';
  }
  canContinue(task: Task): boolean {
    return canAcceptWorkInput(task) && task.status !== 'transferred' && !task.executionContextFence &&
      this.blockingDecisions(task.id).every(decision => decision.kind === 'needs_input');
  }
  requiredArtifacts(task: Task) {
    return task.criteria.filter(criterion => criterion.required && criterion.kind === 'artifact');
  }
  coordinationRequirements(task: Task) {
    return {
      goal: task.goal,
      criteria: task.criteria,
      criteriaRevision: task.criteriaRevision,
      authorization: task.authorization,
      workerId: task.workerId,
      assignmentId: task.currentAssignmentId,
    };
  }
  /** Business facts on which a coordinator may base new work. Progress and heartbeat times are observational. */
  coordinationBasis(task: Task) {
    return {
      ...this.coordinationRequirements(task),
      epoch: task.assignmentEpoch,
      fence: task.executionContextFence,
      status: task.status,
      delivery: task.resultDelivery,
      result: task.result?.replyId,
      assignmentState: task.currentAssignmentId && this.assignment(task.currentAssignmentId)?.state,
      inputs: this.inputs(task.id).map(input => [input.id, input.routeRevision, input.role,
        input.disposition, input.delivery, input.consumptionHistory?.at(-1)?.stage]),
      decisions: this.decisions(task.id).map(decision => [decision.id, decision.status, decision.response]),
      followups: this.followups(task.id).map(followup => [followup.id, followup.state, followup.dueAt]),
      dependencies: this.dependencies(task.id).map(dependency => [dependency.id, dependency.required,
        dependency.state, dependency.resultRevision, dependency.supersededByDependencyId, dependency.assessments]),
      submissions: this.reportRecords(task.id).filter(report => !report.stale &&
        (report.kind === 'reply' || report.kind === 'result')).map(report => report.id),
    };
  }
  inputs(taskId: string): TaskInput[] {
    return this.options.repos.inputs.list().filter((input) => input.taskId === taskId);
  }
  input(id: string): TaskInput | undefined {
    return this.options.repos.inputs.get(id);
  }
  handledInputs(): TaskInput[] {
    return this.options.repos.inputs.list().filter((input) => input.disposition === 'handled');
  }
  pendingWork(taskId: string): TaskInput[] {
    return this.inputs(taskId).filter(
      (input) => (input.role ?? 'work') === 'work' && (input.disposition ?? 'pending') === 'pending',
    );
  }
  submittedResult(taskId: string, assignmentId: string, replyId?: string): TaskResult | undefined {
    return this.options.repos.reports
      .list()
      .findLast(
        (report) =>
          report.taskId === taskId &&
          report.assignmentId === assignmentId &&
          (replyId ? report.kind === 'reply' || report.kind === 'result' : report.kind === 'result') &&
          (!replyId || (report.payload as TaskResult).replyId === replyId) &&
          !report.stale,
      )?.payload as TaskResult | undefined;
  }
  reportRecords(taskId: string): TaskReportRecord[] {
    return this.options.repos.reports.list().filter((report) => report.taskId === taskId);
  }
  /** Canonical result and its committed delivery intent; transport acknowledgement remains COM's fact. */
  committedResultDelivery(
    taskId: string,
    assignmentId: string,
    replyId?: string,
  ):
    | {
        result: TaskResult;
        reportId: string;
        deliveryOperationId: string;
        createdAt: string;
      }
    | undefined {
    const report = this.reportRecords(taskId).findLast(
      (record) =>
        record.assignmentId === assignmentId &&
        !record.stale &&
        (replyId ? record.kind === 'reply' || record.kind === 'result' : record.kind === 'result') &&
        (!replyId || (record.payload as TaskResult).replyId === replyId),
    );
    if (!report) return;
    const result = report.payload as TaskResult;
    const delivery = this.options.operations
      .list()
      .find(
        (operation) =>
          operation.kind === 'notification.publish' &&
          operation.payload.taskId === taskId &&
          operation.payload.assignmentId === report.assignmentId &&
          operation.payload.replyId === result.replyId &&
          operation.payload.completionSource !== undefined,
      );
    if (!delivery) return;
    return { result, reportId: report.id, deliveryOperationId: delivery.id, createdAt: delivery.createdAt };
  }
  /** Recheck a queued reply before publishing it. Recorded delivery receipts remain historical facts. */
  readyReplyDeliveryState(
    taskId: string,
    assignmentId: string,
    replyId: string,
  ): 'deliverable' | 'held' | 'obsolete' {
    const task = this.get(taskId);
    const report = this.reportRecords(taskId).find(
      (item) =>
        item.kind === 'reply' &&
        item.assignmentId === assignmentId &&
        (item.payload as TaskResult).replyId === replyId,
    );
    // Older completed executions could commit their final result without a separate reply event.
    if (!report)
      return this.committedResultDelivery(taskId, assignmentId, replyId) ? 'deliverable' : 'obsolete';
    if (
      task.status === 'cancel_requested' ||
      (terminal.has(task.status) && task.status !== 'completed') ||
      !this.deliverableReply(task, report)
    )
      return 'obsolete';
    return task.status !== 'completed' && (task.origin || task.resultDelivery === 'together')
      ? 'held'
      : 'deliverable';
  }
  assignments(taskId?: string): Assignment[] {
    const assignments = this.options.repos.assignments.list();
    return taskId === undefined ? assignments : assignments.filter(assignment => assignment.taskId === taskId);
  }
  assessments(taskId: string): AcceptanceAssessment[] {
    return this.options.repos.assessments.list().filter(assessment => assessment.taskId === taskId);
  }
  assignment(id: string): Assignment | undefined {
    return this.options.repos.assignments.get(id);
  }
  decisions(taskId?: string): DecisionRequest[] {
    return this.options.repos.decisions.list().filter((decision) => !taskId || decision.taskId === taskId);
  }
  decision(id: string): DecisionRequest | undefined {
    return this.options.repos.decisions.get(id);
  }
  blockingDecisions(taskId: string): DecisionRequest[] {
    return this.decisions(taskId).filter(
      (item) =>
        item.status === 'pending' &&
        !(this.workerMaterialQuestion(item) && !item.workerIssue!.blocking) &&
        item.kind !== 'disclosure' &&
        !item.dependencyReview &&
        !(item.collaboration && !item.collaboration.whole),
    );
  }
  /** Missing material remains visible, but must not prevent that material reaching its Worker. */
  private inputBlockingDecisions(taskId: string): DecisionRequest[] {
    return this.blockingDecisions(taskId).filter(
      (decision) => !decision.liveNativeRequestId && !this.workerMaterialQuestion(decision),
    );
  }
  followups(taskId?: string): Followup[] {
    return this.options.repos.followups.list().filter((followup) => !taskId || followup.taskId === taskId);
  }
  dependencies(taskId: string): TaskDependency[] {
    return this.options.repos.dependencies.list().filter((dependency) => dependency.taskId === taskId);
  }

  create(input: CreateTaskInput): Task {
    if (!input.text.trim()) throw new Error('Task goal is empty');
    return this.options.uow.run(() => {
      const routing = this.inputRouting(input.routing);
      const existing = this.options.repos.inputs
        .list()
        .find(
          (item) =>
            item.informationId === input.informationId &&
            (item.role ?? 'work') === routing.role &&
            (item.routeRevision ?? 1) === routing.routeRevision,
        );
      if (
        existing &&
        (existing.actorId !== input.principal.id ||
          existing.text !== input.text ||
          existing.parentInformationId !== routing.parentInformationId)
      )
        throw new Error('Input route identity conflicts with its recorded content');
      if (existing) {
        const task = this.get(existing.taskId);
        if (input.workspaceRequest && input.workspaceRequest.id !== task.workspaceRequest?.id)
          throw new Error('Requested workspace conflicts with the recorded task');
        return task;
      }
      const relationship = this.options.workRelationship?.(input.principal, input.informationId);
      const policy = this.options.policy.requestTask(input.principal, relationship);
      if (policy.outcome === 'deny') throw new TaskRequestDeniedError(policy.reason);
      this.assertInputRoute(input.informationId, routing);
      const at = this.options.clock.now();
      const title = input.title?.trim().slice(0, 64);
      const task: Task = {
        id: this.options.ids.next(),
        revision: 1,
        ownerId: this.options.identity.ownerId,
        requesterId: input.principal.id,
        ...(relationship && { requesterRelationship: relationship }),
        threadId: input.threadId,
        workerId: this.options.ids.next(),
        goal: input.text,
        ...(title && !title.includes(input.text.trim()) ? { title } : {}),
        status: policy.outcome === 'allow' ? 'queued' : 'waiting_decision',
        criteria: input.criteria ?? [],
        criteriaRevision: 1,
        ...(routing.role === 'work' && input.routing?.resultDelivery
          ? { resultDelivery: input.routing.resultDelivery }
          : {}),
        authorization: input.authorization,
        preferredHarness: input.harness ?? this.options.defaultHarness ?? 'pi',
        ...(input.workerPreset ? { workerPreset: { ...input.workerPreset } } : {}),
        ...(input.agentProfileId ? { agentProfileId: input.agentProfileId } : {}),
        preferredNodeId: input.nodeId,
        ...(input.workspaceRequest && { workspaceRequest: input.workspaceRequest }),
        assignmentEpoch: 0,
        repairCount: 0,
        confirmedProgress: [],
        createdAt: at,
        updatedAt: at,
        origin: input.origin,
      };
      this.options.repos.tasks.save(task);
      this.saveInput(task, input.principal.id, input.informationId, input.text, routing);
      if (policy.outcome === 'allow') {
        if (routing.role === 'work') {
          this.originReceiptWithin(task, 'accepted');
          this.assignWithin(task, task.preferredHarness, task.preferredNodeId);
        }
      } else
        this.decisionWithin(
          task,
          'authorization',
          `Accept the request from ${input.principal.id}? ${input.text}`,
          this.options.identity.ownerId,
        );
      return this.get(task.id);
    });
  }

  addInput(
    taskId: string,
    principal: Principal,
    informationId: string,
    text: string,
    routing?: InputRouting,
  ): TaskInput {
    return this.recordInput(taskId, principal, informationId, text, routing);
  }
  private recordInput(
    taskId: string, principal: Principal, informationId: string, text: string,
    routing?: InputRouting, answersRequestedMaterial = false,
  ): TaskInput {
    if (!text.trim()) throw new Error('Task input is empty');
    return this.options.uow.run(() => {
      let task = this.get(taskId);
      const relationship = this.options.workRelationship?.(principal, informationId);
      if (!this.options.policy.canSupplyInput(principal, task, relationship, answersRequestedMaterial))
        throw new TaskRequestDeniedError('Task input is not authorized');
      const normalized = this.inputRouting(routing);
      const duplicate = this.inputs(taskId).find(
        (input) =>
          input.informationId === informationId &&
          (input.role ?? 'work') === normalized.role &&
          (input.routeRevision ?? 1) === normalized.routeRevision,
      );
      if (duplicate) {
        if (
          duplicate.actorId !== principal.id ||
          duplicate.text !== text ||
          duplicate.parentInformationId !== normalized.parentInformationId ||
          JSON.stringify(resolveInputDelivery(duplicate.role ?? 'work', duplicate.deliveryIntent)) !==
            JSON.stringify(normalized.deliveryIntent)
        )
          throw new Error('Input route identity conflicts with its recorded content');
        return duplicate;
      }
      if (principal.kind === 'human' && relationship && relationship !== 'owner' && !answersRequestedMaterial) {
        if (task.requesterId === task.ownerId || task.requesterRelationship === 'owner')
          throw new TaskRequestDeniedError('An external request cannot use an owner-authorized execution context');
        const admission = this.options.policy.requestTask(principal, relationship);
        if (admission.outcome === 'deny') throw new TaskRequestDeniedError(admission.reason);
        if (admission.outcome === 'ask') {
          const covered = task.requesterId === principal.id && this.decisions(task.id).some(decision =>
            decision.kind === 'authorization' && decision.recipientId === task.ownerId &&
            (decision.status === 'pending' || (decision.status === 'resolved' && decision.resolvedBy === task.ownerId)));
          if (!covered)
            throw new TaskRequestDeniedError('This sender has no owner admission for the existing task',
              '目前这项委托需要主人批准。请单独发起一项新委托，我会按当前策略处理。');
        }
      }
      // Replaying an already accepted input is harmless; new work needs an explicit resume first.
      if (normalized.role === 'work' && !canAcceptWorkInput(task))
        throw new Error('Task cannot accept new work while cancellation is pending or complete');
      this.assertInputRoute(informationId, normalized);
      const input = this.saveInput(task, principal.id, informationId, text, normalized);
      if (normalized.role === 'reference') {
        // Reference changes no responsibility or lifecycle. Only the open dispatch can receive it.
        if (
          ['running', 'queued'].includes(task.status) &&
          task.currentAssignmentId &&
          this.options.repos.assignments.get(task.currentAssignmentId)?.state === 'active' &&
          !task.executionContextFence &&
          !this.blockingDecisions(taskId).length
        )
          this.enqueueInput(input, task.currentAssignmentId);
        else if (normalized.deliveryIntent.timing !== 'passive' || normalized.deliveryIntent.wake)
          this.options.feedback?.report({
            key: `input-delivery:${input.id}`,
            source: 'tasks',
            code: 'REFERENCE_EXECUTION_UNAVAILABLE',
            state: 'waiting',
            severity: 'warning',
            taskId,
            informationId,
            message: '参考信息已保存，但当前没有可接收它的活动执行。',
            impact: '本次明确要求的即时理解或唤醒尚未发生；不会绕过任务暂停、授权或结束状态。',
            next: '任务恢复并具备执行条件后可继续配发，或明确安排新的执行。',
            requiresAction: false,
            audience: 'both',
          });
        return input;
      }
      const resultDelivery =
        principal.id === task.ownerId || principal.id === task.requesterId
          ? routing?.resultDelivery
          : undefined;
      const releaseHeld = task.resultDelivery === 'together' && resultDelivery === 'independent';
      task = this.patch(task, {
        completedAt: undefined,
        completionSource: undefined,
        ...(resultDelivery ? { resultDelivery } : {}),
      });
      if (
        releaseHeld &&
        !task.origin &&
        !this.blockingDecisions(taskId).length &&
        this.dependenciesSatisfied(taskId)
      )
        this.enqueueReadyReplies(task, 'worker');
      if (this.inputBlockingDecisions(taskId).length) return input;
      this.dispatchWorkInput(task, input);
      return input;
    });
  }

  /** A business acknowledgement by the current Worker; native read/covered never calls this implicitly. */
  reportInputDisposition(input: InputDispositionIdentity & { disposition: 'handled' }): TaskInput {
    return this.options.uow.run(() => {
      const current = this.dispositionInput(input);
      if (current.disposition === 'returned')
        throw new Error('Returned input is no longer owned by this Task');
      if (current.disposition === 'handled') return current;
      const updated: TaskInput = {
        ...current,
        disposition: 'handled',
        dispositionHistory: [
          ...(current.dispositionHistory ?? []),
          { ...input, at: this.options.clock.now() },
        ],
      };
      this.options.repos.inputs.save(updated);
      return updated;
    });
  }

  returnInput(input: InputDispositionIdentity & { reason: string; remainderText?: string }): TaskInput {
    if (!input.reason.trim() || (input.remainderText !== undefined && !input.remainderText.trim()))
      throw new Error('Handback requires a reason and nonempty remainder when supplied');
    return this.options.uow.run(() => {
      const prior = this.options.repos.inputs.get(input.inputId);
      if (prior?.handback) {
        const handback = prior.handback;
        if (
          handback.taskId !== input.taskId ||
          handback.inputId !== input.inputId ||
          handback.assignmentId !== input.assignmentId ||
          handback.epoch !== input.epoch ||
          handback.routeRevision !== input.routeRevision ||
          handback.reason !== input.reason ||
          handback.remainderText !== input.remainderText
        )
          throw new Error('Handback identity conflicts with the recorded disposition');
        return prior;
      }
      const current = this.dispositionInput(input);
      if (current.disposition === 'handled') throw new Error('Handled work cannot be handed back again');
      const partial = input.remainderText !== undefined;
      if (partial && (!current.text.includes(input.remainderText!) || current.text === input.remainderText))
        throw new Error('A partial handback must quote a proper part of the original input');
      const disposition = partial ? ('pending' as const) : ('returned' as const);
      const at = this.options.clock.now();
      const updated: TaskInput = {
        ...current,
        disposition,
        handback: { ...input, partial, at },
        dispositionHistory: [...(current.dispositionHistory ?? []), { ...input, disposition, at }],
      };
      this.options.repos.inputs.save(updated);
      // Only handing back the request that created the Task can transfer the Task itself.
      if (
        !partial &&
        this.inputs(input.taskId)[0]?.id === current.id &&
        !this.pendingWork(input.taskId).length
      ) {
        this.patch(this.get(input.taskId), {
          status: 'transferred',
          completedAt: undefined,
          completionSource: undefined,
        });
        this.options.operations.enqueue(
          'execution.stop',
          { taskId: input.taskId, assignmentId: input.assignmentId, reason: 'input_transferred' },
          `input-transferred:${input.inputId}:${input.routeRevision}`,
        );
      }
      return updated;
    });
  }

  private dispositionInput(identity: InputDispositionIdentity): TaskInput {
    const task = this.get(identity.taskId);
    const assignment = this.options.repos.assignments.get(identity.assignmentId);
    const input = this.options.repos.inputs.get(identity.inputId);
    if (
      !input ||
      input.taskId !== task.id ||
      (input.role ?? 'work') !== 'work' ||
      (input.routeRevision ?? 1) !== identity.routeRevision ||
      !assignment ||
      assignment.taskId !== task.id ||
      assignment.workerId !== task.workerId ||
      assignment.state !== 'active' ||
      assignment.epoch !== identity.epoch ||
      task.assignmentEpoch !== identity.epoch ||
      task.currentAssignmentId !== assignment.id ||
      task.executionContextFence?.assignmentId === assignment.id ||
      terminal.has(task.status) ||
      task.status === 'cancel_requested'
    )
      throw new Error('Input disposition is not from the current responsible execution');
    return input;
  }

  /** Owner's conclusion about an uncertain native action is evidence, not a new execution order. */
  recordExecutionReconciliation(
    taskId: string,
    principal: Principal,
    reference: string,
    text: string,
  ): TaskInput {
    if (!principal.verified || principal.kind !== 'owner' || principal.id !== this.options.identity.ownerId)
      throw new Error('A verified owner must reconcile execution effects');
    if (!text.trim()) throw new Error('Reconciliation evidence is empty');
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      const existing = this.options.repos.inputs.list().find((input) => input.informationId === reference);
      if (existing) {
        if (existing.taskId !== taskId || existing.text !== text)
          throw new Error('Reconciliation evidence conflicts');
        return existing;
      }
      return this.saveInput(task, principal.id, reference, text);
    });
  }

  assign(
    taskId: string,
    target: { harness?: string; nodeId?: string; agentProfileId?: string } = {},
  ): Assignment {
    return this.options.uow.run(() =>
      this.assignWithin(
        this.get(taskId),
        target.harness ?? this.get(taskId).preferredHarness,
        target.nodeId ?? this.get(taskId).preferredNodeId,
        target.agentProfileId,
      ),
    );
  }

  bindPlacement(taskId: string, assignmentId: string, nodeId: string): Assignment {
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      const assignment = this.options.repos.assignments.get(assignmentId);
      if (!assignment || assignment.taskId !== taskId)
        throw new Error('Placement belongs to another assignment');
      const placed = { ...assignment, nodeId };
      this.options.repos.assignments.save(placed);
      if (task.currentAssignmentId === assignmentId) this.patch(task, { preferredNodeId: nodeId });
      return placed;
    });
  }
  markInputDelivery(
    inputId: string,
    assignmentId: string,
    stage: NonNullable<TaskInput['delivery']> = 'accepted',
    details?: { detail?: string; applied?: InputDeliveryFact },
  ): TaskInput {
    return this.options.uow.run(() => {
      const input = this.options.repos.inputs.get(inputId);
      const assignment = this.options.repos.assignments.get(assignmentId);
      if (!input || !assignment || input.taskId !== assignment.taskId)
        throw new Error('Input delivery binding is invalid');
      const previous = input.deliveryHistory?.findLast((item) => item.assignmentId === assignmentId);
      if (
        previous?.stage === stage &&
        (!details ||
          (previous?.detail === details.detail &&
            JSON.stringify(previous?.applied) === JSON.stringify(details.applied)))
      )
        return input;
      const task = this.get(input.taskId);
      const current = task.currentAssignmentId === assignment.id;
      const delivered = {
        ...input,
        ...(current ? { deliveredAssignmentId: assignmentId, delivery: stage } : {}),
        deliveryHistory: [
          ...(input.deliveryHistory ?? []),
          { assignmentId, stage, at: this.options.clock.now(), ...details },
        ],
      };
      this.options.repos.inputs.save(delivered);
      if (
        stage === 'deferred' &&
        current &&
        assignment.state === 'active' &&
        task.status === 'idle' &&
        !task.executionContextFence &&
        (input.role ?? 'work') === 'work' &&
        (input.disposition ?? 'pending') === 'pending' &&
        !this.inputBlockingDecisions(task.id).length
      )
        this.assignWithin(task, task.preferredHarness, task.preferredNodeId);
      return delivered;
    });
  }

  recordInputConsumption(
    inputId: string,
    receipt: NonNullable<TaskInput['consumptionHistory']>[number],
  ): TaskInput {
    return this.options.uow.run(() => {
      const input = this.options.repos.inputs.get(inputId);
      const assignment = this.options.repos.assignments.get(receipt.assignmentId);
      if (!input || !assignment || assignment.taskId !== input.taskId || assignment.epoch !== receipt.epoch)
        throw new Error('Input consumption belongs to another task assignment');
      if (receipt.stage !== 'queued' && (!receipt.nativeMessageId || !receipt.nativeEntryId))
        throw new Error('Native consumption requires persisted message and entry evidence');
      const history = input.consumptionHistory ?? [];
      const same = history.find((item) => item.id === receipt.id);
      if (same) {
        if (JSON.stringify(same) !== JSON.stringify(receipt))
          throw new Error('Input consumption identity conflicts');
        return input;
      }
      const updated = { ...input, consumptionHistory: [...history, receipt] };
      this.options.repos.inputs.save(updated);
      if (receipt.stage !== 'queued' && this.get(input.taskId).currentAssignmentId === receipt.assignmentId)
        this.options.feedback?.resolve(
          `input-delivery:${input.id}`,
          '此前未配发的信息现已进入活动 Worker 的原生会话。',
        );
      return updated;
    });
  }

  authorizePlacement(taskId: string, principal: Principal, nodeId: string, toolNodeId?: string): Task {
    if (!principal.verified || principal.id !== this.options.identity.ownerId)
      throw new Error('Only the verified owner can authorize placement');
    if (!nodeId.trim() || (toolNodeId !== undefined && !toolNodeId.trim()))
      throw new Error('Invalid execution node');
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      return this.patch(task, {
        authorization: {
          ...task.authorization,
          revision: task.authorization.revision + 1,
          allowedNodes: [
            ...new Set([...task.authorization.allowedNodes, nodeId, ...(toolNodeId ? [toolNodeId] : [])]),
          ],
        },
      });
    });
  }

  recoverExecution(taskId: string, assignmentId: string, inputId?: string): Assignment | undefined {
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      const followupInput =
        (task.status === 'waiting_input' || task.status === 'idle') &&
        inputId !== undefined &&
        this.pendingWork(taskId).some((input) => input.id === inputId);
      if (
        task.currentAssignmentId !== assignmentId ||
        (!['recoverable', 'waiting_device'].includes(task.status) && !followupInput) ||
        this.inputBlockingDecisions(taskId).length > 0
      )
        return undefined;
      return this.assignWithin(task, task.preferredHarness, task.preferredNodeId);
    });
  }
  needsRecovery(taskId: string, assignmentId: string, question?: string, waitingDevice = false): Task {
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      const assignment = this.options.repos.assignments.get(assignmentId);
      const stale = task.currentAssignmentId !== assignmentId || !assignment || assignment.state !== 'active';
      this.saveReport(taskId, assignmentId, 'needs_recovery', { question, waitingDevice }, stale);
      const completed = this.completeSealedReply(task, assignment);
      if (completed) return completed;
      if (
        stale ||
        terminal.has(task.status) ||
        ['idle', 'waiting_input', 'waiting_decision', 'cancel_requested'].includes(task.status)
      )
        return task;
      const updated = this.patch(task, {
        status: waitingDevice ? 'waiting_device' : 'recoverable',
        error: question,
      });
      if (
        ![
          'A new input requires a new execution',
          'Harness requires a new execution for additional input',
        ].includes(question ?? '')
      )
        this.options.feedback?.report({
          key: `task:${taskId}:execution`,
          source: 'tasks',
          code: waitingDevice ? 'EXECUTION_DEVICE_UNAVAILABLE' : 'EXECUTION_RECOVERY_WAITING',
          state: 'waiting',
          severity: 'warning',
          taskId,
          assignmentId,
          ...(updated.preferredNodeId ? { nodeId: updated.preferredNodeId } : {}),
          message: waitingDevice
            ? '任务正在等待已授权的执行设备。'
            : '任务执行暂未能继续，正在等待恢复条件或执行事实核对。',
          impact: '任务和已确认进度已保留；这不表示原 Worker 已停止，也不会自动重放结果不明的动作。',
          next: waitingDevice
            ? '设备重新上线后自动尝试继续，也可以选择其他已授权设备。'
            : '可确认的执行会按既定策略恢复；未知动作须先核对实际结果。',
          requiresAction: false,
          audience: 'both',
        });
      return updated;
    });
  }

  executionInterrupted(taskId: string, assignmentId: string, reason: string): Task {
    return this.options.uow.run(() =>
      this.closeNativeDialogs(this.get(taskId), this.assignment(assignmentId)) ??
      this.needsRecovery(taskId, assignmentId, reason));
  }

  /** A settled turn without a ready report leaves the Task available for subsequent input. */
  settleWithoutResult(taskId: string, assignmentId: string, text: string, unsubmittedText?: string): Task {
    return this.options.uow.run(() => {
      const task = this.executionFact({ taskId, assignmentId, phase: 'progress', text });
      const assignment = this.options.repos.assignments.get(assignmentId);
      const waiting = this.closeNativeDialogs(task, assignment);
      if (waiting) return waiting;
      if (
        task.currentAssignmentId !== assignmentId ||
        !assignment ||
        assignment.state !== 'active' ||
        task.executionContextFence?.assignmentId === assignmentId ||
        !['queued', 'running', 'waiting_input', 'waiting_external'].includes(task.status)
      )
        return task;
      if (
        !this.inputBlockingDecisions(taskId).length &&
        this.pendingWork(taskId).some((input) => input.delivery === 'deferred')
      ) {
        if (unsubmittedText?.trim())
          this.saveReport(taskId, assignmentId, 'idle', { text: unsubmittedText }, false);
        this.assignWithin(task, task.preferredHarness, task.preferredNodeId);
        return this.get(taskId);
      }
      if (!['queued', 'running'].includes(task.status)) return task;
      const pending = this.blockingDecisions(taskId);
      if (pending.some((decision) => decision.kind !== 'needs_input'))
        return this.patch(task, { status: 'waiting_decision' });
      if (
        pending.length ||
        this.decisions(taskId).some(
          (decision) => decision.status === 'pending' && this.workerMaterialQuestion(decision),
        )
      )
        return this.patch(task, { status: 'waiting_input' });
      if (
        this.dependencies(taskId).some(
          (dependency) =>
            dependency.required &&
            !dependency.supersededByDependencyId &&
            ['requested', 'accepted', 'cancel_requested'].includes(dependency.state),
        )
      )
        return this.patch(task, { status: 'waiting_external' });
      if (unsubmittedText?.trim())
        this.saveReport(taskId, assignmentId, 'idle', { text: unsubmittedText }, false);
      return this.patch(task, { status: 'idle' });
    });
  }

  /** A synchronous business fence, not a claim that the native execution has already stopped. */
  fenceExecutionContext(taskId: string, assignmentId: string, reason: string): Task {
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      // A withdrawn source can belong to a reply held from before a device handoff.
      // Retire that reply even if a different assignment now owns the Task.
      this.retireReadyReplies(taskId, assignmentId);
      if (
        task.currentAssignmentId !== assignmentId ||
        terminal.has(task.status) ||
        task.status === 'cancel_requested'
      )
        return task;
      if (task.executionContextFence?.assignmentId === assignmentId) return task;
      const at = this.options.clock.now();
      this.saveReport(taskId, assignmentId, 'context_fenced', { reason, at }, false);
      const fenced = this.patch(task, {
        executionContextFence: { assignmentId, reason, at },
        criteriaRevision: task.criteriaRevision + 1,
        status: ['idle', 'waiting_input', 'waiting_decision'].includes(task.status)
          ? task.status
          : 'recoverable',
        error: reason,
      });
      this.options.operations.enqueue(
        'execution.stop',
        { taskId, assignmentId, reason: 'context_invalidated' },
        `context-stop:${assignmentId}`,
      );
      return fenced;
    });
  }

  private assignWithin(task: Task, harness: string, nodeId?: string, agentProfileId?: string): Assignment {
    if (task.currentAssignmentId) {
      const previous = this.options.repos.assignments.get(task.currentAssignmentId);
      this.expireNativeRequests(previous);
      if (previous?.state === 'active')
        this.options.repos.assignments.save({
          ...previous,
          state: 'superseded',
          closedAt: this.options.clock.now(),
        });
    }
    const assignment: Assignment = {
      id: this.options.ids.next(),
      taskId: task.id,
      workerId: task.workerId,
      epoch: task.assignmentEpoch + 1,
      state: 'active',
      harness,
      ...((agentProfileId ?? task.agentProfileId)
        ? { agentProfileId: agentProfileId ?? task.agentProfileId }
        : {}),
      nodeId,
      createdAt: this.options.clock.now(),
    };
    this.options.repos.assignments.save(assignment);
    this.patch(task, {
      currentAssignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      status: 'queued',
      preferredHarness: harness,
      ...(agentProfileId ? { agentProfileId } : {}),
      preferredNodeId: nodeId,
      acceptedAt: undefined,
      completedAt: undefined,
      completionSource: undefined,
      stopConfirmedAssignmentId: undefined,
      executionContextFence: undefined,
      ...(task.error === missingRequiredArtifact ? { error: undefined } : {}),
    });
    this.options.operations.enqueue(
      'execution.start',
      { taskId: task.id, assignmentId: assignment.id },
      `start:${assignment.id}`,
    );
    return assignment;
  }

  executionFact(input: {
    taskId: string;
    assignmentId: string;
    phase: 'started' | 'progress' | 'waiting_device' | 'failed' | 'stopped';
    text?: string;
    confirmed?: boolean;
  }): Task {
    return this.options.uow.run(() => {
      const task = this.get(input.taskId);
      const duplicate = this.options.repos.reports
        .list()
        .some(
          (report) =>
            report.taskId === input.taskId &&
            report.assignmentId === input.assignmentId &&
            report.kind === input.phase &&
            JSON.stringify(report.payload) === JSON.stringify(input),
        );
      const assignment = this.options.repos.assignments.get(input.assignmentId);
      const stale =
        task.currentAssignmentId !== input.assignmentId ||
        !assignment ||
        (assignment.state !== 'active' && input.phase !== 'stopped');
      // An Assignment already confirmed stopped while waiting for input stays stopped when the
      // owner later cancels it. Reconcile that fact without duplicating its report.
      if (
        duplicate &&
        !(
          !stale &&
          input.phase === 'stopped' &&
          input.confirmed &&
          task.status === 'cancel_requested' &&
          task.stopConfirmedAssignmentId !== input.assignmentId
        )
      )
        return task;
      if (!duplicate) this.saveReport(input.taskId, input.assignmentId, input.phase, input, stale);
      if (input.phase === 'failed' || (input.phase === 'stopped' && input.confirmed)) {
        const waiting = this.closeNativeDialogs(task, assignment);
        if (waiting) return waiting;
        const completed = this.completeSealedReply(task, assignment);
        if (completed) return completed;
      }
      if (stale || terminal.has(task.status)) return task;
      if (task.executionContextFence?.assignmentId === input.assignmentId && input.phase !== 'stopped')
        return task;
      if (input.phase === 'started') {
        const preserveStatus = [
          'idle',
          'waiting_input',
          'waiting_decision',
          'waiting_external',
          'cancel_requested',
        ].includes(task.status);
        if (!preserveStatus)
          this.options.feedback?.resolve(
            `task:${task.id}:execution`,
            'Worker 已受理新的执行，任务继续运行。',
          );
        return this.patch(task, {
          status: preserveStatus ? task.status : 'running',
        });
      }
      if (input.phase === 'progress')
        return this.patch(task, {
          confirmedProgress: [...task.confirmedProgress, input.text ?? ''].filter(Boolean).slice(-30),
        });
      if (input.phase === 'waiting_device') {
        this.options.feedback?.report({
          key: `task:${task.id}:execution`,
          source: 'tasks',
          code: 'EXECUTION_DEVICE_UNAVAILABLE',
          state: 'waiting',
          severity: 'warning',
          taskId: task.id,
          assignmentId: input.assignmentId,
          message: '任务正在等待已授权的执行设备。',
          impact: '任务与已确认进度已保留，尚不能确认继续执行的环境条件。',
          next: '等待设备重新可用并核对执行事实后，按既定策略继续原任务。',
          requiresAction: false,
          audience: 'both',
        });
        return this.patch(task, { status: 'waiting_device' });
      }
      if (input.phase === 'failed') {
        if (['idle', 'waiting_input', 'waiting_decision', 'cancel_requested'].includes(task.status))
          return task;
        const updated = this.patch(task, { status: 'failed', error: input.text });
        this.options.feedback?.report({
          key: `task:${task.id}:execution`,
          source: 'tasks',
          code: 'WORKER_EXECUTION_FAILED',
          state: 'failed',
          severity: 'error',
          taskId: task.id,
          assignmentId: input.assignmentId,
          message: 'Worker 本次执行未能正常完成。',
          impact: '任务尚未完成，已确认进度与故障记录已保留，没有把失败当作成功交付。',
          next: '可以补充要求或明确重试；若涉及结果不明的动作，应先核对执行事实。',
          requiresAction: false,
          audience: 'both',
        });
        return updated;
      }
      if (input.phase === 'stopped') {
        if (['idle', 'waiting_input', 'waiting_decision'].includes(task.status)) return task;
        if (
          !input.confirmed ||
          (task.status === 'cancel_requested' && !this.dependencyExecutionsSettled(task.id))
        )
          this.options.feedback?.report({
            key: `task:${task.id}:execution`,
            source: 'tasks',
            code: 'EXECUTION_STOP_UNCONFIRMED',
            state: 'waiting',
            severity: 'warning',
            taskId: task.id,
            assignmentId: input.assignmentId,
            message: '停止请求已登记，但尚未确认全部相关执行已经停止。',
            impact: '当前仍保留停止待确认状态，不把断连、停止观察或未知子任务结果当作已停止。',
            next: '系统会继续核对运行与附属执行；已有未知动作保留待核对，不会自动重放。',
            requiresAction: false,
            audience: 'both',
          });
        if (task.status === 'cancel_requested' && input.confirmed)
          return this.patch(
            task,
            {
              status: this.dependencyExecutionsSettled(task.id) ? 'cancelled' : 'cancel_requested',
              stopConfirmedAssignmentId: input.assignmentId,
            },
            true,
          );
        // A fenced context is being retired for recovery, not cancelled by its
        // owner. Accepted/unknown stop receipts preserve that hold; D must still
        // confirm the old execution stopped before it can create a replacement.
        if (
          task.status !== 'cancel_requested' &&
          task.executionContextFence?.assignmentId === input.assignmentId
        )
          return task;
        return this.patch(task, { status: input.confirmed ? 'recoverable' : 'cancel_requested' });
      }
      return task;
    });
  }

  reportIssue(input: {
    taskId: string;
    assignmentId: string;
    kind: 'needs_input' | 'needs_decision' | 'scope_change';
    question: string;
    requestedScope?: Partial<AuthorizationScope>;
    liveNativeRequestId?: string;
    ownerApprovalEscalation?: boolean;
    recipientId?: string;
    followupAt?: string;
    workerIssue?: {
      id: string;
      origin: 'worker_material' | 'native_ui';
      blocking?: boolean;
      afterInputId?: string;
    };
    settled?: boolean;
  }): DecisionRequest {
    return this.options.uow.run(() => {
      const task = this.get(input.taskId);
      if (terminal.has(task.status) || task.status === 'cancel_requested')
        throw new Error('Task is no longer accepting new execution issues');
      const assignment = this.options.repos.assignments.get(input.assignmentId);
      const stale =
        task.currentAssignmentId !== input.assignmentId || !assignment || assignment.state !== 'active';
      this.saveReport(task.id, input.assignmentId, input.kind, input, stale);
      if (stale) throw new Error('Stale execution cannot create a current decision request');
      const existing = this.decisions(task.id).find(
        (decision) =>
          decision.assignmentId === input.assignmentId &&
          decision.liveNativeRequestId === input.liveNativeRequestId &&
          (input.workerIssue
            ? decision.workerIssue?.id === input.workerIssue.id &&
              decision.workerIssue.origin === input.workerIssue.origin
            : decision.status === 'pending' && !decision.workerIssue && decision.question === input.question),
      );
      if (existing) {
        if (existing.question !== input.question)
          throw new Error('Worker issue ID is bound to another question');
        if (existing.status !== 'pending') {
          if (existing.status === 'rejected' && input.settled && this.workerMaterialQuestion(existing))
            this.markMaterialWaiting(task);
          return existing;
        }
        let decision = existing;
        if (
          existing.workerIssue &&
          !existing.workerIssue.blocking &&
          (input.settled || input.workerIssue?.blocking !== false)
        ) {
          decision = { ...existing, workerIssue: { ...existing.workerIssue, blocking: true } };
          this.options.repos.decisions.save(decision);
          if (!this.workerMaterialQuestion(decision)) this.pauseForIssue(task, decision);
        }
        if (input.settled && this.workerMaterialQuestion(decision)) this.markMaterialWaiting(task);
        return decision;
      }
      const recipient =
        input.kind === 'needs_input'
          ? (input.recipientId ?? task.requesterId)
          : this.options.identity.ownerId;
      const decision = this.decisionWithin(
        task,
        input.kind,
        input.question,
        recipient,
        input.assignmentId,
        input.requestedScope,
      );
      if (input.workerIssue) {
        decision.workerIssue = {
          ...input.workerIssue,
          workerId: task.workerId,
          blocking: input.settled || input.workerIssue.blocking !== false,
          afterInputId:
            input.workerIssue.afterInputId ??
            this.inputs(task.id)
              .filter((item) => (item.role ?? 'work') === 'work')
              .at(-1)?.id,
        };
        this.options.repos.decisions.save(decision);
      }
      if (input.liveNativeRequestId) {
        decision.liveNativeRequestId = input.liveNativeRequestId;
        if (input.kind === 'needs_decision' && input.ownerApprovalEscalation)
          decision.ownerApprovalEscalation = true;
        this.options.repos.decisions.save(decision);
      } else if (this.workerMaterialQuestion(decision)) {
        if (input.settled) this.markMaterialWaiting(task);
      } else this.pauseForIssue(task, decision);
      this.createFollowupWithin(
        task,
        recipient,
        input.question,
        'Resolve missing information or decision',
        decision.id,
        input.followupAt,
      );
      return decision;
    });
  }

  expireNativeRequest(taskId: string, assignmentId: string, requestId: string): void {
    this.options.uow.run(() => {
      const assignment = this.options.repos.assignments.get(assignmentId);
      if (assignment?.taskId === taskId) this.expireNativeRequests(assignment, requestId);
    });
  }

  nativeDialogFact(taskId: string, assignmentId: string, requestId: string, state: 'returned' | 'closed'): void {
    this.options.uow.run(() => {
      const task = this.get(taskId);
      if (task.currentAssignmentId !== assignmentId) return;
      if (state === 'closed') {
        this.closeNativeDialogs(task, this.assignment(assignmentId), requestId);
        return;
      }
      for (const decision of this.decisions(taskId))
        if (decision.assignmentId === assignmentId && decision.liveNativeRequestId === requestId &&
            !decision.ownerApprovalEscalation && (decision.status === 'resolved' || decision.status === 'rejected'))
          this.options.repos.decisions.save({ ...decision, liveNativeRequestId: undefined });
    });
  }

  private deliverClosedDialogAnswers(task: Task, assignmentId: string): void {
    if (this.inputBlockingDecisions(task.id).length) return;
    const answered = this.decisions(task.id).filter(decision =>
      decision.assignmentId === assignmentId && decision.closedNativeRequestId &&
      (decision.status === 'resolved' || decision.status === 'rejected'));
    const sources = new Set(answered.map(decision => decision.answerInformationId ?? `decision:${decision.id}`));
    for (const input of this.pendingWork(task.id))
      if (!input.delivery && sources.has(input.informationId)) this.enqueueInput(input, assignmentId);
  }

  /** Only confirmed execution closure releases ordinary questions to the Task for continuation. */
  private closeNativeDialogs(task: Task, assignment?: Assignment, requestId?: string): Task | undefined {
    if (!assignment || assignment.taskId !== task.id) return;
    if (task.currentAssignmentId !== assignment.id || assignment.state !== 'active' ||
        terminal.has(task.status) || task.status === 'cancel_requested' || task.executionContextFence) {
      this.expireNativeRequests(assignment, requestId);
      return;
    }
    const ordinary = this.decisions(task.id).filter(decision => {
      if (decision.assignmentId !== assignment.id || decision.ownerApprovalEscalation || decision.status === 'cancelled') return false;
      if (requestId !== undefined) return decision.liveNativeRequestId === requestId;
      return decision.liveNativeRequestId || (decision.closedNativeRequestId && decision.status === 'pending');
    });
    for (const decision of ordinary) {
      if (decision.liveNativeRequestId)
        this.options.repos.decisions.save({ ...decision, closedNativeRequestId: decision.liveNativeRequestId, liveNativeRequestId: undefined });
      if (decision.status !== 'pending') {
        this.saveInput(task, decision.resolvedBy!, decision.answerInformationId ?? `decision:${decision.id}`,
          decision.response?.trim() || `Owner ${decision.status === 'resolved' ? 'confirmed' : 'declined'}: ${decision.question}`);
      }
    }
    this.expireNativeRequests(assignment, requestId);
    if (!ordinary.length) return;
    if (requestId) {
      this.deliverClosedDialogAnswers(task, assignment.id);
      return;
    }
    const pending = this.blockingDecisions(task.id);
    if (pending.length)
      return this.patch(task, { status: pending.some(item => item.kind !== 'needs_input') ? 'waiting_decision' : 'waiting_input' });
    this.assignWithin(task, task.preferredHarness, task.preferredNodeId);
    return this.get(task.id);
  }

  private expireNativeRequests(assignment?: Assignment, requestId?: string): void {
    if (!assignment) return;
    const expired = this.decisions(assignment.taskId).filter(
      (decision) =>
        decision.assignmentId === assignment.id &&
        decision.liveNativeRequestId &&
        (requestId === undefined || decision.liveNativeRequestId === requestId) &&
        decision.status === 'pending',
    );
    if (!expired.length) return;
    const resolvedAt = this.options.clock.now();
    for (const decision of expired)
      this.options.repos.decisions.save({
        ...decision,
        status: 'cancelled',
        resolvedAt,
        response: 'The original native request is no longer active.',
      });
    const ids = new Set(expired.map((decision) => decision.id));
    for (const followup of this.followups(assignment.taskId))
      if (followup.decisionId && ids.has(followup.decisionId))
        this.options.repos.followups.save({ ...followup, state: 'resolved' });
  }

  private workerMaterialQuestion(decision: DecisionRequest): boolean {
    return (
      decision.kind === 'needs_input' &&
      decision.workerIssue?.origin === 'worker_material' &&
      !decision.collaboration &&
      !decision.dependencyReview &&
      !decision.dependencyIssueId &&
      !decision.memoryRequest &&
      !decision.requestedScope
    );
  }

  private markMaterialWaiting(task: Task): void {
    if (['queued', 'running', 'waiting_external'].includes(task.status))
      this.patch(task, { status: 'waiting_input' });
  }

  private pauseForIssue(task: Task, decision: DecisionRequest): void {
    this.patch(this.get(task.id), {
      status: decision.kind === 'needs_input' ? 'waiting_input' : 'waiting_decision',
    });
    this.options.operations.enqueue(
      'execution.stop',
      { taskId: task.id, assignmentId: decision.assignmentId!, reason: `pause:${decision.id}` },
      `pause:${decision.id}`,
    );
  }

  requestDisclosureDecision(
    taskId: string,
    question: string,
    requestedScope?: Partial<AuthorizationScope>,
  ): DecisionRequest {
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      const existing = this.decisions(taskId).find(
        (item) =>
          item.kind === 'disclosure' &&
          item.status === 'pending' &&
          item.question === question &&
          JSON.stringify(item.requestedScope) === JSON.stringify(requestedScope),
      );
      return (
        existing ??
        this.decisionWithin(
          task,
          'disclosure',
          question,
          this.options.identity.ownerId,
          undefined,
          requestedScope,
        )
      );
    });
  }

  /** Retire an obsolete transport approval without inventing an owner decision or changing business execution. */
  cancelDisclosureDecision(taskId: string, id: string, reason: string): boolean {
    if (!reason.trim()) throw new Error('Disclosure cancellation requires a reason');
    return this.options.uow.run(() => {
      const decision = this.options.repos.decisions.get(id);
      if (
        !decision ||
        decision.taskId !== taskId ||
        decision.kind !== 'disclosure' ||
        decision.status !== 'pending'
      )
        return false;
      this.options.repos.decisions.save({
        ...decision,
        status: 'cancelled',
        response: reason,
        resolvedBy: this.options.identity.agentId,
        resolvedAt: this.options.clock.now(),
      });
      for (const followup of this.followups(taskId).filter(
        (item) => item.decisionId === id && item.state !== 'resolved',
      ))
        this.options.repos.followups.save({ ...followup, state: 'resolved' });
      return true;
    });
  }

  /** T turns an explicit denied Worker recall into a bound, durable authorization question. */
  requestMemoryDecision(input: {
    taskId: string;
    assignmentId: string;
    workerId: string;
    deliveryId: string;
    query: string;
    purpose: string;
  }): DecisionRequest {
    return this.options.uow.run(() => {
      const task = this.get(input.taskId);
      if (
        task.currentAssignmentId !== input.assignmentId ||
        task.workerId !== input.workerId ||
        terminal.has(task.status) ||
        task.status === 'cancel_requested' ||
        task.executionContextFence?.assignmentId === input.assignmentId
      )
        throw new Error('Memory request belongs to a stale or inactive task execution');
      const query = input.query.trim();
      const purpose = input.purpose.trim();
      if (!query || !purpose || !input.deliveryId.trim())
        throw new Error('Memory decision needs a query, purpose and Q delivery reference');
      const existing = this.decisions(task.id).find((decision) => {
        const request = decision.memoryRequest;
        if (!request || request.authorizationId !== task.authorization.id) return false;
        if (
          decision.status === 'rejected' &&
          request.rejectedMemoryEpoch === (task.memoryAuthorizationEpoch ?? 0)
        )
          return true;
        return (
          decision.status === 'pending' &&
          request.memoryAuthorizationEpoch === (task.memoryAuthorizationEpoch ?? 0) &&
          (!task.authorization.allowMemory || (request.query === query && request.purpose === purpose))
        );
      });
      if (existing) {
        if (!existing.memoryRequest!.deliveryIds.includes(input.deliveryId)) {
          const updated = {
            ...existing,
            memoryRequest: {
              ...existing.memoryRequest!,
              deliveryIds: [...existing.memoryRequest!.deliveryIds, input.deliveryId],
            },
          };
          this.options.repos.decisions.save(updated);
          return updated;
        }
        return existing;
      }
      const policy = this.options.policy.readDecision({ ...task.authorization, allowMemory: true }, 'memory');
      const describe = (value: string) =>
        value.length > 1000
          ? `${value.slice(0, 1000)}… (full value is preserved in the request record)`
          : value;
      const question = `${policy.outcome === 'ask' ? '是否允许这一次查询长期记忆？' : '是否允许这项工作使用长期记忆？'}查询“${describe(query)}”，用于“${describe(purpose)}”。${policy.outcome === 'deny' ? '当前设置禁止访问，需要先修改授权。' : ''}`;
      const pending = this.reportIssue({
        taskId: task.id,
        assignmentId: input.assignmentId,
        kind: 'scope_change',
        question,
        requestedScope: { allowMemory: true },
      });
      const decision: DecisionRequest = {
        ...pending,
        kind: 'memory_authorization',
        memoryRequest: {
          query,
          purpose,
          workerId: input.workerId,
          deliveryIds: [input.deliveryId],
          authorizationId: task.authorization.id,
          authorizationRevision: task.authorization.revision,
          memoryAuthorizationEpoch: task.memoryAuthorizationEpoch ?? 0,
          taskMemoryWasAllowed: task.authorization.allowMemory,
          policyRuleId: policy.ruleId,
        },
      };
      this.options.repos.decisions.save(decision);
      return decision;
    });
  }

  /** Current policy remains authoritative; an 'ask' can be satisfied by an exact owner-approved request. */
  memoryRequestAuthorization(
    taskId: string,
    query: string,
    purpose: string,
    requireScopedApproval = false,
  ): boolean {
    const task = this.get(taskId);
    if (!task.authorization.allowMemory) return false;
    const policy = this.options.policy.readDecision(task.authorization, 'memory');
    if (policy.outcome === 'deny') return false;
    if (policy.outcome === 'allow') return !requireScopedApproval;
    return this.decisions(taskId).some((decision) => {
      const request = decision.memoryRequest;
      return (
        decision.status === 'resolved' &&
        request?.authorizationId === task.authorization.id &&
        request.approvedMemoryEpoch === (task.memoryAuthorizationEpoch ?? 0) &&
        request.approvedPolicyRuleId === policy.ruleId &&
        (request.query === '*' || (request.query === query.trim() && request.purpose === purpose.trim()))
      );
    });
  }

  /** Explicit owner control is separate from model-authored text and never broadens other permissions. */
  updateMemoryAuthorization(taskId: string, principal: Principal, allowMemory: boolean): Task {
    if (!principal.verified || principal.kind !== 'owner' || principal.id !== this.options.identity.ownerId)
      throw new Error('Only the verified owner can change task memory authorization');
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      if (terminal.has(task.status) || task.status === 'cancel_requested')
        throw new Error('Task is no longer accepting authorization changes');
      const proposed = { ...task.authorization, allowMemory, revision: task.authorization.revision + 1 };
      const memoryEpoch = (task.memoryAuthorizationEpoch ?? 0) + 1;
      const policy = this.options.policy.readDecision(proposed, 'memory');
      if (allowMemory && policy.outcome === 'deny')
        throw new Error('Current policy denies memory access; change the policy before granting task access');
      const at = this.options.clock.now();
      const id = this.options.ids.next();
      const decision: DecisionRequest = {
        id,
        taskId,
        kind: 'memory_authorization',
        question: `Owner explicitly ${allowMemory ? 'enabled' : 'disabled'} task memory access`,
        recipientId: principal.id,
        status: allowMemory ? 'resolved' : 'rejected',
        resolvedBy: principal.id,
        resolvedAt: at,
        createdAt: at,
        memoryRequest: {
          query: '*',
          purpose: 'Explicit task memory authorization',
          workerId: task.workerId,
          deliveryIds: [],
          authorizationId: proposed.id,
          authorizationRevision: task.authorization.revision,
          memoryAuthorizationEpoch: task.memoryAuthorizationEpoch ?? 0,
          taskMemoryWasAllowed: task.authorization.allowMemory,
          ...(allowMemory
            ? {
                approvedAuthorizationRevision: proposed.revision,
                approvedPolicyRuleId: policy.ruleId,
                approvedMemoryEpoch: memoryEpoch,
              }
            : { rejectedAuthorizationRevision: proposed.revision, rejectedMemoryEpoch: memoryEpoch }),
        },
      };
      for (const pending of this.decisions(taskId).filter(
        (item) => item.kind === 'memory_authorization' && item.status === 'pending',
      ))
        this.options.repos.decisions.save({
          ...pending,
          status: 'cancelled',
          resolvedBy: principal.id,
          resolvedAt: at,
          response: 'Replaced by explicit owner memory authorization',
        });
      this.options.repos.decisions.save(decision);
      const updated = this.patch(task, { authorization: proposed, memoryAuthorizationEpoch: memoryEpoch });
      this.saveInput(
        updated,
        principal.id,
        `decision:${id}`,
        allowMemory
          ? 'The owner enabled task memory access; current source and audience limits still apply.'
          : 'The owner declined memory access. Continue using task materials only and do not request memory again under this authorization.',
      );
      if (task.currentAssignmentId)
        this.options.operations.enqueue(
          'execution.stop',
          { taskId, assignmentId: task.currentAssignmentId, reason: 'memory_authorization_changed' },
          `memory-authorization-stop:${id}`,
        );
      if (!this.blockingDecisions(taskId).length)
        this.assignWithin(updated, updated.preferredHarness, updated.preferredNodeId);
      return this.get(taskId);
    });
  }

  receiveCollaborationIssue(
    taskId: string,
    input: {
      peerId: string;
      collaborationId: string;
      questionId: string;
      question: string;
      threadId: string;
      whole: boolean;
    },
  ): DecisionRequest | undefined {
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      const existing = this.decisions(taskId).find(
        (item) =>
          item.collaboration?.id === input.collaborationId &&
          item.collaboration.peerId === input.peerId &&
          item.collaboration.questionId === input.questionId,
      );
      if (existing) {
        if (existing.question !== input.question || existing.collaboration!.whole !== input.whole)
          throw new Error('Collaboration question identity reused with different content');
        return existing;
      }
      if (!input.question.trim() || !input.questionId.trim())
        throw new Error('Collaboration question is empty');
      if (
        task.status === 'cancelled' ||
        task.status === 'cancel_requested' ||
        task.status === 'failed' ||
        (input.whole && task.status === 'completed')
      )
        return undefined;
      if (input.whole) {
        if (
          task.preferredHarness !== 'external' ||
          task.preferredNodeId !== `peer:${input.peerId}` ||
          !task.authorization.allowedPeers.includes(input.peerId)
        )
          throw new Error('Collaboration question is not bound to this execution Peer');
      } else {
        const dependency = this.dependencies(taskId).find(
          (item) => item.id === input.collaborationId && item.peerId === input.peerId,
        );
        if (!dependency) throw new Error('Collaboration question is not bound to this task dependency');
        if (['verified', 'cancelled', 'rejected'].includes(dependency.state)) return undefined;
      }
      const pending = this.decisionWithin(task, 'needs_input', input.question, this.options.identity.ownerId);
      const decision = {
        ...pending,
        collaboration: {
          id: input.collaborationId,
          peerId: input.peerId,
          questionId: input.questionId,
          threadId: input.threadId,
          whole: input.whole,
        },
      };
      this.options.repos.decisions.save(decision);
      if (input.whole) this.patch(task, { status: 'waiting_input' });
      return decision;
    });
  }

  requestCoordinationDecision(taskId: string, principal: Principal, question: string): DecisionRequest {
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      if (
        !principal.verified ||
        principal.id !== this.options.identity.ownerId ||
        !canAcceptWorkInput(task) ||
        terminal.has(task.status)
      )
        throw new Error('Coordination decision is not authorized for this Task');
      const existing = this.blockingDecisions(taskId);
      if (existing.length) throw new Error('Task already has an unresolved question');
      const decision = this.decisionWithin(task, 'needs_decision', question, this.options.identity.ownerId);
      this.patch(task, { status: 'waiting_decision' });
      if (task.currentAssignmentId)
        this.options.operations.enqueue(
          'execution.stop',
          { taskId, assignmentId: task.currentAssignmentId, reason: `coordination:${decision.id}` },
          `coordination-pause:${decision.id}`,
        );
      return decision;
    });
  }
  requestContextReview(taskId: string, question: string): DecisionRequest | undefined {
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      if (terminal.has(task.status) || task.status === 'cancel_requested') return undefined;
      const pending = this.decisions(taskId).find(
        (item) => item.kind === 'context_review' && item.status === 'pending',
      );
      if (pending) return pending;
      const decision = this.decisionWithin(
        task,
        'context_review',
        question,
        this.options.identity.ownerId,
        task.currentAssignmentId,
      );
      this.patch(task, { status: 'waiting_decision' });
      if (task.currentAssignmentId)
        this.options.operations.enqueue(
          'execution.stop',
          { taskId, assignmentId: task.currentAssignmentId, reason: `pause:${decision.id}` },
          `pause:${decision.id}`,
        );
      return decision;
    });
  }

  updateRequirements(
    taskId: string,
    principal: Principal,
    input: { goal?: string; criteria?: Task['criteria']; response?: string },
  ): Task {
    if (!principal.verified || principal.id !== this.options.identity.ownerId)
      throw new Error('Only the verified owner can update task requirements');
    if (!input.goal?.trim() && !input.criteria?.length && !input.response?.trim())
      throw new Error('Updated requirements are empty');
    if (
      (input.goal !== undefined && !input.goal.trim()) ||
      (input.criteria !== undefined &&
        (!input.criteria.length ||
          new Set(input.criteria.map((item) => item.id)).size !== input.criteria.length)) ||
      input.criteria?.some((item) => !item.id.trim() || !item.description.trim())
    )
      throw new Error('Invalid updated requirements');
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      if (terminal.has(task.status) || task.status === 'cancel_requested')
        throw new Error('Terminal or cancelling tasks cannot have their requirements changed');
      const response = input.response?.trim();
      const goal = input.goal?.trim() ?? task.goal;
      if (!response && !input.criteria)
        return goal === task.goal ? task : this.patch(task, { goal });
      const criteria = input.criteria ?? task.criteria;
      const updated = this.patch(task, {
        goal,
        criteria,
        criteriaRevision: task.criteriaRevision + 1,
        acceptedAt: undefined,
      });
      for (const decision of this.decisions(taskId).filter(
        (item) => item.kind === 'acceptance' && item.status === 'pending',
      ))
        this.options.repos.decisions.save({
          ...decision,
          status: 'cancelled',
          resolvedBy: principal.id,
          resolvedAt: this.options.clock.now(),
          response: 'Requirements changed; the previous acceptance question no longer applies',
        });
      const requirementsText = response || `The owner updated the completion criteria: ${JSON.stringify(criteria)}`;
      this.saveInput(
        updated,
        principal.id,
        `requirements:${task.id}:${updated.criteriaRevision}`,
        requirementsText,
      );
      if (task.currentAssignmentId)
        this.options.operations.enqueue(
          'execution.stop',
          { taskId, assignmentId: task.currentAssignmentId, reason: 'requirements_changed' },
          `requirements-stop:${task.currentAssignmentId}:${updated.criteriaRevision}`,
        );
      if (!this.blockingDecisions(task.id).length)
        this.assignWithin(updated, updated.preferredHarness, updated.preferredNodeId);
      return this.get(taskId);
    });
  }

  resolveDecision(
    decisionId: string,
    principal: Principal,
    resolution: {
      approved: boolean;
      response?: string;
      scope?: Partial<AuthorizationScope>;
      informationId?: string;
    },
  ): Task {
    return this.options.uow.run(() => {
      const decision = this.options.repos.decisions.get(decisionId);
      if (!decision) throw new Error('Decision request not found');
      const task = this.get(decision.taskId);
      if (
        !principal.verified ||
        (principal.id !== this.options.identity.ownerId &&
          !(decision.kind === 'needs_input' && principal.id === decision.recipientId))
      )
        throw new Error('Decision response is not authorized');
      if (decision.status !== 'pending') {
        if (decision.status === 'cancelled')
          throw new DecisionConflictError(
            'This decision was cancelled and can no longer receive a response.',
          );
        if (decision.workerIssue?.resolvedByReportId)
          throw new DecisionConflictError('The Worker already closed this question in its report.');
        if ((decision.status === 'resolved') !== resolution.approved)
          throw new DecisionConflictError(
            `Conflicting response: this decision was already ${decision.status === 'resolved' ? 'approved' : 'rejected'}.`,
          );
        if (
          decision.kind === 'needs_input' &&
          resolution.approved &&
          decision.response?.trim() !== resolution.response?.trim()
        )
          throw new DecisionConflictError(
            'Conflicting response: a different answer was already saved for this question.',
          );
        return task;
      }
      if (decision.kind === 'memory_authorization' && principal.kind !== 'owner')
        throw new Error('Only the verified owner may decide memory authorization');
      if (decision.kind === 'needs_input' && resolution.approved && !resolution.response?.trim())
        throw new Error('Missing information response is empty');
      if (decision.dependencyReview) {
        const review = decision.dependencyReview;
        const dependency = this.options.repos.dependencies.get(review.dependencyId);
        if (
          terminal.has(task.status) ||
          task.status === 'cancel_requested' ||
          !dependency ||
          dependency.taskId !== task.id ||
          dependency.supersededByDependencyId ||
          dependency.state !== 'result_received' ||
          dependency.resultRevision !== review.resultRevision ||
          task.criteriaRevision !== review.criteriaRevision ||
          !dependency.result?.trim()
        )
          throw new Error('The dependency result or task requirements are no longer current');
        this.options.repos.decisions.save({
          ...decision,
          status: resolution.approved ? 'resolved' : 'rejected',
          response: resolution.response,
          resolvedBy: principal.id,
          resolvedAt: this.options.clock.now(),
        });
        for (const followup of this.followups(task.id).filter((item) => item.decisionId === decision.id))
          this.options.repos.followups.save({ ...followup, state: 'resolved' });
        const reviewed = {
          ...dependency,
          assessments: [
            ...(dependency.assessments ?? []),
            {
              resultRevision: review.resultRevision,
              criteriaRevision: review.criteriaRevision,
              outcome: resolution.approved ? ('pass' as const) : ('revise' as const),
              reason: `Owner ${resolution.approved ? 'confirmed' : 'rejected'} this exact collaborator result${resolution.response?.trim() ? `: ${resolution.response.trim()}` : ''}`,
              evidenceRefs: dependency.evidenceRefs,
              source: 'owner' as const,
              createdAt: this.options.clock.now(),
            },
          ],
          updatedAt: this.options.clock.now(),
        };
        this.options.repos.dependencies.save(reviewed);
        if (resolution.approved) this.verifyDependencyWithin(task, reviewed);
        else
          this.createFollowupWithin(
            task,
            principal.id,
            `Collaborator result for ${dependency.goal} was not accepted. Supply corrected material or explicitly re-delegate this dependency.`,
            'Rejected subsidiary result remains an unsatisfied dependency',
          );
        return this.get(task.id);
      }
      const materialAnswer =
        this.workerMaterialQuestion(decision) && resolution.approved
          ? (resolution.informationId ?? `decision:${decision.id}`)
          : undefined;
      this.options.repos.decisions.save({
        ...decision,
        status: resolution.approved ? 'resolved' : 'rejected',
        response: resolution.response,
        resolvedBy: principal.id,
        resolvedAt: this.options.clock.now(),
        ...(materialAnswer !== undefined ? { answerInformationId: materialAnswer } : {}),
        ...((decision.liveNativeRequestId || decision.closedNativeRequestId) && resolution.informationId
          ? { answerInformationId: resolution.informationId } : {}),
      });
      for (const followup of this.followups(task.id).filter(
        (followup) => followup.decisionId === decision.id,
      ))
        this.options.repos.followups.save({ ...followup, state: 'resolved' });
      if (decision.liveNativeRequestId) return task;
      if (decision.closedNativeRequestId) {
        if (terminal.has(task.status) || task.status === 'cancel_requested') return task;
        const answer = resolution.response?.trim() || `Owner ${resolution.approved ? 'confirmed' : 'declined'}: ${decision.question}`;
        this.saveInput(task, principal.id, resolution.informationId ?? `decision:${decision.id}`, answer);
        if (this.inputBlockingDecisions(task.id).length) return task;
        if (task.currentAssignmentId && ['running', 'queued'].includes(task.status))
          this.deliverClosedDialogAnswers(task, task.currentAssignmentId);
        else this.assignWithin(task, task.preferredHarness, task.preferredNodeId);
        return this.get(task.id);
      }
      if (this.workerMaterialQuestion(decision)) {
        if (materialAnswer !== undefined)
          this.recordInput(task.id, principal, materialAnswer, resolution.response!.trim(), undefined, true);
        return this.get(task.id);
      }
      if (decision.collaboration) {
        if (!resolution.approved) return task;
        const collaboration = decision.collaboration;
        const response = resolution.response!.trim();
        const answerInput = this.saveInput(
          task,
          principal.id,
          resolution.informationId ?? `decision:${decision.id}`,
          response,
          // The collaborator consumes this answer. A subsidiary answer is context for the main Worker.
          collaboration.whole ? undefined : { role: 'reference' },
        );
        this.options.operations.enqueue(
          'communication.prepare',
          {
            taskId: task.id,
            assignmentId: task.currentAssignmentId,
            taskInputId: answerInput.id,
            recipientId: collaboration.peerId,
            audienceIds: [collaboration.peerId],
            text: response,
            purpose: 'Provide the requested collaboration input',
            refs: [],
            threadId: collaboration.threadId,
            collaborationId: collaboration.id,
            collaboration: {
              type: 'input',
              id: collaboration.id,
              input: response,
              questionId: collaboration.questionId,
            },
          },
          `collaboration-answer:${decision.id}`,
        );
        return collaboration.whole && !terminal.has(task.status) && task.status !== 'cancel_requested'
          ? this.patch(task, {
              status: this.blockingDecisions(task.id).length ? 'waiting_input' : 'waiting_external',
            })
          : task;
      }
      if (decision.kind === 'memory_authorization' && decision.memoryRequest) {
        const authorization = {
          ...task.authorization,
          allowMemory: resolution.approved,
          revision: task.authorization.revision + 1,
        };
        const memoryEpoch =
          (task.memoryAuthorizationEpoch ?? 0) +
          (task.authorization.allowMemory !== resolution.approved ? 1 : 0);
        const policy = this.options.policy.readDecision(authorization, 'memory');
        if (resolution.approved && policy.outcome === 'deny')
          throw new Error('Current policy denies memory access; change the policy before approving');
        const request = {
          ...decision.memoryRequest,
          ...(resolution.approved
            ? {
                approvedAuthorizationRevision: authorization.revision,
                approvedPolicyRuleId: policy.ruleId,
                approvedMemoryEpoch: memoryEpoch,
              }
            : { rejectedAuthorizationRevision: authorization.revision, rejectedMemoryEpoch: memoryEpoch }),
        };
        this.options.repos.decisions.save({
          ...decision,
          memoryRequest: request,
          status: resolution.approved ? 'resolved' : 'rejected',
          response: resolution.response,
          resolvedBy: principal.id,
          resolvedAt: this.options.clock.now(),
        });
        const updated = this.patch(task, { authorization, memoryAuthorizationEpoch: memoryEpoch });
        this.saveInput(
          updated,
          principal.id,
          resolution.informationId ?? `decision:${decision.id}`,
          resolution.response?.trim() ||
            (resolution.approved
              ? 'The owner approved memory access within current policy, source and recipient limits.'
              : 'The owner declined memory access. Continue using task materials only; do not request memory again under this authorization.'),
        );
        const remaining = this.blockingDecisions(task.id);
        if (remaining.length)
          return this.patch(updated, {
            status: remaining.some((item) => item.kind !== 'needs_input')
              ? 'waiting_decision'
              : 'waiting_input',
          });
        this.assignWithin(updated, updated.preferredHarness, updated.preferredNodeId);
        return this.get(task.id);
      }
      if (decision.kind === 'context_review') {
        if (!resolution.approved) return this.patch(task, { status: 'waiting_decision' });
        if (resolution.response?.trim()) {
          this.saveInput(
            task,
            principal.id,
            resolution.informationId ?? `decision:${decision.id}`,
            resolution.response.trim(),
          );
        }
        const updated = this.patch(task, { completedAt: undefined, completionSource: undefined });
        if (!this.blockingDecisions(task.id).length)
          this.assignWithin(updated, updated.preferredHarness, updated.preferredNodeId);
        return this.get(task.id);
      }
      if (decision.kind === 'disclosure') {
        if (!resolution.approved) return task;
        const authorization = {
          ...task.authorization,
          ...(decision.requestedScope ?? {}),
          ...(resolution.scope ?? {}),
          id: task.authorization.id,
          actorId: task.authorization.actorId,
          revision: task.authorization.revision + 1,
        };
        return this.patch(task, {
          authorization,
          memoryAuthorizationEpoch:
            (task.memoryAuthorizationEpoch ?? 0) +
            (task.authorization.allowMemory !== authorization.allowMemory ? 1 : 0),
        });
      }
      if (decision.kind === 'acceptance') {
        if (resolution.approved) {
          if (!task.result || task.result.assignmentId !== task.currentAssignmentId)
            throw new Error('Result assignment is no longer current');
          return this.acceptWithin(task, principal.id);
        }
        return this.patch(task, { status: 'needs_review' });
      }
      if (!resolution.approved && decision.kind === 'authorization') {
        this.originReceiptWithin(task, 'rejected');
        return this.patch(task, { status: 'cancelled' });
      }
      if (!resolution.approved && decision.kind !== 'scope_change' && decision.kind !== 'needs_decision')
        return this.patch(task, { status: 'waiting_input' });
      let updated = task;
      if (resolution.approved && ['authorization', 'scope_change'].includes(decision.kind)) {
        const authorization: AuthorizationScope = {
          ...task.authorization,
          ...(decision.requestedScope ?? {}),
          ...(resolution.scope ?? {}),
          id: task.authorization.id,
          revision: task.authorization.revision + 1,
          actorId: task.authorization.actorId,
        };
        updated = this.patch(task, {
          authorization,
          memoryAuthorizationEpoch:
            (task.memoryAuthorizationEpoch ?? 0) +
            (task.authorization.allowMemory !== authorization.allowMemory ? 1 : 0),
        });
      }
      if (resolution.response?.trim() || !resolution.approved || decision.kind === 'needs_decision')
        this.saveInput(
          updated,
          principal.id,
          resolution.informationId ?? `decision:${decision.id}`,
          resolution.response?.trim() ||
            (decision.kind === 'needs_decision'
              ? `The owner ${resolution.approved ? 'approved' : 'declined'} this decision: ${decision.question}. Continue within the existing authorization.`
              : 'The requested scope change was declined. Continue only within the original authorization.'),
        );
      const remaining = this.blockingDecisions(task.id);
      if (remaining.length)
        return this.patch(updated, {
          status: remaining.some((item) => item.kind !== 'needs_input')
            ? 'waiting_decision'
            : 'waiting_input',
        });
      this.assignWithin(updated, updated.preferredHarness, updated.preferredNodeId);
      if (decision.kind === 'authorization') this.originReceiptWithin(updated, 'accepted');
      return this.get(task.id);
    });
  }

  /** Seal the current dispatch when its ready submission can be accepted. */
  recordReadyReply(taskId: string, result: TaskResult): void {
    if (!result.replyId || !result.text.trim()) throw new Error('Ready reply identity and text are required');
    this.options.uow.run(() => {
      const task = this.get(taskId);
      const existing = this.reportRecords(taskId).find(
        (record) =>
          record.assignmentId === result.assignmentId &&
          (record.kind === 'reply' || record.kind === 'result') &&
          (record.payload as TaskResult).replyId === result.replyId,
      );
      if (existing) {
        if (JSON.stringify(existing.payload) !== JSON.stringify(result))
          throw new Error('Ready reply conflicts with the recorded submission');
        return;
      }
      const stale =
        !this.currentResult(task, result) || terminal.has(task.status) || task.status === 'cancel_requested';
      const report = this.saveReport(taskId, result.assignmentId, 'reply', result, stale);
      if (stale || this.inputBlockingDecisions(taskId).length) return;
      this.applyResultCoverage(task, result, report.id);
      if (
        result.unresolved?.length ||
        this.blockingDecisions(taskId).length ||
        !this.dependenciesSatisfied(taskId)
      )
        return;
      const dependencyRevisions = Object.fromEntries(
        this.dependencies(taskId)
          .filter((dependency) => dependency.required && !dependency.supersededByDependencyId)
          .map((dependency) => [dependency.id, dependency.resultRevision ?? 1]),
      );
      this.options.repos.reports.save({
        ...report,
        readyDelivery: { criteriaRevision: task.criteriaRevision, dependencyRevisions },
      });
      if (!task.origin && task.resultDelivery !== 'together')
        this.enqueueResultNotification(task, result, 'worker');
      if (this.pendingWork(taskId).length) return;
      const assignment = this.options.repos.assignments.get(result.assignmentId)!;
      this.options.repos.assignments.save({
        ...assignment,
        state: 'closed',
        readyReplyId: result.replyId,
        closedAt: this.options.clock.now(),
      });
    });
  }

  async submitResult(taskId: string, result: TaskResult): Promise<Task> {
    if (!result.text.trim()) throw new Error('Worker result is empty');
    const report = this.options.uow.run(() => {
      const task = this.get(taskId);
      const existing = this.options.repos.reports
        .list()
        .find(
          (item) =>
            item.taskId === taskId &&
            item.assignmentId === result.assignmentId &&
            item.kind === 'result' &&
            (item.payload as TaskResult).replyId === result.replyId,
        );
      if (existing) {
        if (JSON.stringify(existing.payload) !== JSON.stringify(result))
          throw new Error('Result conflicts with the recorded submission');
        return existing;
      }
      const staged = result.replyId && this.submittedResult(taskId, result.assignmentId, result.replyId);
      if (staged && JSON.stringify(staged) !== JSON.stringify(result))
        throw new Error('Result conflicts with the recorded submission');
      const stale =
        !this.currentResult(task, result) || terminal.has(task.status) || task.status === 'cancel_requested';
      const record = this.saveReport(taskId, result.assignmentId, 'result', result, stale);
      if (!stale && !terminal.has(task.status) && task.status !== 'cancel_requested')
        this.patch(task, { result });
      return record;
    });
    return this.finalizeResultReport(taskId, report.id);
  }

  /** Accept an authenticated execution fact after lifecycle checks, not a second judgement of its content. */
  async finalizeResultReport(taskId: string, reportId: string): Promise<Task> {
    return this.options.uow.run(() => {
      const report = this.options.repos.reports.get(reportId);
      if (!report || report.taskId !== taskId || report.kind !== 'result')
        throw new Error('Result report not found');
      const task = this.get(taskId);
      const result = report.payload as TaskResult;
      if (
        report.stale ||
        !this.currentResult(task, result) ||
        terminal.has(task.status) ||
        task.status === 'cancel_requested'
      )
        return task;
      if (!result.text.trim()) throw new Error('Worker result is empty');
      if (this.inputBlockingDecisions(taskId).some((decision) => decision.kind !== 'acceptance')) return task;
      this.applyResultCoverage(task, result, report.id);
      const pending = this.blockingDecisions(taskId);
      // A later work input may answer the open material question. Let the Worker
      // read it before deciding the old wait; actual approvals still block it.
      if (!this.inputBlockingDecisions(taskId).length && this.pendingWork(taskId).length)
        return this.patch(task, { result });
      if (pending.length)
        return this.patch(task, {
          result,
          status: pending.some((item) => item.kind !== 'needs_input') ? 'waiting_decision' : 'waiting_input',
        });
      if (result.unresolved?.length) return this.patch(task, { result, status: 'waiting_input' });
      if (!this.dependenciesSatisfied(taskId))
        return this.patch(task, { result, status: 'waiting_external' });
      const staged = this.reportRecords(taskId).find(
        (item) =>
          item.kind === 'reply' &&
          item.assignmentId === result.assignmentId &&
          (item.payload as TaskResult).replyId === result.replyId,
      );
      if (staged && !this.deliverableReply(task, staged))
        return this.settleWithoutResult(
          taskId,
          result.assignmentId,
          'Submitted reply no longer covers the required work.',
          result.text,
        );
      return this.completeWithin({ ...task, result }, 'worker');
    });
  }

  private applyResultCoverage(task: Task, result: TaskResult, reportId: string): void {
    const inputs = this.inputs(task.id);
    const covered = new Set(result.handledInputIds ?? []);
    for (const input of inputs) {
      if (
        covered.has(input.id) &&
        (input.role ?? 'work') === 'work' &&
        (input.disposition ?? 'pending') === 'pending'
      )
        this.reportInputDisposition({
          taskId: task.id,
          inputId: input.id,
          assignmentId: result.assignmentId,
          epoch: task.assignmentEpoch,
          routeRevision: input.routeRevision ?? 1,
          disposition: 'handled',
        });
    }
    if (result.unresolved?.length || this.pendingWork(task.id).length) return;
    for (const decision of this.decisions(task.id).filter(
      (question) =>
        question.status === 'pending' &&
        this.workerMaterialQuestion(question) &&
        question.workerIssue?.workerId === task.workerId,
    )) {
      const boundary = decision.workerIssue?.afterInputId;
      if (
        decision.workerIssue?.blocking &&
        boundary &&
        !inputs
          .slice(inputs.findIndex((input) => input.id === boundary) + 1)
          .some((input) => covered.has(input.id))
      )
        continue;
      this.closeMaterialQuestion(decision, result, reportId);
    }
  }

  /** A lost native close acknowledgement cannot undo a ready reply already accepted by this Task. */
  private completeSealedReply(task: Task, assignment: Assignment | undefined): Task | undefined {
    if (
      assignment?.state !== 'closed' ||
      !assignment.readyReplyId ||
      assignment.id !== task.currentAssignmentId ||
      terminal.has(task.status) ||
      task.status === 'cancel_requested'
    )
      return;
    const record = this.reportRecords(task.id).find(
      (item) =>
        item.kind === 'reply' &&
        item.assignmentId === assignment.id &&
        (item.payload as TaskResult).replyId === assignment.readyReplyId,
    );
    if (!record || !this.deliverableReply(task, record)) return;
    const result = record.payload as TaskResult;
    if (
      !this.currentResult(task, result) ||
      this.blockingDecisions(task.id).length ||
      this.pendingWork(task.id).length ||
      !this.dependenciesSatisfied(task.id)
    )
      return;
    this.saveReport(task.id, assignment.id, 'result', result, false);
    return this.completeWithin({ ...task, result }, 'worker');
  }

  private deliverableReply(task: Task, report: TaskReportRecord): boolean {
    const ready = report.readyDelivery;
    if (!ready || report.stale || ready.criteriaRevision !== task.criteriaRevision) return false;
    return Object.entries(ready.dependencyRevisions).every(([id, revision]) => {
      const dependency = this.options.repos.dependencies.get(id);
      return dependency && !dependency.supersededByDependencyId && dependency.resultRevision === revision;
    });
  }

  private retireReadyReplies(taskId: string, assignmentId?: string): void {
    for (const reply of this.reportRecords(taskId)) {
      if (reply.readyDelivery && (!assignmentId || reply.assignmentId === assignmentId))
        this.options.repos.reports.save({ ...reply, readyDelivery: undefined });
    }
  }

  private currentResult(task: Task, result: TaskResult): boolean {
    const assignment = this.options.repos.assignments.get(result.assignmentId);
    return (
      !!assignment &&
      assignment.taskId === task.id &&
      assignment.workerId === task.workerId &&
      (assignment.state === 'active' ||
        (assignment.state === 'closed' && !!result.replyId && assignment.readyReplyId === result.replyId)) &&
      assignment.epoch === task.assignmentEpoch &&
      task.currentAssignmentId === assignment.id &&
      (result.epoch === undefined || result.epoch === assignment.epoch) &&
      task.executionContextFence?.assignmentId !== assignment.id
    );
  }
  private closeMaterialQuestion(decision: DecisionRequest, result: TaskResult, reportId: string): void {
    this.options.repos.decisions.save({
      ...decision,
      status: 'resolved',
      response: result.text,
      resolvedBy: this.get(decision.taskId).workerId,
      resolvedAt: this.options.clock.now(),
      workerIssue: { ...decision.workerIssue!, resolvedByReportId: reportId },
    });
    for (const followup of this.followups(decision.taskId).filter((item) => item.decisionId === decision.id))
      this.options.repos.followups.save({ ...followup, state: 'resolved' });
  }

  /** Explicit owner confirmation is retained for historical pending review items. */
  accept(taskId: string, principal: Principal): Task {
    if (!principal.verified || principal.id !== this.options.identity.ownerId)
      throw new Error('Only the owner may confirm a result');
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      if (task.status === 'completed') return task;
      if (
        !task.result ||
        !this.currentResult(task, task.result) ||
        !['needs_review', 'waiting_decision', 'waiting_external'].includes(task.status)
      )
        throw new Error('Task is not ready for result confirmation');
      return this.completeWithin(task, 'owner', principal.id);
    });
  }

  private acceptWithin(task: Task, actorId: string): Task {
    return this.completeWithin(task, 'owner', actorId);
  }

  /** A late delivery can satisfy the current ready result without waking the Worker. */
  artifactDeliveryConfirmed(taskId: string): void {
    this.options.uow.run(() => {
      const task = this.get(taskId);
      if (task.status === 'idle' && task.error === missingRequiredArtifact && task.currentAssignmentId)
        this.completeSealedReply(task, this.assignment(task.currentAssignmentId));
    });
  }

  private hasRequiredArtifact(task: Task, final: TaskResult): boolean {
    const required = this.requiredArtifacts(task);
    if (!required.length) return true;
    const bound = (result: TaskResult) => result.artifacts.filter(ref =>
      ref.taskId === task.id && ref.assignmentId === result.assignmentId);
    const files = bound(final);
    const satisfied = () => required.every(criterion =>
      files.some(file => matchesArtifactName(file.name, criterion.artifactName)));
    if (satisfied()) return true;
    return this.reportRecords(task.id).some(record => {
      if (record.stale || (record.kind !== 'reply' && record.kind !== 'result')) return false;
      const result = record.payload as TaskResult;
      const earlier = bound(result);
      if (!earlier.length) return false;
      const heldTogether = !task.origin && task.resultDelivery === 'together' && this.deliverableReply(task, record);
      if (!heldTogether && !this.options.artifactReplyDelivered?.(task.id, result, this.replyEffectKey(task, result))) return false;
      files.push(...earlier);
      return satisfied();
    });
  }

  private completeWithin(task: Task, source: 'worker' | 'owner', actorId?: string): Task {
    if (!task.result || !this.currentResult(task, task.result))
      throw new Error('Result assignment, authorization or execution context is no longer current');
    if (this.blockingDecisions(task.id).some((item) => source !== 'owner' || item.kind !== 'acceptance'))
      throw new Error('A required task question has not been resolved');
    if (task.result.unresolved?.length) throw new Error('The Worker reported unresolved work');
    if (source === 'owner')
      for (const input of this.pendingWork(task.id))
        this.reportInputDisposition({
          taskId: task.id,
          inputId: input.id,
          assignmentId: task.result.assignmentId,
          epoch: task.assignmentEpoch,
          routeRevision: input.routeRevision ?? 1,
          disposition: 'handled',
        });
    if (this.pendingWork(task.id).length) throw new Error('Pending work inputs have no business disposition');
    if (!this.dependenciesSatisfied(task.id))
      throw new Error('A required collaboration result has not reached this Worker execution');
    if (!this.hasRequiredArtifact(task, task.result)) {
      if (task.status === 'idle' && task.error === missingRequiredArtifact) return task;
      const idle = this.patch(task, { status: 'idle', error: missingRequiredArtifact });
      this.options.feedback?.report({
        key: `task:${task.id}:execution`,
        source: 'tasks',
        code: 'REQUIRED_ARTIFACT_MISSING',
        state: 'waiting',
        severity: 'warning',
        taskId: task.id,
        assignmentId: task.result.assignmentId,
        message: missingRequiredArtifact,
        impact: '已提交的答复保留，任务尚未完成。',
        next: '已有附件送达后会重新核对，也可以继续本任务补交附件。',
        audience: 'both',
      });
      return idle;
    }
    const completed = this.patch(task, {
      status: 'completed',
      ...(task.error === missingRequiredArtifact ? { error: undefined } : {}),
      completedAt: this.options.clock.now(),
      completionSource: source,
      resultDelivery: undefined,
    });
    const assignment = this.options.repos.assignments.get(task.result.assignmentId)!;
    if (assignment.state === 'active')
      this.options.repos.assignments.save({
        ...assignment,
        state: 'closed',
        closedAt: completed.completedAt,
        readyReplyId: task.result.replyId,
      });
    if (actorId)
      for (const decision of this.decisions(task.id).filter(
        (item) =>
          item.kind === 'acceptance' &&
          item.status === 'pending' &&
          item.assignmentId === task.result!.assignmentId,
      ))
        this.options.repos.decisions.save({
          ...decision,
          status: 'resolved',
          resolvedBy: actorId,
          resolvedAt: this.options.clock.now(),
          response: 'The owner explicitly confirmed the current result',
        });
    this.enqueueReadyReplies(task, source);
    this.enqueueResultNotification(task, task.result, source);
    this.options.onWorkFact?.(task.id, 'completed:' + task.result.assignmentId);
    if (task.authorization.allowRetention)
      this.options.operations.enqueue(
        'memory.result_evidence',
        { taskId: task.id, assignmentId: task.result.assignmentId },
        `result-evidence:${task.id}:${task.result.assignmentId}`,
      );
    if (task.origin)
      this.options.operations.enqueue(
        'communication.prepare',
        {
          taskId: task.id,
          assignmentId: task.result.assignmentId,
          recipientId: task.origin.peerId,
          audienceIds: [task.origin.peerId],
          text: task.result.text,
          purpose: 'Deliver the reported external assignment result',
          refs: task.result.evidenceRefs,
          threadId: task.origin.threadId,
          collaborationId: task.origin.collaborationId,
          collaboration: { type: 'result', id: task.origin.collaborationId, result: task.result.text },
        },
        `external-result:${task.id}:${task.result.assignmentId}`,
      );
    return completed;
  }

  private enqueueReadyReplies(task: Task, source: 'worker' | 'owner'): void {
    for (const report of this.reportRecords(task.id)) {
      if (report.kind === 'reply' && this.deliverableReply(task, report))
        this.enqueueResultNotification(task, report.payload as TaskResult, source);
    }
  }

  private replyEffectKey(task: Task, result: TaskResult): string {
    return result.replyId
      ? `task-delivery:${task.id}:${result.assignmentId}:reply:${result.replyId}`
      : `task-delivery:${task.id}:${result.assignmentId}`;
  }

  private enqueueResultNotification(task: Task, result: TaskResult, source: 'worker' | 'owner'): void {
    const effectKey = this.replyEffectKey(task, result);
    const existing = this.options.operations.list().find((operation) => operation.effectKey === effectKey);
    if (existing) {
      if (
        existing.kind !== 'notification.publish' ||
        existing.payload.text !== result.text ||
        existing.payload.assignmentId !== result.assignmentId
      )
        throw new Error('Reply delivery identity conflicts with the recorded answer');
      return;
    }
    const sourceInput = this.inputs(task.id)
      .filter(
        (input) =>
          (input.role ?? 'work') === 'work' &&
          result.handledInputIds?.includes(input.id) &&
          ((input.routeRevision ?? 1) > 1 || !!input.parentInformationId),
      )
      .at(-1);
    this.options.operations.enqueue(
      'notification.publish',
      {
        taskId: task.id,
        assignmentId: result.assignmentId,
        ...(result.replyId ? { replyId: result.replyId, notificationId: effectKey } : {}),
        recipientId: task.requesterId,
        text: result.text,
        completionSource: source,
        ...(sourceInput ? { sourceInputId: sourceInput.id } : {}),
      },
      effectKey,
    );
  }

  requestStop(taskId: string, principal: Principal): Task {
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      if (
        !(principal.verified && principal.id === this.options.identity.ownerId) &&
        !this.options.policy.canSupplyInput(principal, task)
      )
        throw new Error('Stop request is not authorized');
      if (terminal.has(task.status)) return task;
      this.retireReadyReplies(taskId);
      const updated = this.patch(
        task,
        {
          status:
            task.currentAssignmentId || !this.dependencyExecutionsSettled(task.id)
              ? 'cancel_requested'
              : 'cancelled',
        },
        true,
      );
      for (const decision of this.decisions(taskId).filter((decision) => decision.status === 'pending'))
        this.options.repos.decisions.save({
          ...decision,
          status: 'cancelled',
          resolvedBy: principal.id,
          resolvedAt: this.options.clock.now(),
          response: 'Task cancellation requested',
        });
      for (const followup of this.followups(taskId).filter((followup) => followup.state !== 'resolved'))
        this.options.repos.followups.save({ ...followup, state: 'resolved' });
      if (task.currentAssignmentId)
        this.options.operations.enqueue(
          'execution.stop',
          { taskId, assignmentId: task.currentAssignmentId, reason: 'owner_or_requester_cancel' },
          `stop:${task.currentAssignmentId}`,
        );
      for (const dependency of this.dependencies(taskId).filter((dependency) =>
        ['requested', 'accepted', 'cancel_requested'].includes(dependency.state),
      )) {
        this.options.repos.dependencies.save({
          ...dependency,
          state: 'cancel_requested',
          updatedAt: this.options.clock.now(),
        });
        this.options.operations.enqueue(
          'communication.prepare',
          {
            taskId,
            assignmentId: task.currentAssignmentId,
            recipientId: dependency.peerId,
            audienceIds: [dependency.peerId],
            text: 'Cancellation requested; report the actual execution state separately.',
            purpose: 'Request subsidiary cancellation',
            refs: [],
            threadId: task.threadId,
            collaborationId: dependency.id,
            collaboration: { type: 'cancel', id: dependency.id },
          },
          `collaboration-cancel:${dependency.id}`,
        );
      }
      return updated;
    });
  }
  resume(taskId: string, principal: Principal): Task {
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      if (!this.options.policy.canSupplyInput(principal, task)) throw new Error('Resume is not authorized');
      if (['running', 'cancel_requested', 'waiting_decision'].includes(task.status))
        throw new Error('Resolve the active execution or pending decision first');
      if (this.blockingDecisions(task.id).length) throw new Error('Resolve the pending task questions first');
      this.assignWithin(task, task.preferredHarness, task.preferredNodeId);
      return this.get(taskId);
    });
  }

  delegateRequest(
    taskId: string,
    principal: Principal,
    input: {
      peerId: string;
      goal: string;
      required?: boolean;
      audienceIds?: string[];
      refs?: TaskResult['evidenceRefs'];
      replacesDependencyId?: string;
    },
  ): TaskDependency {
    return this.options.uow.run(() => {
      let task = this.get(taskId);
      if (!principal.verified || ![task.workerId, this.options.identity.ownerId].includes(principal.id))
        throw new Error('Delegation proposer is not bound to this task');
      if (terminal.has(task.status) || task.status === 'cancel_requested')
        throw new Error('Task is no longer delegatable');
      const replaced = input.replacesDependencyId
        ? this.options.repos.dependencies.get(input.replacesDependencyId)
        : undefined;
      if (
        input.replacesDependencyId &&
        (principal.id !== this.options.identity.ownerId ||
          !replaced ||
          replaced.taskId !== task.id ||
          replaced.supersededByDependencyId ||
          ['verified', 'requested', 'accepted', 'cancel_requested'].includes(replaced.state))
      )
        throw new Error('Only the owner may re-delegate a settled, unverified dependency of this task');
      if (!input.goal.trim()) throw new Error('Delegated goal is empty');
      if (principal.id === this.options.identity.ownerId)
        task = this.patch(task, {
          authorization: {
            ...task.authorization,
            revision: task.authorization.revision + 1,
            allowExternal: true,
            allowedPeers: [...new Set([...task.authorization.allowedPeers, input.peerId])],
          },
        });
      const decision = this.options.policy.disclosure(
        task.authorization,
        input.peerId,
        input.audienceIds ?? [input.peerId],
      );
      if (decision.outcome !== 'allow') throw new Error(decision.reason);
      const dependency: TaskDependency = {
        id: this.options.ids.next(),
        taskId,
        peerId: input.peerId,
        required: replaced?.required ?? input.required ?? false,
        goal: input.goal,
        state: 'requested',
        evidenceRefs: input.refs ?? [],
        createdAt: this.options.clock.now(),
        updatedAt: this.options.clock.now(),
      };
      this.options.repos.dependencies.save(dependency);
      if (replaced) {
        this.options.repos.dependencies.save({
          ...replaced,
          supersededByDependencyId: dependency.id,
          updatedAt: this.options.clock.now(),
        });
        for (const pending of this.decisions(task.id).filter(
          (item) =>
            item.status === 'pending' &&
            (item.dependencyReview?.dependencyId === replaced.id || item.dependencyIssueId === replaced.id),
        )) {
          this.options.repos.decisions.save({
            ...pending,
            status: 'cancelled',
            resolvedAt: this.options.clock.now(),
            response: 'The owner re-delegated this dependency',
          });
          for (const followup of this.followups(task.id).filter((item) => item.decisionId === pending.id))
            this.options.repos.followups.save({ ...followup, state: 'resolved' });
        }
        if (
          ['waiting_decision', 'waiting_input'].includes(task.status) &&
          !this.blockingDecisions(task.id).length
        ) {
          if (task.result) this.patch(task, { status: 'waiting_external' });
          else this.assignWithin(task, task.preferredHarness, task.preferredNodeId);
        }
      }
      this.options.operations.enqueue(
        'communication.prepare',
        {
          taskId,
          assignmentId: task.currentAssignmentId,
          recipientId: input.peerId,
          audienceIds: input.audienceIds ?? [input.peerId],
          text: input.goal,
          purpose: 'Request subsidiary collaboration',
          refs: input.refs ?? [],
          threadId: task.threadId,
          collaborationId: dependency.id,
          collaboration: { type: 'request', id: dependency.id, goal: input.goal },
        },
        `collaboration-request:${dependency.id}`,
      );
      return dependency;
    });
  }

  async receiveDependency(
    dependencyId: string,
    peerId: string,
    report: {
      kind: 'accepted' | 'rejected' | 'result' | 'cancelled';
      text?: string;
      evidenceRefs?: TaskResult['evidenceRefs'];
    },
  ): Promise<TaskDependency> {
    return this.options.uow.run(() => {
      let dependency = this.options.repos.dependencies.get(dependencyId);
      if (!dependency || dependency.peerId !== peerId)
        throw new Error('Collaboration report identity or reference is invalid');
      const priorResult =
        report.kind === 'result' &&
        dependency.reports?.some((item) => item.kind === 'result' && item.text === report.text);
      dependency = {
        ...dependency,
        reports: [
          ...(dependency.reports ?? []),
          { kind: report.kind, text: report.text, at: this.options.clock.now() },
        ],
      };
      this.options.repos.dependencies.save(dependency);
      if (
        ['verified', 'cancelled', 'rejected'].includes(dependency.state) ||
        dependency.supersededByDependencyId
      )
        return dependency;
      const task = this.get(dependency.taskId);
      if (priorResult && dependency.result !== report.text) return dependency;
      if (report.kind !== 'result') {
        if (
          dependency.state === 'result_received' ||
          (dependency.state === 'cancel_requested' && report.kind === 'accepted')
        )
          return dependency;
        dependency = { ...dependency, state: report.kind, updatedAt: this.options.clock.now() };
        this.options.repos.dependencies.save(dependency);
        this.options.onWorkFact?.(task.id, `dependency:${dependency.id}:${dependency.state}:${dependency.resultRevision ?? 0}`);
        if (
          task.status === 'cancel_requested' &&
          this.dependencyExecutionsSettled(task.id) &&
          (!task.currentAssignmentId || task.stopConfirmedAssignmentId === task.currentAssignmentId)
        )
          this.patch(task, { status: 'cancelled' }, true);
        if (
          ['rejected', 'cancelled'].includes(report.kind) &&
          dependency.required &&
          !terminal.has(task.status) &&
          task.status !== 'cancel_requested'
        ) {
          const decision = this.decisionWithin(
            task,
            'needs_decision',
            `Required collaborator ${peerId} ${report.kind === 'rejected' ? 'rejected the request' : 'stopped before providing a result'}`,
            this.options.identity.ownerId,
          );
          this.options.repos.decisions.save({ ...decision, dependencyIssueId: dependency.id });
          this.patch(task, { status: 'waiting_decision' });
          if (task.currentAssignmentId)
            this.options.operations.enqueue(
              'execution.stop',
              { taskId: task.id, assignmentId: task.currentAssignmentId, reason: `pause:${decision.id}` },
              `pause:${decision.id}`,
            );
        }
        return dependency;
      }
      if (!report.text?.trim()) throw new Error('Collaboration result is empty');
      if (dependency.result === report.text && dependency.state === 'result_received') {
        this.deliverDependencyWithin(task, dependency);
        return dependency;
      }
      const resultRevision = (dependency.resultRevision ?? 0) + 1;
      for (const decision of this.decisions(task.id).filter(
        (item) => item.status === 'pending' && item.dependencyReview?.dependencyId === dependencyId,
      )) {
        this.options.repos.decisions.save({
          ...decision,
          status: 'cancelled',
          resolvedAt: this.options.clock.now(),
          response: 'A newer collaborator result superseded this historical review',
        });
        for (const followup of this.followups(task.id).filter((item) => item.decisionId === decision.id))
          this.options.repos.followups.save({ ...followup, state: 'resolved' });
      }
      dependency = {
        ...dependency,
        state: 'result_received',
        result: report.text,
        resultRevision,
        evidenceRefs: report.evidenceRefs ?? [],
        updatedAt: this.options.clock.now(),
      };
      this.options.repos.dependencies.save(dependency);
      this.deliverDependencyWithin(task, dependency);
      this.options.onWorkFact?.(task.id, `dependency:${dependency.id}:result:${resultRevision}`);
      if (task.status === 'cancel_requested') {
        if (
          this.dependencyExecutionsSettled(task.id) &&
          (!task.currentAssignmentId || task.stopConfirmedAssignmentId === task.currentAssignmentId)
        )
          this.patch(task, { status: 'cancelled' }, true);
      }
      return dependency;
    });
  }

  /** The main Worker interprets and integrates collaborator material; receiving it does not finish an older report. */
  private deliverDependencyWithin(task: Task, dependency: TaskDependency): void {
    const resultRevision = dependency.resultRevision ?? 1;
    const informationId = `dependency:${dependency.id}:result:${resultRevision}`;
    let input = this.inputs(task.id).find((item) => item.informationId === informationId);
    if (!input) {
      input = this.saveInput(
        task,
        dependency.peerId,
        informationId,
        `Collaborator result (dependency ${dependency.id}, revision ${resultRevision}, provider ${dependency.peerId}): ${dependency.result}`,
      );
      input = { ...input, dependencyResult: { dependencyId: dependency.id, resultRevision } };
      this.options.repos.inputs.save(input);
    }
    if (
      (input.role ?? 'work') !== 'work' ||
      input.disposition === 'handled' ||
      input.disposition === 'returned'
    )
      return;
    if (terminal.has(task.status) || task.status === 'cancel_requested') return;
    if (this.inputBlockingDecisions(task.id).length) return;
    this.dispatchWorkInput(task, input);
  }

  private dispatchWorkInput(task: Task, input: TaskInput): void {
    const continuesWait =
      task.status === 'waiting_external' ||
      (task.status === 'waiting_input' && !!input.dependencyResult);
    if (
      (continuesWait || task.status === 'running' || task.status === 'queued') &&
      task.currentAssignmentId &&
      this.assignment(task.currentAssignmentId)?.state === 'active'
    ) {
      if (task.executionContextFence?.assignmentId === task.currentAssignmentId) return;
      if (continuesWait) this.patch(task, { status: 'running' });
      this.enqueueInput(input, task.currentAssignmentId);
    } else if (!['waiting_decision', 'cancel_requested', 'cancelled'].includes(task.status))
      this.assignWithin(task, task.preferredHarness, task.preferredNodeId);
  }

  /** Inputs omitted from the initial prompt still belong to the same dispatch's queue. */
  queueAssignmentInputs(taskId: string, assignmentId: string, inputIds: string[]): void {
    this.options.uow.run(() => {
      const task = this.get(taskId);
      if (
        task.currentAssignmentId !== assignmentId ||
        this.assignment(assignmentId)?.state !== 'active' ||
        task.executionContextFence ||
        !['running', 'queued'].includes(task.status) ||
        this.inputBlockingDecisions(taskId).length
      )
        return;
      for (const inputId of inputIds) {
        const input = this.options.repos.inputs.get(inputId);
        if (
          input?.taskId === taskId &&
          (input.role ?? 'work') === 'work' &&
          (input.disposition ?? 'pending') === 'pending'
        )
          this.enqueueInput(input, assignmentId);
      }
    });
  }

  /** Only historical, explicit owner review may promote an old dependency to verified. */
  private verifyDependencyWithin(current: Task, dependency: TaskDependency): TaskDependency {
    const verified: TaskDependency = {
      ...dependency,
      state: 'verified',
      updatedAt: this.options.clock.now(),
    };
    this.options.repos.dependencies.save(verified);
    if (!terminal.has(current.status) && current.status !== 'cancel_requested')
      this.deliverDependencyWithin(current, verified);
    return verified;
  }

  scheduleFollowup(
    taskId: string,
    principal: Principal,
    input: { recipientId: string; text: string; dueAt?: string; decisionId?: string },
  ): Followup {
    return this.options.uow.run(() => {
      const task = this.get(taskId);
      if (!this.options.policy.canSupplyInput(principal, task)) throw new Error('Followup is not authorized');
      if (input.decisionId !== undefined) {
        const question = this.options.repos.decisions.get(input.decisionId);
        if (
          question?.taskId !== task.id ||
          question.recipientId !== input.recipientId ||
          question.status !== 'pending'
        )
          throw new Error(
            'Invalid follow-up question: select a pending question for this task and recipient',
          );
      }
      return this.createFollowupWithin(
        task,
        input.recipientId,
        input.text,
        'Explicit follow-up arrangement',
        input.decisionId,
        input.dueAt,
      );
    });
  }
  fireFollowup(followupId: string): Followup {
    return this.options.uow.run(() => {
      const followup = this.options.repos.followups.get(followupId);
      if (!followup) throw new Error('Followup not found');
      if (['submitted', 'sent', 'resolved'].includes(followup.state)) return followup;
      const task = this.get(followup.taskId);
      const decision = followup.decisionId
        ? this.options.repos.decisions.get(followup.decisionId)
        : undefined;
      if (
        terminal.has(task.status) ||
        task.status === 'cancel_requested' ||
        (followup.decisionId &&
          (!decision ||
            decision.status !== 'pending' ||
            decision.taskId !== task.id ||
            decision.recipientId !== followup.recipientId))
      ) {
        const resolved = { ...followup, state: 'resolved' as const };
        this.options.repos.followups.save(resolved);
        return resolved;
      }
      const policy = this.options.policy.disclosure(task.authorization, followup.recipientId, [
        followup.recipientId,
      ]);
      if (policy.outcome === 'deny') {
        const resolved = { ...followup, state: 'resolved' as const };
        this.options.repos.followups.save(resolved);
        this.options.feedback?.report({
          key: `followup:${followup.id}`,
          source: 'tasks',
          code: 'FOLLOWUP_POLICY_DENIED',
          state: 'failed',
          severity: 'warning',
          audience: 'owner',
          taskId: task.id,
          message: `当前策略禁止向 ${followup.recipientId} 发送这条提醒。`,
          impact: '本次提醒已结束，收件人没有收到消息。',
          next: '如仍需联系，请核对收件人和授权后重新安排。',
        });
        return resolved;
      }
      const delivery = this.options.operations.enqueue(
        'communication.prepare',
        {
          taskId: task.id,
          assignmentId: task.currentAssignmentId,
          businessQuestionId: followup.decisionId,
          recipientId: followup.recipientId,
          audienceIds: [followup.recipientId],
          text: followup.text,
          purpose: followup.reason,
          refs: [],
          threadId: followup.threadId,
          ...(task.origin &&
          decision &&
          ['needs_input', 'needs_decision', 'scope_change'].includes(decision.kind)
            ? {
                collaborationId: task.origin.collaborationId,
                collaboration: {
                  type: 'progress' as const,
                  id: task.origin.collaborationId,
                  issue: {
                    id: decision.id,
                    kind: decision.kind as 'needs_input' | 'needs_decision' | 'scope_change',
                    question: decision.question,
                  },
                },
              }
            : {}),
        },
        `followup-delivery:${followup.id}`,
      );
      const submitted = { ...followup, state: 'submitted' as const, deliveryOperationId: delivery.id };
      this.options.repos.followups.save(submitted);
      return submitted;
    });
  }

  private originReceiptWithin(task: Task, type: 'accepted' | 'rejected' | 'cancelled'): void {
    if (!task.origin) return;
    this.options.operations.enqueue(
      'communication.prepare',
      {
        taskId: task.id,
        assignmentId: task.currentAssignmentId,
        recipientId: task.origin.peerId,
        audienceIds: [task.origin.peerId],
        text:
          type === 'accepted'
            ? 'The collaboration request has been accepted.'
            : type === 'cancelled'
              ? 'The assigned execution and its tracked subsidiary work have stopped.'
              : 'The collaboration request has been declined.',
        purpose: 'Communicate the task acceptance decision',
        refs: [],
        threadId: task.origin.threadId,
        collaborationId: task.origin.collaborationId,
        collaboration: { type, id: task.origin.collaborationId },
      },
      `origin-${type}:${task.id}`,
    );
  }

  private createFollowupWithin(
    task: Task,
    recipientId: string,
    text: string,
    reason: string,
    decisionId?: string,
    dueAt?: string,
  ): Followup {
    const followup: Followup = {
      id: this.options.ids.next(),
      taskId: task.id,
      recipientId,
      threadId: task.threadId,
      text,
      reason,
      decisionId,
      dueAt,
      state: dueAt ? 'scheduled' : 'suggested',
      createdAt: this.options.clock.now(),
    };
    this.options.repos.followups.save(followup);
    // The decision notification already sends the question. A reminder needs an agreed time.
    if (dueAt)
      this.options.operations.enqueue(
        'followup.fire',
        { followupId: followup.id },
        `followup:${followup.id}`,
        dueAt,
      );
    return followup;
  }
  private dependencyExecutionsSettled(taskId: string): boolean {
    return this.dependencies(taskId).every(
      (dependency) =>
        !!dependency.supersededByDependencyId ||
        ['verified', 'result_received', 'rejected', 'cancelled'].includes(dependency.state),
    );
  }
  private dependenciesSatisfied(taskId: string): boolean {
    return this.dependencies(taskId).every((dependency) => {
      if (!dependency.required || dependency.supersededByDependencyId) return true;
      if (
        dependency.state === 'verified' &&
        dependency.assessments?.some(
          (assessment) =>
            assessment.source === 'owner' &&
            assessment.outcome === 'pass' &&
            assessment.resultRevision === (dependency.resultRevision ?? 1),
        )
      )
        return true;
      if (dependency.state !== 'result_received') return false;
      return this.inputs(taskId).some(
        (input) =>
          input.dependencyResult?.dependencyId === dependency.id &&
          input.dependencyResult.resultRevision === dependency.resultRevision &&
          input.disposition === 'handled',
      );
    });
  }
  private decisionWithin(
    task: Task,
    kind: DecisionKind,
    question: string,
    recipientId: string,
    assignmentId?: string,
    requestedScope?: Partial<AuthorizationScope>,
  ): DecisionRequest {
    const decision: DecisionRequest = {
      id: this.options.ids.next(),
      taskId: task.id,
      kind,
      question,
      recipientId,
      status: 'pending',
      assignmentId,
      requestedScope,
      createdAt: this.options.clock.now(),
    };
    this.options.repos.decisions.save(decision);
    this.options.operations.enqueue(
      'notification.publish',
      { taskId: task.id, recipientId, text: question, decisionId: decision.id },
      `decision-notification:${decision.id}`,
    );
    return decision;
  }
  private inputRouting(routing: InputRouting = {}): {
    role: 'work' | 'reference';
    workerInstruction?: string;
    routeRevision: number;
    parentInformationId?: string;
    deliveryIntent: InputDeliveryIntent;
  } {
    const role = routing.role ?? 'work';
    const routeRevision = routing.routeRevision ?? 1;
    if (
      !['work', 'reference'].includes(role) ||
      !Number.isSafeInteger(routeRevision) ||
      routeRevision < 1 ||
      (routing.parentInformationId !== undefined && !routing.parentInformationId.trim())
    )
      throw new Error('Invalid input routing identity');
    return {
      role,
      routeRevision,
      ...(role === 'work' && routing.workerInstruction && { workerInstruction: routing.workerInstruction }),
      deliveryIntent: resolveInputDelivery(role, routing.deliveryIntent),
      ...(routing.parentInformationId ? { parentInformationId: routing.parentInformationId } : {}),
    };
  }
  private assertInputRoute(informationId: string, routing: ReturnType<TaskService['inputRouting']>): void {
    if (routing.role === 'reference') return;
    const prior = this.options.repos.inputs
      .list()
      .filter((input) => input.informationId === informationId && (input.role ?? 'work') === 'work');
    if (
      prior.some(
        (input) => input.disposition !== 'returned' || (input.routeRevision ?? 1) >= routing.routeRevision,
      )
    )
      throw new Error('Information already belongs to another Task or an unresolved work route');
  }
  private saveInput(
    task: Task,
    actorId: string,
    informationId: string,
    text: string,
    routing?: InputRouting,
  ): TaskInput {
    const normalized = this.inputRouting(routing);
    const existing = this.inputs(task.id).find(
      (input) =>
        input.informationId === informationId &&
        (input.role ?? 'work') === normalized.role &&
        (input.routeRevision ?? 1) === normalized.routeRevision,
    );
    if (existing) {
      if (
        existing.actorId !== actorId ||
        existing.text !== text ||
        existing.parentInformationId !== normalized.parentInformationId ||
        JSON.stringify(resolveInputDelivery(existing.role ?? 'work', existing.deliveryIntent)) !==
          JSON.stringify(normalized.deliveryIntent)
      )
        throw new Error('Input route identity conflicts with its recorded content');
      return existing;
    }
    this.assertInputRoute(informationId, normalized);
    const input: TaskInput = {
      id: this.options.ids.next(),
      taskId: task.id,
      informationId,
      actorId,
      text,
      ...normalized,
      disposition: 'pending',
      createdAt: this.options.clock.now(),
    };
    this.options.repos.inputs.save(input);
    return input;
  }
  private enqueueInput(input: TaskInput, assignmentId: string): void {
    this.options.operations.enqueue(
      'execution.input',
      { taskId: input.taskId, inputId: input.id, assignmentId },
      `input:${input.id}:${assignmentId}`,
    );
  }
  private saveReport(
    taskId: string,
    assignmentId: string,
    kind: string,
    payload: unknown,
    stale: boolean,
  ): TaskReportRecord {
    const existing = this.options.repos.reports
      .list()
      .find(
        (report) =>
          report.taskId === taskId &&
          report.assignmentId === assignmentId &&
          report.kind === kind &&
          JSON.stringify(report.payload) === JSON.stringify(payload),
      );
    if (existing) return existing;
    const report: TaskReportRecord = {
      id: this.options.ids.next(),
      taskId,
      assignmentId,
      kind,
      payload,
      stale,
      createdAt: this.options.clock.now(),
    };
    this.options.repos.reports.save(report);
    this.options.onReport?.(report);
    return report;
  }
  private patch(task: Task, patch: Partial<Task>, notifyOriginCancellation = false): Task {
    const updated = { ...task, ...patch, revision: task.revision + 1, updatedAt: this.options.clock.now() };
    this.options.repos.tasks.save(updated);
    if (
      (updated.status !== task.status &&
        (terminal.has(updated.status) || updated.status === 'cancel_requested')) ||
      updated.resultDelivery !== task.resultDelivery ||
      updated.criteriaRevision !== task.criteriaRevision ||
      updated.executionContextFence?.assignmentId !== task.executionContextFence?.assignmentId
    )
      this.options.operations.wake({ kind: 'task_result', id: task.id });
    if (['completed', 'transferred', 'cancelled'].includes(updated.status))
      this.options.feedback?.resolve(
        `task:${task.id}:execution`,
        updated.status === 'cancelled'
          ? '相关停止事实已确认，任务已取消。'
          : '任务已经交付或转交，先前的执行等待已结束。',
      );
    if (notifyOriginCancellation && task.status !== 'cancelled' && updated.status === 'cancelled')
      this.originReceiptWithin(updated, 'cancelled');
    return updated;
  }
}
