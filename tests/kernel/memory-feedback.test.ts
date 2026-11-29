import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import {
  createMemoryServices,
  type MemoryCorePort,
  type MemoryDependencies,
  type RecallRequest,
} from '../../src/kernel/memory/index.js';
import type { FeedbackSignal, FeedbackSink } from '../../src/kernel/shared/feedback.js';

const databases: KernelDatabase[] = [];
afterEach(() => databases.splice(0).forEach((db) => db.close()));
function feedback() {
  const signals: FeedbackSignal[] = [],
    resolved: string[] = [];
  const sink: FeedbackSink = {
    report: (signal) => {
      signals.push(signal);
    },
    resolve: (key) => {
      resolved.push(key);
    },
  };
  return { signals, resolved, sink };
}
class Core implements MemoryCorePort {
  available = true;
  loseReceipt = false;
  failSearch = false;
  contaminate = false;
  hideReadback = false;
  adds = 0;
  rows: Array<{ generation: string; session: string; id: string; content: string }> = [];
  async health() {
    return { available: this.available, keywordIndex: true };
  }
  async add(generation: string, session: string, content: string) {
    const id = `row-${++this.adds}`;
    this.rows.push({ generation, session, content, id });
    if (this.loseReceipt) {
      this.loseReceipt = false;
      throw Error('secret-token-do-not-publish');
    }
    return [id];
  }
  async query(generation: string, session: string) {
    return this.hideReadback
      ? []
      : this.rows.filter((row) => row.generation === generation && row.session === session);
  }
  async search(generation: string) {
    if (this.failSearch) throw Error('secret-token-do-not-publish');
    return this.contaminate
      ? [{ id: 'foreign', content: 'not a valid generation' }]
      : this.rows.filter((row) => row.generation === generation);
  }
  async deleteSession(generation: string, session: string) {
    this.rows = this.rows.filter((row) => row.generation !== generation || row.session !== session);
  }
}
function fixture(core = new Core()) {
  const db = new KernelDatabase(':memory:');
  databases.push(db);
  const f = feedback();
  let id = 0;
  const dependencies: MemoryDependencies = {
    repositories: {
      facts: db.repository('memory_facts'),
      versions: db.repository('memory_versions'),
      candidates: db.repository('learning_candidates'),
      deliveries: db.repository('memory_deliveries'),
      disclosures: db.repository('disclosures'),
      generations: db.repository('projection_generations'),
      projections: db.repository('memory_projections'),
      invalidations: db.repository('memory_invalidations'),
      state: db.repository('memory_state'),
    },
    identity: { ownerId: 'owner', agentId: 'agent' },
    uow: db,
    ids: { next: () => `feedback-memory-${++id}` },
    clock: { now: () => new Date().toISOString() },
    hash: (value) => createHash('sha256').update(value).digest('hex'),
    core,
    feedback: f.sink,
  };
  const services = createMemoryServices(dependencies);
  const authorization = {
    id: 'grant',
    revision: 1,
    actorId: 'owner',
    readScopes: [],
    writeScopes: [],
    allowedPeers: ['peer'],
    allowedAudience: ['peer'],
    allowMemory: true,
    allowRetention: true,
    allowExternal: true,
    allowedNodes: [],
  };
  services.gateway.submitCandidate({
    source: 'owner',
    principal: { id: 'owner', kind: 'owner', verified: true },
    explicit: true,
    key: 'preference.language',
    text: 'Use Chinese',
    sourceRefs: ['owner:message'],
    authorization,
  });
  const request: RecallRequest = {
    requesterId: 'worker',
    executionRecipientId: 'worker',
    role: 'worker',
    taskId: 'task',
    assignmentId: 'run',
    purpose: 'Write the report',
    query: '*',
    authorization,
  };
  return { ...services, ...f, dependencies, core, authorization, request };
}

