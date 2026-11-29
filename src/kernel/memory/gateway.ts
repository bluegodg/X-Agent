import type { Principal } from '../shared/ports.js';
import type { MemoryDependencies } from './ports.js';
import { KnowledgeStore } from './knowledge.js';
import {
  asMemoryRef,
  type LearningCandidate,
  type LearningProposal,
  type MemoryDelivery,
  type MemoryFact,
  type MemoryItem,
  type RecallRequest,
  type RecallResult,
} from './types.js';

const stop = new Set([
  'a',
  'an',
  'the',
  'is',
  'are',
  'to',
  'of',
  'in',
  'on',
  'for',
  'and',
  'or',
  'with',
  'this',
  'that',
  'please',
]);
export function factVisible(fact: MemoryFact, audience: string[], internal: boolean): boolean {
  return (
    fact.active &&
    ((internal && fact.internalAccess) || audience.every((id) => fact.allowedRecipients.includes(id)))
  );
}
function marker(content: string): { factId: string; version: number; generationId: string } | undefined {
  try {
    const value = JSON.parse(content) as {
      x_agent_memory?: { factId?: unknown; version?: unknown; generationId?: unknown };
    };
    const m = value.x_agent_memory;
    if (
      m &&
      typeof m.factId === 'string' &&
      typeof m.version === 'number' &&
      typeof m.generationId === 'string'
    )
      return { factId: m.factId, version: m.version, generationId: m.generationId };
  } catch {
    /* Raw derived summaries never become facts. */
  }
  return undefined;
}
export { marker as projectionMarker };

