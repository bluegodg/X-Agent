import { mergeWorkspaceObservation } from './workspace.js';
import { latestWorkerSession } from './session-status.js';
import type {
  ControlReceipt,
  ExecutionClock,
  ExecutionFact,
  ExecutionIds,
  ExecutionNode,
  AssignmentExecution,
  ExecutionUnitOfWork,
  HarnessCapabilities,
  HarnessProfileDescriptor,
  RecordRepository,
  AssignmentExecutionSpec,
  SessionRegistration,
  WorkerGateway,
  WorkerEvent,
  WorkerObservation,
  WorkerPlacement,
  InputConsumptionReceipt,
  WorkerWorkRecord,
  WorkerWorkControl,
  ExecutionInput,
} from './contracts.js';
import { confirmedWorkerStop, retainInputForNextAssignment } from './contracts.js';
import { resolveInputDelivery } from '../shared/input-delivery.js';
import type { FeedbackSink } from '../shared/feedback.js';
import type { Repository } from '../shared/ports.js';
import {
  blocksWorkCompletion,
  blocksWorkContinuation,
  blocksWorkStop,
  mergeInputReceipts,
  mergeNativeEffects,
  mergeWorkRecords,
  isTerminalWork,
} from './work.js';

const executing = new Set<AssignmentExecution['state']>(['starting', 'running', 'unknown']);
const terminal = new Set<AssignmentExecution['state']>(['result', 'failed', 'stopped', 'interrupted']);
type PrepareSessionRecovery = (spec: AssignmentExecutionSpec) => Promise<AssignmentExecutionSpec>;

function coldSessionSpec(spec: AssignmentExecutionSpec, prepare?: PrepareSessionRecovery) {
  if (prepare) return prepare(spec);
  if (!spec.recovery || !spec.session)
    throw Object.assign(new Error('Native Session is unavailable and has no recovery context'), {
      code: 'SESSION_UNAVAILABLE',
    });
  return {
    ...spec,
    sessionGeneration: spec.session.contextGeneration + 1,
    session: undefined,
    sessionHasMemory: undefined,
  };
}

export interface ExecutionServiceOptions {
  feedback?: FeedbackSink;
  executions: RecordRepository<AssignmentExecution>;
  sessions: RecordRepository<SessionRegistration>;
  nodes: Repository<ExecutionNode>;
  uow: ExecutionUnitOfWork;
  clock: ExecutionClock;
  ids: ExecutionIds;
  gateway: WorkerGateway;
  onFact(fact: ExecutionFact): void;
  onWorkspaceConfirmed?(assignmentId: string): void;
  offlineAfterMs?: number;
  concurrency?: number;
}
export class ExecutionService {
  private polling = false;
  private readonly sessionRecoveries = new Map<string, Promise<AssignmentExecutionSpec>>();
  constructor(private readonly options: ExecutionServiceOptions) {}

