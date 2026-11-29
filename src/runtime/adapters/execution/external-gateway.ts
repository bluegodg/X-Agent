import { randomUUID } from 'node:crypto';
import {
  ExternalHarness,
  type ExternalOutbound,
  type ExternalReport,
} from '../../../adapters/harness/external.js';
import type { DurableStore } from '../../../communication/index.js';
import type { WorkerHandle } from '../../../adapters/harness/types.js';
import type { Entity, EvidenceRef, Repository, UnitOfWork } from '../../../kernel/shared/ports.js';
import type {
  ControlReceipt,
  HarnessCapabilities,
  AssignmentExecutionSpec,
  WorkerEvent,
  WorkerGateway,
  WorkerObservation,
  WorkerPlacement,
  ExecutionInput,
} from '../../../kernel/execution/contracts.js';
import { resolveInputDelivery } from '../../../kernel/shared/input-delivery.js';
import { externalWorkerRequestText } from '../../contracts/external-worker.js';

export interface ExternalRuntimeRecord extends Entity {
  spec: AssignmentExecutionSpec;
  observation: WorkerObservation;
  nativeRef?: string;
  /** COM delivery facts; these never assert native Session read/covered state. */
  deliveredInputs?: Array<{ inputId: string; messageId: string; deliveredAt: string }>;
}
export interface ExternalGatewayOptions {
  records: Repository<ExternalRuntimeRecord>;
  assignments: Repository<Entity>;
  operations: Repository<Entity>;
  uow: UnitOfWork;
  send(spec: AssignmentExecutionSpec, payload: ExternalOutbound): Promise<void>;
  /** Reconcile persisted COM receipts before freezing a terminal report, including recovery. */
  syncInputDeliveries?(): void;
}
/** AC translates common execution management into independently accepted peer messages. */
export class ExternalWorkerGateway implements WorkerGateway {
  private adapters = new Map<string, ExternalHarness>();
  private handles = new Map<string, WorkerHandle>();
  constructor(private options: ExternalGatewayOptions) {}
  capabilities(placement: WorkerPlacement): HarnessCapabilities {
    if (placement.harness !== 'external' || !placement.nodeId.startsWith('peer:'))
      throw new Error('Not an external peer placement');
    return {
      persistentSession: true,
      liveInput: true,
      structuredIssues: false,
      memoryRequest: false,
      learningProposal: false,
      cooperativeStop: false,
      detachable: true,
      inputSteer: false,
      inputFollowup: false,
      passiveContext: false,
      referenceWake: false,
    };
  }
  private peer(placement: WorkerPlacement): string {
    return placement.nodeId.slice('peer:'.length);
  }
  private adapter(peerId: string): ExternalHarness {
    let adapter = this.adapters.get(peerId);
    if (adapter) return adapter;
    const repo = (collection: string) =>
      collection === 'external_worker_assignments'
        ? this.options.assignments
        : collection === 'external_worker_outbox'
          ? this.options.operations
          : undefined;
    const store: DurableStore = {
      get: <T>(collection: string, id: string) => {
        const records = repo(collection);
        if (!records) throw new Error('External adapter cannot access another domain');
        return records.get(id) as T | undefined;
      },
      list: <T>(collection: string) => {
        const records = repo(collection);
        if (!records) throw new Error('External adapter cannot access another domain');
        return records.list() as T[];
      },
      put: <T>(collection: string, id: string, value: T) => {
        const records = repo(collection);
        if (!records) throw new Error('External adapter cannot access another domain');
        records.save({ ...value, id } as Entity);
      },
      delete: (collection: string, id: string) => {
        const records = repo(collection);
        if (!records) throw new Error('External adapter cannot access another domain');
        records.delete(id);
      },
      transaction: <T>(work: () => T) => this.options.uow.run(work),
    };
    adapter = new ExternalHarness({
      store,
      peerId,
      send: async (payload) => {
        const record = payload.assignmentId
          ? this.options.records.get(payload.assignmentId)
          : this.options.records
              .list()
              .filter(
                (r) =>
                  r.spec.taskId === payload.collaboration.id ||
                  r.nativeRef === `external:${payload.collaboration.id}` ||
                  r.spec.taskId === payload.threadId.replace('external-task:', ''),
              )
              .sort((a, b) => b.spec.epoch - a.spec.epoch)[0];
        if (
          !record ||
          this.peer(record.spec.placement) !== peerId ||
          record.spec.taskId !== payload.threadId.replace('external-task:', '')
        )
          throw new Error('External operation has no execution binding');
        if (payload.collaboration.type === 'request') {
          await this.options.send(record.spec, {
            ...payload,
            text: externalWorkerRequestText(record.spec.taskId, payload.text),
            collaboration: { type: 'request', id: payload.collaboration.id },
          });
        } else await this.options.send(record.spec, payload);
      },
    });
    this.adapters.set(peerId, adapter);
    return adapter;
  }
  async start(
    spec: AssignmentExecutionSpec,
  ): Promise<ControlReceipt & { session?: WorkerObservation['session'] }> {
    this.capabilities(spec.placement);
    const peer = this.peer(spec.placement);
    const previous = this.options.records.get(spec.assignmentId);
    if (previous && this.handles.has(spec.assignmentId))
      return {
        commandId: `external-start:${spec.assignmentId}`,
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_tracking',
        session: previous.observation.session,
        state: previous.observation.state,
      };
    const record: ExternalRuntimeRecord = previous ?? {
      id: spec.assignmentId,
      spec,
      observation: {
        assignmentId: spec.assignmentId,
        state: 'starting',
        events: [],
        observedAt: new Date().toISOString(),
      },
    };
    this.options.records.save(record);
    const sessionRef = spec.session?.opaqueRef ?? record.nativeRef;
    const handle = await this.adapter(peer).start({
      taskId: spec.taskId,
      assignmentId: spec.assignmentId,
      sessionRef,
      prompt: sessionRef
        ? ''
        : JSON.stringify({
            title: spec.title,
            criteria: spec.criteria,
            inputs: spec.inputs,
            memory: spec.memory,
            recovery: spec.recovery,
          }),
      onEvent: (event) => {
        const current = this.options.records.get(spec.assignmentId)!;
        const item: WorkerEvent = {
          id: randomUUID(),
          assignmentId: spec.assignmentId,
          epoch: spec.epoch,
          at: new Date().toISOString(),
          type: 'progress',
          text: event.text,
        };
        this.options.records.save({
          ...current,
          observation: {
            ...current.observation,
            events: [...current.observation.events, item],
            observedAt: item.at,
          },
        });
      },
    });
    const session = {
      kind: 'external' as const,
      harness: 'external',
      nodeId: spec.placement.nodeId,
      opaqueRef: handle.sessionRef,
      contextGeneration: spec.session?.contextGeneration ?? 1,
    };
    const current = this.options.records.get(spec.assignmentId)!;
    this.options.records.save({
      ...current,
      nativeRef: handle.sessionRef,
      observation: { ...current.observation, state: 'running', session },
    });
    this.handles.set(spec.assignmentId, handle);
    void handle.completion
      .then((report) => {
        this.options.syncInputDeliveries?.();
        const latest = this.options.records.get(spec.assignmentId)!;
        // acceptReport already persisted the authenticated message and its evidence references.
        if (latest.observation.report) return;
        if (report.error === 'EXTERNAL_TRACKING_DETACHED') return;
        if (report.error === 'EXTERNAL_STOP_UNCONFIRMED') {
          this.options.records.save({
            ...latest,
            observation: { ...latest.observation, state: 'unknown', observedAt: new Date().toISOString() },
          });
          return;
        }
        const outcome =
          report.status === 'completed' ? 'result' : report.status === 'failed' ? 'failed' : 'stopped';
        this.options.records.save({
          ...latest,
          observation: {
            ...latest.observation,
            state: outcome,
            observedAt: new Date().toISOString(),
            report: {
              assignmentId: spec.assignmentId,
              epoch: spec.epoch,
              outcome,
              text: report.text,
              artifacts: [],
              handledInputIds: [
                ...new Set([
                  ...latest.spec.inputs
                    .filter((input) => input.role !== 'reference')
                    .map((input) => input.id),
                  ...(latest.deliveredInputs ?? [])
                    .filter(
                      (input) =>
                        !latest.spec.inputs.some(
                          (known) => known.id === input.inputId && known.role === 'reference',
                        ),
                    )
                    .map((input) => input.inputId),
                ]),
              ],
              session,
              error: report.error,
            },
          },
        });
      })
      .finally(() => {
        this.handles.delete(spec.assignmentId);
        handle.dispose();
      });
    return {
      commandId: `external-start:${spec.assignmentId}`,
      assignmentId: spec.assignmentId,
      stage: 'confirmed',
      scope: 'local_tracking',
      state: 'requested',
      session,
    };
  }
  async observe(assignmentId: string, _placement: WorkerPlacement): Promise<WorkerObservation> {
    let record = this.options.records.get(assignmentId);
    if (
      record &&
      ['running', 'starting'].includes(record.observation.state) &&
      !this.handles.has(assignmentId)
    ) {
      await this.start(record.spec);
      record = this.options.records.get(assignmentId);
    }
    return (
      record?.observation ?? {
        assignmentId,
        state: 'unknown',
        events: [],
        observedAt: new Date().toISOString(),
      }
    );
  }
  async deliverInput(
    assignmentId: string,
    _placement: WorkerPlacement,
    input: ExecutionInput,
  ): Promise<ControlReceipt> {
    const intent = resolveInputDelivery(input.role ?? 'work', input.deliveryIntent);
    if (input.role === 'reference' || intent.timing !== 'followup' || intent.selection !== 'default')
      return {
        commandId: `external-input:${input.id}`,
        assignmentId,
        stage: 'unsupported',
        scope: 'remote_assignment',
        detail: `Unsupported input delivery mode: ${intent.timing}; external peer owns native scheduling`,
      };
    const handle = this.handles.get(assignmentId);
    if (!handle) throw new Error('External tracker is not attached');
    const record = this.options.records.get(assignmentId);
    if (
      !record?.nativeRef ||
      record.spec.placement.nodeId !== _placement.nodeId ||
      record.spec.placement.harness !== _placement.harness
    )
      throw new Error('External input execution binding is invalid');
    await this.adapter(this.peer(record.spec.placement)).addInput(record.nativeRef, {
      ...input,
      deliveryIntent: intent,
    });
    return {
      commandId: `external-input:${input.id}`,
      assignmentId,
      stage: 'accepted',
      scope: 'remote_assignment',
      detail:
        'Ordinary supplemental message queued through communication; peer owns native scheduling and remote consumption is not confirmed',
    };
  }
  async requestStop(assignmentId: string, _placement: WorkerPlacement): Promise<ControlReceipt> {
    const record = this.options.records.get(assignmentId);
    if (record?.observation.report && ['result', 'failed', 'stopped'].includes(record.observation.state))
      return {
        commandId: `external-stop:${assignmentId}`,
        assignmentId,
        stage: 'confirmed',
        scope: 'remote_assignment',
        state: record.observation.state,
        detail: 'An authenticated terminal report confirms that this remote execution has already ended',
      };
    await this.handles.get(assignmentId)?.stop();
    return {
      commandId: `external-stop:${assignmentId}`,
      assignmentId,
      stage: 'accepted',
      scope: 'remote_assignment',
      detail: 'Cancellation requested; actual remote stop is not confirmed',
    };
  }
  async detach(assignmentId: string, _placement: WorkerPlacement): Promise<ControlReceipt> {
    this.handles.get(assignmentId)?.dispose();
    return {
      commandId: `external-detach:${assignmentId}`,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_tracking',
      detail: 'Detached without cancelling external work',
    };
  }
  /** Bind actual COM receipt facts before a later report settles this exact external execution. */
  noteInputDelivered(
    assignmentId: string,
    peerId: string,
    collaborationId: string,
    fact: { inputId: string; messageId: string; deliveredAt: string },
  ): boolean {
    const record = this.options.records.get(assignmentId);
    if (
      !record ||
      record.nativeRef !== `external:${collaborationId}` ||
      this.peer(record.spec.placement) !== peerId ||
      record.observation.report ||
      !fact.inputId ||
      !fact.messageId ||
      !Number.isFinite(Date.parse(fact.deliveredAt))
    )
      return false;
    const prior = record.deliveredInputs ?? [];
    const duplicate = prior.find((item) => item.messageId === fact.messageId);
    if (duplicate) return duplicate.inputId === fact.inputId && duplicate.deliveredAt === fact.deliveredAt;
    this.options.records.save({ ...record, deliveredInputs: [...prior, fact] });
    return true;
  }
  acceptReport(peerId: string, report: ExternalReport, evidenceRefs: EvidenceRef[] = []): boolean {
    const accepted = this.adapter(peerId).acceptReport(peerId, report);
    if (!accepted) return false;
    this.options.syncInputDeliveries?.();
    for (const record of this.options.records
      .list()
      .filter((r) => r.nativeRef === `external:${report.id}` && this.peer(r.spec.placement) === peerId)) {
      if (record.observation.report) continue;
      const outcome =
        report.type === 'result'
          ? 'result'
          : report.type === 'cancelled'
            ? 'stopped'
            : report.type === 'rejected'
              ? 'failed'
              : undefined;
      if (outcome)
        this.options.records.save({
          ...record,
          observation: {
            ...record.observation,
            state: outcome,
            observedAt: new Date().toISOString(),
            report: {
              assignmentId: record.spec.assignmentId,
              epoch: record.spec.epoch,
              outcome,
              text: report.result ?? report.text ?? report.type,
              artifacts: [],
              // This is external contract coverage after confirmed delivery, not native consumption.
              handledInputIds: [
                ...new Set([
                  ...record.spec.inputs
                    .filter((input) => input.role !== 'reference')
                    .map((input) => input.id),
                  ...(record.deliveredInputs ?? [])
                    .filter(
                      (input) =>
                        !record.spec.inputs.some(
                          (known) => known.id === input.inputId && known.role === 'reference',
                        ),
                    )
                    .map((input) => input.inputId),
                ]),
              ],
              communicationEvidenceRefs: evidenceRefs,
              session: record.observation.session,
            },
          },
        });
    }
    return true;
  }
  async flush(): Promise<void> {
    for (const adapter of this.adapters.values()) await adapter.flushOutbound();
  }
}

