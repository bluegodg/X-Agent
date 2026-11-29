import type {
  ControlReceipt,
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerPlacement,
  WorkerWorkControl,
  ExecutionInput,
} from '../../../kernel/execution/contracts.js';

/** Selects an installed adapter without normalizing or exposing its native configuration. */
export class HarnessRouterGateway implements WorkerGateway {
  private readonly adapters = new Map<string, WorkerGateway>();
  constructor(entries: Record<string, WorkerGateway> | ReadonlyMap<string, WorkerGateway>) {
    for (const [harness, adapter] of entries instanceof Map ? entries : Object.entries(entries)) {
      if (!/^[a-z][a-z0-9_-]*$/.test(harness) || this.adapters.has(harness))
        throw new Error('Invalid or duplicate Harness registration');
      this.adapters.set(harness, adapter);
    }
  }
  harnesses(): string[] {
    return [...this.adapters.keys()];
  }
  private target(placement: WorkerPlacement): WorkerGateway {
    const adapter = this.adapters.get(placement.harness);
    if (!adapter)
      throw Object.assign(new Error(`Harness ${placement.harness} is not installed on this execution node`), {
        code: 'NOT_STARTED',
      });
    return adapter;
  }
  capabilities(placement: WorkerPlacement) {
    return this.target(placement).capabilities(placement);
  }
  async start(spec: AssignmentExecutionSpec) {
    return this.target(spec.placement).start(spec);
  }
  observe(assignmentId: string, placement: WorkerPlacement) {
    return this.target(placement).observe(assignmentId, placement);
  }
  deliverInput(assignmentId: string, placement: WorkerPlacement, input: ExecutionInput) {
    return this.target(placement).deliverInput(assignmentId, placement, input);
  }
  requestStop(assignmentId: string, placement: WorkerPlacement) {
    return this.target(placement).requestStop(assignmentId, placement);
  }
  detach(assignmentId: string, placement: WorkerPlacement) {
    return this.target(placement).detach(assignmentId, placement);
  }
  async pendingEffects(assignmentId: string, placement: WorkerPlacement) {
    return !!(await this.target(placement).pendingEffects?.(assignmentId, placement));
  }
  async reconcileNativeTool(
    assignmentId: string,
    placement: WorkerPlacement,
    toolCallId: string,
    disposition: 'completed' | 'not_executed',
  ) {
    const target = this.target(placement);
    if (target.reconcileNativeTool)
      return target.reconcileNativeTool(assignmentId, placement, toolCallId, disposition);
    return this.unsupported(
      assignmentId,
      `native-reconcile:${toolCallId}`,
      'Native effect reconciliation is not supported by this Harness',
    );
  }
  async controlWork(assignmentId: string, placement: WorkerPlacement, control: WorkerWorkControl) {
    const target = this.target(placement);
    if (target.controlWork) return target.controlWork(assignmentId, placement, control);
    return this.unsupported(
      assignmentId,
      `work-control:${control.workId}:${control.action}`,
      'Managed work control is not supported by this Harness',
    );
  }
  private unsupported(assignmentId: string, command: string, detail: string): ControlReceipt {
    return {
      commandId: `${command}:${assignmentId}`,
      assignmentId,
      stage: 'unsupported',
      scope: 'local_assignment',
      detail,
    };
  }
  async close(): Promise<void> {
    const failures: unknown[] = [];
    for (const target of new Set(this.adapters.values())) {
      try {
        await (target as WorkerGateway & { close?(): Promise<void> }).close?.();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Some Harness adapters could not close');
  }
}
