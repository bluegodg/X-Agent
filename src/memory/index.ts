import { createHash, randomUUID } from 'node:crypto';
import { TencentMemoryCoreAdapter } from './tencent.js';
import type {
  MemoryDelivery,
  MemoryDeliveryStatus,
  MemoryFact,
  MemoryInvalidation,
  MemoryItem,
  MemoryPersistence,
  MemoryProjection,
  MemoryRequest,
  MemoryUsage,
} from './types.js';

export * from './types.js';
export { TencentMemoryCoreAdapter } from './tencent.js';
export type { TencentMemoryCoreConfig } from './tencent.js';

const FACTS = 'memory_facts';
const VERSIONS = 'memory_versions';
const USAGE = 'memory_usage';
const PROJECTIONS = 'memory_projections';
const INVALIDATIONS = 'memory_invalidations';
const now = () => new Date().toISOString();

export interface MemoryCoordinatorOptions {
  store: MemoryPersistence;
  ownerId: string;
  logicalAgentId: string;
  core?: TencentMemoryCoreAdapter;
}

export interface LearnMemoryInput {
  actorId: string;
  key: string;
  text: string;
  sourceRef: string;
  subjectId?: string;
  evidenceProviderId?: string;
  evidenceKind?: MemoryFact['evidenceKind'];
  allowedRecipients?: string[];
}

function item(fact: MemoryFact): MemoryItem {
  return { id: fact.id, key: fact.key, text: fact.text, version: fact.version, sourceRef: fact.sourceRef };
}

/** Router-owned task memory coordination and effective evidence, not a Worker memory client. */
export class MemoryCoordinator {
  private readonly store: MemoryPersistence;
  private readonly ownerId: string;
  private readonly logicalAgentId: string;
  private readonly core: TencentMemoryCoreAdapter | undefined;
  private flushing = false;

  constructor(options: MemoryCoordinatorOptions) {
    this.store = options.store;
    this.ownerId = options.ownerId;
    this.logicalAgentId = options.logicalAgentId;
    this.core = options.core;
  }

  private id(key: string): string {
    return createHash('sha256').update(`${this.logicalAgentId}\0${key}`).digest('hex').slice(0, 24);
  }

  private assertOwner(actorId: string): void {
    if (actorId !== this.ownerId)
      throw new Error('Only the verified owner may confirm or withdraw a lasting fact');
  }

  learn(input: LearnMemoryInput): MemoryFact {
    this.assertOwner(input.actorId);
    if (
      !input.key.trim() ||
      input.key.length > 128 ||
      !input.text.trim() ||
      input.text.length > 6_000 ||
      !input.sourceRef.trim() ||
      input.sourceRef.length > 1_024
    )
      throw new Error('Memory requires a bounded key, text and source reference');
    const id = this.id(input.key);
    return this.store.transaction(() => {
      const previous = this.store.get<MemoryFact>(FACTS, id);
      const fact: MemoryFact = {
        id,
        key: input.key,
        text: input.text,
        sourceRef: input.sourceRef,
        version: (previous?.version ?? 0) + 1,
        subjectId: input.subjectId ?? this.ownerId,
        evidenceProviderId: input.evidenceProviderId ?? input.actorId,
        evidenceKind: input.evidenceKind ?? 'owner-confirmed',
        scopeId: `${this.ownerId}:${this.logicalAgentId}`,
        allowedRecipients: input.allowedRecipients ?? ['internal', this.ownerId, this.logicalAgentId],
        active: true,
        occurredAt: now(),
        updatedAt: now(),
      };
      this.store.set(FACTS, id, fact);
      this.store.set(VERSIONS, `${id}:${fact.version}`, fact);
      if (previous) this.invalidate(previous);
      this.enqueue(fact);
      return fact;
    });
  }

  forget(actorId: string, key: string): MemoryFact {
    this.assertOwner(actorId);
    return this.store.transaction(() => {
      const previous = this.store.get<MemoryFact>(FACTS, this.id(key));
      if (!previous) throw new Error('Unknown memory key');
      if (!previous.active) return previous;
      const fact = { ...previous, active: false, text: '', version: previous.version + 1, updatedAt: now() };
      this.store.set(FACTS, fact.id, fact);
      this.store.set(VERSIONS, `${fact.id}:${fact.version}`, fact);
      this.invalidate(previous);
      return fact;
    });
  }

