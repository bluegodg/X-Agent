import type { AssignmentExecution, AssignmentExecutionSpec } from '../../kernel/execution/contracts.js';
import type { ExecutionService } from '../../kernel/execution/index.js';
import type { Task, TaskService } from '../../kernel/tasks/index.js';
import type { UnitOfWork, AuthorizationScope } from '../../kernel/shared/ports.js';

export class ModelContextStaleError extends Error {
  readonly code = 'MODEL_CONTEXT_STALE';
  readonly statusCode = 409;
}
export interface ModelBoundaryOptions {
  tasks: TaskService;
  execution: ExecutionService;
  uow: UnitOfWork;
  currentMemory(id: string): { active: boolean; version: number } | undefined;
  contextAuthorized(assignmentId: string): boolean;
  executionAllowed(spec: AssignmentExecutionSpec, authorization: AuthorizationScope): boolean;
}

function isCurrentAssignment(task: Task, spec: AssignmentExecutionSpec) {
  return task.currentAssignmentId === spec.assignmentId && task.assignmentEpoch === spec.epoch;
}

function canExecute(task: Task, spec: AssignmentExecutionSpec, execution: AssignmentExecution) {
  return (
    task.workerId === spec.workerId &&
    execution.id === spec.assignmentId &&
    execution.epoch === spec.epoch &&
    ['starting', 'running', 'unknown'].includes(execution.state) &&
    !['completed', 'transferred', 'failed', 'cancelled', 'cancel_requested', 'idle', 'waiting_input', 'waiting_decision'].includes(task.status)
  );
}

export class ModelBoundary {
  constructor(private readonly options: ModelBoundaryOptions) {}

  active(spec: AssignmentExecutionSpec): boolean {
    const task = this.options.tasks.get(spec.taskId);
    const execution = this.options.execution.getExecution(spec.assignmentId);
    return (
      isCurrentAssignment(task, spec) &&
      canExecute(task, spec, execution) &&
      !execution.contextInvalidated &&
      task.executionContextFence?.assignmentId !== execution.id &&
      this.options.executionAllowed(spec, task.authorization)
    );
  }

  admit(spec: AssignmentExecutionSpec): void {
    const o = this.options;
    const rejected = o.uow.run(() => {
      const task = o.tasks.get(spec.taskId);
      const dispatchExecution = o.execution.getExecution(spec.assignmentId);
      const grant = task.authorization.nativeAgent;
      const current = isCurrentAssignment(task, spec);
      // A queued followup waits for this ready dispatch to leave the native Session.
      // Its closing model response still uses this dispatch's original authorization and memory checks.
      const finishingReady =
        !current &&
        task.status === 'queued' &&
        task.assignmentEpoch === spec.epoch + 1 &&
        o.tasks
          .assignments(task.id)
          .some((item) => item.id === spec.assignmentId && item.state === 'closed' && !!item.readyReplyId);
      if (
        !o.executionAllowed(spec, task.authorization) ||
        (!current && !finishingReady) ||
        !canExecute(task, spec, dispatchExecution) ||
        dispatchExecution.taskId !== task.id ||
        dispatchExecution.placement.harness !== spec.placement.harness ||
        (grant &&
          ((grant.harness ?? 'pi') !== dispatchExecution.placement.harness ||
            grant.profileId !==
              (dispatchExecution.spec.agentProfileId ??
                dispatchExecution.spec.authorization.nativeAgent?.profileId ??
                'default') ||
            (grant.revision &&
              dispatchExecution.spec.agentProfileRevision &&
              grant.revision !== dispatchExecution.spec.agentProfileRevision))) ||
        dispatchExecution.supersededBy
      )
        return new ModelContextStaleError(
          'The execution is no longer admitted to start another model request',
        );
      const refs = o.execution.memoryReferences(dispatchExecution.id);
      const stale = refs.filter((ref) => {
        const current = o.currentMemory(ref.id);
        return !current?.active;
      });
      const denied = refs.length > 0 && !o.contextAuthorized(dispatchExecution.id);
      if (
        stale.length ||
        denied ||
        dispatchExecution.contextInvalidated ||
        task.executionContextFence?.assignmentId === dispatchExecution.id
      ) {
        const affected = stale.length
          ? o.execution.fenceMemory(stale)
          : o.execution.fenceAssignmentContext(dispatchExecution.id);
        for (const id of new Set([...affected, dispatchExecution.id])) {
          const fenced = o.execution.getExecution(id);
          o.tasks.fenceExecutionContext(
            fenced.taskId,
            fenced.id,
            'Previously supplied memory changed or its current use is no longer authorized',
          );
        }
        return new ModelContextStaleError(
          'Previously supplied memory must be refreshed in a new execution context before another model request',
        );
      }
      return undefined;
    });
    // Keep the fence committed when admission fails. Never await stopping this SDK from its own hook.
    if (rejected) throw rejected;
  }
}
