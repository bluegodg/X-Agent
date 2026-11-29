import type { Principal } from '../shared/ports.js';
import type { MemoryDependencies } from './ports.js';
import { asMemoryRef, type LearningCandidate, type MemoryFact, type MemoryState } from './types.js';

/** ML owns effective assertions and immutable versions, never Task or native Session state. */
export class KnowledgeStore {
  private changed?: (current: MemoryFact, previous?: MemoryFact) => void;
  constructor(private readonly deps: MemoryDependencies) {}

  onChanged(handler: (current: MemoryFact, previous?: MemoryFact) => void): void {
    this.changed = handler;
  }
  state(): MemoryState {
    return (
      this.deps.repositories.state.get('memory') ?? {
        id: 'memory',
        revision: 0,
        sourceRevision: 0,
        rebuildRequested: false,
      }
    );
  }
  currentFacts(includeInactive = false): MemoryFact[] {
    return this.deps.repositories.facts
      .list()
      .filter(
        (f) =>
          f.ownerId === this.deps.identity.ownerId &&
          f.agentId === this.deps.identity.agentId &&
          (includeInactive || f.active),
      );
  }
  get(id: string): MemoryFact | undefined {
    return this.deps.repositories.facts.get(id);
  }
  versions(id: string): MemoryFact[] {
    return this.deps.repositories.versions
      .list()
      .map((v) => v.fact)
      .filter((f) => f.id === id);
  }
  /** Historical content updates remain traceable; revocation or narrowed visibility retires older use. */
  referenceUsable(ref: { id: string; version: number }): boolean {
    const current = this.get(ref.id);
    if (!current?.active || !this.versions(ref.id).some((fact) => fact.version === ref.version)) return false;
    return !this.deps.repositories.invalidations
      .list()
      .some(
        (item) => item.factId === ref.id && item.invalidatedVersion >= ref.version && item.kind !== 'update',
      );
  }

  /** Called only after MG resolved admission; its surrounding UoW also commits candidate and projection. */
  admit(candidate: LearningCandidate): MemoryFact {
    const previous = this.currentFacts(true).find((f) => f.key === candidate.key);
    const at = this.deps.clock.now();
    const fact: MemoryFact = {
      id: previous?.id ?? this.deps.ids.next(),
      revision: (previous?.revision ?? 0) + 1,
      key: candidate.key,
      text: candidate.text,
      version: (previous?.version ?? 0) + 1,
      ownerId: this.deps.identity.ownerId,
      agentId: this.deps.identity.agentId,
      subjectId: candidate.subjectId,
      evidenceProviderId: candidate.evidenceProviderId,
      evidenceKind: candidate.evidenceKind,
      sourceRefs: [...candidate.sourceRefs],
      allowedRecipients: [...candidate.allowedRecipients],
      internalAccess: candidate.internalAccess,
      active: true,
      createdAt: previous?.createdAt ?? at,
      updatedAt: at,
    };
    this.save(fact, previous);
    return fact;
  }
  forget(key: string, principal: Principal): MemoryFact {
    if (!principal.verified || principal.kind !== 'owner' || principal.id !== this.deps.identity.ownerId)
      throw new Error('Verified owner required');
    return this.deps.uow.run(() => {
      const previous = this.currentFacts(true).find((f) => f.key === key);
      if (!previous) throw new Error('Memory fact not found');
      if (!previous.active) return previous;
      const fact = {
        ...previous,
        revision: (previous.revision ?? 0) + 1,
        version: previous.version + 1,
        active: false,
        text: '',
        updatedAt: this.deps.clock.now(),
      };
      this.save(fact, previous);
      return fact;
    });
  }
  private save(fact: MemoryFact, previous?: MemoryFact): void {
    this.deps.repositories.facts.save(fact);
    this.deps.repositories.versions.save({ id: `${fact.id}@${fact.version}`, fact });
    const state = this.state();
    this.deps.repositories.state.save({
      ...state,
      revision: (state.revision ?? 0) + 1,
      sourceRevision: state.sourceRevision + 1,
      rebuildRequested: state.rebuildRequested || !!previous,
    });
    if (previous) {
      const deliveries = this.deps.repositories.deliveries
        .list()
        .filter((d) => d.refs.some((ref) => ref.id === previous.id && ref.version === previous.version));
      this.deps.repositories.invalidations.save({
        id: this.deps.ids.next(),
        kind: !fact.active
          ? 'withdrawal'
          : (previous.internalAccess && !fact.internalAccess) ||
              previous.allowedRecipients.some((id) => !fact.allowedRecipients.includes(id))
            ? 'restriction'
            : 'update',
        factId: previous.id,
        invalidatedVersion: previous.version,
        affectedAssignmentIds: [
          ...new Set(deliveries.flatMap((d) => (d.assignmentId ? [d.assignmentId] : []))),
        ],
        affectedSessionIds: [...new Set(deliveries.flatMap((d) => (d.sessionId ? [d.sessionId] : [])))],
        createdAt: this.deps.clock.now(),
      });
    }
    this.changed?.(fact, previous);
  }
  ref(id: string) {
    const fact = this.get(id);
    if (!fact?.active) throw new Error('Memory is inactive');
    return asMemoryRef(fact);
  }
}