/** MG owns admission and authorized recall. Policy grants come from authenticated application boundaries. */
export class MemoryGateway {
  constructor(
    private readonly deps: MemoryDependencies,
    readonly knowledge: KnowledgeStore,
  ) {}
  submitCandidate(proposal: LearningProposal): LearningCandidate {
    if (!proposal.principal.verified) throw new Error('Verified source principal required');
    if (
      !proposal.key.trim() ||
      proposal.key.length > 128 ||
      !proposal.text.trim() ||
      proposal.text.length > 6000 ||
      !proposal.sourceRefs.length ||
      proposal.sourceRefs.length > 32 ||
      proposal.sourceRefs.some((ref) => !ref || ref.length > 1024)
    )
      throw new Error('Learning requires bounded text and actual source references');
    if (
      proposal.source === 'owner' &&
      (proposal.principal.kind !== 'owner' || proposal.principal.id !== this.deps.identity.ownerId)
    )
      throw new Error('Owner memory instruction identity mismatch');
    const idempotencyKey =
      proposal.idempotencyKey ??
      JSON.stringify([proposal.source, proposal.key, proposal.sourceRefs, proposal.text]);
    const prior = this.deps.repositories.candidates.list().find((c) => c.idempotencyKey === idempotencyKey);
    if (prior) return prior;
    return this.deps.uow.run(() => {
      const candidate: LearningCandidate = {
        id: this.deps.ids.next(),
        revision: 1,
        source: proposal.source,
        key: proposal.key,
        text: proposal.text,
        subjectId: proposal.subjectId ?? this.deps.identity.ownerId,
        evidenceProviderId: proposal.evidenceProviderId ?? proposal.principal.id,
        evidenceKind:
          proposal.source === 'completion'
            ? 'reported-task'
            : (proposal.evidenceKind ??
              (proposal.source === 'acceptance'
                ? 'accepted-task'
                : proposal.source === 'owner'
                  ? 'owner-confirmed'
                  : 'inferred')),
        sourceRefs: [...proposal.sourceRefs],
        purpose: proposal.purpose ?? 'Long-term personal-assistant context',
        allowedRecipients: (proposal.allowedRecipients ?? [this.deps.identity.ownerId]).filter(
          (id) => id !== 'internal',
        ),
        internalAccess: proposal.internalAccess ?? true,
        taskId: proposal.taskId,
        assignmentId: proposal.assignmentId,
        state: 'pending',
        idempotencyKey,
        createdAt: this.deps.clock.now(),
      };
      this.deps.repositories.candidates.save(candidate);
      const confirmedOwner = proposal.source === 'owner' && proposal.explicit === true;
      const confirmedWork = proposal.source === 'acceptance' && proposal.verifiedEvidence === true;
      const recordedCompletion =
        proposal.source === 'completion' &&
        proposal.recordedDelivery === true &&
        proposal.principal.kind === 'agent' &&
        proposal.principal.id === this.deps.identity.agentId;
      if (proposal.authorization.allowRetention && (confirmedOwner || confirmedWork || recordedCompletion))
        return this.accept(candidate, 'Existing retention policy');
      return candidate;
    });
  }
  resolveCandidate(
    id: string,
    principal: Principal,
    decision: 'accept' | 'reject',
    reason = 'Owner decision',
  ): LearningCandidate {
    if (!principal.verified || principal.kind !== 'owner' || principal.id !== this.deps.identity.ownerId)
      throw new Error('Only verified owner may resolve learning');
    return this.deps.uow.run(() => {
      const candidate = this.deps.repositories.candidates.get(id);
      if (!candidate) throw new Error('Learning candidate not found');
      if (candidate.state !== 'pending') return candidate;
      if (decision === 'accept') return this.accept(candidate, reason);
      const next: LearningCandidate = {
        ...candidate,
        revision: (candidate.revision ?? 0) + 1,
        state: 'rejected',
        resolvedAt: this.deps.clock.now(),
        resolution: reason,
      };
      this.deps.repositories.candidates.save(next);
      return next;
    });
  }
  private accept(candidate: LearningCandidate, reason: string): LearningCandidate {
    const fact = this.knowledge.admit(candidate);
    const next: LearningCandidate = {
      ...candidate,
      revision: (candidate.revision ?? 0) + 1,
      state: 'accepted',
      factId: fact.id,
      factVersion: fact.version,
      resolvedAt: this.deps.clock.now(),
      resolution: reason,
    };
    this.deps.repositories.candidates.save(next);
    return next;
  }
  async recall(request: RecallRequest): Promise<RecallResult> {
    if (!request.purpose.trim() || !request.requesterId || !request.executionRecipientId)
      throw new Error('Memory request requires identity and purpose');
    const audience = request.audience?.length
      ? [...new Set(request.audience)].filter((id) => id !== this.deps.identity.agentId)
      : [request.executionRecipientId];
    const internal = !request.audience?.length;
    const external = !internal && audience.some((id) => id !== this.deps.identity.ownerId);
    const authorized =
      request.authorization.allowMemory &&
      (!external || request.authorization.allowExternal) &&
      (internal ||
        audience.every(
          (id) =>
            request.authorization.allowedAudience.includes(id) ||
            request.authorization.allowedPeers.includes(id) ||
            id === this.deps.identity.ownerId,
        ));
    const delivery: MemoryDelivery = {
      id: this.deps.ids.next(),
      revision: 1,
      requesterId: request.requesterId,
      role: request.role,
      taskId: request.taskId,
      assignmentId: request.assignmentId,
      sessionId: request.sessionId,
      executionRecipientId: request.executionRecipientId,
      audience,
      purpose: request.purpose,
      query: request.query,
      authorizationId: request.authorization.id,
      authorizationRevision: request.authorization.revision,
      refs: [],
      status: authorized ? 'prepared' : 'denied',
      degraded: !this.deps.core,
      createdAt: this.deps.clock.now(),
      evidence: [],
    };
    this.deps.repositories.deliveries.save(delivery);
    if (!authorized)
      return { deliveryId: delivery.id, items: [], status: 'denied', degraded: delivery.degraded };
    const facts = this.knowledge.currentFacts().filter((f) => factVisible(f, audience, internal));
    const terms = request.query
      .toLocaleLowerCase()
      .split(/[\s,，。:：;；!?！？]+/)
      .filter((t) => t.length > 1 && !stop.has(t));
    const candidates = new Map<string, { fact: MemoryFact; score: number }>();
    for (const fact of facts) {
      const text = `${fact.key} ${fact.text}`.toLocaleLowerCase();
      const score =
        request.query === '*' || !terms.length
          ? 1
          : terms.filter((term) => text.includes(term)).length + (fact.key.startsWith('preference.') ? 1 : 0);
      if (score) candidates.set(fact.id, { fact, score });
    }
    const generationId = this.knowledge.state().activeGenerationId;
    if (this.deps.core && generationId) {
      try {
        for (const hit of await this.deps.core.search(
          generationId,
          request.query === '*' ? '' : request.query,
        )) {
          const ref = marker(hit.content);
          if (!ref || ref.generationId !== generationId) continue;
          const fact = facts.find((f) => f.id === ref.factId && f.version === ref.version);
          if (fact) candidates.set(fact.id, { fact, score: (candidates.get(fact.id)?.score ?? 0) + 2 });
        }
        this.deps.feedback?.resolve(
          `memory:recall:${request.taskId ?? request.role}`,
          '记忆增强检索已恢复。',
        );
      } catch {
        delivery.degraded = true;
        this.deps.feedback?.report({
          key: `memory:recall:${request.taskId ?? request.role}`,
          source: 'Memory',
          code: 'MEMORY_RECALL_DEGRADED',
          state: 'degraded',
          severity: 'warning',
          taskId: request.taskId,
          assignmentId: request.assignmentId,
          audience: 'owner',
          message: '本次记忆增强检索暂不可用，已改用本地有效事实。',
          impact: '任务可继续，但本次检索覆盖可能减少；没有把后端异常当作“没有记忆”。',
          next: '系统会在后续检索时重试，恢复后更新提示。',
        });
      }
    }
    const items: MemoryItem[] = [...candidates.values()]
      .sort((a, b) => b.score - a.score)
      .flatMap(({ fact }) => {
        const current = this.knowledge.get(fact.id);
        return current && current.version === fact.version && factVisible(current, audience, internal)
          ? [{ key: current.key, text: current.text, ref: asMemoryRef(current) }]
          : [];
      })
      .slice(0, Math.min(Math.max(request.limit ?? 8, 1), 30));
    delivery.refs = items.map((i) => i.ref);
    delivery.revision = 2;
    this.deps.repositories.deliveries.save(delivery);
    return { deliveryId: delivery.id, items, status: 'prepared', degraded: delivery.degraded };
  }
}
