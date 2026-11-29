import type {
  AssignmentExecution,
  InputConsumptionReceipt,
  NativeEffect,
  SessionLocator,
  WorkerWorkRecord,
} from './contracts.js';

export const terminalWorkStates = new Set<WorkerWorkRecord['state']>(['completed', 'failed', 'stopped']);
export const isTerminalWork = (work: WorkerWorkRecord): boolean => terminalWorkStates.has(work.state);
const unreadResult = (work: WorkerWorkRecord): boolean =>
  !!work.resultWake && ['pending', 'queued'].includes(work.resultWake.stage);
/** Handed-off work is no longer owned by this parent loop; unknown effects remain a separate fence. */
export const blocksWorkCompletion = (work: WorkerWorkRecord): boolean =>
  work.attachment !== 'handed_off' && (!isTerminalWork(work) || unreadResult(work));
export const blocksWorkContinuation = (work: WorkerWorkRecord): boolean => !isTerminalWork(work);
/** Stopping a parent must account for every child, including handed-off ones. */
export const blocksWorkStop = (work: WorkerWorkRecord): boolean => !isTerminalWork(work);

export function sameSession(left: SessionLocator, right: SessionLocator): boolean {
  return (
    left.kind === right.kind &&
    left.nodeId === right.nodeId &&
    left.harness === right.harness &&
    left.opaqueRef === right.opaqueRef &&
    left.contextGeneration === right.contextGeneration
  );
}
function binding(
  execution: AssignmentExecution,
  value: { taskId: string; assignmentId: string; epoch: number },
): void {
  if (
    value.taskId !== execution.taskId ||
    value.assignmentId !== execution.id ||
    value.epoch !== execution.epoch
  )
    throw new Error('Execution fact does not belong to its original Assignment');
}
function sessionBinding(execution: AssignmentExecution, session?: SessionLocator): void {
  if (!session) return;
  const actual = execution.session ?? execution.spec.session;
  if (
    session.nodeId !== execution.placement.nodeId ||
    session.harness !== execution.placement.harness ||
    (actual && !sameSession(actual, session))
  )
    throw new Error('Execution fact belongs to another native Session');
}
const inputRank = { queued: 0, read: 1, covered: 2 };

export function mergeInputReceipts(
  execution: AssignmentExecution,
  incoming: InputConsumptionReceipt[],
): {
  values: InputConsumptionReceipt[];
  changed: InputConsumptionReceipt[];
} {
  const values = new Map((execution.inputs ?? []).map((receipt) => [receipt.inputId, receipt]));
  const changed: InputConsumptionReceipt[] = [];
  for (const receipt of incoming) {
    binding(execution, receipt);
    sessionBinding(execution, receipt.session);
    if (
      !receipt.id?.trim() ||
      !receipt.inputId?.trim() ||
      !Object.hasOwn(inputRank, receipt.stage) ||
      !Number.isFinite(Date.parse(receipt.at))
    )
      throw new Error('Invalid native input consumption receipt');
    if (receipt.stage !== 'queued' && !receipt.nativeMessageId?.trim())
      throw new Error('Native input consumption requires a stable native message identity');
    if (
      receipt.stage === 'covered' &&
      (!receipt.coveredByEntryId?.trim() || (receipt.evidence && receipt.evidence !== 'turn_end'))
    )
      throw new Error('Covered input requires a model-turn coverage fact');
    const previous = values.get(receipt.inputId);
    if ([...values.values()].some((known) => known.id === receipt.id && known.inputId !== receipt.inputId))
      throw new Error('Input receipt ID is already bound to another input');
    if (previous) {
      if (
        (previous.nativeMessageId &&
          receipt.nativeMessageId &&
          previous.nativeMessageId !== receipt.nativeMessageId) ||
        (previous.nativeEntryId &&
          receipt.nativeEntryId &&
          previous.nativeEntryId !== receipt.nativeEntryId) ||
        (previous.coveredByEntryId &&
          receipt.coveredByEntryId &&
          previous.coveredByEntryId !== receipt.coveredByEntryId) ||
        (previous.session && receipt.session && !sameSession(previous.session, receipt.session)) ||
        (previous.delivery &&
          receipt.delivery &&
          JSON.stringify(previous.delivery) !== JSON.stringify(receipt.delivery))
      )
        throw new Error('Native input receipt conflicts with its original message or Session');
      if (inputRank[receipt.stage] <= inputRank[previous.stage]) continue;
    }
    const next = { ...previous, ...receipt };
    values.set(receipt.inputId, next);
    changed.push(next);
  }
  return { values: [...values.values()], changed };
}