describe('unsent disclosure cancellation and actual transport outcomes', () => {
  const owner = { id: 'owner', kind: 'owner' as const, verified: true };
  function prepared(f: ReturnType<typeof fixture>) {
    return f.coordinator.prepareDisclosure({
      taskId: 'task',
      requesterId: 'agent',
      recipientIds: ['peer'],
      purpose: 'Ask for missing material',
      text: 'Please provide the attachment.',
      sourceRefs: [],
      authorization: f.authorization,
    });
  }
  it('withdraws an obsolete question without inventing an owner decision or failure notice', () => {
    const f = fixture();
    const plan = prepared(f);
    const withdrawn = f.coordinator.cancelDisclosure(plan.id, 'The business question was answered');
    expect(withdrawn.state).toBe('cancelled');
    expect(withdrawn.approvalId).toBeUndefined();
    expect(withdrawn.rejectionId).toBeUndefined();
    expect(f.coordinator.readyDisclosure(plan.id)).toBeUndefined();
    expect(() => f.coordinator.approveDisclosure(plan.id, owner, 'late-approval')).toThrow(/Cancelled/);
    expect(() =>
      f.coordinator.replaceDisclosure(plan.id, owner, { text: 'Old question again' }, 'replacement'),
    ).toThrow(/Cancelled/);
    expect(f.coordinator.cancelDisclosure(plan.id, 'Repeated cleanup')).toEqual(withdrawn);
    expect(f.signals).toEqual([]);
  });
  it('keeps an in-flight received receipt after cancellation and never revokes actual delivery', () => {
    const f = fixture();
    const plan = prepared(f);
    f.coordinator.confirmDisclosure(plan.id, { stage: 'enqueued', evidenceRef: 'outbox-id' });
    f.coordinator.cancelDisclosure(plan.id, 'Answered while the HTTP request was in flight');
    const received = f.coordinator.confirmDisclosure(plan.id, {
      stage: 'received',
      evidenceRef: 'outbox-id',
    });
    expect(received.state).toBe('delivered');
    expect(received.deliveryEvidence.map((item) => item.stage)).toEqual([
      'enqueued',
      'withdrawn',
      'received',
    ]);
    expect(f.coordinator.cancelDisclosure(plan.id, 'Too late')).toEqual(received);
    expect(f.coordinator.confirmDisclosure(plan.id, { stage: 'received', evidenceRef: 'outbox-id' })).toEqual(
      received,
    );
  });
  it('records a definitive transport failure once without duplicating COM feedback', () => {
    const f = fixture();
    const plan = prepared(f);
    f.coordinator.confirmDisclosure(plan.id, { stage: 'enqueued', evidenceRef: 'outbox-id' });
    // Permission may change after the actual request: the outcome is still a transport fact.
    f.coordinator.holdDisclosure(plan.id, 'Permission changed in flight');
    const receipt = { stage: 'transport_failed', evidenceRef: 'outbox-id', failed: true, notify: false };
    const failed = f.coordinator.confirmDisclosure(plan.id, receipt);
    expect(failed.state).toBe('failed');
    expect(f.coordinator.confirmDisclosure(plan.id, receipt)).toEqual(failed);
    expect(f.signals).toEqual([]);
  });
  it('does not cancel an already admitted native action as though nothing happened', () => {
    const f = fixture();
    const plan = prepared(f);
    f.coordinator.recordIssuedDisclosure(plan.id, 'native-call');
    expect(() => f.coordinator.cancelDisclosure(plan.id, 'Obsolete')).toThrow(/reconciled/);
    expect(f.coordinator.disclosures().find((item) => item.id === plan.id)?.state).toBe('prepared');
  });
  it('keeps the delivery outcome retryable when saving its feedback fails', () => {
    const f = fixture();
    const plan = prepared(f);
    f.coordinator.confirmDisclosure(plan.id, { stage: 'enqueued', evidenceRef: 'outbox-id' });
    const original = f.dependencies.feedback!.report;
    f.dependencies.feedback!.report = () => {
      throw new Error('Feedback persistence unavailable');
    };
    const receipt = { stage: 'transport_failed', evidenceRef: 'outbox-id', failed: true };
    expect(() => f.coordinator.confirmDisclosure(plan.id, receipt)).toThrow(/Feedback persistence/);
    expect(f.coordinator.disclosures().find((item) => item.id === plan.id)?.state).toBe('prepared');
    f.dependencies.feedback!.report = original;
    expect(f.coordinator.confirmDisclosure(plan.id, receipt).state).toBe('failed');
    expect(f.signals.filter((signal) => signal.code === 'DISCLOSURE_DELIVERY_FAILED')).toHaveLength(1);
  });
});

