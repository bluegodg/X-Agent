import { REASSIGNED_WORK_CONTEXT, visibleWorkerStartContext } from '../../adapters/harness/input-content.js';
import type { AssignmentExecutionSpec, RecoveryPackage } from '../../kernel/execution/contracts.js';
import { sourceInputForWorker } from '../../kernel/execution/worker-input.js';

export const externalTaskRequestPurpose = 'Delegate task to external Worker';

/** The external adapter owns this serialized dispatch. The text inside each input remains opaque. */
export function externalWorkerRequestText(taskId: string, text: string): string {
  const request = JSON.parse(text) as Partial<
    Pick<AssignmentExecutionSpec, 'criteria' | 'memory' | 'inputs'>
  > & {
    recovery?: Partial<RecoveryPackage>;
  };
  const original = request.inputs ?? [];
  const known = new Set(original.map((input) => input.id));
  const inputs = [
    ...original,
    ...(request.recovery?.inputs ?? []).filter((input) => !known.has(input.id)),
  ].map((record) => {
    const input = sourceInputForWorker(taskId, record);
    return {
      ...(input.role === 'reference' ? { context: true } : {}),
      ...((input.routeRevision ?? 1) > 1 && input.role !== 'reference'
        ? { routingContext: REASSIGNED_WORK_CONTEXT }
        : {}),
      ...(input.returnedRemainder && input.role !== 'reference'
        ? { returnedRemainder: input.returnedRemainder }
        : {}),
      text: input.text,
    };
  });
  const materials = visibleWorkerStartContext({
    criteria: request.criteria ?? request.recovery?.criteria,
    memory: request.memory ?? request.recovery?.memory,
    recovery: request.recovery,
  });
  const [only] = inputs;
  if (inputs.length === 1 && only && Object.keys(only).length === 1 && !Object.keys(materials).length)
    return only.text;
  return JSON.stringify({ inputs, ...materials });
}