export class RoutedWorkerGateway implements WorkerGateway {
  constructor(
    private controlled: WorkerGateway,
    private external: WorkerGateway,
  ) {}
  private target(p: WorkerPlacement): WorkerGateway {
    return p.harness === 'external' ? this.external : this.controlled;
  }
  capabilities(p: WorkerPlacement) {
    return this.target(p).capabilities(p);
  }
  start(s: AssignmentExecutionSpec) {
    return this.target(s.placement).start(s);
  }
  observe(id: string, p: WorkerPlacement) {
    return this.target(p).observe(id, p);
  }
  deliverInput(id: string, p: WorkerPlacement, input: ExecutionInput) {
    return this.target(p).deliverInput(id, p, input);
  }
  requestStop(id: string, p: WorkerPlacement) {
    return this.target(p).requestStop(id, p);
  }
  detach(id: string, p: WorkerPlacement) {
    return this.target(p).detach(id, p);
  }
  async pendingEffects(id: string, p: WorkerPlacement) {
    return (await this.target(p).pendingEffects?.(id, p)) ?? false;
  }
  async reconcileNativeTool(
    id: string,
    p: WorkerPlacement,
    toolCallId: string,
    disposition: 'completed' | 'not_executed',
  ) {
    const gateway = this.target(p);
    if (!gateway.reconcileNativeTool)
      throw new Error('Native reconciliation is unavailable for this execution');
    return gateway.reconcileNativeTool(id, p, toolCallId, disposition);
  }
  async controlWork(
    id: string,
    p: WorkerPlacement,
    control: import('../../../kernel/execution/contracts.js').WorkerWorkControl,
  ) {
    const gateway = this.target(p);
    if (!gateway.controlWork) throw new Error('Managed work control is unavailable for this execution');
    return gateway.controlWork(id, p, control);
  }
}
