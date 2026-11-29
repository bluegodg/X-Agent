import { createHash, randomUUID } from 'node:crypto';
import { mergeWorkspaceObservation } from '../../../kernel/execution/workspace.js';
import { latestWorkerSession } from '../../../kernel/execution/session-status.js';
import type {
  ControlReceipt,
  ExecutionArtifact,
  ArtifactUpload,
  ExecutionClock,
  ExecutionIds,
  ExecutionUnitOfWork,
  HarnessCapabilities,
  NativeEffect,
  NativeInteraction,
  NativeToolInvocation,
  NativeToolOutcome,
  RecordRepository,
  AssignmentExecutionSpec,
  WorkerBridge,
  WorkerGateway,
  WorkerObservation,
  WorkerPlacement,
  WorkerWorkRecord,
  WorkerWorkControl,
  AssignmentExecution,
  ExecutionInput,
  HarnessProfileDescriptor,
} from '../../../kernel/execution/contracts.js';
import { confirmedWorkerStop, MAX_ARTIFACT_BYTES } from '../../../kernel/execution/contracts.js';
import {
  mergeInputReceipts,
  mergeWorkRecords,
  blocksWorkContinuation,
} from '../../../kernel/execution/work.js';
import type { FeedbackSink } from '../../../kernel/shared/feedback.js';
import { sourceInputForWorker } from '../../../kernel/execution/worker-input.js';

export interface NodeCommand {
  useDeviceModel?: true;
  id: string;
  nodeId: string;
  assignmentId: string;
  kind: 'start' | 'input' | 'stop' | 'tool' | 'native_reconcile' | 'work_control';
  payload: {
    spec?: AssignmentExecutionSpec;
    input?: ExecutionInput;
    tool?: { name: string; args: Record<string, unknown> };
    reconciliation?: { toolCallId: string; disposition: 'completed' | 'not_executed' };
    control?: WorkerWorkControl;
  };
  state: 'queued' | 'delivered' | 'confirmed' | 'uncertain' | 'cancelled';
  createdAt: string;
  lastDeliveredAt?: string;
  deliveryBootId?: string;
  receipt?: NodeCommandReceipt;
}
export function nodeStartCommandId(assignmentId: string) { return 'node-start:' + assignmentId; }
export interface NodeCommandReceipt extends ControlReceipt {
  result?: unknown;
  effectState?: 'succeeded' | 'failed' | 'uncertain';
}
/** Native queue acceptance is a positive transport receipt. Consumption remains a separate observation. */
function inputAlreadyDelivered(command: NodeCommand): boolean {
  return command.kind === 'input' && command.receipt?.stage === 'delivered' &&
    command.receipt.state !== 'interrupted' && !command.receipt.error;
}
export type NodeControlRecord =
  | { id: string; kind: 'command'; command: NodeCommand }
  | { id: string; kind: 'observation'; nodeId: string; observation: WorkerObservation }
  | {
      id: string;
      kind: 'node';
      nodeId: string;
      bootId: string;
      lastSeenAt: string;
      agentProfiles?: HarnessProfileDescriptor[];
      harnessCapabilities?: Record<string, HarnessCapabilities>;
    };