  private invalidate(previous: MemoryFact): void {
    const affectedRunIds = [
      ...new Set(
        this.listUsage()
          .filter((usage) =>
            usage.refs.some((ref) => ref.id === previous.id && ref.version === previous.version),
          )
          .flatMap((usage) => (usage.runId ? [usage.runId] : [])),
      ),
    ];
    const invalidation: MemoryInvalidation = {
      id: randomUUID(),
      factId: previous.id,
      invalidatedVersion: previous.version,
      affectedRunIds,
      createdAt: now(),
    };
    this.store.set(INVALIDATIONS, invalidation.id, invalidation);
    for (const projection of this.listProjections().filter(
      (entry) =>
        entry.factId === previous.id && entry.action === 'upsert' && entry.factVersion <= previous.version,
    )) {
      if (projection.status === 'pending') {
        this.store.set(PROJECTIONS, projection.id, { ...projection, status: 'obsolete', updatedAt: now() });
      } else if (projection.status !== 'obsolete') {
        const cleanup: MemoryProjection = {
          id: `cleanup:${projection.id}`,
          factId: projection.factId,
          factVersion: projection.factVersion,
          sessionId: projection.sessionId,
          action: 'cleanup',
          status: 'pending',
          acceptedIds: [],
          attempts: 0,
          createdAt: now(),
          updatedAt: now(),
        };
        this.store.set(PROJECTIONS, cleanup.id, cleanup);
      }
    }
  }

  private enqueue(fact: MemoryFact): void {
    const id = `projection:${fact.id}:${fact.version}`;
    const content = JSON.stringify({
      x_agent_memory: { factId: fact.id, version: fact.version, sourceRef: fact.sourceRef, operationId: id },
      key: fact.key,
      text: fact.text,
    });
    if (content.length > 8_192) throw new Error('Encoded memory exceeds Core message limit');
    const projection: MemoryProjection = {
      id,
      factId: fact.id,
      factVersion: fact.version,
      sessionId: `xagent-${this.logicalAgentId}-${fact.id}-v${fact.version}`,
      action: 'upsert',
      status: 'pending',
      content,
      acceptedIds: [],
      attempts: 0,
      createdAt: now(),
      updatedAt: now(),
    };
    this.store.set(PROJECTIONS, id, projection);
  }

  listFacts(includeInactive = false): MemoryFact[] {
    return this.store
      .list<MemoryFact>(FACTS)
      .filter(
        (fact) =>
          fact.scopeId === `${this.ownerId}:${this.logicalAgentId}` && (includeInactive || fact.active),
      );
  }

  listUsage(): MemoryUsage[] {
    return this.store.list<MemoryUsage>(USAGE);
  }
  listProjections(): MemoryProjection[] {
    return this.store.list<MemoryProjection>(PROJECTIONS);
  }
  listInvalidations(): MemoryInvalidation[] {
    return this.store.list<MemoryInvalidation>(INVALIDATIONS);
  }

  private allowed(fact: MemoryFact, request: MemoryRequest): boolean {
    return (
      fact.active &&
      (fact.allowedRecipients.includes(request.recipientId) ||
        (request.recipientKind !== 'external' && fact.allowedRecipients.includes('internal')))
    );
  }

