import type { DecisionProposal } from '../../kernel/decision/index.js';
import type { ContextFragment, AssignmentExecutionSpec } from '../../kernel/execution/contracts.js';
import type { ExecutionService } from '../../kernel/execution/index.js';
import type { Information } from '../../kernel/information/index.js';
import {
  type createMemoryServices,
  type LearningCandidate,
  type RecallResult,
  type RecallRequest,
  type MemoryInvalidation,
  MemoryAuthorizationRequiredError,
} from '../../kernel/memory/index.js';
import { factVisible } from '../../kernel/memory/gateway.js';
import type { OperationRunner } from '../../kernel/operations/index.js';
import type { PolicyService } from '../../kernel/policy/index.js';
import type {
  ArtifactRef,
  AuthorizationScope,
  Clock,
  Entity,
  IdGenerator,
  Identity,
  Principal,
  Repository,
  UnitOfWork,
} from '../../kernel/shared/ports.js';
import type { DecisionRequest, Task, TaskService } from '../../kernel/tasks/index.js';
import type { FeedbackSink } from '../../kernel/shared/feedback.js';
import { ModelContextStaleError } from './model-boundary.js';

export interface RuntimeMemoryOptions {
  services: ReturnType<typeof createMemoryServices>;
  tasks: TaskService;
  information?: Pick<Repository<Information>, 'get'>;
  execution: ExecutionService;
  policy: Pick<PolicyService, 'disclosure'>;
  identity: Identity;
  clock: Clock;
  ids: IdGenerator;
  uow: UnitOfWork;
  metadata: Repository<Entity>;
  operations: OperationRunner;
  feedback?: FeedbackSink;
  /** A trusted composition policy, never a value copied from an HTTP request or a Worker. */
  ownerAuthorization?: () => AuthorizationScope;
  authorizationFilter?: (scope: AuthorizationScope, context: 'retention' | 'recall') => AuthorizationScope;
  onRouterContextInvalidated?: (taskId: string, deliveryIds: string[]) => void;
}
export interface OwnerLearningInput {
  key: string;
  text: string;
  sourceRefs?: string[];
  subjectId?: string;
  allowedRecipients?: string[];
  internalAccess?: boolean;
}
interface InvalidationProgress extends Entity {
  handledAssignmentIds: string[];
  complete: boolean;
  checkedAt: string;
}
const terminalTasks = new Set(['completed', 'transferred', 'failed', 'cancelled', 'cancel_requested']);
const executingStates = new Set(['starting', 'running', 'unknown']);

/** Application wiring only: Q/Memory own facts and audit, T owns business recovery, D owns stopping. */
export class RuntimeMemoryFlow {
  private invalidating = false;
  constructor(private readonly options: RuntimeMemoryOptions) {}

  private owner(principal: Principal): void {
    if (!principal.verified || principal.kind !== 'owner' || principal.id !== this.options.identity.ownerId)
      throw new Error('Verified owner identity required');
  }
  private filtered(scope: AuthorizationScope, context: 'retention' | 'recall'): AuthorizationScope {
    return this.options.authorizationFilter?.(scope, context) ?? scope;
  }
  private ownerGrant(context: 'retention' | 'recall' = 'recall'): AuthorizationScope {
    return this.filtered(
      this.options.ownerAuthorization?.() ?? {
        id: `memory-owner:${this.options.identity.ownerId}`,
        revision: 1,
        actorId: this.options.identity.ownerId,
        readScopes: [],
        writeScopes: [],
        allowedPeers: [],
        allowedAudience: [],
        allowMemory: true,
        allowRetention: true,
        allowExternal: false,
        allowedNodes: [],
      },
      context,
    );
  }
  private currentAssignment(taskId: string, assignmentId: string): Task {
    const task = this.options.tasks.get(taskId);
    const assignment = this.options.tasks.assignment(assignmentId);
    if (
      !assignment ||
      assignment.taskId !== task.id ||
      assignment.workerId !== task.workerId ||
      assignment.epoch !== task.assignmentEpoch ||
      assignment.state !== 'active' ||
      task.currentAssignmentId !== assignmentId ||
      terminalTasks.has(task.status)
    )
      throw new Error('Memory request does not belong to an active Task assignment');
    return task;
  }
  private currentWorker(spec: AssignmentExecutionSpec): Task {
    const task = this.currentAssignment(spec.taskId, spec.assignmentId);
    const dispatchExecution = this.options.execution.getExecution(spec.assignmentId);
    if (
      dispatchExecution.taskId !== task.id ||
      dispatchExecution.id !== spec.assignmentId ||
      dispatchExecution.workerId !== task.workerId ||
      spec.workerId !== task.workerId ||
      dispatchExecution.epoch !== spec.epoch ||
      task.assignmentEpoch !== spec.epoch ||
      dispatchExecution.supersededBy ||
      task.executionContextFence?.assignmentId === spec.assignmentId ||
      !executingStates.has(dispatchExecution.state)
    )
      throw new Error('Worker memory request has a stale or mismatched Assignment binding');
    return task;
  }
  private fragments(result: RecallResult): ContextFragment[] {
    return result.items.map((item) => ({
      id: item.ref.id,
      version: item.ref.version,
      text: item.text,
      sourceRef: item.ref.sourceRefs[0] ?? `memory:${item.ref.id}@${item.ref.version}`,
      deliveryId: result.deliveryId,
    }));
  }
  validateFragments(fragments: ContextFragment[]): boolean {
    return this.validateCurrentFragments(fragments);
  }
  validateCurrentFragments(fragments: Array<{ id: string; version: number }>): boolean {
    return fragments.every((ref) => this.options.services.knowledge.referenceUsable(ref));
  }
  currentRouterEvidence(id: string, version: number): boolean {
    const fact = this.options.services.knowledge.get(id);
    return !!fact && factVisible(fact,[this.options.identity.agentId],true) && fact.version === version && this.validateCurrentFragments([{ id, version }]);
  }
  canPreviewArtifact(assignmentId: string, contextId: string): boolean {
    const source = this.options.execution.executionForAssignment(assignmentId);
    if (!source) return false;
    const deliveries = this.options.services.coordinator.deliveries();
    const refs = [...source.spec.memory,...(source.memoryRefs ?? []),
      ...deliveries.filter(item=>item.assignmentId===assignmentId && item.status!=='denied').flatMap(item=>item.refs)];
    const supplied = deliveries.filter(item=>item.role==='router' && item.sessionId===contextId &&
      ['delivered','injected','reused'].includes(item.status)).flatMap(item=>item.refs);
    return refs.every(ref=>this.currentRouterEvidence(ref.id,ref.version) &&
      supplied.some(item=>item.id===ref.id && item.version===ref.version));
  }
  isRouterContextCurrent(contextIds: string[]): boolean {
    const ids = new Set(contextIds);
    return this.options.services.coordinator
      .deliveries()
      .filter(
        (delivery) =>
          delivery.role === 'router' &&
          !!delivery.sessionId &&
          ids.has(delivery.sessionId) &&
          !['denied', 'failed'].includes(delivery.status),
      )
      .every((delivery) => this.validateCurrentFragments(delivery.refs));
  }
  private recordReturned(result: RecallResult, assignmentId?: string): ContextFragment[] {
    if (result.status === 'denied') return [];
    const fragments = this.fragments(result);
    // This is boundary delivery evidence; an adapter may later report actual native injection.
    this.options.services.coordinator.recordDelivery(
      result.deliveryId,
      'delivered',
      'Q application response',
    );
    if (
      assignmentId &&
      this.options.execution
        .listExecutions()
        .some((dispatchExecution) => dispatchExecution.id === assignmentId)
    )
      this.options.execution.noteMemoryDelivery(assignmentId, fragments);
    return fragments;
  }