export interface NodeHeartbeat {
  workerCatalog?: import('../../worker-catalog.js').WorkerCatalogEntry[];
  catalogRefreshId?: string;
  bootId: string;
  observations?: WorkerObservation[];
  receipts?: NodeCommandReceipt[];
  agentProfiles?: HarnessProfileDescriptor[];
  harnessCapabilities?: Record<string, HarnessCapabilities>;
}
export interface NodeBridgeRequest {
  requestId: string;
  assignmentId: string;
  epoch: number;
  kind:
    | 'memory'
    | 'learning'
    | 'delegate'
    | 'tool'
    | 'active'
    | 'session_recovery'
    | 'artifact'
    | 'artifact_read'
    | 'model_boundary'
    | 'handback'
    | 'native_before'
    | 'native_after'
    | 'native_ui'
    | 'work';
  input: Record<string, unknown>;
}
export interface NodeBrokerOptions {
  feedback?: FeedbackSink;
  records: RecordRepository<NodeControlRecord>;
  uow: ExecutionUnitOfWork;
  clock: ExecutionClock;
  ids: ExecutionIds;
  bridge: WorkerBridge;
  executionSpec?: (assignmentId: string) => AssignmentExecutionSpec | undefined;
  recoverMissingSession?: (assignmentId: string) => Promise<AssignmentExecutionSpec>;
  onArtifact?: (spec: AssignmentExecutionSpec, artifact: ExecutionArtifact, content?: Uint8Array) => Promise<ExecutionArtifact>;
  offlineAfterMs?: number;
  toolWaitMs?: number;
}
function nodeExecutionSpec(value: AssignmentExecutionSpec): AssignmentExecutionSpec {
  const spec = { ...value };
  if ('brief' in spec) delete spec.brief;
  spec.inputs = spec.inputs.map((input) => sourceInputForWorker(spec.taskId, input));
  if (spec.recovery) {
    const recovery = { ...spec.recovery };
    if ('goal' in recovery) delete recovery.goal;
    recovery.inputs = recovery.inputs.map((input) => sourceInputForWorker(spec.taskId, input));
    spec.recovery = recovery;
  }
  return spec;
}
function portable(value: unknown): void {
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint')
    throw new Error('Execution wire payload must be serializable');
  if (value && typeof value === 'object')
    for (const [key, item] of Object.entries(value)) {
      if (/^(api.?key|secret|password|access.?token|authorization.?header)$/i.test(key))
        throw new Error('Execution payload cannot contain credentials');
      portable(item);
    }
}
function effectsOf(observation: WorkerObservation): NativeEffect[] {
  return observation.nativeEffects ?? observation.report?.nativeEffects ?? [];
}
/** Late authentic execution facts may finish an old Assignment, but cannot roll a confirmed result back. */
function mergeEffects(previous: NativeEffect[], incoming: NativeEffect[]): NativeEffect[] {
  const rank = { started: 0, unknown: 1, result: 2 };
  const values = new Map(previous.map((effect) => [effect.toolCallId, effect]));
  for (const effect of incoming) {
    const prior = values.get(effect.toolCallId);
    if (prior && (prior.toolName !== effect.toolName || prior.effect !== effect.effect))
      throw new Error('Native execution fact conflicts with the original tool identity');
    if (!prior || rank[effect.state] >= rank[prior.state]) values.set(effect.toolCallId, effect);
  }
  return [...values.values()];
}
function invocation(value: unknown): NativeToolInvocation {
  const call = value as NativeToolInvocation | undefined;
  if (
    !call ||
    typeof call.toolCallId !== 'string' ||
    !call.toolCallId ||
    typeof call.toolName !== 'string' ||
    !call.toolName ||
    !call.input ||
    typeof call.input !== 'object' ||
    Array.isArray(call.input) ||
    (call.effect !== undefined &&
      !['read', 'local', 'process', 'external', 'opaque'].includes(call.effect)) ||
    (call.parentToolCallId !== undefined && typeof call.parentToolCallId !== 'string') ||
    (call.recipientIds !== undefined &&
      (!Array.isArray(call.recipientIds) || call.recipientIds.some((id) => typeof id !== 'string')))
  )
    throw new Error('Invalid native tool invocation');
  return call;
}
function interaction(value: unknown): NativeInteraction {
  const request = value as NativeInteraction | undefined;
  if (
    !request ||
    typeof request.id !== 'string' ||
    !request.id ||
    typeof request.title !== 'string' ||
    !['confirm', 'input', 'select', 'editor'].includes(request.kind) ||
    (request.options !== undefined &&
      (!Array.isArray(request.options) || request.options.some((item) => typeof item !== 'string')))
  )
    throw new Error('Invalid native UI request');
  return request;
}
/** Host-side durable node transport. Node authentication is performed by the HTTP adapter. */
export class NodeControlBroker implements WorkerGateway {
  private readonly listeners = new Map<string, (settledCommandId?: string) => void>();
  constructor(private readonly options: NodeBrokerOptions) {}
  watchCommands(nodeId: string, notify: (settledCommandId?: string) => void): () => void {
    this.listeners.set(nodeId, notify);
    return () => {
      if (this.listeners.get(nodeId) === notify) this.listeners.delete(nodeId);
    };
  }
  capabilities(placement: WorkerPlacement): HarnessCapabilities {
    const catalog = this.node(placement.nodeId)?.harnessCapabilities;
    const advertised = catalog?.[placement.harness];
    if (advertised)
      return {
        ...advertised,
        inputSteer: advertised.inputSteer ?? false,
        inputFollowup: advertised.inputFollowup ?? false,
        passiveContext: advertised.passiveContext ?? false,
        referenceWake: advertised.referenceWake ?? false,
      };
    throw new Error('The remote node has not declared this Harness capability');
  }
  private commands(): NodeCommand[] {
    return this.options.records
      .list()
      .flatMap((record) => (record.kind === 'command' ? [record.command] : []));
  }
  private save(command: NodeCommand): void {
    this.options.records.save({ id: command.id, kind: 'command', command });
    // The synchronous outer UnitOfWork may still roll back. Read committed work on the next microtask.
    if (this.listeners.has(command.nodeId)) {
      if (command.state === 'queued') queueMicrotask(() => this.listeners.get(command.nodeId)?.());
      else if (command.state !== 'delivered' || inputAlreadyDelivered(command))
        queueMicrotask(() => this.listeners.get(command.nodeId)?.(command.id));
    }
  }
  listCommands(nodeId?: string): NodeCommand[] {
    return this.commands().filter((command) => !nodeId || command.nodeId === nodeId);
  }
  private node(id: string): Extract<NodeControlRecord, { kind: 'node' }> | undefined {
    const record = this.options.records.get(`node:${id}`);
    return record?.kind === 'node' ? record : undefined;
  }
  isOnline(id: string): boolean {
    const node = this.node(id);
    return (
      !!node &&
      Date.parse(this.options.clock.now()) - Date.parse(node.lastSeenAt) <=
        (this.options.offlineAfterMs ?? 15_000)
    );
  }
  heartbeat(nodeId: string, input: NodeHeartbeat): void {
    if (!nodeId || !input.bootId) throw new Error('Authenticated node and boot identity are required');
    this.options.uow.run(() => {
      const previous = this.node(nodeId);
      if (previous && previous.bootId !== input.bootId)
        for (const command of this.commands().filter(
          (command) => command.nodeId === nodeId && command.state === 'delivered' && !inputAlreadyDelivered(command),
        ))
          this.save({ ...command, state: command.kind === 'input' ? 'queued' : 'uncertain' });
      this.options.records.save({
        id: `node:${nodeId}`,
        kind: 'node',
        nodeId,
        bootId: input.bootId,
        lastSeenAt: this.options.clock.now(),
        agentProfiles: input.agentProfiles?.map(({ harness, id, revision }) => ({
          ...(harness ? { harness } : {}),
          id,
          revision,
        })),
        harnessCapabilities: input.harnessCapabilities,
      });
      this.receive(nodeId, { observations: input.observations ?? [], receipts: input.receipts ?? [] });
    });
  }
  private spec(assignmentId: string): AssignmentExecutionSpec | undefined {
    const original = this.commands().find(
      (command) => command.kind === 'start' && command.assignmentId === assignmentId,
    )?.payload.spec;
    return original && (this.options.executionSpec?.(assignmentId) ?? original);
  }
  // Commands queued by older Hosts can outlive a deployment. Project them before transport or comparison.
  private nodePayload(command: NodeCommand): NodeCommand['payload'] {
    const { payload } = command;
    if (!payload.spec) {
      if (!payload.input?.informationId?.startsWith('requirements:')) return payload;
      const taskId = this.spec(command.assignmentId)?.taskId;
      return taskId ? { ...payload, input: sourceInputForWorker(taskId, payload.input) } : payload;
    }
    return { ...payload, spec: nodeExecutionSpec(payload.spec) };
  }
  receive(
    nodeId: string,
    input: { observations?: WorkerObservation[]; receipts?: NodeCommandReceipt[] },
  ): void {
    this.options.uow.run(() => {
      for (const receipt of input.receipts ?? []) {
        const record = this.options.records.get(receipt.commandId);
        if (
          record?.kind !== 'command' ||
          record.command.nodeId !== nodeId ||
          record.command.assignmentId !== receipt.assignmentId
        )
          throw new Error('Receipt does not belong to this node command');
        portable(receipt);
        if (!['accepted', 'delivered', 'confirmed', 'unsupported'].includes(receipt.stage))
          throw new Error('Invalid receipt stage');
        if (record.command.state === 'confirmed') continue;
        // The first heartbeat after restart may contain the old input's provisional
        // receipt. Preserve the redelivery scheduled for the new node process.
        if (
          record.command.kind === 'input' &&
          record.command.state === 'queued' &&
          receipt.state === 'interrupted' &&
          record.command.deliveryBootId &&
          record.command.deliveryBootId !== this.node(nodeId)?.bootId
        ) {
          this.save({ ...record.command, receipt });
          continue;
        }
        if (record.command.kind === 'tool' && receipt.stage === 'confirmed')
          this.options.feedback?.resolve(
            `node-command:${record.command.id}`,
            receipt.error
              ? '端侧工具已返回明确的失败结果，先前的结果不明确状态已结束。'
              : '端侧工具已返回真实结果，先前的结果不明确状态已结束。',
          );
        this.save({
          ...record.command,
          state:
            receipt.effectState === 'uncertain'
              ? 'uncertain'
              : receipt.stage === 'confirmed' || receipt.stage === 'unsupported'
                ? 'confirmed'
                : 'delivered',
          receipt,
        });
        if (
          record.command.kind === 'input' && record.command.payload.input &&
          receipt.stage === 'unsupported' && receipt.detail === 'SESSION_UNAVAILABLE'
        ) {
          const spec = this.spec(receipt.assignmentId);
          if (!spec) throw new Error('Missing Session receipt belongs to an unknown Assignment');
          const prior = this.options.records.get(`observation:${receipt.assignmentId}`);
          const previous = prior?.kind === 'observation' ? prior.observation : undefined;
          const at = this.options.clock.now();
          const text = receipt.error ?? 'The retained native Session is unavailable on the execution node.';
          this.acceptObservation(nodeId, {
            ...previous,
            assignmentId: spec.assignmentId,
            state: 'interrupted',
            observedAt: at,
            events: [...(previous?.events ?? []), {
              id: 'missing-session:' + record.command.id,
              type: 'error',
              assignmentId: spec.assignmentId,
              epoch: spec.epoch,
              inputId: record.command.payload.input.id,
              at,
              text,
            }],
            report: { assignmentId: spec.assignmentId, epoch: spec.epoch, outcome: 'interrupted', text, artifacts: [] },
          });
        }
        if (record.command.kind === 'native_reconcile' && receipt.stage === 'confirmed' && !receipt.error) {
          const observation = (receipt.result as { observation?: WorkerObservation } | undefined)
            ?.observation;
          const expected = record.command.payload.reconciliation;
          if (
            !observation ||
            observation.assignmentId !== record.command.assignmentId ||
            !expected ||
            !effectsOf(observation).some(
              (effect) => effect.toolCallId === expected.toolCallId && effect.state === 'result',
            )
          )
            throw new Error('Native reconciliation lacks the confirmed execution fact');
          const prior = this.options.records.get(`observation:${record.command.assignmentId}`);
          // Resolving an execution fact does not replace its report or revive the Task.
          this.acceptObservation(nodeId, {
            ...(prior?.kind === 'observation' ? prior.observation : observation),
            nativeEffects: effectsOf(observation),
          });
        }
        if (record.command.kind === 'work_control' && receipt.stage === 'confirmed' && !receipt.error) {
          const work = (receipt.result as { work?: WorkerWorkRecord } | undefined)?.work;
          const original = this.spec(record.command.assignmentId);
          if (!work || !original || work.id !== record.command.payload.control?.workId)
            throw new Error('Work control receipt has no matching work fact');
          const prior = this.options.records.get(`observation:${original.assignmentId}`);
          this.acceptObservation(nodeId, {
            ...(prior?.kind === 'observation'
              ? prior.observation
              : {
                  assignmentId: original.assignmentId,
                  state: 'unknown' as const,
                  events: [],
                  observedAt: this.options.clock.now(),
                }),
            work: [work],
          });
        }
      }
      for (const observation of input.observations ?? []) {
        this.acceptObservation(nodeId, observation);
      }
    });
  }
  private acceptObservation(nodeId: string, observation: WorkerObservation): void {
    const spec = this.spec(observation.assignmentId);
    if (!spec || spec.placement.nodeId !== nodeId) throw new Error('Observation is not bound to this node');
    if (
      observation.report &&
      (observation.report.assignmentId !== spec.assignmentId || observation.report.epoch !== spec.epoch)
    )
      throw new Error('Report has a stale Assignment epoch');
    if (
      observation.events.some(
        (event) => event.assignmentId !== spec.assignmentId || event.epoch !== spec.epoch,
      )
    )
      throw new Error('Event has a stale Assignment epoch');
    portable(observation);
    const previous = this.options.records.get(`observation:${observation.assignmentId}`);
    const prior = previous?.kind === 'observation' ? previous.observation : undefined;
    const nativeEffects = mergeEffects(prior ? effectsOf(prior) : [], effectsOf(observation));
    const binding: AssignmentExecution = {
      id: spec.assignmentId,
      taskId: spec.taskId,
      workerId: spec.workerId,
      epoch: spec.epoch,
      placement: spec.placement,
      spec,
      state: prior?.state ?? observation.state,
      session: prior?.session ?? observation.session,
      seenEventIds: [],
      startedAt: '',
      updatedAt: '',
      inputs: prior?.inputs,
      work: prior?.work,
    };
    const inputs = mergeInputReceipts(binding, observation.inputs ?? []).values;
    const work = mergeWorkRecords(binding, observation.work ?? []).values;
    let base = observation;
    if (prior) {
      const continuation = (event: WorkerObservation['events'][number]) =>
        event.inputId && (event.type === 'started' || event.type === 'error');
      const previousContinuation = prior.events.findLast(continuation);
      const nextContinuation = observation.events.findLast(continuation);
      const command = nextContinuation && this.options.records.get(`node-input:${spec.assignmentId}:${nextContinuation.inputId}`);
      const resumes = nextContinuation && nextContinuation.id !== previousContinuation?.id && command?.kind === 'command' &&
        command.command.nodeId === nodeId && command.command.state !== 'cancelled';
      // A delayed snapshot cannot replace the outcome of a later attempt to resume this Session.
      if ((previousContinuation && !observation.events.some((event) => event.id === previousContinuation.id)) ||
          (['result', 'failed', 'stopped'].includes(prior.state) && !(prior.state === 'result' && resumes)))
        base = prior;
    }
    this.options.records.save({
      id: `observation:${observation.assignmentId}`,
      kind: 'observation',
      nodeId,
      observation: {
        ...base,
        ...mergeWorkspaceObservation(spec, prior ?? {}, observation),
        sessionStatus: latestWorkerSession(prior?.sessionStatus, observation.sessionStatus),
        activity:
          (observation.activity?.at(-1)?.sequence ?? 0) > (prior?.activity?.at(-1)?.sequence ?? 0)
            ? observation.activity
            : prior?.activity,
        nativeEffects,
        inputs,
        work,
        ...(base.report ? { report: { ...base.report, nativeEffects } } : {}),
      },
    });
  }
  private recordNativeFact(
    spec: AssignmentExecutionSpec,
    call: NativeToolInvocation,
    returned: boolean,
  ): void {
    this.options.uow.run(() => {
      const record = this.options.records.get(`observation:${spec.assignmentId}`);
      const prior = record?.kind === 'observation' ? record.observation : undefined;
      const existing = prior && effectsOf(prior).find((effect) => effect.toolCallId === call.toolCallId);
      const at = this.options.clock.now();
      const fact: NativeEffect = {
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        effect: call.effect ?? existing?.effect ?? 'opaque',
        state: returned ? 'result' : 'started',
        startedAt: existing?.startedAt ?? at,
        ...(returned ? { finishedAt: at } : {}),
      };
      this.acceptObservation(spec.placement.nodeId, {
        ...(prior ?? {
          assignmentId: spec.assignmentId,
          state: 'running' as const,
          events: [],
          observedAt: at,
        }),
        nativeEffects: [fact],
      });
    });
  }
  private enqueue(command: NodeCommand): NodeCommand {
    portable(command);
    const existing = this.options.records.get(command.id);
    if (existing) {
      if (
        existing.kind !== 'command' ||
        existing.command.nodeId !== command.nodeId ||
        existing.command.assignmentId !== command.assignmentId ||
        existing.command.kind !== command.kind ||
        JSON.stringify(this.nodePayload(existing.command)) !== JSON.stringify(this.nodePayload(command))
      )
        throw new Error('Node command identity conflict');
      return existing.command;
    }
    this.save(command);
    return command;
  }
  poll(nodeId: string, limit = 16): NodeCommand[] {
    return this.take(nodeId, limit);
  }
  takeForConnection(nodeId: string, sent: ReadonlySet<string>): NodeCommand[] {
    return this.take(nodeId, 16, sent);
  }
  fileCommand(nodeId: string, commandId: string): NodeCommand {
    const record = this.options.records.get(commandId);
    if (record?.kind !== 'command' || record.command.kind !== 'tool' ||
      record.command.nodeId !== nodeId || record.command.state !== 'delivered' ||
      record.command.deliveryBootId !== this.node(nodeId)?.bootId)
      throw Object.assign(new Error('File command unavailable'), { statusCode: 404 });
    return record.command;
  }
  private take(nodeId: string, limit: number, sent?: ReadonlySet<string>): NodeCommand[] {
    if (!this.isOnline(nodeId)) return [];
    const node = this.node(nodeId)!;
    const at = this.options.clock.now();
    const selected: NodeCommand[] = [];
    this.options.uow.run(() => {
      for (const command of this.commands()
        .filter(
          (command) =>
            command.nodeId === nodeId &&
            (command.state === 'queued' ||
              (command.state === 'delivered' &&
                !inputAlreadyDelivered(command) &&
                command.deliveryBootId === node.bootId &&
                (sent ? !sent.has(command.id) :
                  Date.parse(at) - Date.parse(command.lastDeliveredAt ?? '1970-01-01') >= 2000))),
        )
        .slice(0, Math.min(Math.max(limit, 0), 32))) {
        const delivered = {
          ...command,
          payload: this.nodePayload(command),
          state: 'delivered' as const,
          lastDeliveredAt: at,
          deliveryBootId: node.bootId,
        };
        this.save(delivered);
        selected.push(delivered);
      }
    });
    return selected;
  }
  private receipt(command: NodeCommand): ControlReceipt {
    return command.receipt
      ? { ...command.receipt, scope: command.receipt.scope === 'local_tracking' ? 'local_tracking' : 'remote_assignment' }
      : {
          commandId: command.id,
          assignmentId: command.assignmentId,
          stage: command.state === 'delivered' ? 'delivered' : 'accepted',
          scope: 'remote_assignment',
          state: command.state,
        };
  }
  async start(spec: AssignmentExecutionSpec): Promise<ControlReceipt> {
    this.capabilities(spec.placement);
    portable(spec);
    const command = this.enqueue({
      id: nodeStartCommandId(spec.assignmentId),
      nodeId: spec.placement.nodeId,
      assignmentId: spec.assignmentId,
      kind: 'start',
      payload: { spec },
      state: 'queued',
      createdAt: this.options.clock.now(),
    });
    return this.receipt(command);
  }
  async observe(assignmentId: string, _placement: WorkerPlacement): Promise<WorkerObservation> {
    const record = this.options.records.get(`observation:${assignmentId}`);
    if (record?.kind === 'observation') return record.observation;
    const start = this.commands().find(
      (command) => command.kind === 'start' && command.assignmentId === assignmentId,
    );
    return {
      assignmentId,
      state: start?.state === 'uncertain' ? 'unknown' : start ? 'starting' : 'unknown',
      events: [],
      observedAt: this.options.clock.now(),
    };
  }
  async deliverInput(
    assignmentId: string,
    placement: WorkerPlacement,
    input: ExecutionInput,
  ): Promise<ControlReceipt> {
    const command = this.enqueue({
      id: `node-input:${assignmentId}:${input.id}`,
      nodeId: placement.nodeId,
      assignmentId,
      kind: 'input',
      payload: { input },
      state: 'queued',
      createdAt: this.options.clock.now(),
    });
    if (command.receipt?.stage === 'unsupported' && command.receipt.detail === 'SESSION_UNAVAILABLE')
      throw Object.assign(new Error(command.receipt.error ?? 'Native Session unavailable'), { code: 'SESSION_UNAVAILABLE' });
    if (command.receipt?.error) throw new Error(command.receipt.error);
    return this.receipt(command);
  }
  async requestStop(assignmentId: string, placement: WorkerPlacement): Promise<ControlReceipt> {
    this.options.uow.run(() => {
      for (const command of this.commands().filter(
        (command) =>
          command.assignmentId === assignmentId && command.kind === 'tool' && command.state === 'queued',
      ))
        this.save({ ...command, state: 'cancelled' });
    });
    let command = this.enqueue({
      id: `node-stop:${assignmentId}`,
      nodeId: placement.nodeId,
      assignmentId,
      kind: 'stop',
      payload: {},
      state: 'queued',
      createdAt: this.options.clock.now(),
    });
    if (command.state !== 'queued' && command.receipt && !confirmedWorkerStop(command.receipt)) {
      const previous = command.receipt;
      command = { ...command, state: 'queued', receipt: undefined };
      this.save(command);
      return { ...this.receipt(command), detail: previous.error ?? previous.detail };
    }
    return this.receipt(command);
  }
  async detach(assignmentId: string, _placement: WorkerPlacement): Promise<ControlReceipt> {
    return {
      commandId: `node-detach:${assignmentId}`,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_tracking',
      detail: 'Host observation detached; no remote cancellation was requested',
    };
  }
  async pendingEffects(assignmentId: string, _placement: WorkerPlacement): Promise<boolean> {
    const observation = this.options.records.get(`observation:${assignmentId}`);
    return (
      (observation?.kind === 'observation' &&
        (effectsOf(observation.observation).some(
          (effect) => effect.effect !== 'read' && ['started', 'unknown'].includes(effect.state),
        ) ||
          !!observation.observation.work?.some(blocksWorkContinuation))) ||
      this.commands().some(
        (command) =>
          command.assignmentId === assignmentId &&
          command.kind === 'tool' &&
          !['read_file', 'list_files', 'http_read'].includes(command.payload.tool?.name ?? '') &&
          ['delivered', 'uncertain'].includes(command.state),
      )
    );
  }
  async reconcileNativeTool(
    assignmentId: string,
    placement: WorkerPlacement,
    toolCallId: string,
    disposition: 'completed' | 'not_executed',
  ): Promise<ControlReceipt> {
    const spec = this.spec(assignmentId);
    if (!spec || spec.placement.nodeId !== placement.nodeId)
      throw new Error('Native reconciliation is not bound to this execution node');
    const command = this.enqueue({
      id: `node-native-reconcile:${assignmentId}:${toolCallId}`,
      nodeId: placement.nodeId,
      assignmentId,
      kind: 'native_reconcile',
      payload: { reconciliation: { toolCallId, disposition } },
      state: 'queued',
      createdAt: this.options.clock.now(),
    });
    if (command.receipt?.error || command.state === 'uncertain') {
      const retry = { ...command, state: 'queued' as const, receipt: undefined };
      this.save(retry);
      return this.receipt(retry);
    }
    return this.receipt(command);
  }
  async controlWork(assignmentId: string, placement: WorkerPlacement, control: WorkerWorkControl) {
    const spec = this.spec(assignmentId);
    if (!spec || spec.placement.nodeId !== placement.nodeId)
      throw new Error('Work control belongs to another node');
    let command = this.enqueue({
      id: `node-work:${assignmentId}:${control.requestId ?? randomUUID()}`,
      nodeId: placement.nodeId,
      assignmentId,
      kind: 'work_control',
      payload: { control },
      state: 'queued',
      createdAt: this.options.clock.now(),
    });
    if (command.receipt?.error || command.state === 'uncertain' || command.receipt?.state === 'interrupted') {
      command = { ...command, state: 'queued', receipt: undefined };
      this.save(command);
    }
    const receipt = this.receipt(command);
    const work = (command.receipt?.result as { work?: WorkerWorkRecord } | undefined)?.work;
    return { ...receipt, ...(work ? { work } : {}) };
  }
  private boundSpec(nodeId: string, assignmentId: string, epoch: number) {
    const spec = this.spec(assignmentId);
    if (
      !spec ||
      spec.placement.nodeId !== nodeId ||
      spec.assignmentId !== assignmentId ||
      spec.epoch !== epoch
    )
      throw Object.assign(new Error('Node request is not bound to an authorized Assignment'), {statusCode:403});
    return spec;
  }
  async uploadArtifact(nodeId: string, input: ArtifactUpload, content: Uint8Array) {
    const spec = this.boundSpec(nodeId, input.assignmentId, input.epoch);
    if (!spec.authorization.writeResources.length || !(await this.options.bridge.checkActive?.(spec)))
      throw new Error('Artifact publication is not authorized for this Assignment');
    if (content.byteLength > MAX_ARTIFACT_BYTES) throw Object.assign(new Error('Artifact exceeds 32 MiB'), {statusCode:413});
    if (!this.options.onArtifact) throw new Error('Artifact publication is unavailable');
    const ref = await this.options.onArtifact(spec, {
      id: '', taskId: spec.taskId, assignmentId: spec.assignmentId, name: input.name,
      mediaType: input.mediaType, contentHash: input.contentHash, bytes: content.byteLength,
    }, content);
    // The Host's private filesystem location has no meaning on a remote node.
    const { locator: _hostPath, ...portableRef } = ref;
    return portableRef;
  }
  async downloadArtifact(nodeId: string, assignmentId: string, epoch: number, artifactId: string) {
    const spec = this.boundSpec(nodeId, assignmentId, epoch);
    if (!this.options.bridge.readArtifactBytes || !(await this.options.bridge.checkActive?.(spec)))
      throw new Error('Artifact reading is not authorized for this Assignment');
    return this.options.bridge.readArtifactBytes(spec, artifactId);
  }
  async bridge(nodeId: string, request: NodeBridgeRequest): Promise<unknown> {
    const spec = this.boundSpec(nodeId, request.assignmentId, request.epoch);
    portable(request.input);
    if (request.kind === 'work') {
      if (!this.options.bridge.recordWork) throw new Error('Managed work reporting is unavailable');
      const work = request.input.work as unknown as WorkerWorkRecord;
      if (
        !work ||
        work.taskId !== spec.taskId ||
        work.assignmentId !== spec.assignmentId ||
        work.epoch !== spec.epoch
      )
        throw new Error('Managed work is not bound to this authorized Assignment');
      await this.options.bridge.recordWork(spec, work);
      const previous = await this.observe(spec.assignmentId, spec.placement);
      this.acceptObservation(nodeId, { ...previous, work: [work] });
      return { recorded: true };
    }
    if (request.kind === 'native_after') {
      if (!this.options.bridge.afterNativeTool) throw new Error('Native result management is unavailable');
      const call = invocation(request.input.call);
      const result = request.input.result as NativeToolOutcome;
      if (!result || typeof result !== 'object') throw new Error('Invalid native result');
      // Result facts remain bound to their original Assignment even after stop, migration or a pending question.
      await this.options.bridge.afterNativeTool(spec, call, result);
      this.recordNativeFact(spec, call, true);
      return { recorded: true };
    }
    if (request.kind === 'model_boundary') {
      if (!this.options.bridge.beforeModelRequest)
        throw new Error('Authoritative model boundary is unavailable');
      await this.options.bridge.beforeModelRequest(spec);
      return { admitted: true };
    }
    if (request.kind === 'handback') {
      const { inputId, routeRevision } = request.input;
      if (
        typeof inputId !== 'string' ||
        !inputId ||
        !Number.isInteger(routeRevision) ||
        Number(routeRevision) < 1
      )
        throw new Error('Input action requires a versioned business input');
      if (request.kind === 'handback') {
        if (!this.options.bridge.handbackInput) throw new Error('Input handback is unavailable');
        if (
          typeof request.input.reason !== 'string' ||
          !request.input.reason.trim() ||
          request.input.reason.length > 8000 ||
          (request.input.remainderText !== undefined && typeof request.input.remainderText !== 'string')
        )
          throw new Error('Invalid input handback');
        return this.options.bridge.handbackInput(spec, {
          inputId,
          routeRevision: Number(routeRevision),
          reason: request.input.reason,
          ...(typeof request.input.remainderText === 'string'
            ? { remainderText: request.input.remainderText }
            : {}),
        });
      }
    }
    if (request.kind === 'active') return (await this.options.bridge.checkActive?.(spec)) ?? false;
    if (this.options.bridge.checkActive && !(await this.options.bridge.checkActive(spec)))
      throw Object.assign(new Error('Assignment authorization is no longer active'), {
        code: 'MODEL_CONTEXT_STALE',
        statusCode: 409,
      });
    if (request.kind === 'native_before') {
      if (!this.options.bridge.checkActive)
        throw new Error('Authoritative Assignment admission is unavailable');
      if (!this.options.bridge.beforeNativeTool)
        throw new Error('Native execution management is unavailable');
      const call = invocation(request.input.call);
      await this.options.bridge.beforeNativeTool(spec, call);
      this.recordNativeFact(spec, call, false);
      return { admitted: true };
    }
    if (request.kind === 'session_recovery') {
      if (!this.options.recoverMissingSession) throw new Error('Session recovery is unavailable');
      const rebuilt = nodeExecutionSpec(await this.options.recoverMissingSession(spec.assignmentId));
      portable(rebuilt);
      return rebuilt;
    }
    if (request.kind === 'native_ui') {
      if (!this.options.bridge.checkActive)
        throw new Error('Authoritative Assignment admission is unavailable');
      if (!this.options.bridge.requestNativeUi) throw new Error('Native UI management is unavailable');
      return this.options.bridge.requestNativeUi(spec, interaction(request.input.request));
    }
    if (request.kind === 'artifact_read') {
      if (
        typeof request.input.id !== 'string' ||
        !request.input.id ||
        request.input.id.length > 500 ||
        !this.options.bridge.readArtifact
      )
        throw new Error('Artifact reference resolution is unavailable');
      return this.options.bridge.readArtifact(spec, request.input.id);
    }
    if (request.kind === 'artifact') {
      const artifact = request.input as unknown as ExecutionArtifact;
      if (
        artifact.taskId !== spec.taskId ||
        artifact.assignmentId !== spec.assignmentId ||
        !spec.authorization.writeResources.length ||
        typeof artifact.text !== 'string' ||
        artifact.text.length > 1_000_000
      )
        throw new Error('Artifact is not bound to the authenticated Assignment');
      return this.options.onArtifact ? this.options.onArtifact(spec, artifact) : artifact;
    }
    if (request.kind === 'memory')
      return this.options.bridge.requestMemory(
        spec,
        String(request.input.query ?? ''),
        String(request.input.purpose ?? ''),
        typeof request.input.executionRecipientId === 'string'
          ? request.input.executionRecipientId
          : undefined,
      );
    if (request.kind === 'learning')
      return this.options.bridge.proposeLearning(spec, {
        text: String(request.input.text ?? ''),
        sourceRefs: Array.isArray(request.input.sourceRefs) ? request.input.sourceRefs.map(String) : [],
        subjectId: typeof request.input.subjectId === 'string' ? request.input.subjectId : undefined,
      });
    if (request.kind === 'delegate')
      return this.options.bridge.delegate(spec, {
        peerId: String(request.input.peerId ?? ''),
        goal: String(request.input.goal ?? ''),
        sourceRefs: Array.isArray(request.input.sourceRefs) ? request.input.sourceRefs.map(String) : [],
        required: request.input.required === true,
      });
    if (request.kind === 'tool' && this.options.bridge.executeTool)
      return this.options.bridge.executeTool(spec, {
        name: String(request.input.name ?? ''),
        args: (request.input.args as Record<string, unknown>) ?? {},
      });
    throw new Error('Unsupported node bridge operation');
  }
  async executeTool(
    spec: AssignmentExecutionSpec,
    input: { name: string; args: Record<string, unknown> },
  ): Promise<unknown> {
    const nodeId = spec.placement.toolNodeId;
    if (!nodeId) throw new Error('Tool node is not configured');
    const command = this.enqueue({
      id: `node-tool:${randomUUID()}`,
      nodeId,
      assignmentId: spec.assignmentId,
      kind: 'tool',
      payload: { spec, tool: input },
      state: 'queued',
      createdAt: this.options.clock.now(),
    });
    const deadline = Date.now() + (this.options.toolWaitMs ?? 20_000);
    while (Date.now() < deadline) {
      const record = this.options.records.get(command.id);
      if (record?.kind === 'command' && record.command.receipt) {
        if (record.command.receipt.error) throw new Error(record.command.receipt.error);
        if (record.command.receipt.stage === 'confirmed') return record.command.receipt.result;
      }
      if (!this.isOnline(nodeId)) {
        this.toolWaiting(spec, command.id, nodeId, true);
        throw Object.assign(new Error('Tool node is offline; action retained for reconciliation'), {
          code: 'WAITING_ENVIRONMENT',
        });
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    this.toolWaiting(spec, command.id, nodeId, false);
    throw Object.assign(new Error('Tool result not confirmed; action retained for reconciliation'), {
      code: 'WAITING_ENVIRONMENT',
    });
  }
  private toolWaiting(
    spec: AssignmentExecutionSpec,
    commandId: string,
    nodeId: string,
    offline: boolean,
  ): void {
    this.options.feedback?.report({
      key: `node-command:${commandId}`,
      source: 'execution-node',
      code: 'TOOL_RESULT_UNCONFIRMED',
      state: 'waiting',
      severity: 'warning',
      taskId: spec.taskId,
      assignmentId: spec.assignmentId,
      nodeId,
      message: offline ? '端侧工具连接中断，动作的实际结果暂未确认。' : '端侧工具尚未返回可确认的结果。',
      impact: '在途操作已保留；超时或断连不等于动作未执行，不会据此自动重放。',
      next: '等待端侧真实回执并核对实际结果；已有待决定事项沿原流程处理。',
      requiresAction: false,
      audience: 'both',
    });
  }
}

export class CompositeWorkerGateway implements WorkerGateway {
  constructor(
    private readonly localNodeId: string,
    private readonly local: WorkerGateway,
    private readonly remote: WorkerGateway,
  ) {}
  private gateway(placement: WorkerPlacement): WorkerGateway {
    return placement.nodeId === this.localNodeId ? this.local : this.remote;
  }
  capabilities(placement: WorkerPlacement): HarnessCapabilities {
    return this.gateway(placement).capabilities(placement);
  }
  start(spec: AssignmentExecutionSpec) {
    return this.gateway(spec.placement).start(spec);
  }
  observe(assignmentId: string, placement: WorkerPlacement) {
    return this.gateway(placement).observe(assignmentId, placement);
  }
  deliverInput(assignmentId: string, placement: WorkerPlacement, input: ExecutionInput) {
    return this.gateway(placement).deliverInput(assignmentId, placement, input);
  }
  requestStop(assignmentId: string, placement: WorkerPlacement) {
    return this.gateway(placement).requestStop(assignmentId, placement);
  }
  detach(assignmentId: string, placement: WorkerPlacement) {
    return this.gateway(placement).detach(assignmentId, placement);
  }
  async pendingEffects(assignmentId: string, placement: WorkerPlacement) {
    return (
      !!(await this.gateway(placement).pendingEffects?.(assignmentId, placement)) ||
      !!(await this.remote.pendingEffects?.(assignmentId, placement))
    );
  }
  async reconcileNativeTool(
    assignmentId: string,
    placement: WorkerPlacement,
    toolCallId: string,
    disposition: 'completed' | 'not_executed',
  ) {
    const gateway = this.gateway(placement);
    if (!gateway.reconcileNativeTool) throw new Error('Native reconciliation is unavailable');
    return gateway.reconcileNativeTool(assignmentId, placement, toolCallId, disposition);
  }
  async controlWork(assignmentId: string, placement: WorkerPlacement, control: WorkerWorkControl) {
    const gateway = this.gateway(placement);
    if (!gateway.controlWork) throw new Error('Managed work control is unavailable');
    return gateway.controlWork(assignmentId, placement, control);
  }
}
