import { createHash } from 'node:crypto';
import { profileWorkspaceId } from '../profiles.js';
import { sourceExcerptSuffix } from '../../kernel/execution/source-evidence.js';
import type { ArtifactRef, EvidenceRef, Repository, UnitOfWork } from '../../kernel/shared/ports.js';
import type { Assignment, Task, TaskInput, TaskService } from '../../kernel/tasks/index.js';
import type { OperationRunner } from '../../kernel/operations/index.js';
import type {
  ContextFragment,
  ExecutionAuthorization,
  ExecutionFact,
  ExecutionReport,
  AssignmentExecution,
  AssignmentWorkspaceSelection,
  ExecutionSource,
  RecoveryPackage,
  AssignmentExecutionSpec,
  WorkerPlacement,
  ExecutionInput,
  InputConsumptionReceipt,
  SessionLocator,
  WorkerInputActionContext,
  WorkerInputHandback,
  WorkerIssue,
} from '../../kernel/execution/contracts.js';
import { confirmedWorkerStop, retainInputForNextAssignment } from '../../kernel/execution/contracts.js';
import { blocksWorkCompletion, isTerminalWork, sameSession } from '../../kernel/execution/work.js';
import { sourceInputForWorker } from '../../kernel/execution/worker-input.js';
import type { ExecutionService } from '../../kernel/execution/service.js';
import type { ArtifactStore } from '../adapters/artifacts.js';
import type { RuntimeConfig } from '../config.js';
import { resolveInputDelivery } from '../../kernel/shared/input-delivery.js';
import type { FeedbackSink } from '../../kernel/shared/feedback.js';
import { WorkspaceError } from '../../kernel/workspaces/index.js';

export interface ExecutionInboxRecord {
  id: string;
  fact: ExecutionFact;
  state: 'pending' | 'processed';
  error?: string;
}
export interface ExecutionMemory {
  initialRecall(
    taskId: string,
    assignmentId: string,
    role: 'worker' | 'recovery',
    executionRecipientId?: string,
    retainedMemory?: Array<{ id: string; version: number }>,
  ): Promise<ContextFragment[]>;
  validateFragments?(fragments: ContextFragment[]): boolean;
}
export interface RuntimeExecutionFlowOptions {
  feedback?: FeedbackSink;
  workspaceForTask?(task: Task, assignment: Assignment): AssignmentWorkspaceSelection | undefined;
  workspaceCanStart?(selection: AssignmentWorkspaceSelection | undefined): boolean;
  workspaceHandoff?(
    prior: AssignmentExecution,
    targetNodeId: string,
    checkOnly?: boolean,
  ): Promise<{ ready: boolean; message?: string; synchronized?: boolean }>;
  eligiblePresetNodes?(preset: NonNullable<Task['workerPreset']>): string[];
  tasks: TaskService;
  execution: ExecutionService;
  memory: ExecutionMemory;
  artifacts: ArtifactStore;
  uow: UnitOfWork;
  events: Repository<ExecutionInboxRecord>;
  operations: OperationRunner;
  config: RuntimeConfig;
  sources?: { put(taskId: string, assignmentId: string, source: ExecutionSource): Promise<EvidenceRef> };
  onHandback?: (
    input: WorkerInputActionContext & Omit<WorkerInputHandback, 'inputId' | 'routeRevision'>,
  ) => unknown | Promise<unknown>;
}
const inactive = new Set<Task['status']>([
  'completed',
  'transferred',
  'failed',
  'cancelled',
  'cancel_requested',
  'idle',
  'waiting_input',
  'waiting_decision',
]);
const settled = new Set<AssignmentExecution['state']>([
  'result',
  'failed',
  'stopped',
  'interrupted',
  'paused',
]);
const dormantWorkspaceTasks = new Set<Task['status']>([
  'idle',
  'completed',
  'waiting_input',
  'waiting_decision',
]);
/** Coordinates public T/D/Q interfaces; neither execution nor this flow owns Task persistence. */
export class RuntimeExecutionFlow {
  private processing = false;
  private recovering = false;
  private readonly migrating = new Set<string>();
  constructor(private readonly options: RuntimeExecutionFlowOptions) {}