  async request(request: MemoryRequest): Promise<MemoryDelivery> {
    if (!request.requesterId || !request.recipientId || !request.purpose.trim())
      throw new Error('Memory request requires identity, recipient and purpose');
    const authorized =
      request.authorization.allowMemory &&
      request.authorization.allowedRecipients.includes(request.recipientId);
    const usage: MemoryUsage = {
      id: randomUUID(),
      requesterId: request.requesterId,
      recipientId: request.recipientId,
      recipientKind: request.recipientKind ?? 'internal',
      purpose: request.purpose,
      query: request.query,
      authorized,
      status: authorized ? 'prepared' : 'denied',
      refs: [],
      degraded: false,
      createdAt: now(),
      updatedAt: now(),
      evidence: [],
    };
    if (request.taskId) usage.taskId = request.taskId;
    if (request.runId) usage.runId = request.runId;
    // Durable denial and access registration precede any backend call or return to the recipient.
    this.store.set(USAGE, usage.id, usage);
    if (!authorized) return { deliveryId: usage.id, items: [], status: 'denied', degraded: false };

    const facts = this.listFacts().filter((fact) => this.allowed(fact, request));
    const candidates = new Map<string, { fact: MemoryFact; score: number }>();
    const stopWords = new Set([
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
    const terms = request.query
      .toLocaleLowerCase()
      .split(/[\s,，。:：;；!?！？]+/)
      .filter((term) => term.length > 1 && !stopWords.has(term));
    for (const fact of facts) {
      const haystack = `${fact.key} ${fact.text}`.toLocaleLowerCase();
      const score =
        terms.length === 0 || request.query === '*'
          ? 1
          : terms.filter((term) => haystack.includes(term)).length +
            (fact.key.startsWith('preference.') ? 1 : 0);
      if (score > 0) candidates.set(fact.id, { fact, score });
    }
    if (this.core) {
      try {
        for (const hit of await this.core.search(request.query === '*' ? '' : request.query)) {
          let value: unknown;
          try {
            value = JSON.parse(hit.content);
          } catch {
            continue;
          }
          if (!value || typeof value !== 'object') continue;
          const marker = (
            value as { x_agent_memory?: { factId?: string; version?: number; sourceRef?: string } }
          ).x_agent_memory;
          const fact = facts.find(
            (candidate) =>
              candidate.id === marker?.factId &&
              candidate.version === marker.version &&
              candidate.sourceRef === marker.sourceRef,
          );
          if (fact) candidates.set(fact.id, { fact, score: (candidates.get(fact.id)?.score ?? 0) + 2 });
        }
      } catch {
        usage.degraded = true;
      }
    }
    // A correction may have happened while the private Core request was in flight.
    const selected = [...candidates.values()]
      .sort((a, b) => b.score - a.score)
      .map(({ fact }) => fact)
      .filter((fact) => {
        const current = this.store.get<MemoryFact>(FACTS, fact.id);
        return current?.active && current.version === fact.version && this.allowed(current, request);
      })
      .slice(0, Math.min(Math.max(request.limit ?? 8, 1), 30));
    usage.refs = selected.map(({ id, key, version, sourceRef }) => ({ id, key, version, sourceRef }));
    usage.updatedAt = now();
    this.store.set(USAGE, usage.id, usage);
    return { deliveryId: usage.id, items: selected.map(item), status: 'prepared', degraded: usage.degraded };
  }

  recordDelivery(deliveryId: string, status: Exclude<MemoryDeliveryStatus, 'prepared' | 'denied'>): void {
    const usage = this.store.get<MemoryUsage>(USAGE, deliveryId);
    if (!usage || !usage.authorized) throw new Error('Unknown or denied memory delivery');
    usage.status = status;
    usage.updatedAt = now();
    usage.evidence.push({ status, at: usage.updatedAt });
    this.store.set(USAGE, usage.id, usage);
  }

  /** Single Host projection pump. Unknown writes are queried, never blindly resent. */
  async flushProjections(): Promise<MemoryProjection[]> {
    if (!this.core || this.flushing) return this.listProjections();
    this.flushing = true;
    try {
      // If the private service is already known offline, nothing has been sent:
      // keep queued operations pending so ordinary recovery can retry them.
      try {
        const health = await this.core.health();
        if (!health.available) return this.listProjections();
      } catch {
        return this.listProjections();
      }
      for (const original of this.listProjections()) {
        let projection = this.store.get<MemoryProjection>(PROJECTIONS, original.id);
        if (!projection || ['l0_confirmed', 'obsolete', 'cleaned'].includes(projection.status)) continue;
        const current = this.store.get<MemoryFact>(FACTS, projection.factId);
        if (
          projection.action === 'upsert' &&
          (!current?.active || current.version !== projection.factVersion)
        ) {
          if (projection.status === 'pending')
            this.store.set(PROJECTIONS, projection.id, {
              ...projection,
              status: 'obsolete',
              updatedAt: now(),
            });
          continue;
        }
        try {
          if (projection.action === 'cleanup') {
            await this.core.deleteSession(projection.sessionId);
            projection = {
              ...projection,
              status: 'cleaned',
              attempts: projection.attempts + 1,
              updatedAt: now(),
            };
          } else {
            if (projection.status === 'pending') {
              projection = {
                ...projection,
                status: 'uncertain',
                attempts: projection.attempts + 1,
                updatedAt: now(),
              };
              this.store.set(PROJECTIONS, projection.id, projection);
              const acceptedIds = await this.core.add(projection.sessionId, projection.content ?? '');
              projection = { ...projection, acceptedIds, status: 'accepted', updatedAt: now() };
              this.store.set(PROJECTIONS, projection.id, projection);
            }
            const messages = await this.core.query(projection.sessionId);
            const confirmed = messages.some(
              (message) =>
                message.content === projection?.content &&
                (projection.acceptedIds.length === 0 || projection.acceptedIds.includes(message.id)),
            );
            projection = {
              ...projection,
              status: confirmed ? 'l0_confirmed' : projection.status,
              updatedAt: now(),
            };
          }
          this.store.set(PROJECTIONS, projection.id, projection);
        } catch {
          const latest = this.store.get<MemoryProjection>(PROJECTIONS, projection.id) ?? projection;
          this.store.set(PROJECTIONS, latest.id, {
            ...latest,
            lastError: 'Private Core unavailable or operation needs reconciliation',
            updatedAt: now(),
          });
        }
      }
    } finally {
      this.flushing = false;
    }
    return this.listProjections();
  }
}