  listExecutions(taskId?: string): AssignmentExecution[] {
    return this.options.executions.list().filter((execution) => !taskId || execution.taskId === taskId);
  }
  getExecution(id: string): AssignmentExecution {
    const execution = this.options.executions.get(id);
    if (!execution) throw new Error('Assignment execution not found');
    return execution;
  }
  executionForAssignment(assignmentId: string): AssignmentExecution | undefined {
    return this.options.executions.get(assignmentId);
  }
  listWork(taskId?: string): WorkerWorkRecord[] {
    return this.listExecutions(taskId).flatMap((execution) => execution.work ?? []);
  }
  inputReceipts(taskId?: string): InputConsumptionReceipt[] {
    return this.listExecutions(taskId).flatMap((execution) => execution.inputs ?? []);
  }
  /** A new parent may consume a recovered result; that never relabels the old native delivery. */
  workResultReceipt(assignmentId: string, workId: string): InputConsumptionReceipt | undefined {
    const execution = this.getExecution(assignmentId);
    const work = this.listWork(execution.taskId).find((item) => item.id === workId);
    const inputId = work?.deliveryId ?? work?.resultWake?.inputId;
    if (!work || !isTerminalWork(work) || !inputId) return undefined;
    return execution.inputs?.find(
      (receipt) => receipt.inputId === inputId && receipt.stage !== 'queued' && !!receipt.nativeMessageId,
    );
  }
  private completionPending(execution: AssignmentExecution): boolean {
    return this.listWork(execution.taskId).some((work) => {
      // Corrected/revoked context retires its result delivery, never its execution uncertainty.
      if (isTerminalWork(work) && this.getExecution(work.assignmentId).contextInvalidated) return false;
      return blocksWorkCompletion(work) && !this.workResultReceipt(execution.id, work.id);
    });
  }
  private factOwner(emitter: AssignmentExecution, ownerAssignmentId: string): AssignmentExecution {
    const owner = this.getExecution(ownerAssignmentId);
    if (
      owner.taskId !== emitter.taskId ||
      owner.workerId !== emitter.workerId ||
      owner.placement.nodeId !== emitter.placement.nodeId ||
      owner.placement.harness !== emitter.placement.harness
    )
      throw new Error('Execution observation cannot claim another Task or execution node');
    return owner;
  }
  recordInputReceipt(assignmentId: string, receipt: InputConsumptionReceipt): void {
    this.options.uow.run(() => {
      const owner = this.factOwner(this.getExecution(assignmentId), receipt.assignmentId);
      const merged = mergeInputReceipts(owner, [receipt]);
      if (!merged.changed.length) return;
      this.options.executions.save({ ...owner, inputs: merged.values, updatedAt: this.options.clock.now() });
      for (const input of merged.changed)
        this.fact(owner, 'execution_input', {
          id: `input-fact:${input.assignmentId}:${input.id}:${input.stage}`,
          input,
        });
    });
  }
  recordWork(assignmentId: string, work: WorkerWorkRecord): void {
    this.options.uow.run(() => {
      const owner = this.factOwner(this.getExecution(assignmentId), work.assignmentId);
      const collision = this.listWork().find(
        (other) => other.id === work.id && other.assignmentId !== work.assignmentId,
      );
      if (collision) throw new Error('Managed work ID is already owned by another Assignment');
      const merged = mergeWorkRecords(owner, [work]);
      if (!merged.changed.length) return;
      this.options.executions.save({ ...owner, work: merged.values, updatedAt: this.options.clock.now() });
      for (const item of merged.changed) this.fact(owner, 'execution_work', { work: item });
    });
  }
  private workPending(execution: AssignmentExecution, stopping = false): boolean {
    return this.listWork(execution.taskId).some(stopping ? blocksWorkStop : blocksWorkContinuation);
  }
  registerNode(node: ExecutionNode): ExecutionNode {
    if (
      !node.id ||
      !node.bootId ||
      !node.roles.length ||
      node.roles.some((role) => !['tools', 'harness'].includes(role))
    )
      throw new Error('Invalid execution node');
    const profileKeys = new Set<string>();
    for (const profile of node.agentProfiles ?? []) {
      const key = `${profile.harness ?? 'pi'}:${profile.id}`;
      if (
        !profile.id?.trim() ||
        !profile.revision?.trim() ||
        (profile.harness !== undefined && !profile.harness.trim()) ||
        profileKeys.has(key)
      )
        throw new Error('Invalid or duplicate Harness profile descriptor');
      profileKeys.add(key);
    }
    const mandatory: Array<keyof HarnessCapabilities> = [
      'persistentSession',
      'liveInput',
      'structuredIssues',
      'memoryRequest',
      'learningProposal',
      'cooperativeStop',
      'detachable',
    ];
    for (const [harness, capability] of Object.entries(node.harnessCapabilities ?? {}))
      if (
        !harness.trim() ||
        !capability ||
        mandatory.some((key) => typeof capability[key] !== 'boolean') ||
        Object.values(capability).some((value) => typeof value !== 'boolean')
      )
        throw new Error('Invalid Harness capability descriptor');
    this.options.nodes.save(node);
    return node;
  }
  listNodes(): ExecutionNode[] {
    return this.options.nodes.list();
  }
  withdrawNode(id: string): void {
    this.options.nodes.delete(id);
  }
  /** Queued tasks can select a registered Profile while its node is offline. */
  workerProfile(harness: string, profileId: string, nodeId?: string): HarnessProfileDescriptor | undefined {
    return this.listNodes()
      .filter(
        (node) =>
          node.roles.includes('harness') &&
          node.harnesses.includes(harness) &&
          !!node.harnessCapabilities?.[harness] &&
          (!nodeId || node.id === nodeId),
      )
      .sort((left, right) => Number(this.online(right.id)) - Number(this.online(left.id)))
      .flatMap((node) => node.agentProfiles ?? [])
      .find((profile) => (profile.harness ?? 'pi') === harness && profile.id === profileId);
  }
  heartbeat(
    id: string,
    bootId: string,
    agentProfiles?: ExecutionNode['agentProfiles'],
    harnessCapabilities?: ExecutionNode['harnessCapabilities'],
  ): ExecutionNode {
    const node = this.options.nodes.get(id);
    if (!node) throw new Error('Execution node is not registered');
    const next = {
      ...node,
      bootId,
      lastSeenAt: this.options.clock.now(),
      ...(agentProfiles ? { agentProfiles } : {}),
      ...(harnessCapabilities ? { harnessCapabilities } : {}),
    };
    return this.registerNode(next);
  }
  online(nodeId: string): boolean {
    const node = this.options.nodes.get(nodeId);
    return (
      !!node &&
      (node.presence === 'independent' ||
        Date.parse(this.options.clock.now()) - Date.parse(node.lastSeenAt) <=
          (this.options.offlineAfterMs ?? 15_000))
    );
  }
  selectPlacement(input: {
    harness: string;
    resources: string[];
    preferredNodeId?: string;
    toolNodeId?: string;
    toolResources?: string[];
    allowedNodes?: string[];
    eligibleWorkerNodes?: string[];
    agentProfileId?: string;
    agentProfileRevision?: string;
    requiredCapabilities?: Array<keyof HarnessCapabilities>;
  }): WorkerPlacement | undefined {
    const eligible = this.options.nodes
      .list()
      .filter(
        (node) =>
          node.roles.includes('harness') &&
          node.harnesses.includes(input.harness) &&
          !!node.harnessCapabilities?.[input.harness] &&
          this.online(node.id) &&
          (!input.eligibleWorkerNodes || input.eligibleWorkerNodes.includes(node.id)) &&
          (!input.allowedNodes || input.allowedNodes.includes(node.id)) &&
          (input.requiredCapabilities ?? []).every(
            (capability) => node.harnessCapabilities?.[input.harness]?.[capability] === true,
          ) &&
          (!input.agentProfileId ||
            (node.agentProfiles ?? []).some(
              (profile) =>
                (profile.harness ?? 'pi') === input.harness &&
                profile.id === input.agentProfileId &&
                (!input.agentProfileRevision || profile.revision === input.agentProfileRevision),
            )) &&
          input.resources.every((resource) => node.resources.includes(resource)),
      );
    const node = input.preferredNodeId
      ? eligible.find((candidate) => candidate.id === input.preferredNodeId)
      : eligible[0];
    if (!node) return undefined;
    if (input.toolNodeId) {
      const toolNode = this.options.nodes.get(input.toolNodeId);
      if (
        !toolNode?.roles.includes('tools') ||
        !this.online(toolNode.id) ||
        (input.allowedNodes && !input.allowedNodes.includes(toolNode.id)) ||
        (input.toolResources ?? []).some((resource) => !toolNode.resources.includes(resource))
      )
        return undefined;
    }
    return {
      nodeId: node.id,
      harness: input.harness,
      ...(input.toolNodeId ? { toolNodeId: input.toolNodeId } : {}),
    };
  }
  private fact(
    execution: AssignmentExecution,
    type: ExecutionFact['type'],
    extra: Partial<ExecutionFact> = {},
  ): void {
    this.options.onFact({
      id: this.options.ids.next(),
      type,
      taskId: execution.taskId,
      assignmentId: execution.id,
      epoch: execution.epoch,
      ...(type === 'execution_report' && execution.continuationInputId && { continuationInputId: execution.continuationInputId }),
      at: this.options.clock.now(),
      ...extra,
    });
  }
  async recoverMissingSession(
    assignmentId: string,
    prepare?: PrepareSessionRecovery,
  ): Promise<AssignmentExecutionSpec> {
    const pending = this.sessionRecoveries.get(assignmentId);
    if (pending) return pending;
    const starting = () => {
      const execution = this.getExecution(assignmentId);
      if (execution.state !== 'starting' || execution.contextInvalidated || execution.session)
        throw new Error('Session reconstruction belongs to a starting Assignment');
      return execution;
    };
    const previous = starting();
    if (!previous.spec.session && previous.spec.recovery) return previous.spec;
    if (!previous.spec.session) throw new Error('No native Session was selected for this Assignment');
    const recovery = (async () => {
      const spec = await coldSessionSpec(previous.spec, prepare);
      const current = starting();
      this.options.executions.save({ ...current, spec });
      return spec;
    })();
    this.sessionRecoveries.set(assignmentId, recovery);
    try {
      return await recovery;
    } finally {
      this.sessionRecoveries.delete(assignmentId);
    }
  }
  private requireExecutionCapacity(resumingId?: string): void {
    if (this.options.concurrency === undefined) return;
    const active = this.listExecutions().filter(execution => execution.id !== resumingId &&
      (executing.has(execution.state) || (execution.work ?? []).some(work => work.attachment !== 'handed_off' && !isTerminalWork(work))));
    if (active.length >= this.options.concurrency) throw new Error('Execution concurrency limit reached');
  }
  async start(
    dispatch: AssignmentExecutionSpec,
    stillValid?: () => boolean,
    prepareRecovery?: PrepareSessionRecovery,
  ): Promise<AssignmentExecution> {
    if (
      !dispatch.taskId ||
      !dispatch.workerId ||
      !dispatch.assignmentId ||
      !Number.isSafeInteger(dispatch.epoch) ||
      dispatch.epoch < 1
    )
      throw new Error('Assignment identity and positive epoch are required');
    const existingStart = () => {
      const existing = this.executionForAssignment(dispatch.assignmentId);
      if (existing && (
        existing.taskId !== dispatch.taskId ||
        existing.epoch !== dispatch.epoch ||
        existing.workerId !== dispatch.workerId
      ))
        throw new Error('Execution identity does not match its recorded assignment');
      return existing;
    };
    const existing = existingStart();
    if (existing) return existing;
    let spec = dispatch;
    if (
      spec.session &&
      this.options.sessions
        .list()
        .some(
          (session) => session.state === 'invalidated' && this.sameLocator(session.locator, spec.session!),
        )
    ) {
      spec = await coldSessionSpec(spec, prepareRecovery);
    }
    for (const previous of this.listExecutions(spec.taskId))
      if (
        (previous.work ?? []).some(blocksWorkContinuation) ||
        (await this.options.gateway.pendingEffects?.(previous.id, previous.placement))
      )
        throw new Error('Prior execution has an unresolved non-idempotent effect');
    const at = this.options.clock.now();
    let execution: AssignmentExecution = {
      id: spec.assignmentId,
      taskId: spec.taskId,
      workerId: spec.workerId,
      epoch: spec.epoch,
      placement: spec.placement,
      state: 'starting',
      spec,
      seenEventIds: [],
      startedAt: at,
      updatedAt: at,
    };
    const concurrentStart = this.options.uow.run(() => {
      const concurrent = existingStart();
      if (concurrent) return concurrent;
      if (!this.online(spec.placement.nodeId)) throw new Error('Execution node is offline');
      this.requireExecutionCapacity();
      const previous = this.listExecutions(spec.taskId);
      if (previous.some(item => executing.has(item.state) && !item.supersededBy))
        throw new Error('Task already has an unresolved execution');
      if (stillValid && !stillValid())
        throw Object.assign(new Error('Task or memory changed before execution started'), { code: 'STALE_CONTEXT' });
      if (previous.some(item => item.epoch > spec.epoch)) throw new Error('Assignment epoch is stale');
      this.options.executions.save(execution);
    });
    if (concurrentStart) return concurrentStart;
    try {
      let receipt: Awaited<ReturnType<WorkerGateway['start']>>;
      try {
        receipt = await this.options.gateway.start(spec);
      } catch (error) {
        if ((error as { code?: string }).code !== 'SESSION_UNAVAILABLE' || !spec.session) throw error;
        const rebuilt = await this.recoverMissingSession(execution.id, prepareRecovery);
        receipt = await this.options.gateway.start(rebuilt);
      }
      if (receipt.error)
        throw Object.assign(new Error(receipt.error), {
          code: receipt.stage === 'confirmed' && receipt.state === 'failed' ? 'NOT_STARTED' : 'START_UNCERTAIN',
        });
      const started = receipt.stage === 'confirmed' && receipt.scope !== 'local_tracking';
      execution = {
        ...this.getExecution(execution.id),
        state: started ? 'running' : 'starting',
        session: receipt.session,
        updatedAt: this.options.clock.now(),
      };
      this.options.uow.run(() => {
        this.options.executions.save(execution);
        if (receipt.session)
          this.options.sessions.save({
            id: `session:${execution.id}`,
            taskId: execution.taskId,
            workerId: execution.workerId,
            assignmentId: execution.id,
            locator: receipt.session,
            memoryRefs: this.unionRefs([
              ...execution.spec.memory,
              ...(execution.memoryRefs ?? []),
              ...this.options.sessions
                .list()
                .filter((session) => this.sameLocator(session.locator, receipt.session!))
                .flatMap((session) => session.memoryRefs),
            ]),
            state: execution.contextInvalidated ? 'invalidated' : 'active',
          });
        this.fact(execution, started ? 'execution_started' : 'execution_start_queued', {
          detail: receipt.detail,
        });
      });
      if (execution.contextInvalidated) await this.requestStop(execution.id);
      return this.getExecution(execution.id);
    } catch (error) {
      const knownNotStarted =
        (error as { code?: string }).code === 'NOT_STARTED' ||
        (error as { code?: string }).code === 'SESSION_UNAVAILABLE';
      execution = {
        ...this.getExecution(execution.id),
        state: knownNotStarted ? 'failed' : 'unknown',
        updatedAt: this.options.clock.now(),
      };
      this.options.uow.run(() => {
        this.options.executions.save(execution);
        this.fact(execution, 'execution_uncertain', {
          detail: error instanceof Error ? error.message : String(error),
        });
      });
      return execution;
    }
  }
  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const execution of this.listExecutions().filter(
        (execution) =>
          (!terminal.has(execution.state) && !execution.supersededBy) ||
          (execution.work ?? []).some(blocksWorkContinuation),
      )) {
        // A missing Session has no Harness to observe while the Host prepares its replacement.
        if (this.sessionRecoveries.has(execution.id)) continue;
        if (
          !execution.supersededBy &&
          !terminal.has(execution.state) &&
          !this.online(execution.placement.nodeId)
        )
          this.options.feedback?.report({
            key: `execution-observation:${execution.id}`,
            source: 'execution',
            code: 'EXECUTION_DEVICE_UNREACHABLE',
            state: 'waiting',
            severity: 'warning',
            taskId: execution.taskId,
            assignmentId: execution.id,
            nodeId: execution.placement.nodeId,
            message: '执行设备的连接暂不可确认，无法获取 Worker 的最新状态。',
            impact: '保留最后确认的运行事实；设备失联不等于 Worker 已停止或任务已完成。',
            next: '继续等待设备心跳和真实运行回执，恢复连接后核对并续办。',
            requiresAction: false,
            audience: 'both',
          });
        try {
          this.applyObservation(
            execution.id,
            await this.options.gateway.observe(execution.id, execution.placement),
          );
        } catch {
          if (
            !execution.supersededBy &&
            !terminal.has(execution.state) &&
            this.online(execution.placement.nodeId)
          )
            this.options.feedback?.report({
              key: `execution-observation:${execution.id}`,
              source: 'execution',
              code: 'EXECUTION_OBSERVATION_RETRYING',
              state: 'retrying',
              severity: 'warning',
              taskId: execution.taskId,
              assignmentId: execution.id,
              nodeId: execution.placement.nodeId,
              message: '暂时无法读取 Worker 的最新运行状态，正在重试观察。',
              impact: '没有把读取失败改写成已停止、失败或已完成；最后确认的事实仍然保留。',
              next: '系统继续重试；取得真实回执后会更新状态并结束此等待。',
              requiresAction: false,
              audience: 'both',
            });
        }
      }
    } finally {
      this.polling = false;
    }
  }
  applyObservation(assignmentId: string, observation: WorkerObservation): AssignmentExecution {
    let current = this.getExecution(assignmentId);
    const workspaceWasKnown = !!current.workspace;
    if (observation.assignmentId !== assignmentId)
      throw new Error('Observation belongs to another Assignment');
    let execution = current;
    this.options.uow.run(() => {
      if (observation.session && !current.session) {
        current = { ...current, session: observation.session };
        this.options.executions.save(current);
      }
      for (const input of observation.inputs ?? observation.report?.inputs ?? [])
        this.recordInputReceipt(assignmentId, input);
      for (const work of observation.work ?? observation.report?.work ?? [])
        this.recordWork(assignmentId, work);
      current = this.getExecution(assignmentId);
      const native = observation.nativeEffects ?? observation.report?.nativeEffects;
      execution = {
        ...current,
        updatedAt: this.options.clock.now(),
        ...mergeWorkspaceObservation(current.spec, current, observation),
        sessionStatus: latestWorkerSession(current.sessionStatus, observation.sessionStatus),
        ...((observation.activity?.at(-1)?.sequence ?? 0) > (current.activity?.at(-1)?.sequence ?? 0)
          ? { activity: observation.activity!.slice(-48) }
          : {}),
        ...(native ? { nativeEffects: mergeNativeEffects(current.nativeEffects ?? [], native) } : {}),
      };
      const waitingWork = this.completionPending(execution);
      const ongoingWork = this.listWork(execution.taskId).some(blocksWorkContinuation);
      for (const event of observation.events) {
        if (
          event.assignmentId !== execution.id ||
          event.epoch !== execution.epoch ||
          execution.seenEventIds.includes(event.id)
        )
          continue;
        execution = { ...execution, seenEventIds: [...execution.seenEventIds, event.id] };
        this.fact(execution, 'execution_event', { id: `fact:${event.id}`, event });
      }
      const belongs = (event: WorkerEvent) => event.assignmentId === assignmentId && event.epoch === current.epoch;
      const currentObservation = !current.continuationInputId || observation.events.some(event =>
        belongs(event) && event.inputId === current.continuationInputId && (event.type === 'started' || event.type === 'error'));
      const wake = observation.events.findLast(event => belongs(event) && event.type === 'started' && event.inputId);
      // The node may already have reached idle and resumed an authorized delivery before the Host saw its old settlement.
      if (currentObservation && wake?.inputId && wake.inputId !== current.continuationInputId &&
        !current.supersededBy && !current.stopReceipt && !current.contextInvalidated &&
        (['starting', 'running', 'result'].includes(current.state) || current.report?.issue?.origin === 'worker_material') &&
        current.inputs?.some(receipt => receipt.assignmentId === assignmentId && receipt.inputId === wake.inputId)) {
        execution = { ...execution, state: 'starting', report: undefined, pendingReport: undefined, continuationInputId: wake.inputId };
      }
      if (currentObservation && !terminal.has(execution.state) && !current.supersededBy) {
        if (execution.state === 'starting' && observation.state === 'running' &&
          !observation.events.some(event => belongs(event) && event.type === 'started'))
          this.fact(execution, 'execution_started');
        const waitingOnTerminal =
          terminal.has(observation.state) && (observation.state === 'result' ? waitingWork : ongoingWork);
        execution = {
          ...execution,
          loopState: observation.state,
          state: waitingOnTerminal
            ? this.listWork(execution.taskId).some((work) => work.state === 'unknown')
              ? 'unknown'
              : 'running'
            : observation.state,
          session: observation.session ?? execution.session,
        };
      }
      if (currentObservation && observation.report && !execution.report) {
        const report = observation.report;
        if (report.assignmentId === execution.id && report.epoch === execution.epoch) {
          if (
            report.outcome === 'result'
              ? waitingWork || observation.state !== 'result'
              : terminal.has(observation.state) && ongoingWork
          )
            execution = { ...execution, pendingReport: report };
          else {
            execution = { ...execution, report, pendingReport: undefined };
            this.fact(execution, 'execution_report', { report });
          }
        }
      }
      const pendingReady =
        execution.pendingReport?.outcome === 'result'
          ? !waitingWork && observation.state === 'result'
          : !ongoingWork && terminal.has(observation.state);
      if (!execution.report && execution.pendingReport && pendingReady) {
        execution = {
          ...execution,
          state: execution.loopState ?? execution.state,
          report: execution.pendingReport,
          pendingReport: undefined,
        };
        this.fact(execution, 'execution_report', { report: execution.report });
      }
      this.options.executions.save(execution);
      if (execution.session) {
        const registration = this.options.sessions.get(`session:${execution.id}`);
        this.options.sessions.save({
          id: `session:${execution.id}`,
          taskId: execution.taskId,
          workerId: execution.workerId,
          assignmentId: execution.id,
          locator: execution.session,
          memoryRefs: this.unionRefs([
            ...(registration?.memoryRefs ?? []),
            ...(execution.memoryRefs ?? []),
            ...execution.spec.memory,
          ]),
          state:
            registration?.state === 'invalidated'
              ? 'invalidated'
              : terminal.has(execution.state)
                ? 'retired'
                : 'active',
        });
      }
    });
    if (!workspaceWasKnown && execution.workspace) this.options.onWorkspaceConfirmed?.(assignmentId);
    if (!execution.supersededBy && this.online(execution.placement.nodeId))
      this.options.feedback?.resolve(
        `execution-observation:${execution.id}`,
        '已重新取得执行设备的运行观察，当前状态以最新真实回执为准。',
      );
    return execution;
  }
  async deliverInput(assignmentId: string, input: ExecutionInput): Promise<ControlReceipt> {
    const execution = this.getExecution(assignmentId);
    if (execution.supersededBy) throw new Error('Assignment is superseded');
    const intent = resolveInputDelivery(input.role ?? 'work', input.deliveryIntent);
    const capabilities = this.options.gateway.capabilities(execution.placement);
    // Independent peers support ordinary supplemental messages, not native Session scheduling.
    // Only the implicit default may use that existing transport contract; an explicit mode must be honored or refused.
    const ordinaryExternalMessage =
      execution.placement.harness === 'external' &&
      input.role !== 'reference' &&
      intent.timing === 'followup' &&
      intent.selection === 'default';
    const required =
      intent.timing === 'steer'
        ? 'inputSteer'
        : intent.timing === 'followup'
          ? 'inputFollowup'
          : 'passiveContext';
    if (
      (!ordinaryExternalMessage && capabilities[required] === false) ||
      (input.role === 'reference' && intent.wake && capabilities.referenceWake === false)
    )
      return {
        commandId: `input:${input.id}`,
        assignmentId,
        stage: 'unsupported',
        scope: execution.placement.nodeId === 'host' ? 'local_assignment' : 'remote_assignment',
        detail: `Unsupported input delivery mode: ${intent.timing}`,
      };
    if (!this.options.gateway.capabilities(execution.placement).liveInput)
      return {
        commandId: `input:${input.id}`,
        assignmentId,
        stage: 'unsupported',
        scope: execution.placement.nodeId === 'host' ? 'local_assignment' : 'remote_assignment',
        detail: retainInputForNextAssignment,
      };
    const continuing = input.role !== 'reference' && execution.session && !execution.contextInvalidated &&
      (execution.state === 'result' || (execution.state === 'paused' && execution.report?.issue?.origin === 'worker_material')) &&
      !execution.inputs?.some(receipt => receipt.inputId === input.id && receipt.stage !== 'queued');
    if (continuing) {
      this.options.uow.run(() => {
        this.requireExecutionCapacity(assignmentId);
        this.options.executions.save({
          ...execution, state: 'starting', report: undefined, pendingReport: undefined,
          loopState: undefined, continuationInputId: input.id, updatedAt: this.options.clock.now(),
        });
      });
    }
    const restoreSettlement = () => {
      if (!continuing) return;
      const current = this.getExecution(assignmentId);
      if (current.continuationInputId === input.id && current.state === 'starting')
        this.options.uow.run(() => this.options.executions.save({
          ...current, state: execution.state, report: execution.report, pendingReport: execution.pendingReport,
          loopState: execution.loopState, continuationInputId: execution.continuationInputId,
        }));
    };
    try {
      const receipt = await this.options.gateway.deliverInput(assignmentId, execution.placement, {
        ...input, deliveryIntent: intent,
      });
      if (receipt.stage === 'unsupported') restoreSettlement();
      return receipt;
    } catch (error) {
      if ((error as { code?: string }).code === 'SESSION_UNAVAILABLE') restoreSettlement();
      throw error;
    }
  }
  async requestStop(assignmentId: string): Promise<ControlReceipt> {
    const execution = this.getExecution(assignmentId);
    let receipt = await this.options.gateway.requestStop(assignmentId, execution.placement);
    if (receipt.stage === 'confirmed' && !confirmedWorkerStop(receipt) && receipt.scope !== 'local_tracking')
      receipt = { ...receipt, stage: 'accepted', detail: receipt.error ?? receipt.detail };
    if (confirmedWorkerStop(receipt)) {
      const observation = await this.options.gateway.observe(assignmentId, execution.placement);
      this.applyObservation(assignmentId, observation);
      const latest = this.getExecution(assignmentId);
      const nativePending = (latest.nativeEffects ?? []).some(
        (effect) => effect.effect !== 'read' && effect.state !== 'result',
      );
      if (
        (receipt.scope === 'remote_assignment' && ['running', 'starting'].includes(observation.state)) ||
        this.workPending(latest, true) ||
        nativePending ||
        (await this.options.gateway.pendingEffects?.(assignmentId, execution.placement))
      )
        receipt = {
          ...receipt,
          stage: 'accepted',
          state: 'unknown',
          detail:
            'Parent or child work has not been confirmed stopped; reconcile active work and unread results',
        };
    }
    this.options.uow.run(() => {
      const latest = this.getExecution(assignmentId);
      this.options.executions.save({
        ...latest,
        stopReceipt: receipt,
        ...(confirmedWorkerStop(receipt) &&
        !terminal.has(latest.state) &&
        latest.state !== 'paused'
          ? { state: 'stopped' as const }
          : {}),
        updatedAt: this.options.clock.now(),
      });
      this.fact(latest, 'execution_stop', { detail: `${receipt.scope}:${receipt.stage}` });
    });
    return receipt;
  }
  async detach(assignmentId: string): Promise<ControlReceipt> {
    const execution = this.getExecution(assignmentId);
    return this.options.gateway.detach(assignmentId, execution.placement);
  }
  capabilities(placement: WorkerPlacement) {
    return this.options.gateway.capabilities(placement);
  }
  async hasUnsettledEffects(assignmentId: string): Promise<boolean> {
    const execution = this.getExecution(assignmentId);
    return (
      (execution.work ?? []).some(blocksWorkContinuation) ||
      (execution.nativeEffects ?? []).some(
        (effect) => effect.effect !== 'read' && effect.state !== 'result',
      ) ||
      ((await this.options.gateway.pendingEffects?.(assignmentId, execution.placement)) ?? false)
    );
  }
  async controlWork(
    assignmentId: string,
    control: WorkerWorkControl,
  ): Promise<ControlReceipt & { work?: WorkerWorkRecord }> {
    const execution = this.getExecution(assignmentId);
    if (!(execution.work ?? []).some((work) => work.id === control.workId))
      throw new Error('Managed work does not belong to this Assignment');
    if (
      !['stop', 'input', 'handoff', 'reattach', 'reconcile'].includes(control.action) ||
      (control.requestId !== undefined && (!control.requestId.trim() || control.requestId.length > 500)) ||
      (control.action === 'input' && (!control.input?.id?.trim() || !control.input.text?.trim())) ||
      (control.action === 'reconcile' && !['completed', 'not_executed'].includes(control.disposition ?? ''))
    )
      throw new Error('Invalid managed work control');
    if (!this.options.gateway.controlWork)
      return {
        commandId: `work:${assignmentId}:${control.workId}:${control.action}`,
        assignmentId,
        stage: 'unsupported',
        scope: 'local_tracking',
      };
    const receipt = await this.options.gateway.controlWork(assignmentId, execution.placement, control);
    if (receipt.assignmentId !== assignmentId)
      throw new Error('Managed work control receipt belongs to another Assignment');
    if (receipt.work) this.recordWork(assignmentId, receipt.work);
    const error = (receipt as ControlReceipt & { error?: unknown }).error;
    if (error)
      throw Object.assign(new Error(`Managed work control failed: ${String(error).slice(0, 2000)}`), {
        code: 'WORK_CONTROL_FAILED',
      });
    if (receipt.stage === 'confirmed')
      this.applyObservation(
        assignmentId,
        await this.options.gateway.observe(assignmentId, execution.placement),
      );
    const latest = this.getExecution(assignmentId).work?.find((work) => work.id === control.workId);
    if (control.action === 'stop' && receipt.stage === 'confirmed' && latest && blocksWorkStop(latest))
      return {
        ...receipt,
        stage: 'accepted',
        detail: 'Child work stopping is not yet confirmed',
        work: latest,
      };
    return receipt;
  }
  async reconcileNativeTool(
    assignmentId: string,
    toolCallId: string,
    disposition: 'completed' | 'not_executed',
  ) {
    const execution = this.getExecution(assignmentId);
    if (!this.options.gateway.reconcileNativeTool)
      throw new Error('Native action reconciliation is unavailable');
    const receipt = await this.options.gateway.reconcileNativeTool(
      assignmentId,
      execution.placement,
      toolCallId,
      disposition,
    );
    if (receipt.stage === 'confirmed')
      this.applyObservation(
        assignmentId,
        await this.options.gateway.observe(assignmentId, execution.placement),
      );
    return receipt;
  }
  requestMigration(assignmentId: string, target: { nodeId: string; toolNodeId?: string }): void {
    const execution = this.getExecution(assignmentId);
    if (execution.supersededBy) throw new Error('Migration Assignment is superseded');
    if (
      execution.migrationTarget?.nodeId === target.nodeId &&
      execution.migrationTarget.toolNodeId === target.toolNodeId
    )
      return;
    this.options.executions.save({
      ...execution,
      migrationTarget: target,
      updatedAt: this.options.clock.now(),
    });
  }
  finishWorkspaceHandoff(assignmentId: string, targetNodeId: string): void {
    const execution = this.getExecution(assignmentId);
    if (execution.migrationTarget?.nodeId === targetNodeId)
      this.options.executions.save({
        ...execution,
        migrationTarget: undefined,
        updatedAt: this.options.clock.now(),
      });
  }
  /** Logical fencing is synchronous with the authoritative change; stopping I/O happens afterwards. */
  fenceMemory(refs: Array<{ id: string; version: number }>): string[] {
    const direct = this.options.sessions
      .list()
      .filter((session) =>
        session.memoryRefs.some((ref) =>
          refs.some((invalid) => invalid.id === ref.id && invalid.version === ref.version),
        ),
      );
    const affected = this.options.sessions
      .list()
      .filter((session) => direct.some((invalid) => this.sameLocator(session.locator, invalid.locator)));
    const assignmentIds = new Set([
      ...affected.map((session) => session.assignmentId),
      ...this.listExecutions()
        .filter(
          (execution) =>
            [...execution.spec.memory, ...(execution.memoryRefs ?? [])].some((ref) =>
              refs.some((invalid) => invalid.id === ref.id && invalid.version === ref.version),
            ) ||
            affected.some((session) => {
              const locator = execution.session ?? execution.spec.session;
              return locator && this.sameLocator(session.locator, locator);
            }),
        )
        .map((execution) => execution.id),
    ]);
    this.options.uow.run(() => {
      for (const session of affected) this.options.sessions.save({ ...session, state: 'invalidated' });
      for (const id of assignmentIds) {
        const execution = this.getExecution(id);
        this.options.executions.save({ ...execution, contextInvalidated: true });
      }
    });
    return [...assignmentIds];
  }
  async invalidateMemory(refs: Array<{ id: string; version: number }>): Promise<string[]> {
    const assignmentIds = this.fenceMemory(refs);
    for (const id of assignmentIds) {
      const execution = this.getExecution(id);
      if (executing.has(execution.state)) await this.requestStop(execution.id);
    }
    return [...assignmentIds];
  }
  memoryReferences(assignmentId: string): Array<{ id: string; version: number }> {
    const execution = this.getExecution(assignmentId);
    const own = this.sessionForAssignment(assignmentId);
    const locator = execution.session ?? own?.locator ?? execution.spec.session;
    const history = locator
      ? this.options.sessions.list().filter((session) => this.sameLocator(session.locator, locator))
      : [];
    return this.unionRefs([
      ...execution.spec.memory,
      ...(execution.memoryRefs ?? []),
      ...history.flatMap((session) => session.memoryRefs),
    ]);
  }
  /** A Task grant change fences that native context only, not every task sharing a preference. */
  fenceAssignmentContext(assignmentId: string): string[] {
    const execution = this.getExecution(assignmentId);
    const own = this.sessionForAssignment(assignmentId);
    const locator = execution.session ?? own?.locator ?? execution.spec.session;
    const affected = this.options.sessions
      .list()
      .filter(
        (session) =>
          session.taskId === execution.taskId && locator && this.sameLocator(session.locator, locator),
      );
    const ids = new Set([
      assignmentId,
      ...affected.map((session) => session.assignmentId),
      ...this.listExecutions(execution.taskId)
        .filter((other) => {
          const current = other.session ?? other.spec.session;
          return locator && current && this.sameLocator(current, locator);
        })
        .map((other) => other.id),
    ]);
    this.options.uow.run(() => {
      for (const session of affected) this.options.sessions.save({ ...session, state: 'invalidated' });
      for (const id of ids)
        this.options.executions.save({ ...this.getExecution(id), contextInvalidated: true });
    });
    return [...ids];
  }
  private sameLocator(left: SessionRegistration['locator'], right: SessionRegistration['locator']): boolean {
    return (
      left.kind === right.kind &&
      left.harness === right.harness &&
      left.nodeId === right.nodeId &&
      left.opaqueRef === right.opaqueRef &&
      left.contextGeneration === right.contextGeneration
    );
  }
  private unionRefs(refs: Array<{ id: string; version: number }>): Array<{ id: string; version: number }> {
    return [
      ...new Map(
        refs.map((ref) => [`${ref.id}:${ref.version}`, { id: ref.id, version: ref.version }]),
      ).values(),
    ];
  }
  noteMemoryDelivery(assignmentId: string, refs: Array<{ id: string; version: number }>): void {
    const execution = this.getExecution(assignmentId);
    const memoryRefs = this.unionRefs([...(execution.memoryRefs ?? []), ...refs]);
    this.options.uow.run(() => {
      this.options.executions.save({ ...execution, memoryRefs });
      const registration = this.options.sessions.get(`session:${assignmentId}`);
      if (registration)
        this.options.sessions.save({
          ...registration,
          memoryRefs: this.unionRefs([...registration.memoryRefs, ...refs]),
        });
    });
  }
  sessionForAssignment(assignmentId: string): SessionRegistration | undefined {
    return this.options.sessions.get(`session:${assignmentId}`);
  }
  sessionForTask(taskId: string): SessionRegistration | undefined {
    const executions = this.listExecutions(taskId).sort(
      (a, b) => b.epoch - a.epoch || b.startedAt.localeCompare(a.startedAt),
    );
    for (const execution of executions) {
      if (execution.contextInvalidated) return undefined;
      const session = this.sessionForAssignment(execution.id);
      if (session) return session.state === 'invalidated' ? undefined : session;
    }
    return undefined;
  }
  async recover(): Promise<AssignmentExecution[]> {
    await this.poll();
    return this.listExecutions().filter(
      (execution) => !!execution.migrationTarget || ['unknown', 'interrupted'].includes(execution.state),
    );
  }
}