export function mergeNativeEffects(previous: NativeEffect[], incoming: NativeEffect[]): NativeEffect[] {
  const rank = { started: 0, unknown: 1, result: 2 };
  const values = new Map(previous.map((effect) => [effect.toolCallId, effect]));
  for (const effect of incoming) {
    const known = values.get(effect.toolCallId);
    if (known && (known.toolName !== effect.toolName || known.effect !== effect.effect))
      throw new Error('Native tool observation conflicts with its original identity');
    if (!known || rank[effect.state] >= rank[known.state])
      values.set(effect.toolCallId, { ...known, ...effect });
  }
  return [...values.values()];
}

const wakeRank = { pending: 0, queued: 1, withdrawn: 2, read: 3 };
export function mergeWorkRecords(
  execution: AssignmentExecution,
  incoming: WorkerWorkRecord[],
): {
  values: WorkerWorkRecord[];
  changed: WorkerWorkRecord[];
} {
  const values = new Map((execution.work ?? []).map((work) => [work.id, work]));
  const changed: WorkerWorkRecord[] = [];
  for (const work of incoming) {
    binding(execution, work);
    sessionBinding(execution, work.session);
    if (
      !work.id?.trim() ||
      !['job', 'subagent'].includes(work.kind) ||
      !['active', 'stopping', 'completed', 'failed', 'stopped', 'unknown'].includes(work.state) ||
      !Number.isFinite(Date.parse(work.updatedAt)) ||
      (work.workerId && work.workerId !== execution.workerId) ||
      (work.result?.text?.length ?? 0) > 200_000 ||
      (work.result?.error?.length ?? 0) > 200_000 ||
      (work.attachment && !['attached', 'handed_off'].includes(work.attachment)) ||
      (work.resultWake &&
        (!Object.hasOwn(wakeRank, work.resultWake.stage) ||
          (work.resultWake.generation !== undefined &&
            (!Number.isSafeInteger(work.resultWake.generation) || work.resultWake.generation < 0))))
    )
      throw new Error('Invalid managed work observation');
    const previous = values.get(work.id);
    if (previous) {
      if (
        previous.kind !== work.kind ||
        (previous.ownerId && work.ownerId && previous.ownerId !== work.ownerId) ||
        (previous.parentId && work.parentId && previous.parentId !== work.parentId) ||
        (previous.deliveryId && work.deliveryId && previous.deliveryId !== work.deliveryId)
      )
        throw new Error('Managed work identity conflicts with its original owner');
      if (Date.parse(work.updatedAt) < Date.parse(previous.updatedAt)) continue;
      if (isTerminalWork(previous) && !isTerminalWork(work)) continue;
      if (isTerminalWork(previous) && isTerminalWork(work) && previous.state !== work.state)
        throw new Error('Managed work terminal outcome conflicts with its recorded result');
      if (
        isTerminalWork(previous) &&
        previous.result &&
        work.result &&
        JSON.stringify(previous.result) !== JSON.stringify(work.result)
      )
        throw new Error('Managed work result conflicts with its recorded result');
      if (
        previous.resultWake?.inputId &&
        work.resultWake?.inputId &&
        previous.resultWake.inputId !== work.resultWake.inputId
      )
        throw new Error('Managed work result was rebound to another input');
    }
    const oldWake = previous?.resultWake;
    const oldGeneration = oldWake?.generation ?? 0;
    const newGeneration = work.resultWake?.generation ?? 0;
    if (
      oldWake?.nativeMessageId &&
      work.resultWake?.nativeMessageId &&
      newGeneration === oldGeneration &&
      oldWake.nativeMessageId !== work.resultWake.nativeMessageId
    )
      throw new Error('Managed work wake conflicts with its original native message');
    const newWake = work.resultWake;
    const wake =
      oldWake &&
      (!newWake ||
        newGeneration < oldGeneration ||
        (newGeneration === oldGeneration && wakeRank[newWake.stage] < wakeRank[oldWake.stage]))
        ? oldWake
        : newWake;
    const next: WorkerWorkRecord = {
      ...previous,
      ...work,
      result: work.result ?? previous?.result,
      resultWake: wake
        ? newGeneration > oldGeneration && wake === newWake
          ? { ...wake }
          : { ...oldWake, ...wake }
        : undefined,
    };
    if (JSON.stringify(previous) === JSON.stringify(next)) continue;
    values.set(work.id, next);
    changed.push(next);
  }
  return { values: [...values.values()], changed };
}
