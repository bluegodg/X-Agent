import { createHash } from 'node:crypto';
import type { ExecutionSource } from '../../kernel/execution/contracts.js';
import type { Entity, EvidenceRef, Repository, SourceRef } from '../../kernel/shared/ports.js';

export interface SourceEvidence extends Entity {
  taskId: string;
  assignmentId: string;
  resource: string;
  nodeId: string;
  text: string;
  contentHash: string;
  sourceRef: SourceRef;
}
/** Evidence emitted by the controlled read adapter, never by an LLM-authored report field. */
export class SourceEvidenceStore {
  constructor(private records: Repository<SourceEvidence>) {}
  async put(taskId: string, assignmentId: string, source: ExecutionSource): Promise<EvidenceRef> {
    const contentHash = createHash('sha256').update(source.text).digest('hex');
    if (contentHash !== source.contentHash || Buffer.byteLength(source.text) > 1_000_000)
      throw new Error('Source evidence hash or size is invalid');
    const id = createHash('sha256')
      .update(JSON.stringify([taskId, assignmentId, source.nodeId, source.resource, contentHash]))
      .digest('hex');
    const previous = this.records.get(id);
    if (!previous)
      this.records.save({
        id,
        taskId,
        assignmentId,
        resource: source.resource,
        nodeId: source.nodeId,
        text: source.text,
        contentHash,
        sourceRef: {
          id,
          actorId: source.nodeId,
          occurredAt: new Date().toISOString(),
          kind: `controlled-read:${source.resource}`,
        },
      });
    return { id, kind: 'source', sourceId: source.id };
  }
  read(taskId: string, refs: EvidenceRef[]) {
    return refs.flatMap((ref) => {
      if (ref.kind !== 'source') return [];
      const source = this.records.get(ref.id);
      if (!source || source.taskId !== taskId) return [];
      if (createHash('sha256').update(source.text).digest('hex') !== source.contentHash)
        throw new Error('Persisted source evidence changed');
      return [{ id: source.id, text: source.text, sourceRef: source.sourceRef }];
    });
  }
}
