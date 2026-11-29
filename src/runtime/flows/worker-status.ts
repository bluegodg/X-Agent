import type { ExecutionService } from '../../kernel/execution/service.js';
import type { WorkerStatusFilter } from '../../kernel/decision/index.js';
import type { TaskService } from '../../kernel/tasks/index.js';
import type { TaskStatus } from '../../kernel/tasks/types.js';

const closed = new Set<TaskStatus>(['completed', 'transferred', 'failed', 'cancelled']);

/** Owner-only overview of logical Workers and their current or last Assignment. Read on demand. */
export function readWorkerStatus(execution: ExecutionService, tasks: TaskService, filter: WorkerStatusFilter = {}) {
  const matching = tasks.list().filter(task =>
    (!filter.taskId || task.id === filter.taskId) && (!filter.workerId || task.workerId === filter.workerId))
    .sort((left, right) => Number(closed.has(left.status)) - Number(closed.has(right.status)) ||
      right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
  const taskStatusCounts: Partial<Record<TaskStatus, number>> = {};
  for (const task of matching) taskStatusCounts[task.status] = (taskStatusCounts[task.status] ?? 0) + 1;
  const offset = Math.max(0, Math.floor(filter.offset ?? 0));
  const limit = Math.max(1, Math.min(20, Math.floor(filter.limit ?? 10)));
  const nodes = new Map(execution.listNodes().map(node => [node.id, node]));
  const workers = matching.slice(offset, offset + limit).map(task => {
    const assignment = task.currentAssignmentId ? tasks.assignment(task.currentAssignmentId) : undefined;
    const observed = task.currentAssignmentId ? execution.executionForAssignment(task.currentAssignmentId) : undefined;
    const nodeId = observed?.placement.nodeId ?? assignment?.nodeId ?? task.preferredNodeId;
    const node = nodeId && nodes.get(nodeId);
    return {
      workerId: task.workerId, taskId: task.id, title: task.title, taskStatus: task.status,
      preferredHarness: task.preferredHarness,
      assignment: assignment && { id: assignment.id, state: assignment.state, epoch: assignment.epoch },
      node: nodeId && { id: nodeId, online: node ? execution.online(nodeId) : undefined, lastSeenAt: node ? node.lastSeenAt : undefined },
      execution: observed && {
        state: observed.state, loopState: observed.loopState, harness: observed.placement.harness,
        nodeId: observed.placement.nodeId, updatedAt: observed.updatedAt,
        session: observed.session && {
          kind: observed.session.kind, generation: observed.session.contextGeneration, ref: observed.session.opaqueRef,
        },
        lastNativeSample: observed.sessionStatus && {
          ...observed.sessionStatus.values, sampledAt: observed.sessionStatus.sampledAt,
        },
      },
    };
  });
  return {
    checkedAt: new Date().toISOString(), total: matching.length, taskStatusCounts, workers,
    nextOffset: offset + workers.length < matching.length ? offset + workers.length : null,
  };
}