  private inputMetadata(input: ReturnType<TaskService['inputs']>[number]): ExecutionInput {
    return sourceInputForWorker(input.taskId, {
      id: input.id,
      text: input.text,
      ...(input.workerInstruction && input.disposition !== 'handled' && { workerInstruction: input.workerInstruction }),
      role: input.disposition === 'handled' ? 'reference' : (input.role ?? 'work'),
      deliveryIntent:
        input.disposition === 'handled'
          ? resolveInputDelivery('reference')
          : resolveInputDelivery(input.role ?? 'work', input.deliveryIntent),
      routeRevision: input.routeRevision ?? 1,
      informationId: input.informationId,
      ...(input.parentInformationId ? { parentInformationId: input.parentInformationId } : {}),
      ...(input.handback?.partial && input.handback.remainderText
        ? { returnedRemainder: { text: input.handback.remainderText, reason: input.handback.reason } }
        : {}),
    });
  }
  private dispatchInputs(task: Task, previous: AssignmentExecution[], session?: SessionLocator) {
    const records = this.options.tasks.inputs(task.id);
    const inputs = records.filter(
      (input) => input.disposition !== 'returned' && !(session && input.disposition === 'handled'),
    );
    const attempts = new Map<string, NonNullable<ExecutionInput['previousDelivery']>>();
    const consumed = new Map<string, InputConsumptionReceipt>();
    if (session) {
      const sessionAssignments = new Set<string>();
      for (const execution of previous) {
        if (!execution.session || !sameSession(execution.session, session)) continue;
        sessionAssignments.add(execution.id);
        for (const input of execution.spec.inputs) {
          if (input.nextAssignment || execution.spec.retainedReads?.some((read) => read.inputId === input.id))
            continue;
          // Carry an unresolved send through repeated resumes until a native receipt identifies its owner.
          attempts.set(input.id, input.previousDelivery ?? { assignmentId: execution.id });
        }
        for (const receipt of execution.inputs ?? []) {
          if (receipt.delivery?.deferredToNextAssignment) continue;
          if (receipt.stage !== 'queued') consumed.set(receipt.inputId, receipt);
          attempts.set(receipt.inputId, { assignmentId: execution.id, delivery: receipt.delivery });
        }
      }
      for (const input of inputs) {
        if (attempts.has(input.id)) continue;
        const sent = input.deliveryHistory?.findLast(
          (entry) =>
            sessionAssignments.has(entry.assignmentId) &&
            entry.stage !== 'deferred' &&
            !entry.applied?.deferredToNextAssignment,
        );
        if (sent) attempts.set(input.id, { assignmentId: sent.assignmentId, delivery: sent.applied });
      }
    }
    const answers = new Set(
      this.options.tasks
        .decisions(task.id)
        .map((decision) => decision.answerInformationId ?? `decision:${decision.id}`),
    );
    // Unfinished work previously presented can be restored after a disconnect or material wait.
    // A queued transport receipt alone does not mean the native Session saw the input.
    const priorWork = new Set(
      previous.flatMap((execution) =>
        execution.spec.inputs.filter((input) => input.role !== 'reference').map((input) => input.id),
      ),
    );
    let admittedFollowup = false;
    const deferred: string[] = [];
    const retainedReads: InputConsumptionReceipt[] = [];
    const selected = inputs
      .filter((input) => {
        const receipt = consumed.get(input.id);
        if (receipt) {
          if (input.role === 'reference') return false;
          retainedReads.push(receipt);
          return true;
        }
        if (
          !this.independentFollowup(task, input) ||
          input.disposition === 'handled' ||
          answers.has(input.informationId) ||
          priorWork.has(input.id) ||
          input.consumptionHistory?.some((receipt) => receipt.stage !== 'queued')
        )
          return true;
        if (admittedFollowup) {
          deferred.push(input.id);
          return false;
        }
        admittedFollowup = true;
        return true;
      })
      .map((input) => {
        const previousDelivery = !consumed.has(input.id) && attempts.get(input.id);
        return { ...this.inputMetadata(input), ...(previousDelivery ? { previousDelivery } : {}) };
      });
    return { inputs: selected, deferred, retainedReads };
  }
  private independentFollowup(task: Task, input: TaskInput): boolean {
    return (
      task.preferredHarness !== 'external' &&
      task.resultDelivery !== 'together' &&
      input.role !== 'reference' &&
      !input.dependencyResult &&
      resolveInputDelivery('work', input.deliveryIntent).timing === 'followup'
    );
  }
  /** Execution verifies the active assignment. Information and task services own responsibility changes. */
  private inputActionContext(
    spec: AssignmentExecutionSpec,
    input: { inputId: string; routeRevision: number },
  ): WorkerInputActionContext {
    const o = this.options;
    const dispatchExecution = o.execution.getExecution(spec.assignmentId);
    const task = o.tasks.get(spec.taskId);
    const assignment = o.tasks.assignments(task.id).find((value) => value.id === spec.assignmentId);
    if (
      dispatchExecution.taskId !== spec.taskId ||
      dispatchExecution.id !== spec.assignmentId ||
      dispatchExecution.epoch !== spec.epoch ||
      dispatchExecution.workerId !== spec.workerId ||
      dispatchExecution.supersededBy ||
      dispatchExecution.contextInvalidated ||
      !['starting', 'running'].includes(dispatchExecution.state) ||
      task.currentAssignmentId !== dispatchExecution.id ||
      task.assignmentEpoch !== dispatchExecution.epoch ||
      !assignment ||
      assignment.state !== 'active' ||
      task.executionContextFence?.assignmentId === dispatchExecution.id ||
      ['completed', 'transferred', 'failed', 'cancelled', 'cancel_requested'].includes(task.status)
    )
      throw new Error('Input action belongs to a stale or inactive Worker execution');
    const supplied = o.tasks.inputs(task.id).find((value) => value.id === input.inputId);
    if (
      !supplied ||
      supplied.role === 'reference' ||
      !Number.isSafeInteger(input.routeRevision) ||
      input.routeRevision !== (supplied.routeRevision ?? 1)
    )
      throw new Error('Input action has an invalid work input or routing revision');
    const initial = dispatchExecution.spec.inputs.find((value) => value.id === supplied.id);
    const delivered = supplied.deliveryHistory?.some(
      (value) =>
        value.assignmentId === dispatchExecution.id &&
        ['accepted', 'queued', 'handled'].includes(value.stage),
    );
    if (
      (!initial && !delivered && !dispatchExecution.inputs?.some((value) => value.inputId === supplied.id)) ||
      initial?.role === 'reference' ||
      (initial && (initial.routeRevision ?? 1) !== input.routeRevision)
    )
      throw new Error('Input was not supplied to this Worker Assignment');
    return {
      taskId: dispatchExecution.taskId,
      assignmentId: dispatchExecution.id,
      epoch: dispatchExecution.epoch,
      inputId: supplied.id,
      routeRevision: input.routeRevision,
    };
  }
  async handbackInput(spec: AssignmentExecutionSpec, input: WorkerInputHandback): Promise<unknown> {
    if (typeof input.reason !== 'string' || !input.reason.trim())
      throw new Error('Handback reason is required');
    const prior = this.options.tasks
      .inputs(spec.taskId)
      .find((value) => value.id === input.inputId)?.handback;
    if (
      prior &&
      prior.assignmentId === spec.assignmentId &&
      prior.epoch === spec.epoch &&
      prior.routeRevision === input.routeRevision &&
      prior.reason === input.reason &&
      prior.remainderText === input.remainderText
    ) {
      const dispatchExecution = this.options.execution.getExecution(spec.assignmentId);
      if (
        dispatchExecution.taskId !== spec.taskId ||
        dispatchExecution.id !== spec.assignmentId ||
        dispatchExecution.epoch !== spec.epoch ||
        dispatchExecution.workerId !== spec.workerId
      )
        throw new Error('Handback replay belongs to another execution');
      if (!this.options.onHandback) throw new Error('Input handback is unavailable');
      return this.options.onHandback({
        taskId: dispatchExecution.taskId,
        assignmentId: dispatchExecution.id,
        epoch: dispatchExecution.epoch,
        ...input,
      });
    }
    const context = this.inputActionContext(spec, input);
    if (!this.options.onHandback) throw new Error('Input handback is unavailable');
    return this.options.onHandback({
      ...context,
      reason: input.reason,
      ...(input.remainderText === undefined ? {} : { remainderText: input.remainderText }),
    });
  }
  private assignment(
    taskId: string,
    assignmentId: string,
  ): { task: Task; assignment: Assignment } | undefined {
    const task = this.options.tasks.get(taskId);
    const assignment = this.options.tasks.assignments(taskId).find((item) => item.id === assignmentId);
    if (
      !assignment ||
      task.currentAssignmentId !== assignmentId ||
      assignment.state !== 'active' ||
      task.executionContextFence?.assignmentId === assignmentId ||
      inactive.has(task.status)
    )
      return undefined;
    return { task, assignment };
  }
  private authorization(task: Task): ExecutionAuthorization {
    const scope = task.authorization;
    return {
      readResources: scope.readScopes.some((value) => value === 'files:inbox') ? ['input'] : [],
      writeResources: scope.writeScopes.includes('artifacts') ? ['artifacts'] : [],
      httpOrigins: this.options.config.httpOrigins.filter((origin) =>
        scope.readScopes.some((value) => value === `http:${origin}` || value === origin),
      ),
      allowMemory: scope.allowMemory,
      allowLearning: scope.allowRetention,
      allowDelegation: scope.allowExternal,
      externalPeers: [...scope.allowedPeers],
      ...(scope.nativeAgent ? { nativeAgent: { ...scope.nativeAgent } } : {}),
    };
  }
  private resources(task: Task): string[] {
    if (task.preferredHarness === 'external') return [];
    // A grant permits access; it is not proof that this conversation needs every shared root.
    // Actual remote tool bindings are selected separately below.
    return [];
  }
  private selectedWorkspace(task: Task, assignment: Assignment): AssignmentWorkspaceSelection | undefined {
    if (assignment.harness === 'external') return;
    const selected = this.options.workspaceForTask?.(task, assignment);
    const previous = this.options.execution
      .listExecutions(task.id)
      .filter((item) => item.epoch < assignment.epoch)
      .sort((left, right) => right.epoch - left.epoch)[0];
    const relocated =
      assignment.nodeId &&
      previous?.migrationTarget?.nodeId === assignment.nodeId &&
      previous.placement.nodeId !== assignment.nodeId;
    if (selected?.sync && relocated && selected.nodeId !== assignment.nodeId)
      throw new Error('Waiting for the synchronized workspace to reach the migration target');
    if (selected && (!relocated || selected.nodeId === assignment.nodeId)) {
      if (selected.access !== 'write')
        throw new Error('Workspace authorization is read-only; native dispatch needs a writable workspace');
      if (assignment.nodeId && assignment.nodeId !== selected.nodeId && !selected.sync)
        throw new Error('Selected workspace is on a different execution node');
      return selected;
    }
    if (
      !relocated &&
      previous?.workspace &&
      previous.spec.workspace &&
      (!assignment.nodeId || assignment.nodeId === previous.workspace.nodeId)
    ) {
      return { ...previous.spec.workspace, reason: '沿用本任务上次确认的工作区' };
    }
  }
  private placement(
    task: Task,
    assignment: Assignment,
    toolNodeId?: string,
    workspace?: AssignmentWorkspaceSelection,
  ): WorkerPlacement | undefined {
    return this.options.execution.selectPlacement({
      harness: assignment.harness,
      ...(assignment.harness === 'dsh'
        ? {
            requiredCapabilities: [
              'persistentSession',
              'liveInput',
              'structuredIssues',
              'memoryRequest',
              'cooperativeStop',
            ] as const,
          }
        : {}),
      resources: toolNodeId
        ? this.resources(task).filter((resource) => resource === 'artifacts')
        : this.resources(task),
      preferredNodeId: workspace?.nodeId ?? assignment.nodeId ?? task.preferredNodeId,
      toolNodeId,
      toolResources: toolNodeId ? this.authorization(task).readResources : [],
      allowedNodes: task.authorization.allowedNodes,
      eligibleWorkerNodes: task.workerPreset && this.options.eligiblePresetNodes?.(task.workerPreset),
      ...(assignment.harness !== 'external'
        ? {
            agentProfileId:
              assignment.agentProfileId ?? task.agentProfileId ?? task.authorization.nativeAgent?.profileId,
            agentProfileRevision: task.authorization.nativeAgent?.revision,
          }
        : {}),
    });
  }
  private fingerprint(task: Task): string {
    return JSON.stringify([
      task.currentAssignmentId,
      task.assignmentEpoch,
      task.criteriaRevision,
      task.authorization,
      task.goal,
    ]);
  }
  /** Review the actual advertised revision when the selected Profile is new or has changed. */
  private requestProfileRevision(
    task: Task,
    assignment: Assignment,
    toolNodeId?: string,
    workspace?: AssignmentWorkspaceSelection,
    placement?: WorkerPlacement,
  ): boolean {
    const o = this.options;
    const grant = task.authorization.nativeAgent;
    const profileId = grant?.profileId ?? assignment.agentProfileId;
    if (assignment.harness === 'external' || !profileId || (grant && !grant.revision)) return false;
    if (grant && (grant.harness ?? 'pi') !== assignment.harness)
      throw new Error('Task authorization belongs to another Harness');
    const target = placement ?? o.execution.selectPlacement({
      harness: assignment.harness,
      resources: toolNodeId
        ? this.resources(task).filter((value) => value === 'artifacts')
        : this.resources(task),
      preferredNodeId: workspace?.nodeId ?? assignment.nodeId ?? task.preferredNodeId,
      toolNodeId,
      toolResources: toolNodeId ? this.authorization(task).readResources : [],
      allowedNodes: task.authorization.allowedNodes,
      eligibleWorkerNodes: task.workerPreset && o.eligiblePresetNodes?.(task.workerPreset),
      agentProfileId: profileId,
    });
    const profile =
      target &&
      o.execution
        .listNodes()
        .find((node) => node.id === target.nodeId)
        ?.agentProfiles?.find(
          (profile) => (profile.harness ?? 'pi') === assignment.harness && profile.id === profileId,
        );
    if (!profile || profile.revision === grant?.revision) return false;
    const requested = {
      ...(assignment.harness !== 'pi' ? { harness: assignment.harness } : {}),
      profileId,
      revision: profile.revision,
      trust: 'trusted-native' as const,
    };
    const prior = o.tasks
      .decisions(task.id)
      .find(
        (decision) =>
          decision.kind === 'scope_change' &&
          (decision.requestedScope?.nativeAgent?.harness ?? 'pi') === assignment.harness &&
          decision.requestedScope?.nativeAgent?.profileId === requested.profileId &&
          decision.requestedScope.nativeAgent.revision === requested.revision &&
          decision.status === 'rejected',
      );
    // A refusal leaves the old profile authorized; restoring it makes ordinary placement work again.
    if (prior) {
      o.tasks.needsRecovery(
        task.id,
        assignment.id,
        'The updated native Agent profile was declined. Restore the authorized profile or explicitly approve an updated profile.',
        true,
      );
      return true;
    }
    o.tasks.reportIssue({
      taskId: task.id,
      assignmentId: assignment.id,
      kind: 'scope_change',
      question: grant
        ? `The execution node now advertises native Agent profile ${profileId}@${profile.revision}, while this task authorized ${grant.revision}. Authorize the updated trusted-native skills, extensions and tools, or restore the previous profile?`
        : `The execution node first advertised the selected ${assignment.harness} profile ${profileId}@${profile.revision} after this task was created. Authorize its trusted-native skills, extensions and tools for this task?`,
      requestedScope: { nativeAgent: requested },
    });
    return true;
  }
  private recovery(task: Task, memory: ContextFragment[], inputs: ExecutionInput[]): RecoveryPackage {
    const o = this.options;
    return {
      criteria: task.criteria.map((c) => c.description),
      confirmedProgress: [...task.confirmedProgress],
      inputs,
      artifacts: o.artifacts.list(task.id).map((ref) => ({
        id: ref.id,
        taskId: ref.taskId,
        assignmentId: ref.assignmentId,
        name: ref.name,
        mediaType: ref.mediaType,
        locator: ref.location,
        contentHash: ref.contentHash,
        bytes: ref.bytes,
      })),
      unresolvedIssues: o.tasks
        .decisions(task.id)
        .filter((d) => d.status === 'pending')
        .map((d) => ({ id: d.id, kind: d.kind, question: d.question })),
      collaborations: o.tasks
        .dependencies(task.id)
        // Results already have an Input. Recovery describes the collaboration without
        // exposing pending work ahead of its native delivery or duplicating its body.
        .map((d) => ({ id: d.id, state: d.state, summary: d.goal })),
      memory,
      // Invalidated native context can contain corrected/revoked memory. Keep its
      // lifecycle facts in D, but do not launder that result text into a clean Session.
      work: o.execution
        .listWork(task.id)
        .filter((work) => !o.execution.getExecution(work.assignmentId).contextInvalidated),
      authorization: this.authorization(task),
    };
  }
  private async spec(
    task: Task,
    assignment: Assignment,
    placement: WorkerPlacement,
    rebuild = false,
    selectedWorkspace?: AssignmentWorkspaceSelection,
  ): Promise<{ spec: AssignmentExecutionSpec; deferred: string[] }> {
    const o = this.options;
    const previous = o.execution
      .listExecutions(task.id)
      .filter((item) => item.epoch < assignment.epoch)
      .sort((left, right) => left.epoch - right.epoch);
    const registration = rebuild ? undefined : o.execution.sessionForTask(task.id);
    const agentProfileId =
      assignment.agentProfileId ??
      task.agentProfileId ??
      task.authorization.nativeAgent?.profileId ??
      (assignment.harness === 'dsh'
        ? (o.config.dshProfileId ?? 'default')
        : assignment.harness === 'pi'
          ? o.config.piProfileId
          : 'default');
    const fixedDirectory =
      !selectedWorkspace && placement.harness !== 'external'
        ? o.execution.workerProfile(placement.harness, agentProfileId, placement.nodeId)?.workspaceKey
        : undefined;
    const workspace =
      placement.harness === 'external'
        ? undefined
        : (selectedWorkspace ?? {
            id: fixedDirectory
              ? profileWorkspaceId(placement.nodeId, fixedDirectory)
              : 'ws-' +
                createHash('sha256')
                  .update(JSON.stringify([placement.nodeId, placement.harness, task.id]))
                  .digest('hex'),
            nodeId: placement.nodeId,
            access: 'write' as const,
            kind: fixedDirectory ? ('profile' as const) : ('task' as const),
            reason: fixedDirectory ? '使用所选 Worker 预设配置的共享目录' : '为本任务使用独立目录',
          });
    if (workspace && workspace.nodeId !== placement.nodeId)
      throw new Error('Workspace does not match the execution node');
    const former = registration && previous.find((item) => item.id === registration.assignmentId);
    const session =
      registration?.locator.kind === 'native' &&
      registration.locator.nodeId === placement.nodeId &&
      registration.locator.harness === placement.harness &&
      (!workspace || workspace.id === former?.spec.workspace?.id)
        ? registration
        : undefined;
    const needsRecovery = !session && (rebuild || previous.length > 0);
    const memory =
      o.execution.listNodes().find((node) => node.id === placement.nodeId)?.harnessCapabilities?.[
        placement.harness
      ]?.memoryRequest === false && placement.harness !== 'external'
        ? []
        : await o.memory.initialRecall(
            task.id,
            assignment.id,
            needsRecovery ? 'recovery' : 'worker',
            placement.harness === 'external' ? placement.nodeId.slice(5) : task.workerId,
            session?.memoryRefs,
          );
    const latest = o.tasks.get(task.id);
    const { inputs, deferred, retainedReads } = this.dispatchInputs(latest, previous, session?.locator);
    const pendingWorkResults = session
      ? previous
          .filter((item) => !item.contextInvalidated)
          .flatMap((item) => item.work ?? [])
          .filter((work) => work.deliveryId && isTerminalWork(work) && blocksWorkCompletion(work))
      : [];
    const spec: AssignmentExecutionSpec = {
      taskId: task.id,
      workerId: task.workerId,
      assignmentId: assignment.id,
      epoch: assignment.epoch,
      placement,
      ...(workspace && { workspace }),
      modelProfileId: 'default',
      ...(latest.workerPreset ? { workerPreset: latest.workerPreset } : {}),
      agentProfileId,
      agentProfileRevision: latest.authorization.nativeAgent?.revision,
      authorizationRevision: latest.authorization.revision,
      ...(latest.title ? { title: latest.title } : {}),
      criteria:
        !session || inputs.some((input) => input.informationId?.startsWith(`requirements:${task.id}:`))
          ? latest.criteria.map((c) => c.description)
          : [],
      inputs,
      memory,
      authorization: this.authorization(latest),
      ...(needsRecovery ? { recovery: this.recovery(latest, memory, inputs) } : {}),
      ...(retainedReads.length ? { retainedReads } : {}),
      ...(pendingWorkResults.length ? { pendingWorkResults } : {}),
      ...(session ? { session: session.locator, sessionHasMemory: session.memoryRefs.length > 0 } : {}),
    };
    return { spec, deferred };
  }
  async prepareSessionRecovery(warm: AssignmentExecutionSpec): Promise<AssignmentExecutionSpec> {
    const current = this.assignment(warm.taskId, warm.assignmentId);
    if (
      !current ||
      !warm.session ||
      current.assignment.epoch !== warm.epoch ||
      current.task.workerId !== warm.workerId
    )
      throw new Error('Cannot rebuild a Session outside its current Assignment');
    const fingerprint = this.fingerprint(current.task);
    const { spec } = await this.spec(current.task, current.assignment, warm.placement, true, warm.workspace);
    if (
      !this.assignment(warm.taskId, warm.assignmentId) ||
      this.fingerprint(this.options.tasks.get(warm.taskId)) !== fingerprint ||
      !(this.options.memory.validateFragments?.(spec.memory) ?? true)
    )
      throw new Error('Task or memory changed while rebuilding the Session');
    return { ...spec, sessionGeneration: warm.session.contextGeneration + 1 };
  }
  private startDispatch(spec: AssignmentExecutionSpec, deferred: string[], valid: () => boolean) {
    // The first input starts the Session. Independent additions use its normal followup queue.
    if (deferred.length && valid())
      this.options.tasks.queueAssignmentInputs(spec.taskId, spec.assignmentId, deferred);
    return this.options.execution.start(
      spec,
      () => valid() && (this.options.workspaceCanStart?.(spec.workspace) ?? true),
      (warm) => this.prepareSessionRecovery(warm),
    );
  }
  /** A submitted dispatch releases the native Session when its handle settles. */
  private closingAssignment(taskId: string, nextId: string): string | undefined {
    if (this.options.tasks.get(taskId).currentAssignmentId !== nextId) return;
    return this.options.tasks.assignments(taskId).find((assignment) => {
      if (assignment.id === nextId || !assignment.readyReplyId) return false;
      const execution = this.options.execution.executionForAssignment(assignment.id);
      return execution && ['starting', 'running'].includes(execution.state);
    })?.id;
  }
  private async settlePrior(taskId: string, assignmentId: string): Promise<boolean | string> {
    const o = this.options;
    await o.execution.poll();
    const closing = this.closingAssignment(taskId, assignmentId);
    if (closing) return closing;
    for (const dispatchExecution of o.execution
      .listExecutions(taskId)
      .filter((dispatchExecution) => dispatchExecution.id !== assignmentId)) {
      if (await o.execution.hasUnsettledEffects(dispatchExecution.id)) return false;
      if (settled.has(dispatchExecution.state)) continue;
      const receipt = await o.execution.requestStop(dispatchExecution.id);
      if (!confirmedWorkerStop(receipt)) return false;
    }
    return true;
  }
  async dispatch(taskId: string, assignmentId: string) {
    let previous: string | undefined;
    await this.start(taskId, assignmentId, (id) => {
      previous = id;
    });
    if (previous)
      return {
        state: 'waiting' as const,
        waitingFor: { kind: 'assignment_settlement' as const, id: previous },
      };
  }
  async start(
    taskId: string,
    assignmentId: string,
    waitFor?: (previousAssignmentId: string) => void,
  ): Promise<AssignmentExecution | undefined> {
    try {
      return await this.startExecution(taskId, assignmentId, waitFor);
    } catch (error) {
      const current = this.assignment(taskId, assignmentId);
      if (
        current &&
        !['recoverable', 'waiting_device', 'waiting_input', 'waiting_decision'].includes(current.task.status)
      ) {
        const capacity = error instanceof Error && error.message.includes('concurrency limit');
        const scope = error instanceof Error && /authorization|Harness|profile/i.test(error.message);
        this.options.feedback?.report({
          key: `task:${taskId}:execution`,
          source: 'execution',
          code: capacity
            ? 'EXECUTION_CAPACITY_WAITING'
            : scope
              ? 'EXECUTION_CONFIGURATION_BLOCKED'
              : 'EXECUTION_START_RETRYING',
          state: capacity || !scope ? 'retrying' : 'waiting',
          severity: 'warning',
          taskId,
          assignmentId,
          message: capacity
            ? '执行名额暂时已满，任务正在等待调度。'
            : scope
              ? '执行配置与当前授权不一致，Worker 尚未启动。'
              : '准备上下文或启动 Worker 时遇到问题，任务仍保留等待重试。',
          impact: '没有将未启动的执行当成已运行或已完成。',
          next: scope
            ? '检查已授权的 Harness 与 Profile 配置，修复后继续原任务。'
            : '系统按既定策略重试；已保存的输入与进度不会丢失。',
          requiresAction: scope,
          audience: 'both',
        });
      }
      throw error;
    }
  }
  private async startExecution(
    taskId: string,
    assignmentId: string,
    waitFor?: (previousAssignmentId: string) => void,
  ): Promise<AssignmentExecution | undefined> {
    const o = this.options;
    let binding = this.assignment(taskId, assignmentId);
    if (!binding) return;
    if (
      binding.assignment.harness !== 'external' &&
      binding.task.authorization.nativeAgent &&
      (binding.task.authorization.nativeAgent.harness ?? 'pi') !== binding.assignment.harness
    )
      throw new Error('Task authorization belongs to another Worker Harness');
    const previous = o.execution.executionForAssignment(assignmentId);
    if (previous) return previous; // A durable unknown receipt is reconciled, never replayed.
    const priorState = await this.settlePrior(taskId, assignmentId);
    if (typeof priorState === 'string') {
      waitFor?.(priorState);
      return;
    }
    if (!priorState) {
      o.tasks.needsRecovery(
        taskId,
        assignmentId,
        'The previous execution or an external action is not confirmed stopped',
      );
      throw new Error('Previous execution requires reconciliation');
    }
    binding = this.assignment(taskId, assignmentId);
    if (!binding) return;
    const prior = o.execution.listExecutions(taskId).sort((a, b) => b.epoch - a.epoch)[0];
    if (prior?.migrationTarget && o.workspaceHandoff) {
      const files = await this.handoffWorkspace(prior, prior.migrationTarget.nodeId);
      if (files && !files.ready) {
        if (binding.task.status !== 'waiting_device')
          o.tasks.needsRecovery(taskId, assignmentId, files.message ?? '等待工作区完成设备交接', true);
        throw new Error(files.message ?? 'Waiting for the synchronized workspace');
      }
    }
    const toolNodeId =
      prior && prior.placement.nodeId === binding.assignment.nodeId ? prior.placement.toolNodeId : undefined;
    const workspace = this.selectedWorkspace(binding.task, binding.assignment);
    const placement = this.placement(binding.task, binding.assignment, toolNodeId, workspace);
    if ((!placement || !binding.task.authorization.nativeAgent) &&
        this.requestProfileRevision(binding.task, binding.assignment, toolNodeId, workspace, placement)) return;
    if (!placement) {
      o.tasks.needsRecovery(
        taskId,
        assignmentId,
        'The authorized execution device is offline or unavailable',
        true,
      );
      throw new Error('Waiting for an authorized execution device');
    }
    o.tasks.bindPlacement(taskId, assignmentId, placement.nodeId);
    for (let attempt = 0; attempt < 3; attempt++) {
      const snapshot = o.tasks.get(taskId);
      const fingerprint = this.fingerprint(snapshot);
      const { spec, deferred } = await this.spec(snapshot, binding.assignment, placement, false, workspace);
      const valid = () => {
        const current = this.assignment(taskId, assignmentId);
        return (
          !!current &&
          this.fingerprint(current.task) === fingerprint &&
          (o.memory.validateFragments?.(spec.memory) ?? true)
        );
      };
      if (!valid()) {
        if (!this.assignment(taskId, assignmentId)) return;
        continue;
      }
      try {
        const dispatchExecution = await this.startDispatch(spec, deferred, valid);
        if (['unknown', 'interrupted', 'failed'].includes(dispatchExecution.state))
          o.tasks.needsRecovery(taskId, assignmentId, 'Execution start requires reconciliation');
        if (dispatchExecution.state === 'failed')
          o.feedback?.report({
            key: `task:${taskId}:execution`,
            source: 'execution',
            code: 'WORKER_START_FAILED',
            state: 'failed',
            severity: 'error',
            taskId,
            assignmentId: dispatchExecution.id,
            nodeId: placement.nodeId,
            message: 'Worker 本次未能正常启动，任务与输入仍已保留。',
            impact: '该次启动失败没有被当作运行中或已完成，也不会据此重放结果不明的动作。',
            next: '检查执行配置或原生会话可用性，修复后继续原任务。',
            requiresAction: false,
            audience: 'both',
          });
        return dispatchExecution;
      } catch (error) {
        if ((error as { code?: string }).code === 'STALE_CONTEXT') continue;
        throw error;
      }
    }
    throw new Error('Task context changed repeatedly before execution; retry with current facts');
  }
  async input(taskId: string, inputId: string, assignmentId: string): Promise<void> {
    const o = this.options;
    const input = o.tasks.inputs(taskId).find((item) => item.id === inputId);
    if (!input) throw new Error('Input not found in this Task');
    const dispatchExecution = o.execution.executionForAssignment(assignmentId);
    if (!this.assignment(taskId, assignmentId)) {
      // T can record the material wait before D observes the native pause.
      // Keep the queued reply actionable; T decides whether to resume it, and
      // startExecution still reconciles the prior Assignment before starting another.
      if (
        input.role !== 'reference' &&
        dispatchExecution &&
        !dispatchExecution.spec.inputs.some((item) => item.id === inputId)
      )
        o.tasks.recoverExecution(taskId, assignmentId, inputId);
      return;
    }
    if (!dispatchExecution) {
      // Reference never starts a missing execution. The already committed start, if any, includes it.
      if (input.role === 'reference') {
        const intent = resolveInputDelivery('reference', input.deliveryIntent);
        if (intent.timing !== 'passive' || intent.wake)
          this.inputFeedback(
            input,
            'REFERENCE_ASSIGNMENT_UNAVAILABLE',
            '参考信息已保存，但尚无可接收它的 Worker 运行。',
            '本次即时投递或唤醒尚未发生；已有启动会携带该上下文，不会仅因参考信息另起执行。',
          );
        return;
      }
      await this.start(taskId, assignmentId);
      return;
    }
    if (dispatchExecution.spec.inputs.some((item) => item.id === inputId)) {
      o.tasks.markInputDelivery(
        inputId,
        assignmentId,
        dispatchExecution.state === 'running' ? 'accepted' : 'queued',
      );
      return;
    }
    if (settled.has(dispatchExecution.state)) {
      if (input.role === 'reference') {
        const intent = resolveInputDelivery('reference', input.deliveryIntent);
        if (intent.timing !== 'passive' || intent.wake)
          this.inputFeedback(
            input,
            'REFERENCE_ASSIGNMENT_SETTLED',
            '参考信息已保存，但目标 Worker 本轮已经结束。',
            '不会用参考信息绕过当前任务生命周期；可在后续获准执行中继续配发。',
            dispatchExecution.id,
          );
        return;
      }
      if (dispatchExecution.state === 'result' && o.tasks.get(taskId).status === 'needs_review') return;
      const canContinue =
        !!dispatchExecution.session &&
        dispatchExecution.placement.harness !== 'external' &&
        (dispatchExecution.state === 'result' ||
          (dispatchExecution.state === 'paused' && dispatchExecution.report?.issue?.origin === 'worker_material'));
      if (!canContinue) {
        o.tasks.needsRecovery(taskId, assignmentId, 'A new input requires a new execution');
        o.tasks.recoverExecution(taskId, assignmentId);
        return;
      }
    }
    let receipt;
    try {
      receipt = await o.execution.deliverInput(dispatchExecution.id, this.inputMetadata(input));
    } catch (error) {
      if ((error as { code?: string }).code !== 'SESSION_UNAVAILABLE') throw error;
      o.tasks.needsRecovery(taskId, assignmentId, 'The native Session is no longer available on the execution device');
      o.tasks.recoverExecution(taskId, assignmentId);
      return;
    }
    o.tasks.markInputDelivery(
      inputId,
      assignmentId,
      receipt.delivery?.deferredToNextAssignment
        ? 'deferred'
        : receipt.stage === 'confirmed'
          ? 'handled'
          : receipt.stage === 'delivered'
            ? 'accepted'
            : receipt.stage === 'accepted'
              ? 'queued'
              : 'unconfirmed',
      { detail: receipt.detail, applied: receipt.delivery },
    );
    if (receipt.stage === 'unsupported') {
      if (
        receipt.detail === retainInputForNextAssignment &&
        !settled.has(dispatchExecution.state) &&
        o.execution.capabilities(dispatchExecution.placement).liveInput
      ) {
        // The native turn can close its inbox before the Host observes the settled Assignment.
        await o.execution.poll();
        if (!settled.has(o.execution.getExecution(dispatchExecution.id).state))
          throw new Error('Awaiting natural settlement before continuing with the retained input');
        await this.input(taskId, inputId, assignmentId);
        return;
      }
      this.inputFeedback(
        input,
        'INPUT_DELIVERY_UNAVAILABLE',
        '所选投递方式尚未生效，信息已保留。',
        input.role === 'reference'
          ? '当前 Harness 无法按指定方式接收参考信息；未悄悄改成其他时序或启动新执行。'
          : '当前 Harness 无法按指定方式继续；中控会按既定恢复或配置处理继续原任务。',
        dispatchExecution.id,
      );
      // No implicit restart, cancellation, or timing downgrade for reference material / unsupported modes.
      if (input.role === 'reference') return;
      if (receipt.detail?.startsWith('Unsupported input delivery mode:')) {
        o.tasks.requestContextReview(taskId, receipt.detail);
        return;
      }
      const stopped = await o.execution.requestStop(dispatchExecution.id);
      if (confirmedWorkerStop(stopped)) {
        o.tasks.needsRecovery(taskId, assignmentId, 'Harness requires a new execution for additional input');
        o.tasks.recoverExecution(taskId, assignmentId);
      }
    } else {
      o.feedback?.resolve(`input-delivery:${input.id}`, '此前受阻的信息现已被 Worker 投递接口受理。');
    }
  }
  private inputFeedback(
    input: ReturnType<TaskService['inputs']>[number],
    code: string,
    message: string,
    next: string,
    assignmentId?: string,
  ): void {
    this.options.feedback?.report({
      key: `input-delivery:${input.id}`,
      source: 'execution',
      code,
      state: 'waiting',
      severity: 'warning',
      taskId: input.taskId,
      informationId: input.informationId,
      ...(assignmentId ? { assignmentId } : {}),
      message,
      impact: '源信息与投递事实均已保留，不把未投递的信息当作已读或已处理。',
      next,
      requiresAction: false,
      audience: 'both',
    });
  }
  async stop(taskId: string, assignmentId: string): Promise<void> {
    const o = this.options;
    const dispatchExecution = o.execution.executionForAssignment(assignmentId);
    if (!dispatchExecution) {
      o.tasks.executionFact({
        taskId,
        assignmentId,
        phase: 'stopped',
        confirmed: true,
        text: 'Execution was never started',
      });
      return;
    }
    const receipt = await o.execution.requestStop(dispatchExecution.id);
    o.tasks.executionFact({
      taskId,
      assignmentId,
      phase: 'stopped',
      confirmed: confirmedWorkerStop(receipt),
      text: receipt.detail,
    });
  }
  async migrate(
    taskId: string,
    target: { nodeId: string; toolNodeId?: string },
  ): Promise<{
    status: 'waiting_confirmation' | 'started' | 'waiting_device' | 'workspace_prepared';
    execution?: AssignmentExecution;
  }> {
    if (this.migrating.has(taskId)) return { status: 'waiting_confirmation' };
    this.migrating.add(taskId);
    try {
      return await this.performMigration(taskId, target);
    } finally {
      this.migrating.delete(taskId);
    }
  }
  private async performMigration(
    taskId: string,
    target: { nodeId: string; toolNodeId?: string },
  ): Promise<{
    status: 'waiting_confirmation' | 'started' | 'waiting_device' | 'workspace_prepared';
    execution?: AssignmentExecution;
  }> {
    const o = this.options;
    const task = o.tasks.get(taskId);
    const dormant = dormantWorkspaceTasks.has(task.status);
    if (inactive.has(task.status) && !(dormant && o.workspaceHandoff))
      throw new Error('Resolve the current Task state before migration');
    if (
      !task.authorization.allowedNodes.includes(target.nodeId) ||
      (target.toolNodeId && !task.authorization.allowedNodes.includes(target.toolNodeId))
    )
      throw new Error('Migration device is outside current authorization');
    const prior = task.currentAssignmentId
      ? o.execution.executionForAssignment(task.currentAssignmentId)
      : undefined;
    if (dormant && (!prior?.workspace || !o.workspaceHandoff))
      throw new Error('There is no confirmed task workspace to transfer');
    if (prior) await this.handoffWorkspace(prior, target.nodeId, true);
    const placement = this.placement(
      { ...task, preferredNodeId: target.nodeId },
      {
        id: task.currentAssignmentId ?? '',
        taskId,
        workerId: task.workerId,
        epoch: task.assignmentEpoch,
        state: 'active',
        harness: task.preferredHarness,
        nodeId: target.nodeId,
        createdAt: task.createdAt,
      },
      target.toolNodeId,
    );
    if (!placement) {
      if (prior) o.execution.requestMigration(prior.id, target);
      o.feedback?.report({
        key: `task:${taskId}:migration`,
        source: 'execution',
        code: 'MIGRATION_DEVICE_UNAVAILABLE',
        state: 'waiting',
        severity: 'warning',
        taskId,
        nodeId: target.nodeId,
        message: '目标执行设备暂不可用，任务尚未完成迁移。',
        impact: '保留原执行事实和任务进度，不将设备断连当作已停止或已迁移。',
        next: prior
          ? '目标设备恢复可用后继续迁移，或重新选择已授权设备。'
          : '目标设备可用后重新选择执行位置。',
        requiresAction: false,
        audience: 'both',
      });
      return { status: 'waiting_device' };
    }
    if (prior) {
      if (
        !dormant &&
        prior.placement.nodeId === target.nodeId &&
        prior.placement.toolNodeId === target.toolNodeId &&
        !prior.contextInvalidated
      ) {
        if (prior.migrationTarget?.nodeId === target.nodeId)
          o.execution.finishWorkspaceHandoff(prior.id, target.nodeId);
        return { status: 'started', execution: prior };
      }
      o.execution.requestMigration(prior.id, target);
      if (await o.execution.hasUnsettledEffects(prior.id)) {
        this.migrationWaiting(taskId, prior.id);
        return { status: 'waiting_confirmation' };
      }
      if (!settled.has(prior.state)) {
        // An already delivered task can be finishing its native turn naturally.
        if (dormant) {
          this.migrationWaiting(taskId, prior.id);
          return { status: 'waiting_confirmation' };
        }
        const receipt = await o.execution.requestStop(prior.id);
        if (
          !confirmedWorkerStop(receipt) ||
          (await o.execution.hasUnsettledEffects(prior.id))
        ) {
          this.migrationWaiting(taskId, prior.id);
          return { status: 'waiting_confirmation' };
        }
      }
      if (this.pendingReadyReply(prior)) {
        this.migrationWaiting(taskId, prior.id);
        return { status: 'waiting_confirmation' };
      }
      const files = await this.handoffWorkspace(prior, target.nodeId);
      if (dormant && !files?.synchronized) {
        o.execution.finishWorkspaceHandoff(prior.id, target.nodeId);
        throw new Error('The task has no synchronized workspace to transfer');
      }
      if (files && !files.ready) {
        const message = files.message ?? '等待源设备提交最后变更，并由目标设备确认工作区文件';
        if (!dormant && o.tasks.get(taskId).status !== 'waiting_device')
          o.tasks.needsRecovery(taskId, prior.id, message, true);
        o.feedback?.report({
          key: 'task:' + taskId + ':migration',
          source: 'execution',
          code: 'MIGRATION_WORKSPACE_PENDING',
          state: 'waiting',
          severity: 'warning',
          audience: 'owner',
          requiresAction: false,
          taskId,
          assignmentId: prior.id,
          message,
          impact: '新设备尚未运行 Worker。',
          next: '目标工作区核对完成后，系统继续原任务。',
        });
        return { status: 'waiting_confirmation' };
      }
    }
    const current = o.tasks.get(taskId);
    if (
      current.currentAssignmentId !== task.currentAssignmentId ||
      (dormant ? !dormantWorkspaceTasks.has(current.status) : inactive.has(current.status)) ||
      this.fingerprint(current) !== this.fingerprint(task)
    )
      throw new Error('Task changed during migration');
    // Moving an idle workspace is independent of dispatching new work.
    if (dormant && prior) {
      o.execution.finishWorkspaceHandoff(prior.id, target.nodeId);
      o.feedback?.resolve(
        'task:' + taskId + ':migration',
        '工作区已在目标设备准备就绪，任务等待原有的业务输入。',
      );
      return { status: 'workspace_prepared' };
    }
    const assignment = o.tasks.assign(taskId, { nodeId: target.nodeId, harness: task.preferredHarness });
    if (target.toolNodeId) {
      const snapshot = o.tasks.get(taskId);
      const fingerprint = this.fingerprint(snapshot);
      const workspace = this.selectedWorkspace(snapshot, assignment);
      const { spec, deferred } = await this.spec(snapshot, assignment, placement, false, workspace);
      const dispatchExecution = await this.startDispatch(
        spec,
        deferred,
        () =>
          this.fingerprint(o.tasks.get(taskId)) === fingerprint &&
          (o.memory.validateFragments?.(spec.memory) ?? true),
      );
      if (dispatchExecution.state === 'running')
        o.feedback?.resolve(`task:${taskId}:migration`, '新的执行设备已受理迁移后的运行。');
      return { status: 'started', execution: dispatchExecution };
    }
    const dispatchExecution = await this.start(taskId, assignment.id);
    if (dispatchExecution?.state === 'running')
      o.feedback?.resolve(`task:${taskId}:migration`, '新的执行设备已受理迁移后的运行。');
    return { status: 'started', execution: dispatchExecution };
  }
  private async handoffWorkspace(prior: AssignmentExecution, targetNodeId: string, checkOnly = false) {
    const { execution, workspaceHandoff, feedback } = this.options;
    try {
      return await workspaceHandoff?.(execution.getExecution(prior.id), targetNodeId, checkOnly);
    } catch (error) {
      if (error instanceof WorkspaceError) {
        if (prior.migrationTarget && prior.migrationTarget.nodeId !== targetNodeId)
          execution.requestMigration(prior.id, prior.migrationTarget);
        else execution.finishWorkspaceHandoff(prior.id, targetNodeId);
        feedback?.report({
          key: 'task:' + prior.taskId + ':migration',
          source: 'execution',
          code: 'MIGRATION_WORKSPACE_BLOCKED',
          state: 'waiting',
          severity: 'warning',
          audience: 'owner',
          requiresAction: true,
          taskId: prior.taskId,
          assignmentId: prior.id,
          message: error.message,
          impact: '这次迁移没有派发新的 Worker。',
          next: '处理工作区提示后可重新发起迁移。',
        });
      }
      throw error;
    }
  }
  private migrationWaiting(taskId: string, assignmentId: string): void {
    this.options.feedback?.report({
      key: `task:${taskId}:migration`,
      source: 'execution',
      code: 'MIGRATION_EXECUTION_UNCONFIRMED',
      state: 'waiting',
      severity: 'warning',
      taskId,
      assignmentId,
      message: '迁移正在核对原执行、在途动作或已提交的答复。',
      impact: '尚未在新设备重复启动，未知动作不会自动重放。',
      next: '系统继续核对停止与执行结果；已有待决定事项按原流程处理。',
      requiresAction: false,
      audience: 'both',
    });
  }
  private pendingReadyReply(dispatchExecution: AssignmentExecution): boolean {
    return (
      !dispatchExecution.contextInvalidated &&
      this.options.events
        .list()
        .some(
          (record) =>
            record.state === 'pending' &&
            record.fact.assignmentId === dispatchExecution.id &&
            !!this.readyReport(record.fact),
        )
    );
  }
  private readyReport(fact: ExecutionFact): ExecutionReport | undefined {
    const report =
      fact.type === 'execution_event' && fact.event?.type === 'reply' ? fact.event.report : undefined;
    return report?.readyReported && report.outcome === 'result' && report.replyId && !report.progressOnly
      ? report
      : undefined;
  }
  private async importArtifacts(fact: ExecutionFact, report: ExecutionReport): Promise<ArtifactRef[]> {
    const o = this.options;
    const result: ArtifactRef[] = [];
    for (const item of report.artifacts) {
      if (item.taskId !== fact.taskId || item.assignmentId !== fact.assignmentId)
        throw new Error('Worker artifact ownership does not match execution');
      let ref = o.artifacts.get(item.id);
      if (!ref) {
        if (item.text === undefined) throw new Error('Worker artifact has not been transferred to the Host');
        if (item.contentHash && createHash('sha256').update(item.text).digest('hex') !== item.contentHash)
          throw new Error('Worker artifact transfer hash mismatch');
        ref = await o.artifacts.put(fact.taskId, fact.assignmentId, item.name, item.text);
      }
      if (ref.taskId !== fact.taskId || ref.assignmentId !== fact.assignmentId)
        throw new Error('Artifact reference belongs to another execution');
      await o.artifacts.bytes(ref.id);
      result.push(ref);
    }
    return result;
  }
  private async importSources(fact: ExecutionFact, report: ExecutionReport): Promise<EvidenceRef[]> {
    const o = this.options;
    const dispatchExecution = o.execution.getExecution(fact.assignmentId);
    const refs: EvidenceRef[] = [];
    if ((report.sources?.length ?? 0) > 16) throw new Error('Too many execution source observations');
    if (
      (report.sources ?? []).reduce((bytes, source) => bytes + Buffer.byteLength(source.text), 0) > 1_000_000
    )
      throw new Error('Execution sources exceed the aggregate evidence budget');
    for (const source of report.sources ?? []) {
      if (!o.sources) throw new Error('Source evidence persistence is not configured');
      if (
        Buffer.byteLength(source.text) > 1_000_000 ||
        createHash('sha256').update(source.text).digest('hex') !== source.contentHash
      )
        throw new Error('Source evidence content hash mismatch');
      if (source.resource.startsWith('files:')) {
        const match = /^files:([^/]+)\/(.*)$/.exec(source.resource);
        if (
          !match ||
          !dispatchExecution.spec.authorization.readResources.includes(match[1]!) ||
          source.nodeId !== (dispatchExecution.placement.toolNodeId ?? dispatchExecution.placement.nodeId)
        )
          throw new Error('Source observation is outside file execution scope');
        if (match[2]!.split('/').includes('..') || /^[\\/]/.test(match[2]!))
          throw new Error('Source path escaped authorized resource');
      } else if (source.resource.startsWith('native-tool:')) {
        if (
          !dispatchExecution.spec.authorization.nativeAgent ||
          source.nodeId !== dispatchExecution.placement.nodeId ||
          dispatchExecution.spec.authorization.nativeAgent.profileId !==
            (dispatchExecution.spec.agentProfileId ?? 'default')
        )
          throw new Error('Native source is outside the authorized Agent profile and execution node');
      } else if (source.resource.startsWith('artifact:')) {
        const artifact = o.artifacts.get(source.resource.slice('artifact:'.length));
        if (
          !artifact ||
          artifact.taskId !== fact.taskId ||
          source.nodeId !== dispatchExecution.placement.nodeId
        )
          throw new Error(
            'Artifact source observation is outside this Task or does not match canonical content',
          );
        const canonicalText = await o.artifacts.text(artifact.id);
        if (artifact.contentHash !== source.contentHash) {
          const suffix = sourceExcerptSuffix(source.resource, artifact.contentHash, artifact.bytes);
          const prefix = source.text.slice(0, -suffix.length);
          if (
            !source.text.endsWith(suffix) ||
            !prefix ||
            prefix.length >= canonicalText.length ||
            /[\uD800-\uDBFF]$/.test(prefix) ||
            !canonicalText.startsWith(prefix)
          )
            throw new Error('Artifact source excerpt does not match canonical content');
        }
      } else {
        const url = new URL(source.resource);
        if (
          !dispatchExecution.spec.authorization.httpOrigins.includes(url.origin) ||
          source.nodeId !== dispatchExecution.placement.nodeId
        )
          throw new Error('Source observation is outside HTTP execution scope');
      }
      refs.push(await o.sources.put(fact.taskId, fact.assignmentId, source));
    }
    return refs;
  }
  private async importResult(fact: ExecutionFact, report: ExecutionReport) {
    if (report.assignmentId !== fact.assignmentId || report.epoch !== fact.epoch)
      throw new Error('Worker result does not match its execution fact');
    const dispatchExecution = this.options.execution.getExecution(fact.assignmentId);
    const artifacts = await this.importArtifacts(fact, report);
    const sources = await this.importSources(fact, report);
    const inputs = this.options.tasks.inputs(fact.taskId);
    const handled = new Set(report.handledInputIds ?? []);
    const sourceInputs =
      report.readyReported && report.replyId ? inputs.filter((input) => handled.has(input.id)) : inputs;
    return {
      ...(report.replyId ? { replyId: report.replyId } : {}),
      assignmentId: fact.assignmentId,
      epoch: fact.epoch,
      authorizationRevision: dispatchExecution.spec.authorizationRevision,
      handledInputIds: report.handledInputIds ?? [],
      text: report.text,
      artifacts,
      evidenceRefs: [
        ...artifacts.map((ref) => ({ id: ref.id, kind: 'artifact' as const })),
        ...sources,
        ...(dispatchExecution.placement.harness === 'external'
          ? (report.communicationEvidenceRefs ?? [])
          : []),
        ...sourceInputs.map((input) => ({ id: input.informationId, kind: 'source' as const })),
      ],
    };
  }
  private syncFact(fact: ExecutionFact): void {
    const o = this.options;
    const dispatchExecution = o.execution.getExecution(fact.assignmentId);
    const common = { taskId: fact.taskId, assignmentId: fact.assignmentId };
    const started =
      (fact.type === 'execution_started' && dispatchExecution.state === 'running') ||
      (fact.type === 'execution_event' && fact.event?.type === 'started');
    if (
      started &&
      !dispatchExecution.contextInvalidated &&
      o.execution
        .listExecutions(fact.taskId)
        .some(
          (previous) =>
            previous.epoch < dispatchExecution.epoch &&
            previous.migrationTarget?.nodeId === dispatchExecution.placement.nodeId &&
            previous.migrationTarget.toolNodeId === dispatchExecution.placement.toolNodeId,
        )
    )
      o.feedback?.resolve(`task:${fact.taskId}:migration`, '新的执行设备已受理迁移后的运行。');
    if (fact.type === 'execution_input' && fact.input) {
      const receipt = fact.input;
      // Work-result wake inputs are Harness-owned, not fabricated business TaskInputs.
      if (o.tasks.inputs(fact.taskId).some((input) => input.id === receipt.inputId)) {
        if (receipt.stage === 'queued' && receipt.delivery?.deferredToNextAssignment)
          o.tasks.markInputDelivery(receipt.inputId, receipt.assignmentId, 'deferred', {
            applied: receipt.delivery,
          });
        o.tasks.recordInputConsumption(receipt.inputId, {
          id: receipt.id,
          assignmentId: receipt.assignmentId,
          epoch: receipt.epoch,
          stage: receipt.stage,
          at: receipt.at,
          ...(receipt.nativeMessageId ? { nativeMessageId: receipt.nativeMessageId } : {}),
          ...(receipt.nativeEntryId ? { nativeEntryId: receipt.nativeEntryId } : {}),
          ...(receipt.coveredByEntryId ? { coveredByEntryId: receipt.coveredByEntryId } : {}),
          ...(receipt.session
            ? { nodeId: receipt.session.nodeId, sessionRef: receipt.session.opaqueRef }
            : {}),
          ...(receipt.evidence ? { evidence: receipt.evidence } : {}),
          ...(receipt.delivery ? { delivery: receipt.delivery } : {}),
        });
      }
    } else if (fact.type === 'execution_started' || fact.type === 'execution_start_queued') {
      // Older hosts also emitted execution_started on queue acceptance. A persisted
      // fact alone cannot promote a remotely queued or unreachable Assignment.
      if (fact.type === 'execution_started' && dispatchExecution.state === 'running')
        o.tasks.executionFact({ ...common, phase: 'started', text: fact.detail });
      for (const input of dispatchExecution.spec.inputs)
        o.tasks.markInputDelivery(input.id, fact.assignmentId, 'queued');
    } else if (fact.type === 'execution_event' && fact.event) {
      const event = fact.event;
      if (event.type === 'native_dialog' && event.nativeDialog) {
        o.tasks.nativeDialogFact(fact.taskId, fact.assignmentId, event.nativeDialog.requestId, event.nativeDialog.state);
      } else if (event.type === 'started') {
        o.tasks.executionFact({ ...common, phase: 'started' });
        for (const input of dispatchExecution.spec.inputs)
          o.tasks.markInputDelivery(input.id, fact.assignmentId, 'accepted');
      } else if (event.type === 'progress') {
        o.tasks.executionFact({ ...common, phase: 'progress', text: event.text });
        if (event.runtimeNotice) {
          const key = `assignment:${dispatchExecution.id}:native-report`;
          if (event.runtimeNotice.state === 'resolved')
            o.feedback?.resolve(key, '原生工具的执行结果已补报中控。');
          else
            o.feedback?.report({
              key,
              source: 'execution',
              code: 'NATIVE_REPORT_PENDING',
              state: 'retrying',
              severity: 'warning',
              taskId: fact.taskId,
              assignmentId: dispatchExecution.id,
              audience: 'both',
              requiresAction: false,
              message: '原生工具已返回实际结果，管理回报暂未完成。',
              impact: '实际动作不会因此被当作未执行或自动重做；部分运行信息可能延迟更新。',
              next: '系统保留本地执行事实并自动补报，后续动作仍遵循当前授权和停止状态。',
            });
        }
      } else if (event.type === 'input_received' && event.inputId) {
        const input = o.tasks.inputs(fact.taskId).find((item) => item.id === event.inputId);
        if (input?.delivery !== 'deferred')
          o.tasks.markInputDelivery(event.inputId, fact.assignmentId, 'accepted');
      } else if (event.issue && !this.knownDecision(fact, event.issue.id))
        o.tasks.reportIssue({
          ...common,
          kind: event.issue.kind,
          question: event.issue.question,
          recipientId: event.issue.recipientId,
          workerIssue: this.issueSource(event.issue),
          requestedScope: event.issue.requestedScope ? { readScopes: event.issue.requestedScope } : undefined,
        });
    } else if (fact.type === 'execution_stop') {
      const receipt = dispatchExecution.stopReceipt;
      if (o.tasks.get(fact.taskId).status === 'cancel_requested')
        o.tasks.executionFact({
          ...common,
          phase: 'stopped',
          confirmed: confirmedWorkerStop(receipt),
          text: receipt?.detail,
        });
      else if (receipt && confirmedWorkerStop(receipt))
        o.tasks.executionInterrupted(fact.taskId, fact.assignmentId, receipt.detail ?? 'Execution has stopped');
    } else if (fact.type === 'execution_uncertain')
      o.tasks.needsRecovery(
        fact.taskId,
        fact.assignmentId,
        fact.detail,
        !o.execution.online(dispatchExecution.placement.nodeId),
      );
  }
  private knownDecision(fact: ExecutionFact, issueId: string): boolean {
    return this.options.tasks
      .decisions(fact.taskId)
      .some(
        (decision) =>
          (decision.id === issueId || decision.workerIssue?.id === issueId) &&
          decision.assignmentId === fact.assignmentId,
      );
  }
  private issueSource(issue: WorkerIssue) {
    return issue.origin
      ? {
          id: issue.id,
          origin: issue.origin,
          blocking: issue.blocking !== false,
          afterInputId: issue.afterInputId,
        }
      : undefined;
  }
  private markFactProcessed(record: ExecutionInboxRecord, historical = false): void {
    const o = this.options;
    o.uow.run(() => {
      o.events.save({ ...record, state: 'processed', error: undefined });
      const key = `execution-fact:${record.fact.id}`;
      const feedbackState = o.feedback?.current?.(key);
      if (record.error !== undefined || (feedbackState && feedbackState !== 'resolved'))
        o.feedback?.resolve(
          key,
          historical
            ? '此前未能应用的执行事实已保留为历史，不再适用于当前执行；未据此恢复或完成任务。'
            : '此前未能应用的执行事实已完成业务核对处理；任务状态仍按当前业务记录保留。',
        );
    });
  }
  async processFacts(): Promise<number> {
    if (this.processing) return 0;
    this.processing = true;
    let count = 0;
    const o = this.options;
    const waitingForEarlierReply = new Set<string>();
    try {
      for (const record of o.events.list().filter((item) => item.state === 'pending')) {
        const fact = record.fact;
        const ready = this.readyReport(fact);
        if ((ready || fact.type === 'execution_report') && waitingForEarlierReply.has(fact.taskId)) continue;
        try {
          const task = o.tasks.get(fact.taskId);
          if (fact.type === 'execution_input' || fact.type === 'execution_work') {
            o.uow.run(() => {
              this.syncFact(fact);
              this.markFactProcessed(record);
            });
            count++;
            continue;
          }
          if (task.currentAssignmentId !== fact.assignmentId || task.assignmentEpoch !== fact.epoch) {
            this.markFactProcessed(record, true);
            count++;
            continue;
          }
          if (
            (['completed', 'transferred', 'failed', 'cancelled', 'cancel_requested'].includes(task.status) ||
              task.executionContextFence?.assignmentId === fact.assignmentId) &&
            (fact.event?.issue ||
              fact.report?.issue ||
              (task.executionContextFence?.assignmentId === fact.assignmentId &&
                fact.report?.outcome === 'result'))
          ) {
            // D retains the observation; a late issue cannot reopen a closed business decision.
            this.markFactProcessed(record, true);
            count++;
            continue;
          }
          if (ready) {
            const result = await this.importResult(fact, ready);
            o.uow.run(() => {
              o.tasks.recordReadyReply(task.id, result);
              this.markFactProcessed(record);
            });
          } else if (fact.type === 'execution_report' && fact.report) {
            const report = fact.report;
            if (report.assignmentId !== fact.assignmentId || report.epoch !== fact.epoch)
              throw new Error('Worker report does not match its execution fact');
            const current = o.execution.getExecution(fact.assignmentId);
            if (fact.continuationInputId !== current.continuationInputId) {
              // Its reply remains due, but a previous turn's idle or wait cannot settle the new one.
              if (report.outcome === 'result' && report.readyReported && report.replyId)
                o.tasks.recordReadyReply(task.id, await this.importResult(fact, report));
            } else if (report.outcome === 'result' && report.progressOnly)
              o.tasks.settleWithoutResult(task.id, fact.assignmentId, report.text, report.unsubmittedText);
            else if (report.outcome === 'result') {
              const result = await this.importResult(fact, report);
              if (report.readyReported && result.replyId) o.tasks.recordReadyReply(task.id, result);
              await o.tasks.submitResult(task.id, result);
            } else
              o.uow.run(() => {
                if (
                  report.issue &&
                  (!this.knownDecision(fact, report.issue.id) || report.issue.origin === 'worker_material')
                )
                  o.tasks.reportIssue({
                    taskId: task.id,
                    assignmentId: fact.assignmentId,
                    kind: report.issue.kind,
                    question: report.issue.question,
                    recipientId: report.issue.recipientId,
                    workerIssue: this.issueSource(report.issue),
                    settled: report.outcome === 'paused',
                    requestedScope: report.issue.requestedScope
                      ? { readScopes: report.issue.requestedScope }
                      : undefined,
                  });
                else if (!report.issue && report.outcome === 'failed')
                  o.tasks.executionFact({
                    taskId: task.id,
                    assignmentId: fact.assignmentId,
                    phase: 'failed',
                    text: report.error ?? report.text,
                  });
                else if (report.outcome === 'interrupted')
                  o.tasks.executionInterrupted(task.id, fact.assignmentId, report.error ?? 'Execution process interrupted');
                else if (report.outcome === 'stopped')
                  o.tasks.executionFact({
                    taskId: task.id,
                    assignmentId: fact.assignmentId,
                    phase: 'stopped',
                    confirmed: true,
                    text: report.text,
                  });
              });
            this.markFactProcessed(record);
          } else
            o.uow.run(() => {
              this.syncFact(fact);
              this.markFactProcessed(record);
            });
          count++;
        } catch (error) {
          // A later answer or terminal report must not overtake a reply whose attachments are still importing.
          if (ready) waitingForEarlierReply.add(fact.taskId);
          o.uow.run(() => {
            o.events.save({ ...record, error: error instanceof Error ? error.message : String(error) });
            o.feedback?.report({
              key: `execution-fact:${fact.id}`,
              source: 'execution',
              code: 'EXECUTION_FACT_APPLICATION_RETRYING',
              state: 'retrying',
              severity: 'warning',
              taskId: fact.taskId,
              assignmentId: fact.assignmentId,
              audience: 'both',
              message:
                fact.type === 'execution_report' && fact.report?.outcome === 'result'
                  ? 'Worker 的结果已收到，但相关产物、证据或业务状态尚未完成接收核对。'
                  : '一条 Worker 执行事实暂未完成业务应用。',
              impact: '原始执行记录已保留，尚不能把这条事实当作业务已完成或结果已正式交付。',
              next: '系统会继续按原记录核对；若提示持续，请检查对应执行记录和材料，不会因此放宽校验或自动重开任务。',
              requiresAction: false,
            });
          });
        }
      }
    } finally {
      this.processing = false;
    }
    return count;
  }
  async recover(): Promise<void> {
    if (this.recovering) return;
    this.recovering = true;
    const o = this.options;
    try {
      const pendingMoves = new Set(
        (await o.execution.recover())
          .filter((execution) => execution.migrationTarget)
          .map((execution) => execution.id),
      );
      for (const operation of o.operations.list()) {
        const wait = operation.waitingFor;
        if (operation.state !== 'waiting' || wait?.kind !== 'assignment_settlement') continue;
        const prior = o.execution.executionForAssignment(wait.id);
        if (!prior || !['starting', 'running'].includes(prior.state)) o.operations.wake(wait);
      }
      await this.processFacts();
      for (const task of o.tasks.list()) {
        if (task.status === 'cancel_requested' && task.currentAssignmentId) {
          // A stop may have been accepted while child outcomes were unknown. Later
          // reconciliation changes execution facts, not T's business state: recheck
          // the whole parent/child stop contract before acknowledging cancellation.
          const dispatchExecution = o.execution
            .listExecutions(task.id)
            .find((dispatchExecution) => dispatchExecution.id === task.currentAssignmentId);
          if (dispatchExecution && o.execution.online(dispatchExecution.placement.nodeId))
            await this.stop(task.id, task.currentAssignmentId);
          continue;
        }
        if (
          !task.currentAssignmentId ||
          (inactive.has(task.status) && !dormantWorkspaceTasks.has(task.status))
        )
          continue;
        if (
          !pendingMoves.has(task.currentAssignmentId) &&
          !['recoverable', 'waiting_device'].includes(task.status)
        )
          continue;
        const dispatchExecution = o.execution.executionForAssignment(task.currentAssignmentId);
        if (dispatchExecution?.migrationTarget) {
          if (
            o.execution.online(dispatchExecution.migrationTarget.nodeId) &&
            (dormantWorkspaceTasks.has(task.status) || !o.tasks.blockingDecisions(task.id).length)
          ) {
            try {
              await this.migrate(task.id, dispatchExecution.migrationTarget);
            } catch (error) {
              if (!(error instanceof WorkspaceError)) throw error;
            }
          }
          continue;
        }
        if (!['recoverable', 'waiting_device'].includes(task.status)) continue;
        if (!dispatchExecution) {
          if (task.executionContextFence?.assignmentId === task.currentAssignmentId)
            o.tasks.recoverExecution(task.id, task.currentAssignmentId);
          // The persistent start intent remains pending; M retries when the device returns.
          continue;
        }
        if (
          (!['interrupted', 'stopped'].includes(dispatchExecution.state) &&
            !(dispatchExecution.contextInvalidated && settled.has(dispatchExecution.state))) ||
          !o.execution.online(dispatchExecution.placement.nodeId) ||
          (await o.execution.hasUnsettledEffects(dispatchExecution.id)) ||
          this.pendingReadyReply(dispatchExecution)
        )
          continue;
        o.tasks.recoverExecution(task.id, task.currentAssignmentId);
      }
    } finally {
      this.recovering = false;
    }
  }
}
