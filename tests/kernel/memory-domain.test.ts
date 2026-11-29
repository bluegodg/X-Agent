import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { TencentGenerationAdapter } from '../../src/runtime/adapters/memory/tencent.js';
import {
  createMemoryServices,
  type MemoryCorePort,
  type MemoryDependencies,
  type MemoryRepositories,
  type RecallRequest,
  type LearningProposal,
  type MemoryFact,
  type ProjectionOperation,
} from '../../src/kernel/memory/index.js';
import type { AuthorizationScope, Principal } from '../../src/kernel/shared/ports.js';

const databases: KernelDatabase[] = [];
afterEach(() => databases.splice(0).forEach((db) => db.close()));
const owner: Principal = { id: 'owner', kind: 'owner', verified: true };
const grant = (patch: Partial<AuthorizationScope> = {}): AuthorizationScope => ({
  id: 'grant',
  revision: 1,
  actorId: 'owner',
  readScopes: [],
  writeScopes: [],
  allowedPeers: [],
  allowedAudience: [],
  allowMemory: true,
  allowExternal: false,
  allowRetention: true,
  allowedNodes: [],
  ...patch,
});
function fixture(core?: MemoryCorePort, path = ':memory:') {
  const db = new KernelDatabase(path);
  databases.push(db);
  let sequence = 0;
  const repositories: MemoryRepositories = {
    facts: db.repository('memory_facts'),
    versions: db.repository('memory_versions'),
    candidates: db.repository('learning_candidates'),
    deliveries: db.repository('memory_deliveries'),
    disclosures: db.repository('disclosures'),
    generations: db.repository('projection_generations'),
    projections: db.repository('memory_projections'),
    invalidations: db.repository('memory_invalidations'),
    state: db.repository('memory_state'),
  };
  const deps: MemoryDependencies = {
    repositories,
    uow: db,
    identity: { agentId: 'x1', ownerId: 'owner' },
    clock: { now: () => new Date().toISOString() },
    ids: { next: () => `memory-${++sequence}` },
    hash: (text) => createHash('sha256').update(text).digest('hex'),
    core,
  };
  return { db, deps, repositories, ...createMemoryServices(deps) };
}
const proposal = (patch: Partial<LearningProposal> = {}): LearningProposal => ({
  source: 'owner',
  principal: owner,
  authorization: grant(),
  key: 'preference.language',
  text: 'Technical reports use Chinese',
  sourceRefs: ['message:owner:1'],
  explicit: true,
  ...patch,
});
const recall = (patch: Partial<RecallRequest> = {}): RecallRequest => ({
  requesterId: 'worker1',
  role: 'worker',
  taskId: 'task1',
  assignmentId: 'run1',
  sessionId: 'session1',
  executionRecipientId: 'worker1',
  purpose: 'Prepare report',
  query: '*',
  authorization: grant(),
  ...patch,
});

class FakeCore implements MemoryCorePort {
  records = new Map<string, Array<{ id: string; content: string; sessionId: string }>>();
  adds = 0;
  available = true;
  loseReceipt = false;
  onAdd?: () => void;
  async health() {
    return { available: this.available, keywordIndex: true };
  }
  async add(generation: string, sessionId: string, content: string) {
    this.adds++;
    const id = `core-${this.adds}`;
    this.records.set(generation, [...(this.records.get(generation) ?? []), { id, content, sessionId }]);
    this.onAdd?.();
    if (this.loseReceipt) {
      this.loseReceipt = false;
      throw new Error('Response lost after write');
    }
    return [id];
  }
  async query(generation: string, sessionId: string) {
    return (this.records.get(generation) ?? []).filter((r) => r.sessionId === sessionId);
  }
  async search(generation: string, _query: string) {
    return this.records.get(generation) ?? [];
  }
  async deleteSession(generation: string, sessionId: string) {
    this.records.set(
      generation,
      (this.records.get(generation) ?? []).filter((r) => r.sessionId !== sessionId),
    );
  }
}

