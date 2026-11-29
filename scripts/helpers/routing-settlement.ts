import type { Information, InformationRouting } from '../../src/kernel/information/types.js';
import type { Operation } from '../../src/kernel/operations/types.js';
import type { Task, TaskResult } from '../../src/kernel/tasks/types.js';

const terminal = new Set(['completed', 'transferred', 'cancelled', 'failed']);

export function routingStepSettled(
  informationId: string,
  facts: { information: Information[]; routing: InformationRouting[]; tasks: { task: Task }[] },
  operations: () => Operation[],
  resultForReply: (taskId: string, assignmentId: string, replyId: string) => TaskResult | undefined,
): boolean {
  const initial = facts.information.find((info) => info.id === informationId);
  if (!initial) return false;
  if (['ignored', 'deferred', 'clarify'].includes(initial.status)) return true;
  if (!facts.tasks.length || facts.information.some((info) => info.status === 'received')) return false;

  const returned = facts.routing.filter(
    (route) => route.role === 'work' && route.state === 'returned' && !route.handback?.remainderText,
  );
  let tasks = facts.tasks;
  if (returned.length) {
    const deliveries = operations();
    for (const info of facts.information.filter((item) =>
      returned.some((route) => route.informationId === item.id),
    )) {
      const handled = facts.routing.find(
        (route) =>
          route.informationId === info.id &&
          route.role === 'work' &&
          route.state === 'handled' &&
          route.taskId === info.taskId &&
          route.revision === info.routeRevision,
      );
      const inputId = handled?.inputId;
      if (
        !inputId ||
        !deliveries.some(
          (op) =>
            op.kind === 'notification.publish' &&
            op.state === 'acknowledged' &&
            op.payload.taskId === info.taskId &&
            op.payload.completionSource === 'worker' &&
            !!op.payload.assignmentId &&
            !!op.payload.replyId &&
            (op.payload.sourceInputId === inputId ||
              resultForReply(
                op.payload.taskId,
                op.payload.assignmentId,
                op.payload.replyId,
              )?.handledInputIds?.includes(inputId)),
        )
      )
        return false;
    }
    // A former handler can stay idle. Keep waiting for any work it still owns in this step.
    tasks = tasks.filter(
      ({ task }) =>
        facts.information.some((info) => info.taskId === task.id) ||
        !returned.some((route) => route.taskId === task.id),
    );
  }
  if (
    tasks.some(({ task }) =>
      ['waiting_input', 'waiting_decision', 'waiting_device', 'recoverable'].includes(task.status),
    )
  )
    return true;
  return tasks.every(({ task }) => terminal.has(task.status));
}