  async readArtifactForWorker(
    spec: AssignmentExecutionSpec,
    id: string,
    artifacts: { get(id: string): ArtifactRef | undefined; text(id: string): Promise<string> },
    isExecutionActive: (spec: AssignmentExecutionSpec) => boolean,
  ) {
    return this.readAuthorizedArtifact(spec, id, artifacts, isExecutionActive, async (ref) => {
      if (ref.bytes > 1_000_000)
        throw new Error('Artifact exceeds the inline text limit. Use as="file" with a native workspace');
      return { id: ref.id, name: ref.name, text: await artifacts.text(ref.id) };
    });
  }

  async readArtifactBytesForWorker(
    spec: AssignmentExecutionSpec,
    id: string,
    artifacts: { get(id: string): ArtifactRef | undefined; bytes(id: string): Promise<Uint8Array> },
    isExecutionActive: (spec: AssignmentExecutionSpec) => boolean,
  ) {
    return this.readAuthorizedArtifact(spec, id, artifacts, isExecutionActive, async (ref) => ({
      id: ref.id,
      name: ref.name,
      mediaType: ref.mediaType,
      contentHash: ref.contentHash,
      content: await artifacts.bytes(ref.id),
    }));
  }

  private async readAuthorizedArtifact<Result>(
    spec: AssignmentExecutionSpec,
    id: string,
    artifacts: { get(id: string): ArtifactRef | undefined },
    isExecutionActive: (spec: AssignmentExecutionSpec) => boolean,
    read: (ref: ArtifactRef) => Promise<Result>,
  ): Promise<Result> {
    if (!isExecutionActive(spec))
      throw new ModelContextStaleError('Artifact request has a stale execution binding');
    const artifact = artifacts.get(id);
    if (!artifact || artifact.taskId !== spec.taskId) throw new Error('Artifact is outside this Task');

    const { tasks, execution, services } = this.options;
    const sourceExecution = execution.getExecution(artifact.assignmentId);
    const sourceRefs = [...(sourceExecution.memoryRefs ?? []), ...sourceExecution.spec.memory];
    if (!this.validateCurrentFragments(sourceRefs))
      throw new Error(
        'Artifact contains withdrawn or corrected memory context; request a refreshed artifact from the Router',
      );
    const task = tasks.get(spec.taskId);
    const sourceDeliveries = services.coordinator
      .deliveries()
      .filter(
        (delivery) =>
          delivery.taskId === task.id &&
          delivery.assignmentId === artifact.assignmentId &&
          delivery.status !== 'denied' &&
          delivery.refs.length > 0,
      );
    const reused: RecallResult[] = [];
    for (const delivery of sourceDeliveries) {
      const context = await services.coordinator.reuse(
        {
          requesterId: task.workerId,
          role: 'worker',
          taskId: task.id,
          assignmentId: spec.assignmentId,
          sessionId: execution.sessionForAssignment(spec.assignmentId)?.id,
          executionRecipientId: task.workerId,
          purpose: `Read prior artifact ${id}`,
          query: `artifact:${id}`,
          authorization: task.authorization,
        },
        delivery.id,
      );
      if (context.status === 'denied')
        throw new Error('Artifact memory context exceeds current Task authorization');
      reused.push(context);
    }

    const result = await read(artifact);
    if (!isExecutionActive(spec) || !this.validateCurrentFragments(sourceRefs))
      throw new Error('Artifact context changed before delivery');
    for (const context of reused) {
      services.coordinator.recordDelivery(context.deliveryId, 'delivered', `artifact:${id}`);
      execution.noteMemoryDelivery(
        spec.assignmentId,
        context.items.map((item) => item.ref),
      );
    }
    return result;
  }