describe('new-kernel memory admission and Q boundaries', () => {
  it('keeps actual historical versions as disclosure provenance across soft updates but rejects withdrawal', async () => {
    const m = fixture();
    m.gateway.submitCandidate(proposal());
    const recalled = await m.coordinator.prepareRecall(recall());
    m.gateway.submitCandidate(proposal({ text: 'Technical reports use English' }));
    const plan = m.coordinator.prepareDisclosure({
      taskId: 'task1',
      assignmentId: 'run1',
      requesterId: 'x1',
      recipientIds: ['owner'],
      purpose: 'Deliver an already prepared answer',
      text: 'Original answer',
      sourceRefs: [],
      memoryRefs: recalled.items.map((item) => item.ref),
      authorization: grant(),
    });
    expect(plan.state).toBe('prepared');
    expect(plan.memoryRefs.map((ref) => ref.version)).toEqual([1]);
    expect(m.coordinator.readyDisclosure(plan.id)?.id).toBe(plan.id);
    m.knowledge.forget('preference.language', owner);
    expect(m.coordinator.readyDisclosure(plan.id)).toBeUndefined();
  });
  it('does not reuse a historical version after its sharing scope is restricted', async () => {
    const m = fixture();
    m.gateway.submitCandidate(proposal({ allowedRecipients: ['owner', 'peer'] }));
    const old = await m.coordinator.prepareRecall(recall());
    m.gateway.submitCandidate(
      proposal({ text: 'Updated public wording', allowedRecipients: ['owner', 'peer'] }),
    );
    m.gateway.submitCandidate(proposal({ text: 'Now private', allowedRecipients: ['owner'] }));
    expect(m.knowledge.referenceUsable(old.items[0].ref)).toBe(false);
    expect(m.coordinator.invalidations().at(-1)?.kind).toBe('restriction');
    expect(
      m.coordinator.prepareDisclosure({
        taskId: 'task1',
        assignmentId: 'run1',
        requesterId: 'x1',
        recipientIds: ['peer'],
        purpose: 'Attempt old context reuse',
        text: 'Older statement',
        sourceRefs: [],
        memoryRefs: old.items.map((item) => item.ref),
        authorization: grant({ allowExternal: true, allowedPeers: ['peer'] }),
      }).state,
    ).toBe('needs_decision');
  });
  it('bounds a maintenance pass to eight pending projection operations', async () => {
    const core = new FakeCore();
    const m = fixture(core);
    for (let i = 0; i < 12; i++) m.gateway.submitCandidate(proposal({ key: `fact.${i}`, text: `Fact ${i}` }));
    await m.maintenance.flush();
    expect(core.adds).toBe(8);
    expect(m.repositories.projections.list().filter((op) => op.state === 'queued')).toHaveLength(4);
    await m.maintenance.flush();
    expect(core.adds).toBe(12);
  });
  it('advances later projections, remote withdrawal and rebuild despite eight persistently unknown writes', async () => {
    const core = new FakeCore();
    const memory = fixture(core);
    memory.gateway.submitCandidate(proposal({ key: 'withdraw-me' }));
    await memory.maintenance.flush();
    const previous = memory.knowledge.state().activeGenerationId!;
    const withdrawn = core.records.get(previous)![0];
    const normalAdd = core.add.bind(core);
    let unknownWrites = 0;
    core.add = async (generation, session, content) => {
      if (generation === previous && content.includes('"key":"uncertain.')) {
        unknownWrites++;
        throw Error('Write outcome unknown');
      }
      return normalAdd(generation, session, content);
    };
    for (let i = 0; i < 8; i++) memory.gateway.submitCandidate(proposal({ key: 'uncertain.' + i }));
    await memory.maintenance.flush();
    expect(unknownWrites).toBe(8);
    memory.gateway.submitCandidate(proposal({ key: 'later-memory' }));
    memory.knowledge.forget('withdraw-me', owner);
    for (let i = 0; i < 25; i++) await createMemoryServices(memory.deps).maintenance.flush();
    expect(core.records.get(previous)).not.toContainEqual(withdrawn);
    const active = memory.knowledge.state().activeGenerationId!;
    expect(active).not.toBe(previous);
    expect(core.records.get(active)?.some(record => record.content.includes('"key":"later-memory"'))).toBe(true);
    expect(unknownWrites).toBe(8);
  });
  it('binds only actual Router contexts to one Task and keeps the binding atomic', async () => {
    const m = fixture();
    m.gateway.submitCandidate(proposal());
    const r1 = await m.coordinator.prepareRecall(
      recall({
        role: 'router',
        requesterId: 'x1',
        executionRecipientId: 'x1',
        taskId: undefined,
        assignmentId: undefined,
        sessionId: 'router1',
      }),
    );
    const r2 = await m.coordinator.prepareRecall(
      recall({
        role: 'router',
        requesterId: 'x1',
        executionRecipientId: 'x1',
        taskId: undefined,
        assignmentId: undefined,
        sessionId: 'router2',
      }),
    );
    const worker = await m.coordinator.prepareRecall(recall());
    expect(() =>
      m.coordinator.bindRouterContext([r1.deliveryId, worker.deliveryId], 'accepted-task'),
    ).toThrow(/actual Router/);
    expect(m.coordinator.deliveries().find((d) => d.id === r1.deliveryId)?.taskId).toBeUndefined();
    m.coordinator.bindRouterContext([r1.deliveryId, r2.deliveryId], 'accepted-task');
    expect(() => m.coordinator.bindRouterContext([r1.deliveryId], 'different-task')).toThrow(/another Task/);
  });
  it('uses the actual Assignment and supplied native Session lineage without freezing a fresh Session on old Task history', async () => {
    const m = fixture();
    m.gateway.submitCandidate(proposal({ allowedRecipients: ['owner', 'peer'] }));
    const old = await m.coordinator.prepareRecall(
      recall({ assignmentId: 'old-run', sessionId: 'old-native' }),
    );
    m.gateway.submitCandidate(
      proposal({
        text: 'Reports now use English',
        sourceRefs: ['owner:correction'],
        allowedRecipients: ['owner', 'peer'],
      }),
    );
    const fresh = await m.coordinator.prepareRecall(
      recall({ assignmentId: 'fresh-run', sessionId: 'fresh-native' }),
    );
    const candidate = {
      taskId: 'task1',
      assignmentId: 'fresh-run',
      requesterId: 'worker1',
      recipientIds: ['peer'],
      text: 'A current paraphrased report',
      purpose: 'Current isolated Session',
      sourceRefs: [],
      authorization: grant({ allowExternal: true, allowedPeers: ['peer'] }),
    };
    const plan = m.coordinator.prepareDisclosure(candidate);
    expect(plan.state).toBe('prepared');
    expect(plan.memoryRefs).toEqual(fresh.items.map((item) => item.ref));
    const reusedSession = m.coordinator.prepareDisclosure({
      ...candidate,
      derivedFromDeliveryIds: [old.deliveryId],
    });
    expect(reusedSession.state).toBe('prepared');
    expect(reusedSession.memoryRefs.map((ref) => ref.version).sort()).toEqual([1, 2]);
  });
  it('preserves retired Router history while removing withdrawn criteria from future implicit disclosure lineage', async () => {
    const m = fixture();
    m.gateway.submitCandidate(proposal({ allowedRecipients: ['owner', 'peer'] }));
    const router = await m.coordinator.prepareRecall(
      recall({
        role: 'router',
        requesterId: 'x1',
        executionRecipientId: 'x1',
        taskId: undefined,
        assignmentId: undefined,
      }),
    );
    m.coordinator.bindRouterContext([router.deliveryId], 'task1');
    m.knowledge.forget('preference.language', owner);
    await m.coordinator.prepareRecall(recall({ assignmentId: 'fresh-run', sessionId: 'fresh-native' }));
    const body = {
      taskId: 'task1',
      assignmentId: 'fresh-run',
      requesterId: 'worker1',
      recipientIds: ['peer'],
      text: 'Current reviewed report',
      purpose: 'Owner-reviewed criteria',
      sourceRefs: [],
      authorization: grant({ allowExternal: true, allowedPeers: ['peer'] }),
    };
    expect(m.coordinator.prepareDisclosure(body).state).toBe('needs_decision');
    m.coordinator.retireRouterContext('task1', owner, 'review');
    expect(m.coordinator.prepareDisclosure(body).state).toBe('prepared');
    const old = m.coordinator.deliveries().find((delivery) => delivery.id === router.deliveryId)!;
    expect(old.refs[0].version).toBe(1);
    expect(old.contextRetiredAt).toBeTruthy();
  });
  it('durably rejects one exact disclosure without reopening it on a retry or later approval', () => {
    const m = fixture();
    const plan = m.coordinator.prepareDisclosure({
      taskId: 'task1',
      requesterId: 'x1',
      recipientIds: ['peer'],
      purpose: 'Outside scope',
      text: 'A proposed contact',
      sourceRefs: [],
      authorization: grant(),
    });
    expect(plan.state).toBe('needs_decision');
    expect(() =>
      m.coordinator.rejectDisclosure(plan.id, { id: 'peer', kind: 'agent', verified: true }, 'deny'),
    ).toThrow(/owner/);
    const rejected = m.coordinator.rejectDisclosure(plan.id, owner, 'decision:deny');
    expect(rejected.state).toBe('failed');
    expect(rejected.rejectedBy).toBe('owner');
    expect(m.coordinator.readyDisclosure(plan.id)).toBeUndefined();
    expect(m.coordinator.rejectDisclosure(plan.id, owner, 'decision:deny').revision).toBe(rejected.revision);
    expect(() => m.coordinator.approveDisclosure(plan.id, owner, 'later')).toThrow(/Rejected/);
  });
  it('connects all five learning sources without equating proposals or Peer claims with verified facts', () => {
    const m = fixture();
    expect(m.gateway.submitCandidate(proposal()).state).toBe('accepted');
    for (const source of ['information', 'decision', 'worker'] as const) {
      const candidate = m.coordinator.submitLearning(
        proposal({
          source,
          key: `candidate.${source}`,
          sourceRefs: [`source:${source}`],
          explicit: false,
          principal: { id: 'peer1', kind: 'agent', verified: true },
          evidenceKind: 'peer-self-report',
          subjectId: 'peer1',
        }),
      );
      expect(candidate.state).toBe('pending');
      expect(m.knowledge.currentFacts().find((f) => f.key === candidate.key)).toBeUndefined();
      const accepted = m.gateway.resolveCandidate(candidate.id, owner, 'accept');
      expect(accepted.state).toBe('accepted');
      expect(m.knowledge.get(accepted.factId!)?.evidenceKind).toBe('peer-self-report');
    }
    expect(
      m.gateway.submitCandidate(
        proposal({
          source: 'acceptance',
          key: 'peer1.verified-experience',
          text: 'Peer1 completed reconciliation; result accepted',
          sourceRefs: ['acceptance:verified'],
          explicit: false,
          verifiedEvidence: true,
          evidenceProviderId: 'peer1',
          subjectId: 'peer1',
        }),
      ).state,
    ).toBe('accepted');
    expect(m.knowledge.currentFacts()).toHaveLength(5);
    expect(
      m.coordinator
        .candidates()
        .map((c) => c.source)
        .sort(),
    ).toEqual(['acceptance', 'decision', 'information', 'owner', 'worker']);
  });
  it('requires authenticated owner identity for explicit learning and resolution, and respects retention grants', () => {
    const m = fixture();
    expect(() =>
      m.gateway.submitCandidate(proposal({ principal: { id: 'peer', kind: 'agent', verified: true } })),
    ).toThrow('identity mismatch');
    const candidate = m.gateway.submitCandidate(
      proposal({ authorization: grant({ allowRetention: false }) }),
    );
    expect(candidate.state).toBe('pending');
    expect(() =>
      m.gateway.resolveCandidate(candidate.id, { id: 'peer', kind: 'agent', verified: true }, 'accept'),
    ).toThrow('verified owner');
    expect(m.gateway.resolveCandidate(candidate.id, owner, 'reject').state).toBe('rejected');
    expect(m.knowledge.currentFacts()).toHaveLength(0);
  });
  it('atomically records fact, candidate and projection and rolls back if durable projection preparation fails', () => {
    const m = fixture();
    const save = m.repositories.projections.save;
    m.repositories.projections.save = () => {
      throw new Error('disk full');
    };
    expect(() => m.gateway.submitCandidate(proposal())).toThrow('disk full');
    expect(m.knowledge.currentFacts()).toEqual([]);
    expect(m.coordinator.candidates()).toEqual([]);
    m.repositories.projections.save = save;
    expect(m.gateway.submitCandidate(proposal()).state).toBe('accepted');
  });
  it('persists every prepared or denied access and permits delivery-only adapters without per-model proof', async () => {
    const m = fixture();
    m.gateway.submitCandidate(proposal());
    const prepared = await m.coordinator.prepareRecall(recall());
    expect(prepared.items).toHaveLength(1);
    expect(m.repositories.deliveries.get(prepared.deliveryId)).toMatchObject({
      status: 'prepared',
      taskId: 'task1',
      assignmentId: 'run1',
      refs: [{ version: 1 }],
    });
    m.coordinator.recordDelivery(prepared.deliveryId, 'unconfirmed', 'adapter-queue:1');
    expect(m.coordinator.deliveries()[0].status).toBe('unconfirmed');
    const reused = await m.coordinator.reuse(recall({ assignmentId: 'run2' }), prepared.deliveryId);
    m.coordinator.recordDelivery(reused.deliveryId, 'reused');
    expect(m.repositories.deliveries.get(reused.deliveryId)?.reusedFrom).toBe(prepared.deliveryId);
    const denied = await m.coordinator.prepareRecall(
      recall({ authorization: grant({ allowMemory: false }) }),
    );
    expect(denied.status).toBe('denied');
    expect(() => m.coordinator.recordDelivery(denied.deliveryId, 'delivered')).toThrow('denied');
    expect(m.coordinator.deliveries()).toHaveLength(3);
  });
  it('does not return stale evidence when correction races a private backend read', async () => {
    const core = new FakeCore();
    const m = fixture(core);
    m.gateway.submitCandidate(proposal());
    await m.maintenance.flush();
    core.search = async (generation) => {
      m.gateway.submitCandidate(
        proposal({ text: 'Reports use English now', sourceRefs: ['owner:correction'] }),
      );
      return core.records.get(generation) ?? [];
    };
    const result = await m.coordinator.prepareRecall(recall());
    expect(result.items).toEqual([]);
    expect(m.coordinator.invalidations()).toHaveLength(1);
  });
  it('records withdrawal across Assignment and Session lineage and invalidates reuse', async () => {
    const m = fixture();
    m.gateway.submitCandidate(proposal());
    const first = await m.coordinator.prepareRecall(recall());
    m.coordinator.recordDelivery(first.deliveryId, 'delivered');
    const second = await m.coordinator.reuse(recall({ assignmentId: 'run2' }), first.deliveryId);
    m.coordinator.recordDelivery(second.deliveryId, 'reused');
    m.knowledge.forget('preference.language', owner);
    expect(m.coordinator.invalidations()[0]).toMatchObject({
      affectedAssignmentIds: ['run1', 'run2'],
      affectedSessionIds: ['session1'],
    });
    expect((await m.coordinator.reuse(recall({ assignmentId: 'run3' }), second.deliveryId)).items).toEqual(
      [],
    );
  });
  it('blocks an adapter delivery if Task permission is revoked while Core recall is in flight', async () => {
    const core = new FakeCore();
    const m = fixture(core);
    m.gateway.submitCandidate(proposal());
    await m.maintenance.flush();
    let current = grant();
    const services = createMemoryServices(m.deps, {
      authorizeRecall: () => current,
      authorizeDisclosure: () => current,
    });
    const original = core.search.bind(core);
    core.search = async (generation, query) => {
      current = { ...current, revision: 2, allowMemory: false };
      return original(generation, query);
    };
    const result = await services.coordinator.prepareRecall(recall());
    expect(result.status).toBe('denied');
    expect(result.items).toEqual([]);
    expect(m.repositories.deliveries.get(result.deliveryId)).toMatchObject({ status: 'denied', refs: [] });
  });
  it('does not confuse a Peer identifier with the internal visibility capability', async () => {
    const m = fixture();
    m.gateway.submitCandidate(proposal());
    const result = await m.coordinator.prepareRecall(
      recall({
        executionRecipientId: 'peer-worker',
        audience: ['internal'],
        authorization: grant({ allowExternal: true, allowedPeers: ['internal'] }),
      }),
    );
    expect(result.items).toEqual([]);
  });
  it('catches paraphrased Worker memory in subsidiary disclosure through lineage instead of substring matching', async () => {
    const m = fixture();
    m.gateway.submitCandidate(proposal({ text: 'Owner strongly dislikes surprise gatherings' }));
    const delivered = await m.coordinator.prepareRecall(recall());
    m.coordinator.recordDelivery(delivered.deliveryId, 'delivered');
    const plan = m.coordinator.prepareDisclosure({
      taskId: 'task1',
      assignmentId: 'run1',
      sessionId: 'session1',
      requesterId: 'worker1',
      recipientIds: ['peer1'],
      purpose: 'Arrange collaboration',
      text: 'Please avoid an unexpected social event for the owner',
      sourceRefs: [],
      authorization: grant({ allowExternal: true, allowedPeers: ['peer1'] }),
      workerOrigin: true,
    });
    expect(plan.state).toBe('needs_decision');
    expect(plan.memoryRefs).toHaveLength(1);
    expect(plan.contentHash).toBe(m.deps.hash(plan.text));
    expect(() => m.coordinator.confirmDisclosure(plan.id, { stage: 'received' })).toThrow('decision');
  });
  it('keeps one-off approval through soft updates without broadening ACLs, but rechecks withdrawal', async () => {
    const m = fixture();
    m.gateway.submitCandidate(proposal());
    const context = await m.coordinator.prepareRecall(recall());
    const plan = m.coordinator.prepareDisclosure({
      taskId: 'task1',
      assignmentId: 'run1',
      requesterId: 'worker1',
      recipientIds: ['peer1'],
      purpose: 'Answer peer',
      text: 'Approved one-time background',
      sourceRefs: [],
      derivedFromDeliveryIds: [context.deliveryId],
      authorization: grant(),
    });
    const approved = m.coordinator.approveDisclosure(plan.id, owner, 'decision:once');
    expect(approved.state).toBe('prepared');
    expect(m.coordinator.readyDisclosure(plan.id)?.approvalId).toBe('decision:once');
    expect(m.knowledge.currentFacts()[0].allowedRecipients).not.toContain('peer1');
    m.gateway.submitCandidate(proposal({ text: 'Updated background', sourceRefs: ['owner:change'] }));
    expect(m.coordinator.readyDisclosure(plan.id)?.memoryRefs[0].version).toBe(1);
    m.knowledge.forget('preference.language', owner);
    expect(m.coordinator.readyDisclosure(plan.id)).toBeUndefined();
  });
  it('checks every group audience recipient and accepts ordinary private owner delivery automatically', async () => {
    const m = fixture();
    m.gateway.submitCandidate(proposal({ allowedRecipients: ['internal', 'owner', 'peer1'] }));
    const context = await m.coordinator.prepareRecall(recall());
    const base = {
      taskId: 'task1',
      requesterId: 'worker1',
      purpose: 'Delivery',
      text: 'Prepared response',
      sourceRefs: [],
      derivedFromDeliveryIds: [context.deliveryId],
      authorization: grant({ allowExternal: true, allowedPeers: ['peer1'], allowedAudience: ['peer2'] }),
    };
    expect(m.coordinator.prepareDisclosure({ ...base, recipientIds: ['peer1', 'peer2'] }).state).toBe(
      'needs_decision',
    );
    expect(
      m.coordinator.prepareDisclosure({ ...base, recipientIds: ['owner', 'x1'], authorization: grant() })
        .state,
    ).toBe('prepared');
  });
  it('does not let scoped owner approval bypass a later Task authorization revocation', async () => {
    const m = fixture();
    m.gateway.submitCandidate(proposal());
    let current = grant({ allowExternal: true, allowedPeers: ['peer1'] });
    const services = createMemoryServices(m.deps, {
      authorizeRecall: () => current,
      authorizeDisclosure: () => current,
    });
    const context = await services.coordinator.prepareRecall(recall());
    const plan = services.coordinator.prepareDisclosure({
      taskId: 'task1',
      requesterId: 'worker1',
      recipientIds: ['peer1'],
      purpose: 'One approved answer',
      text: 'One-time context',
      sourceRefs: [],
      derivedFromDeliveryIds: [context.deliveryId],
      authorization: current,
    });
    services.coordinator.approveDisclosure(plan.id, owner, 'owner-decision-once');
    expect(services.coordinator.readyDisclosure(plan.id)).toBeDefined();
    current = { ...current, revision: 2, allowExternal: false };
    expect(services.coordinator.readyDisclosure(plan.id)).toBeUndefined();
  });
});

