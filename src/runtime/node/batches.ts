import type { AssignmentExecutionSpec, WorkerObservation } from '../../kernel/execution/contracts.js';
import { MAX_REPORT_ARTIFACTS } from '../../kernel/execution/contracts.js';
import type { NodeCommandReceipt } from '../adapters/execution/node-broker.js';

export const NODE_EVENT_BATCH_BYTES = 4_000_000;
export const NODE_EVENT_BATCH_COUNT = 100;
/** Selects only acknowledged wire facts. Full originals remain in the node's durable journal. */
export function packNodeEvents(
  observations: WorkerObservation[],
  receipts: NodeCommandReceipt[],
  specForAssignment: (assignmentId: string) => AssignmentExecutionSpec | undefined,
) {
  const batch: { observations: WorkerObservation[]; receipts: NodeCommandReceipt[] } = {
    observations: [],
    receipts: [],
  };
  const originals: WorkerObservation[] = [];
  let bytes = 1024;
  for (const original of receipts) {
    if (batch.receipts.length >= NODE_EVENT_BATCH_COUNT) break;
    let receipt = original;
    let size = Buffer.byteLength(JSON.stringify(receipt));
    if (size > NODE_EVENT_BATCH_BYTES - 1024) {
      receipt = {
        commandId: original.commandId,
        assignmentId: original.assignmentId,
        stage:
          original.result &&
          typeof original.result === 'object' &&
          ('work' in original.result || 'observation' in original.result)
            ? 'accepted'
            : original.stage,
        scope: original.scope,
        effectState: original.effectState,
        state: original.state?.slice(0, 200),
        error:
          'Node result exceeds the bounded control transport; the full receipt is retained in the local journal',
        detail: 'The original command outcome is retained locally; this response does not authorize replay',
      };
      size = Buffer.byteLength(JSON.stringify(receipt));
    }
    if (bytes + size > NODE_EVENT_BATCH_BYTES) break;
    batch.receipts.push(receipt);
    bytes += size;
  }
  for (const original of observations) {
    if (batch.observations.length >= NODE_EVENT_BATCH_COUNT) break;
    let observation = original;
    let size = Buffer.byteLength(JSON.stringify(observation));
    const oversizedReport = (original.report?.artifacts.length ?? 0) > MAX_REPORT_ARTIFACTS ||
      original.events.some(event => (event.report?.artifacts.length ?? 0) > MAX_REPORT_ARTIFACTS);
    if (size > NODE_EVENT_BATCH_BYTES - 1024 || original.events.length > 1000 || oversizedReport) {
      const spec = specForAssignment(original.assignmentId);
      if (!spec) continue;
      const question =
        'The execution observation exceeds the bounded control transport. Full source and execution facts are retained in the node journal; inspect or divide the material before accepting this result.';
      observation = {
        assignmentId: original.assignmentId,
        state: ['running', 'starting', 'unknown'].includes(original.state) ? 'unknown' : 'failed',
        session: original.session,
        workspace: original.workspace,
        workspaceFiles: original.workspaceFiles,
        events: [],
        nativeEffects: original.nativeEffects ?? original.report?.nativeEffects,
        inputs: original.inputs ?? original.report?.inputs,
        work: (original.work ?? original.report?.work)?.map((work) => ({ ...work, result: undefined })),
        observedAt: original.observedAt,
        report: {
          assignmentId: spec.assignmentId,
          epoch: spec.epoch,
          outcome: 'paused',
          text: question,
          artifacts: [],
          issue: {
            id: `transport-limit:${spec.assignmentId}`,
            kind: 'needs_decision',
            question,
            sourceRefs: [],
          },
          error: `Native state was ${original.state}; full observation retained locally`,
        },
      };
      size = Buffer.byteLength(JSON.stringify(observation));
      if (size > NODE_EVENT_BATCH_BYTES - 1024) {
        // Never turn omitted execution facts into a completed/stopped assertion.
        // The pause is delivered; full immutable facts remain in the node journal.
        observation = { ...observation, nativeEffects: undefined, inputs: undefined, work: undefined, workspaceFiles: undefined };
        size = Buffer.byteLength(JSON.stringify(observation));
      }
    }
    if (bytes + size > NODE_EVENT_BATCH_BYTES) break;
    batch.observations.push(observation);
    originals.push(original);
    bytes += size;
  }
  return { ...batch, originals };
}