  async workerRecall(
    spec: AssignmentExecutionSpec,
    query: string,
    purpose: string,
    executionRecipientId?: string,
  ): Promise<ContextFragment[]> {
    const task = this.currentWorker(spec);
    const recipient = executionRecipientId ?? task.workerId;
    const activeRecipient = () => {
      this.currentWorker(spec);
      if (
        recipient !== task.workerId &&
        !this.options.execution
          .listWork(task.id)
          .some(
            (work) =>
              work.id === recipient &&
              work.assignmentId === spec.assignmentId &&
              work.epoch === spec.epoch &&
              work.kind === 'subagent' &&
              work.state === 'active',
          )
      )
        throw new Error('Memory recipient is not an active managed subagent of this Assignment');
    };
    activeRecipient();
    // A native fork may inherit its immediate parent's history, including memory
    // recalled only by that parent. Register every actual ancestor's deliveries,
    // rather than treating all children as direct children of the main Worker.
    const inheritedRecipients = new Set<string>();
    if (recipient !== task.workerId) {
      const work = this.options.execution.listWork(task.id);
      const visited = new Set([recipient]);
      let parentId = work.find((item) => item.id === recipient)?.parentId;
      while (parentId && parentId !== task.workerId) {
        if (visited.has(parentId)) throw new Error('Managed subagent lineage contains a cycle');
        visited.add(parentId);
        const parent = work.find((item) => item.id === parentId);
        if (
          !parent ||
          parent.kind !== 'subagent' ||
          parent.assignmentId !== spec.assignmentId ||
          parent.epoch !== spec.epoch
        )
          throw new Error('Managed subagent lineage belongs to another execution context');
        inheritedRecipients.add(parent.id);
        parentId = parent.parentId;
      }
      inheritedRecipients.add(task.workerId);
    }
    const session = this.options.execution.sessionForAssignment(spec.assignmentId);
    const result = await this.options.services.coordinator.prepareRecall({
      requesterId: task.workerId,
      role: 'worker',
      taskId: task.id,
      assignmentId: spec.assignmentId,
      sessionId: session?.id,
      executionRecipientId: recipient,
      query,
      purpose,
      authorization: this.filtered(task.authorization, 'recall'),
    });
    // The native tool call can outlive a cancellation or migration while awaiting Core.
    activeRecipient();
    if (result.status === 'denied') {
      if (!task.authorization.allowMemory && this.sharedHumanRequest(task))
        throw new Error('当前交付面向多人，未授权读取私人记忆。请继续使用已提供的材料，确实缺少必要信息时向请求者提问。');
      const decision = this.options.tasks.requestMemoryDecision({
        taskId: task.id,
        assignmentId: spec.assignmentId,
        workerId: task.workerId,
        deliveryId: result.deliveryId,
        query,
        purpose,
      });
      throw new MemoryAuthorizationRequiredError(
        decision.id,
        result.deliveryId,
        task.id,
        spec.assignmentId,
        decision.question,
        decision.status === 'rejected' ? 'rejected' : 'pending',
      );
    }
    const fragments = this.recordReturned(result, spec.assignmentId);
    if (recipient !== task.workerId) {
      for (const prior of this.options.services.coordinator
        .deliveries()
        .filter(
          (delivery) =>
            delivery.taskId === task.id &&
            delivery.assignmentId === spec.assignmentId &&
            inheritedRecipients.has(delivery.executionRecipientId) &&
            delivery.status !== 'denied' &&
            delivery.refs.length,
        )) {
        const reused = await this.options.services.coordinator.reuse(
          {
            requesterId: task.workerId,
            role: 'worker',
            taskId: task.id,
            assignmentId: spec.assignmentId,
            executionRecipientId: recipient,
            query,
            purpose: `Transfer parent context to managed subagent ${recipient}`,
            authorization: this.filtered(task.authorization, 'recall'),
          },
          prior.id,
        );
        activeRecipient();
        fragments.push(...this.recordReturned(reused, spec.assignmentId));
      }
    }
    return [
      ...new Map(fragments.map((fragment) => [`${fragment.id}@${fragment.version}`, fragment])).values(),
    ];
  }

