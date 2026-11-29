import { isWorkerTool } from './worker-tool-evidence.js';
import assert from 'node:assert/strict';

interface WorkEvidence {
  id: string;
  taskId: string;

  assignmentId: string;
  state: string;
  deliveryId?: string;
  result?: { text?: string; error?: string };
  resultWake?: { stage: string };
}
interface InputEvidence {
  inputId: string;
  assignmentId: string;
  stage: string;
}
export interface NativeEvidenceEntry {
  id?: string;
  message?: {
    role?: string;
    toolName?: string;
    toolCallId?: string;
    isError?: boolean;
    content?: unknown[];
  };
}
export interface ManagedPresentationEvidence {
  workId: string;
  channel: 'wake' | 'native-tool' | 'inline-tool';
  nativeEntryId?: string;
}
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Verification only: presentation is an actual wake OR the same captured result returned by a native tool. */
export function verifyManagedResultPresentation(
  work: WorkEvidence,
  receipts: InputEvidence[],
  registry: WorkEvidence & { resultDelivery?: string },
  history: NativeEvidenceEntry[],
): ManagedPresentationEvidence {
  assert(['completed', 'failed', 'stopped'].includes(work.state), 'Work must have an actual terminal result');
  assert(work.result, 'A presentation requires the captured work result');
  assert(work.deliveryId, 'Managed work must retain its stable result delivery identity');
  assert.equal(registry.id, work.id);
  assert.equal(registry.assignmentId, work.assignmentId);
  if (
    work.resultWake?.stage === 'read' &&
    receipts.some(
      (receipt) =>
        receipt.assignmentId === work.assignmentId &&
        receipt.inputId === work.deliveryId &&
        receipt.stage === 'covered',
    )
  )
    return { workId: work.id, channel: 'wake' };

  const calls = new Map<string, { name: string; arguments?: Record<string, unknown> }>();
  for (const [index, entry] of history.entries()) {
    const message = entry.message;
    if (message?.role === 'assistant')
      for (const raw of message.content ?? []) {
        const block = object(raw);
        if (block?.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string')
          calls.set(block.id, { name: block.name, arguments: object(block.arguments) });
      }
    if (message?.role !== 'toolResult' || message.isError || !message.toolCallId) continue;
    const call = calls.get(message.toolCallId);
    if (!call || call.name !== message.toolName) continue;
    if (!['run_job', 'read_work', 'list_work'].some((name) => isWorkerTool(call.name, name))) continue;
    const inline = isWorkerTool(call.name, 'run_job');
    if (
      inline
        ? registry.resultDelivery !== 'inline' || work.resultWake?.stage !== 'withdrawn'
        : work.resultWake?.stage !== 'read'
    )
      continue;
    if (isWorkerTool(call.name, 'read_work') && call.arguments?.workId !== undefined && call.arguments.workId !== work.id)
      continue;
    const text = (message.content ?? [])
      .flatMap((raw) => {
        const block = object(raw);
        return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
      })
      .join('\n');
    let returned: unknown;
    try {
      returned = JSON.parse(text);
    } catch {
      continue;
    }
    const candidates = inline
      ? object(returned)?.background === false
        ? [object(returned)?.work]
        : []
      : Array.isArray(returned)
        ? returned
        : [returned];
    const sameResult = candidates.some((candidate) => {
      const actual = object(candidate);
      const result = object(actual?.result);
      return (
        actual?.id === work.id &&
        actual.taskId === work.taskId &&
        actual.assignmentId === work.assignmentId &&
        actual.state === work.state &&
        result &&
        result.text === work.result?.text &&
        result.error === work.result?.error
      );
    });
    // A later actual assistant entry establishes that this was returned before a subsequent model response.
    if (sameResult && history.slice(index + 1).some((next) => next.message?.role === 'assistant'))
      return {
        workId: work.id,
        channel: inline ? 'inline-tool' : 'native-tool',
        nativeEntryId: entry.id,
      };
  }
  assert.fail(
    `Managed result ${work.id} has no verified native presentation; wake=${work.resultWake?.stage}`,
  );
}