describe('memory failure explanations and recovery', () => {
  it('does not manufacture an incident for healthy local learning and confirmed projection', async () => {
    const f = fixture();
    await f.maintenance.flush();
    expect(f.signals).toEqual([]);
  });
  it('keeps host facts usable while Core is offline and closes the same health incident on recovery', async () => {
    const f = fixture();
    f.core.available = false;
    await f.maintenance.flush();
    await f.maintenance.flush();
    expect(new Set(f.signals.map((signal) => signal.key))).toEqual(new Set(['memory:core:health']));
    expect(f.signals[0]).toMatchObject({
      state: 'degraded',
      audience: 'owner',
      code: 'MEMORY_CORE_UNAVAILABLE',
    });
    expect(f.dependencies.repositories.projections.list()[0].state).toBe('queued');
    expect((await f.coordinator.prepareRecall(f.request)).items).toHaveLength(1);
    f.core.available = true;
    await f.maintenance.flush();
    expect(f.resolved).toContain('memory:core:health');
    expect(f.dependencies.repositories.projections.list()[0].state).toBe('confirmed');
  });
  it('reports actual recall degradation with task context, retains local facts and reports recovery', async () => {
    const f = fixture();
    await f.maintenance.flush();
    f.core.failSearch = true;
    expect(await f.coordinator.prepareRecall(f.request)).toMatchObject({
      degraded: true,
      items: [{ text: 'Use Chinese' }],
    });
    expect(f.signals.at(-1)).toMatchObject({
      code: 'MEMORY_RECALL_DEGRADED',
      taskId: 'task',
      assignmentId: 'run',
      key: 'memory:recall:task',
    });
    expect(JSON.stringify(f.signals)).not.toContain('secret-token');
    f.core.failSearch = false;
    await f.coordinator.prepareRecall(f.request);
    expect(f.resolved).toContain('memory:recall:task');
  });
  it('explains an uncertain write without blindly repeating it, then resolves after readback', async () => {
    const f = fixture();
    f.core.loseReceipt = true;
    f.core.hideReadback = true;
    await f.maintenance.flush();
    expect(f.signals.at(-1)).toMatchObject({ code: 'MEMORY_PROJECTION_RETRY', state: 'retrying' });
    const key = f.signals.at(-1)!.key;
    await f.maintenance.flush();
    expect(f.signals.at(-1)).toMatchObject({
      state: 'waiting',
      message: expect.stringContaining('送达仍未知'),
      next: expect.stringContaining('重建检索'),
    });
    f.core.hideReadback = false;
    await f.maintenance.flush();
    expect(f.core.adds).toBe(1);
    expect(f.dependencies.repositories.projections.list()[0].state).toBe('confirmed');
    expect(f.resolved).toContain(key);
  });
  it('explains an accepted write whose readback is still pending without submitting it twice', async () => {
    const f = fixture();
    f.core.hideReadback = true;
    await f.maintenance.flush();
    expect(f.dependencies.repositories.projections.list()[0].state).toBe('accepted');
    expect(f.signals.at(-1)).toMatchObject({
      code: 'MEMORY_PROJECTION_AWAITING_CONFIRMATION',
      severity: 'info',
    });
    const key = f.signals.at(-1)!.key;
    f.core.hideReadback = false;
    await f.maintenance.flush();
    expect(f.core.adds).toBe(1);
    expect(f.resolved).toContain(key);
  });
  it('reports a failed rebuild without switching the live generation and closes it only after a valid replacement', async () => {
    const f = fixture();
    await f.maintenance.flush();
    const original = f.knowledge.state().activeGenerationId;
    const building = f.maintenance.requestRebuild();
    f.core.contaminate = true;
    await f.maintenance.flush();
    expect(f.dependencies.repositories.generations.get(building.id)?.state).toBe('failed');
    expect(f.knowledge.state().activeGenerationId).toBe(original);
    expect(f.signals.at(-1)).toMatchObject({ code: 'MEMORY_REBUILD_FAILED', requiresAction: true });
    f.core.contaminate = false;
    f.maintenance.requestRebuild();
    await f.maintenance.flush();
    expect(f.knowledge.state().activeGenerationId).not.toBe(original);
    expect(f.resolved).toContain(`memory:generation:${building.id}`);
  });
  it('makes a local disclosure refusal visible without claiming that the peer rejected or received it', () => {
    const f = fixture();
    const plan = f.coordinator.prepareDisclosure({
      taskId: 'task',
      assignmentId: 'run',
      requesterId: 'agent',
      recipientIds: ['peer'],
      purpose: 'Collaborate',
      text: 'Approved public materials',
      sourceRefs: [],
      authorization: f.authorization,
    });
    const rejected = f.coordinator.rejectDisclosure(
      plan.id,
      { id: 'owner', kind: 'owner', verified: true },
      'decision',
    );
    expect(rejected.state).toBe('failed');
    expect(rejected.deliveryEvidence.map((entry) => entry.stage)).toEqual(['owner_rejected']);
    expect(f.signals.at(-1)).toMatchObject({
      code: 'DISCLOSURE_REJECTED',
      taskId: 'task',
      state: 'failed',
      audience: 'both',
    });
  });
});