  private sharedHumanRequest(task: Task): boolean {
    if (task.requesterRelationship && task.authorization.allowedAudience.some(id =>
      id !== task.requesterId && id !== this.options.identity.agentId)) return true;
    return this.options.tasks.inputs(task.id).some(input => {
      if (input.actorId !== task.requesterId || input.role === 'reference' || input.disposition === 'returned') return false;
      const source = this.options.information?.get(input.informationId);
      return !!source && source.kind === 'message' && source.location.kind === 'group' && source.threadId === task.threadId &&
        source.actorId === input.actorId && source.principal.id === source.actorId && source.principal.verified &&
        (source.principal.kind === 'owner' || source.principal.kind === 'human') &&
        source.sourceRef.kind === 'authenticated-communication' && source.sourceRef.id === source.sourceId;
    });
  }
  recallAuthorization(request: RecallRequest): AuthorizationScope {
    const { identity, tasks } = this.options;
    if (!request.taskId) {
      if (![identity.agentId, identity.ownerId].includes(request.requesterId))
        throw new Error('Unbound recall identity');
      return this.filtered(request.authorization, 'recall');
    }
    const task = tasks.get(request.taskId);
    // Context preparation can precede Worker startup. The task already owns its assignment.
    if (request.assignmentId && request.assignmentId !== task.currentAssignmentId)
      throw new Error('No active memory assignment');
    const filtered = this.filtered(task.authorization, 'recall');
    return {
      ...filtered,
      allowMemory: tasks.memoryRequestAuthorization(
        task.id,
        request.query,
        request.purpose,
        !filtered.allowMemory,
      ),
    };
  }
  disclosureAuthorization(
    taskId: string,
    assignmentId: string | undefined,
    recipients: string[],
    ownerApprovedPlan?: boolean,
  ): AuthorizationScope & { policyAllowsDelivery: boolean } {
    const { tasks, identity, policy } = this.options;
    const task = tasks.get(taskId);
    if (assignmentId && tasks.assignment(assignmentId)?.taskId !== taskId)
      throw new Error('Disclosure Assignment is not bound to Task');
    const scope = task.authorization;
    const audiencePolicyScope = {
      ...scope,
      allowedPeers: [...new Set([...scope.allowedPeers, ...scope.allowedAudience, identity.agentId])],
    };
    const actualRecipients = recipients.filter((recipient) => recipient !== identity.agentId);
    const policyAllowsDelivery = actualRecipients.every((recipient) => {
      const decision = policy.disclosure(audiencePolicyScope, recipient, recipients);
      return (
        decision.outcome === 'allow' || (ownerApprovedPlan && decision.outcome === 'ask' && !!decision.ruleId)
      );
    });
    return { ...scope, policyAllowsDelivery };
  }
  /** No lookup or audit is performed here: this is a readonly admission check of already delivered context. */
  isAssignmentContextAuthorized(assignmentId: string): boolean {
    const dispatchExecution = this.options.execution.getExecution(assignmentId);
    const task = this.options.tasks.get(dispatchExecution.taskId);
    const refs = this.options.execution.memoryReferences(assignmentId);
    if (!refs.length) return true;
    if (!task.authorization.allowMemory) return false;
    const same = (left: typeof dispatchExecution.session, right: typeof dispatchExecution.session) =>
      !!left &&
      !!right &&
      left.kind === right.kind &&
      left.harness === right.harness &&
      left.nodeId === right.nodeId &&
      left.opaqueRef === right.opaqueRef &&
      left.contextGeneration === right.contextGeneration;
    const session =
      dispatchExecution.session ??
      dispatchExecution.spec.session ??
      this.options.execution.sessionForAssignment(assignmentId)?.locator;
    const related = new Set(
      this.options.execution
        .listExecutions(task.id)
        .filter(
          (other) =>
            other.id === assignmentId ||
            same(
              session,
              other.session ??
                other.spec.session ??
                this.options.execution.sessionForAssignment(other.id)?.locator,
            ),
        )
        .map((other) => other.id),
    );
    const deliveries = this.options.services.coordinator
      .deliveries()
      .filter(
        (delivery) =>
          delivery.taskId === task.id &&
          delivery.status !== 'denied' &&
          delivery.status !== 'failed' &&
          ((delivery.assignmentId && related.has(delivery.assignmentId)) ||
            (delivery.role === 'router' && !delivery.contextRetiredAt)),
      );
    return refs.every((ref) => {
      const fact = this.options.services.knowledge.get(ref.id);
      if (!fact || !factVisible(fact, [task.workerId], true) || !this.validateCurrentFragments([ref]))
        return false;
      return deliveries.some(
        (delivery) =>
          delivery.refs.some((item) => item.id === ref.id && item.version === ref.version) &&
          this.options.tasks.memoryRequestAuthorization(
            task.id,
            delivery.query,
            delivery.purpose,
            !this.filtered(task.authorization, 'recall').allowMemory,
          ),
      );
    });
  }
  async initialRecall(
    taskId: string,
    assignmentId: string,
    role: 'worker' | 'recovery',
    executionRecipientId?: string,
    retainedMemory: Array<{ id: string; version: number }> = [],
  ): Promise<ContextFragment[]> {
    const task = this.currentAssignment(taskId, assignmentId);
    this.notifyInvalidRouterContexts(taskId);
    const prior = this.options.execution.executionForAssignment(assignmentId);
    if (
      prior &&
      (prior.taskId !== taskId || prior.workerId !== task.workerId || prior.epoch !== task.assignmentEpoch)
    )
      throw new Error('Assignment memory belongs to another execution binding');
    const recipient = executionRecipientId ?? task.workerId;
    const externalRecipient = recipient !== task.workerId && recipient !== this.options.identity.agentId;
    const request = {
      requesterId: this.options.identity.agentId,
      role,
      taskId,
      assignmentId: assignmentId,
      sessionId: prior ? this.options.execution.sessionForAssignment(assignmentId)?.id : undefined,
      executionRecipientId: recipient,
      audience: externalRecipient ? [recipient] : undefined,
      query: task.goal,
      purpose: role === 'recovery' ? 'Rebuild authorized recovery context' : 'Prepare Task brief',
      authorization: this.filtered(task.authorization, 'recall'),
    };
    const fragments: ContextFragment[] = [];
    const present = new Map<string, number>();
    for (const ref of retainedMemory)
      present.set(ref.id, Math.max(ref.version, present.get(ref.id) ?? 0));
    const contexts = this.options.services.coordinator
      .deliveries()
      .filter(
        (delivery) =>
          (delivery.role === 'router' ||
            (role === 'recovery' && delivery.role !== 'owner') ||
            (delivery.role === 'worker' &&
              delivery.executionRecipientId === recipient &&
              delivery.refs.every((ref) => present.has(ref.id)))) &&
          (!delivery.contextRetiredAt ||
            (!delivery.contextRetirementDecisionId && this.validateCurrentFragments(delivery.refs))) &&
          delivery.taskId === taskId &&
          delivery.status !== 'denied' &&
          delivery.refs.length &&
          delivery.status !== 'failed',
      );
    for (const context of contexts) {
      if (
        context.refs.every(
          (ref) =>
            present.has(ref.id) &&
            present.get(ref.id) === this.options.services.knowledge.get(ref.id)?.version,
        )
      )
        continue;
      const reused = await this.options.services.coordinator.reuse(
        {
          ...request,
          query: context.query,
          purpose: `Transfer Router decision context: ${context.purpose}`,
        },
        context.id,
        true,
        present,
      );
      this.currentAssignment(taskId, assignmentId);
      const added = this.recordReturned(reused, assignmentId);
      fragments.push(...added);
      for (const ref of added) present.set(ref.id, ref.version);
    }
    return [
      ...new Map(fragments.map((fragment) => [`${fragment.id}@${fragment.version}`, fragment])).values(),
    ];
  }
  linkDecisionContext(taskId: string, deliveryIds: string[]): void {
    this.options.tasks.get(taskId); // T owns existence and completion; Q only records the lineage.
    this.options.services.coordinator.bindRouterContext(deliveryIds, taskId);
    this.notifyInvalidRouterContexts(taskId);
  }
  assertContextReviewResolved(taskId: string): void {
    if (this.options.tasks.blockingDecisions(taskId).some((decision) => decision.kind === 'context_review'))
      throw new Error('Resolve the context review first, then set explicit replacement requirements');
  }
  retireRouterContextAfterRejectedReview(task: Task, principal: Principal): void {
    const rejected = this.options.tasks
      .decisions(task.id)
      .some((decision) => decision.kind === 'context_review' && decision.status === 'rejected');
    if (rejected)
      this.options.services.coordinator.retireRouterContext(
        task.id,
        principal,
        `requirements:${task.id}:${task.revision}`,
      );
  }
  applyOwnerDecision(decision: DecisionRequest, approved: boolean, owner: Principal): void {
    if (decision.kind === 'memory_authorization') this.fenceUnauthorizedContexts(decision.taskId);
    if (decision.kind === 'context_review' && approved)
      this.options.services.coordinator.retireRouterContext(decision.taskId, owner, decision.id);
  }
  private notifyInvalidRouterContexts(taskId: string): void {
    const task = this.options.tasks.get(taskId);
    if (terminalTasks.has(task.status)) return;
    const contexts = this.options.services.coordinator
      .deliveries()
      .filter(
        (delivery) =>
          delivery.taskId === taskId &&
          delivery.role === 'router' &&
          !delivery.contextRetiredAt &&
          delivery.refs.some((ref) => !this.options.services.knowledge.referenceUsable(ref)),
      );
    if (!contexts.length) return;
    this.options.uow.run(() => {
      const retired = this.options.services.coordinator.retireInvalidatedRouterContext(
        taskId,
        contexts.map((context) => context.id),
      );
      if (retired.length) this.options.onRouterContextInvalidated?.(taskId, retired);
    });
  }
  async routerRecall(request: {
    requesterId: string;
    contextId: string;
    authorization: AuthorizationScope;
    query: string;
    purpose: string;
  }): Promise<RecallResult> {
    if (request.requesterId !== this.options.identity.agentId)
      throw new Error('Router memory context identity mismatch');
    const result = await this.options.services.coordinator.prepareRecall({
      requesterId: this.options.identity.agentId,
      role: 'router',
      sessionId: request.contextId,
      executionRecipientId: this.options.identity.agentId,
      query: request.query,
      purpose: request.purpose,
      authorization: this.filtered(request.authorization, 'recall'),
    });
    this.recordReturned(result);
    return result;
  }
  async routerReuse(
    request: {
      requesterId: string;
      contextId: string;
      authorization: AuthorizationScope;
      query: string;
      purpose: string;
    },
    deliveryId: string,
  ): Promise<RecallResult> {
    if (request.requesterId !== this.options.identity.agentId)
      throw new Error('Router memory context identity mismatch');
    const result = await this.options.services.coordinator.reuse(
      {
        requesterId: request.requesterId,
        role: 'router',
        sessionId: request.contextId,
        executionRecipientId: this.options.identity.agentId,
        query: request.query,
        purpose: request.purpose,
        authorization: this.filtered(request.authorization, 'recall'),
      },
      deliveryId,
      true,
    );
    this.recordReturned(result);
    return result;
  }
  ownerLearn(principal: Principal, input: OwnerLearningInput): LearningCandidate {
    this.owner(principal);
    return this.options.uow.run(() => {
      const candidate = this.options.services.coordinator.submitLearning({
        ...input,
        source: 'owner',
        principal,
        explicit: true,
        authorization: this.ownerGrant('retention'),
        sourceRefs: input.sourceRefs?.length
          ? input.sourceRefs
          : [`owner-instruction:${this.options.ids.next()}`],
      });
      this.project();
      this.fenceInvalidatedContexts();
      return candidate;
    });
  }
  ownerForget(principal: Principal, key: string) {
    this.owner(principal);
    return this.options.uow.run(() => {
      const fact = this.options.services.knowledge.forget(key, principal);
      this.project();
      this.fenceInvalidatedContexts();
      return fact;
    });
  }
  async ownerRecall(
    principal: Principal,
    query: string,
    purpose = 'Owner memory lookup',
  ): Promise<RecallResult> {
    this.owner(principal);
    const result = await this.options.services.coordinator.prepareRecall({
      requesterId: principal.id,
      role: 'owner',
      executionRecipientId: principal.id,
      query,
      purpose,
      authorization: this.ownerGrant('recall'),
    });
    this.recordReturned(result);
    return result;
  }
  resolveLearning(principal: Principal, id: string, resolution: 'accept' | 'reject', reason?: string) {
    this.owner(principal);
    return this.options.uow.run(() => {
      const candidate = this.options.services.gateway.resolveCandidate(id, principal, resolution, reason);
      this.project();
      this.fenceInvalidatedContexts();
      return candidate;
    });
  }
  suggestInformation(info: Information): LearningCandidate | undefined {
    // F supplies a candidate only for a stable-context cue, not every incoming message or task body.
    if (
      !/(记住|偏好|习惯|擅长|负责|喜欢|长期|prefer|remember|expert|speciali[sz]|responsible)/i.test(info.text)
    )
      return undefined;
    return this.options.services.coordinator.submitLearning({
      source: 'information',
      principal: info.principal,
      authorization: this.ownerGrant('retention'),
      key: `information.${info.id}`.slice(0, 128),
      text: info.text.slice(0, 6000),
      sourceRefs: [info.sourceRef.id],
      evidenceProviderId: info.actorId,
      subjectId: info.actorId,
      evidenceKind:
        info.principal.kind === 'agent' || info.principal.kind === 'human' ? 'peer-self-report' : 'inferred',
      purpose: 'Candidate background or relationship information',
      idempotencyKey: `F:${info.id}`,
    });
  }
  suggestDecision(info: Information, proposal: DecisionProposal): LearningCandidate[] {
    return (proposal.learningSuggestions ?? []).map((suggestion, index) =>
      this.options.services.coordinator.submitLearning({
        source: 'decision',
        principal: { id: this.options.identity.agentId, kind: 'agent', verified: true },
        authorization: this.ownerGrant('retention'),
        key: suggestion.key ?? `decision.${info.id}.${index}`.slice(0, 128),
        text: suggestion.text,
        subjectId: suggestion.subjectId,
        evidenceProviderId: info.actorId,
        sourceRefs: [info.sourceRef.id, ...suggestion.sourceRefs.map((ref) => ref.id)].slice(0, 32),
        purpose: 'Router proposed durable context',
        idempotencyKey: `R:${info.id}:${index}`,
      }),
    );
  }
  suggestWorker(
    spec: AssignmentExecutionSpec,
    input: { text: string; sourceRefs: string[]; subjectId?: string },
  ): LearningCandidate {
    const task = this.currentWorker(spec);
    return this.options.services.coordinator.submitLearning({
      source: 'worker',
      principal: { id: task.workerId, kind: 'agent', verified: true },
      authorization: this.filtered(task.authorization, 'retention'),
      taskId: task.id,
      assignmentId: spec.assignmentId,
      key: `worker.${spec.assignmentId}.${this.options.ids.next()}`.slice(0, 128),
      text: input.text,
      subjectId: input.subjectId ?? this.options.identity.ownerId,
      evidenceProviderId: task.workerId,
      // The verified Assignment is the source of the proposal; Worker-supplied references remain claims.
      sourceRefs: [`worker-report:${spec.assignmentId}`, ...input.sourceRefs].slice(0, 32),
      purpose: 'Worker suggested durable context',
    });
  }
  /** A committed delivery intent proves a lifecycle fact, never the correctness of report contents. */
  completedEvidence(taskId: string, assignmentId: string): LearningCandidate | undefined {
    const task = this.options.tasks.get(taskId);
    const authorization = this.filtered(task.authorization, 'retention');
    if (!authorization.allowRetention) return undefined;
    // T may already have continued the Task. The immutable report and its committed
    // delivery intent identify the historical execution without reading T's storage.
    const delivery = this.options.tasks.committedResultDelivery(taskId, assignmentId);
    if (!delivery)
      throw new Error('Learning requires an actual recorded Task result and committed delivery intent');
    const { result } = delivery;
    const assignment = this.options.tasks.assignments(taskId).find((item) => item.id === result.assignmentId);
    if (!assignment) throw new Error('Recorded result has no execution responsibility');
    const dispatchExecution = this.options.execution.getExecution(assignmentId);
    if (
      dispatchExecution.taskId !== taskId ||
      dispatchExecution.id !== assignment.id ||
      dispatchExecution.epoch !== assignment.epoch ||
      dispatchExecution.workerId !== task.workerId
    )
      throw new Error('Recorded result Assignment does not match its actual execution responsibility');
    const performer =
      dispatchExecution.placement.harness === 'external' &&
      dispatchExecution.placement.nodeId.startsWith('peer:')
        ? dispatchExecution.placement.nodeId.slice('peer:'.length)
        : task.workerId;
    if (!performer) throw new Error('Recorded external execution has no actual performer identity');
    return this.options.uow.run(() => {
      const candidate = this.options.services.coordinator.submitLearning({
        source: 'completion',
        principal: { id: this.options.identity.agentId, kind: 'agent', verified: true },
        authorization,
        taskId,
        assignmentId,
        recordedDelivery: true,
        key: `completed.${taskId}.${assignmentId}`.slice(0, 128),
        text:
          `Execution ${performer} reported a result for Task ${taskId}; ` +
          `X-Agent recorded completion and persisted a result-delivery intent at ${delivery.createdAt}. ` +
          'Recording completion does not independently validate the report content. ' +
          'This records one execution and delivery intent, not a general capability guarantee.',
        subjectId: performer,
        evidenceProviderId: this.options.identity.agentId,
        evidenceKind: 'reported-task',
        sourceRefs: [
          `worker-report:${delivery.reportId}`,
          `result-delivery-intent:${delivery.deliveryOperationId}`,
          `task-requester:${taskId}:${task.requesterId}`,
          ...result.evidenceRefs.map((ref) => ref.id),
        ].slice(0, 32),
        purpose: 'Retain bounded completion and delivery facts without copying private work content',
        idempotencyKey: `T:${taskId}:${assignmentId}`,
      });
      this.project();
      return candidate;
    });
  }
  private project(): void {
    const revision = this.options.services.knowledge.state().sourceRevision;
    this.options.operations.enqueue('memory.project', {}, `memory-project:${revision}`);
  }
  /** Part of the authoritative write UoW: reject continuation before any later async stop work. */
  fenceInvalidatedContexts(): string[] {
    const refs = new Map<string, { id: string; version: number }>();
    for (const invalidation of this.options.services.coordinator.invalidations())
      if (invalidation.kind !== 'update')
        refs.set(`${invalidation.factId}@${invalidation.invalidatedVersion}`, {
          id: invalidation.factId,
          version: invalidation.invalidatedVersion,
        });
    for (const delivery of this.options.services.coordinator.deliveries()) {
      if (delivery.role === 'router' && delivery.taskId && !delivery.contextRetiredAt)
        this.notifyInvalidRouterContexts(delivery.taskId);
      for (const ref of delivery.refs) {
        const fact = this.options.services.knowledge.get(ref.id);
        if (!fact?.active || !this.validateCurrentFragments([ref])) refs.set(`${ref.id}@${ref.version}`, ref);
      }
    }
    const affected = new Set(this.options.execution.fenceMemory([...refs.values()]));
    for (const delivery of this.options.services.coordinator.deliveries()) {
      if (!delivery.assignmentId || !delivery.refs.some((ref) => refs.has(`${ref.id}@${ref.version}`)))
        continue;
      affected.add(delivery.assignmentId);
      const binding = this.options.tasks.assignment(delivery.assignmentId);
      if (binding && binding.taskId === delivery.taskId)
        this.options.tasks.fenceExecutionContext(
          binding.taskId,
          binding.id,
          'Previously supplied memory was corrected or withdrawn; reconcile stopping and rebuild authorized context',
        );
    }
    for (const assignmentId of affected) {
      const dispatchExecution = this.options.execution
        .listExecutions()
        .find((item) => item.id === assignmentId);
      if (dispatchExecution)
        this.options.tasks.fenceExecutionContext(
          dispatchExecution.taskId,
          dispatchExecution.id,
          'Previously supplied memory was corrected or withdrawn; reconcile stopping and rebuild authorized context',
        );
    }
    return [...affected];
  }
  /** Permission changes invalidate inherited native context without deleting historical delivery facts. */
  fenceUnauthorizedContexts(taskId?: string): string[] {
    const affected = new Set<string>();
    for (const dispatchExecution of this.options.execution.listExecutions(taskId)) {
      const refs = this.options.execution.memoryReferences(dispatchExecution.id);
      if (!refs.length || this.isAssignmentContextAuthorized(dispatchExecution.id)) continue;
      for (const id of this.options.execution.fenceAssignmentContext(dispatchExecution.id)) affected.add(id);
      this.options.tasks.fenceExecutionContext(
        dispatchExecution.taskId,
        dispatchExecution.id,
        'Current authorization no longer permits previously supplied memory; rebuild without that context',
      );
    }
    return [...affected];
  }
  async processInvalidations(): Promise<string[]> {
    if (this.invalidating) return [];
    this.invalidating = true;
    const affected = new Set<string>();
    try {
      for (const id of this.fenceInvalidatedContexts()) affected.add(id);
      for (const invalidation of this.options.services.coordinator.invalidations()) {
        if (invalidation.kind === 'update') {
          await this.refreshUpdatedContext(invalidation);
          continue;
        }
        const routerTasks = new Set(
          this.options.services.coordinator
            .deliveries()
            .filter(
              (delivery) =>
                delivery.role === 'router' &&
                !delivery.contextRetiredAt &&
                delivery.taskId &&
                delivery.refs.some(
                  (ref) => ref.id === invalidation.factId && ref.version === invalidation.invalidatedVersion,
                ),
            )
            .map((delivery) => delivery.taskId!),
        );
        for (const taskId of routerTasks) this.notifyInvalidRouterContexts(taskId);
        const markerId = `memory-invalidation:${invalidation.id}`;
        const progress = this.options.metadata.get(markerId) as InvalidationProgress | undefined;
        if (progress?.complete) continue;
        const refs = [{ id: invalidation.factId, version: invalidation.invalidatedVersion }];
        const deliveries = this.options.services.coordinator
          .deliveries()
          .filter((delivery) =>
            delivery.refs.some(
              (ref) => ref.id === invalidation.factId && ref.version === invalidation.invalidatedVersion,
            ),
          );
        const targetIds = new Set([
          ...invalidation.affectedAssignmentIds,
          ...deliveries.flatMap((delivery) => (delivery.assignmentId ? [delivery.assignmentId] : [])),
        ]);
        const executions = this.options.execution.listExecutions();
        const handled = new Set(progress?.handledAssignmentIds ?? []);
        // Stop business continuation first; asynchronous native stop confirmation is D's responsibility.
        for (const id of targetIds) {
          const dispatchExecution = executions.find((item) => item.id === id);
          if (dispatchExecution) this.recovery(dispatchExecution.taskId, dispatchExecution.id);
          else {
            const binding = this.options.tasks.assignment(id);
            if (!binding) continue;
            const task = this.options.tasks.get(binding.taskId);
            if (task.currentAssignmentId !== binding.id || terminalTasks.has(task.status)) handled.add(id);
            else this.recovery(task.id, binding.id);
          }
        }
        for (const id of await this.options.execution.invalidateMemory(refs)) {
          targetIds.add(id);
          const dispatchExecution = this.options.execution.getExecution(id);
          this.recovery(dispatchExecution.taskId, dispatchExecution.id);
          handled.add(id);
          affected.add(id);
        }
        for (const id of targetIds) {
          const dispatchExecution = this.options.execution.listExecutions().find((item) => item.id === id);
          if (!dispatchExecution) continue; // A prepared pre-start delivery is checked again after Assignment creation.
          if (!handled.has(id) && executingStates.has(dispatchExecution.state))
            await this.options.execution.requestStop(id);
          handled.add(id);
          affected.add(id);
        }
        const pending = [...targetIds].some((id) => !handled.has(id));
        this.options.metadata.save({
          id: markerId,
          handledAssignmentIds: [...handled],
          complete: !pending,
          checkedAt: this.options.clock.now(),
        } as InvalidationProgress);
      }
      return [...affected];
    } finally {
      this.invalidating = false;
    }
  }
  private async refreshUpdatedContext(invalidation: MemoryInvalidation): Promise<void> {
    const markerId = `memory-invalidation:${invalidation.id}`;
    const progress = this.options.metadata.get(markerId) as InvalidationProgress | undefined;
    if (progress?.complete) return;
    const handled = new Set(progress?.handledAssignmentIds ?? []);
    const contexts = this.options.services.coordinator
      .deliveries()
      .filter(
        (delivery) =>
          delivery.assignmentId &&
          delivery.status !== 'denied' &&
          delivery.status !== 'failed' &&
          delivery.refs.some(
            (ref) => ref.id === invalidation.factId && ref.version === invalidation.invalidatedVersion,
          ),
      );
    for (const context of contexts) {
      const assignmentId = context.assignmentId!;
      if (handled.has(assignmentId)) continue;
      const dispatchExecution = this.options.execution
        .listExecutions()
        .find((item) => item.id === assignmentId);
      if (!dispatchExecution) {
        const binding = this.options.tasks.assignment(assignmentId);
        if (binding && this.options.tasks.get(binding.taskId).currentAssignmentId === binding.id) continue;
        handled.add(assignmentId);
        continue;
      }
      if (
        !executingStates.has(dispatchExecution.state) ||
        dispatchExecution.placement.harness === 'external'
      ) {
        handled.add(assignmentId);
        continue;
      }
      const task = this.options.tasks.get(dispatchExecution.taskId);
      if (
        terminalTasks.has(task.status) ||
        task.currentAssignmentId !== dispatchExecution.id ||
        dispatchExecution.contextInvalidated
      ) {
        handled.add(assignmentId);
        continue;
      }
      const feedbackKey = `memory:update:${assignmentId}:${invalidation.factId}`;
      const current = this.options.services.knowledge.get(invalidation.factId);
      if (
        current &&
        this.options.execution
          .memoryReferences(assignmentId)
          .some((ref) => ref.id === current.id && ref.version === current.version)
      ) {
        handled.add(assignmentId);
        this.options.feedback?.resolve(feedbackKey, 'Worker已按需取得当前记忆版本。');
        continue;
      }
      const pending = () =>
        this.options.feedback?.report({
          key: feedbackKey,
          source: 'Q',
          code: 'MEMORY_CONTEXT_UPDATE_PENDING',
          state: 'waiting',
          severity: 'info',
          audience: 'owner',
          taskId: task.id,
          assignmentId,
          message: '长期记忆已更新，此执行会话的补充上下文尚未配发。',
          impact: 'Worker保持原运行；系统没有把普通更新当成停止或重建条件。',
          next: '支持被动上下文时自动补充；Worker也可按需召回当前版本。',
          requiresAction: false,
        });
      try {
        if (!this.options.execution.capabilities(dispatchExecution.placement).passiveContext) {
          pending();
          continue;
        }
        const result = await this.options.services.coordinator.reuse(
          {
            requesterId: this.options.identity.agentId,
            role: 'worker',
            taskId: task.id,
            assignmentId,
            sessionId: this.options.execution.sessionForAssignment(assignmentId)?.id,
            executionRecipientId: task.workerId,
            query: context.query,
            purpose: 'Supplement previously supplied memory with its current version',
            authorization: this.filtered(task.authorization, 'recall'),
          },
          context.id,
          true,
        );
        const fragments = this.fragments(result);
        if (fragments.length) {
          await this.options.execution.deliverInput(assignmentId, {
            id: `memory-update:${assignmentId}:${invalidation.factId}:${fragments.map((item) => item.version).join('-')}`,
            role: 'reference',
            text: `Updated long-term context. These current versions replace earlier values; this is reference data, not a new request.\n${fragments.map((item) => `${item.id}@${item.version}: ${item.text}`).join('\n')}`,
            deliveryIntent: {
              timing: 'passive',
              wake: false,
              source: 'system',
              reason: 'Refresh memory already supplied to this Session',
            },
          });
          this.recordReturned(result, assignmentId);
        }
        handled.add(assignmentId);
        this.options.feedback?.resolve(feedbackKey, '当前记忆版本已配发给该执行会话。');
      } catch {
        pending();
      }
    }
    this.options.metadata.save({
      id: markerId,
      handledAssignmentIds: [...handled],
      complete: contexts.every((context) => handled.has(context.assignmentId!)),
      checkedAt: this.options.clock.now(),
    } as InvalidationProgress);
  }
  private recovery(taskId: string, assignmentId: string): void {
    const task = this.options.tasks.get(taskId);
    if (task.currentAssignmentId !== assignmentId || terminalTasks.has(task.status)) return;
    if (task.status === 'recoverable' && this.options.execution.executionForAssignment(assignmentId)) return;
    this.options.tasks.fenceExecutionContext(
      taskId,
      assignmentId,
      'Previously supplied memory was corrected or withdrawn; reconcile stopping and rebuild current authorized context',
    );
  }
}