describe('isolated projection generations', () => {
  it.each([
    [401, 'queued', 2],
    [500, 'uncertain', 1],
  ] as const)(
    'keeps the correct submission policy after Core HTTP %i',
    async (status, state, expectedAdds) => {
      let adds = 0;
      const core = new TencentGenerationAdapter({
        baseUrl: 'http://memory.test',
        ownerId: 'owner',
        logicalAgentId: 'test',
        fetch: async (url) => {
          const endpoint = new URL(String(url)).pathname;
          if (endpoint === '/health') return Response.json({ stores: { ftsAvailable: true } });
          if (endpoint === '/v3/conversation/add') {
            adds++;
            return new Response(null, { status });
          }
          return Response.json({ code: 0, data: { messages: [] } });
        },
      });
      const memory = fixture(core);
      memory.gateway.submitCandidate(proposal());
      await memory.maintenance.flush();
      await memory.maintenance.flush();
      expect(memory.repositories.projections.list()[0].state).toBe(state);
      expect(adds).toBe(expectedAdds);
    },
  );
  it('retries a known pre-connect failure after SQLite restart and confirms the stored record exactly once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-agent-projection-'));
    const path = join(root, 'kernel.sqlite');
    let attempts = 0;
    const records: Array<{ id: string; content: string }> = [];
    const core = new TencentGenerationAdapter({
      baseUrl: 'http://memory.test',
      ownerId: 'owner',
      logicalAgentId: 'test',
      fetch: async (url, init) => {
        const endpoint = new URL(String(url)).pathname;
        if (endpoint === '/health') return Response.json({ stores: { ftsAvailable: true } });
        if (endpoint === '/v3/conversation/add') {
          attempts++;
          if (attempts === 1)
            throw new TypeError('fetch failed', {
              cause: Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }),
            });
          const { messages } = JSON.parse(String(init?.body));
          records.push({ id: 'stored', content: messages[0].content });
          return Response.json({ code: 0, data: { accepted_ids: ['stored'] } });
        }
        expect(endpoint).toBe('/v3/conversation/query');
        return Response.json({ code: 0, data: { messages: records } });
      },
    });
    try {
      const original = fixture(core, path);
      original.gateway.submitCandidate(proposal());
      await original.maintenance.flush();
      expect(original.repositories.projections.list()[0]).toMatchObject({ state: 'queued', attempts: 1 });
      databases.splice(databases.indexOf(original.db), 1);
      original.db.close();
      const restarted = fixture(core, path);
      await restarted.maintenance.flush();
      await restarted.maintenance.flush();
      expect(restarted.repositories.projections.list()[0]).toMatchObject({ state: 'confirmed', attempts: 2 });
      expect(records).toHaveLength(1);
      expect(attempts).toBe(2);
    } finally {
      databases.splice(0).forEach((db) => db.close());
      await rm(root, { recursive: true, force: true });
    }
  });
  it('can rebuild a persistently ambiguous write in a fresh generation without resubmitting to its old namespace', async () => {
    const core = new FakeCore();
    const memory = fixture(core);
    memory.gateway.submitCandidate(proposal());
    await memory.maintenance.flush();
    const generation = memory.maintenance.requestRebuild();
    const add = core.add.bind(core);
    let unknownAttempts = 0;
    core.add = async (id, session, content) => {
      if (id === generation.id) {
        unknownAttempts++;
        throw new Error('Request timed out after dispatch');
      }
      return add(id, session, content);
    };
    await memory.maintenance.flush();
    await memory.maintenance.flush();
    const replacement = memory.maintenance.requestRebuild();
    expect(replacement.id).not.toBe(generation.id);
    await memory.maintenance.flush();
    expect(memory.knowledge.state().activeGenerationId).toBe(replacement.id);
    expect(unknownAttempts).toBe(1);
  });
  it('distinguishes write receipts from L0 readback and never blindly repeats an unknown write', async () => {
    const core = new FakeCore();
    core.loseReceipt = true;
    const m = fixture(core);
    m.gateway.submitCandidate(proposal());
    await m.maintenance.flush();
    expect(m.repositories.projections.list()[0].state).toBe('uncertain');
    expect(core.adds).toBe(1);
    await m.maintenance.flush();
    expect(m.repositories.projections.list()[0].state).toBe('confirmed');
    expect(core.adds).toBe(1);
  });
  it('retains known-offline operations for recovery and uses host facts immediately', async () => {
    const core = new FakeCore();
    core.available = false;
    const m = fixture(core);
    m.gateway.submitCandidate(proposal());
    await m.maintenance.flush();
    expect(m.repositories.projections.list()[0].state).toBe('queued');
    expect(core.adds).toBe(0);
    expect((await m.coordinator.prepareRecall(recall())).items).toHaveLength(1);
    core.available = true;
    await m.maintenance.flush();
    expect(m.repositories.projections.list()[0].state).toBe('confirmed');
  });
  it('rebuilds into an isolated namespace and switches only after validated source versions', async () => {
    const core = new FakeCore();
    const m = fixture(core);
    m.gateway.submitCandidate(proposal());
    await m.maintenance.flush();
    const old = m.knowledge.state().activeGenerationId!;
    m.gateway.submitCandidate(proposal({ text: 'Reports use English', sourceRefs: ['owner:updated'] }));
    await m.maintenance.flush();
    const active = m.knowledge.state().activeGenerationId!;
    expect(active).not.toBe(old);
    expect(m.repositories.generations.get(old)?.state).toBe('retired');
    expect(m.repositories.generations.get(active)?.state).toBe('active');
    expect(core.records.get(active)?.every((record) => record.content.includes('English'))).toBe(true);
    await m.maintenance.flush();
    expect(core.records.get(old)).toEqual([]);
  });
  it('prevents source changes and late writes during generation construction from activating stale data', async () => {
    const core = new FakeCore();
    const m = fixture(core);
    m.gateway.submitCandidate(proposal());
    await m.maintenance.flush();
    const old = m.knowledge.state().activeGenerationId;
    m.gateway.submitCandidate(proposal({ text: 'Version two', sourceRefs: ['owner:two'] }));
    const building = m.maintenance.requestRebuild();
    let changed = false;
    core.onAdd = () => {
      if (!changed) {
        changed = true;
        m.gateway.submitCandidate(proposal({ text: 'Version three', sourceRefs: ['owner:three'] }));
      }
    };
    await m.maintenance.flush();
    expect(m.repositories.generations.get(building.id)?.state).toBe('stale');
    expect(m.knowledge.state().activeGenerationId).toBe(old);
    core.onAdd = undefined;
    await m.maintenance.flush();
    expect(m.knowledge.state().activeGenerationId).not.toBe(old);
    expect(m.knowledge.currentFacts()[0].text).toBe('Version three');
  });
  it('rejects backend generation contamination and never treats derived text as valid facts', async () => {
    const core = new FakeCore();
    const m = fixture(core);
    m.gateway.submitCandidate(proposal());
    await m.maintenance.flush();
    const old = m.knowledge.state().activeGenerationId;
    m.gateway.submitCandidate(proposal({ text: 'New version', sourceRefs: ['owner:new'] }));
    const rebuilding = m.maintenance.requestRebuild();
    core.search = async () => [
      { id: 'foreign', content: 'Untraceable model-derived profile', sessionId: 'foreign' },
    ];
    await m.maintenance.flush();
    expect(m.repositories.generations.get(rebuilding.id)?.state).toBe('failed');
    expect(m.knowledge.state().activeGenerationId).toBe(old);
    const recallResult = await m.coordinator.prepareRecall(recall());
    expect(recallResult.items[0]?.text).toBe('New version');
  });
});
