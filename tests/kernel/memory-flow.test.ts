import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { RuntimeMemoryFlow } from '../../src/runtime/flows/memory.js';
import { createMemoryServices, type MemoryRepositories } from '../../src/kernel/memory/index.js';
import {
  ExecutionService,
  type ControlReceipt,
  type AssignmentExecutionSpec,
  type WorkerGateway,
  type WorkerObservation,
} from '../../src/kernel/execution/index.js';
import { TaskService, type Task, type TaskRepositories } from '../../src/kernel/tasks/index.js';
import { PolicyService } from '../../src/kernel/policy/index.js';
import { OperationRunner } from '../../src/kernel/operations/index.js';
import type { AuthorizationScope, Principal } from '../../src/kernel/shared/ports.js';
import type { Information } from '../../src/kernel/information/index.js';

const dbs: KernelDatabase[] = [];
afterEach(() => dbs.splice(0).forEach((db) => db.close()));
const owner: Principal = { id: 'owner', kind: 'owner', verified: true };
const at = '2026-11-11T00:00:00.000Z';
class Gateway implements WorkerGateway {
  stops: string[] = [];
  passiveContext = true;
  delivered: Array<{ assignmentId: string; input: unknown }> = [];
  observations = new Map<string, WorkerObservation>();
  stopStage: ControlReceipt['stage'] = 'confirmed';
  capabilities() {
    return {
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: true,
      learningProposal: true,
      cooperativeStop: true,
      detachable: true,
      passiveContext: this.passiveContext,
    };
  }
  async start(spec: AssignmentExecutionSpec) {
    const session = spec.session ?? {
      kind: 'native' as const,
      harness: 'pi',
      nodeId: 'host',
      opaqueRef: `native:${spec.assignmentId}`,
      contextGeneration: 1,
    };
    this.observations.set(spec.assignmentId, {
      assignmentId: spec.assignmentId,
      state: 'running',
      session,
      events: [],
      observedAt: at,
    });
    return {
      commandId: `start:${spec.assignmentId}`,
      assignmentId: spec.assignmentId,
      stage: 'confirmed' as const,
      scope: 'local_assignment' as const,
      session,
    };
  }
  async observe(assignmentId: string) {
    return (
      this.observations.get(assignmentId) ?? {
        assignmentId,
        state: 'unknown' as const,
        events: [],
        observedAt: at,
      }
    );
  }
  async deliverInput(assignmentId: string, _placement?: unknown, input?: unknown) {
    this.delivered.push({ assignmentId, input });
    return {
      commandId: 'input',
      assignmentId,
      stage: 'delivered' as const,
      scope: 'local_assignment' as const,
    };
  }
  async requestStop(assignmentId: string) {
    this.stops.push(assignmentId);
    if (this.stopStage === 'confirmed') {
      const old = await this.observe(assignmentId);
      this.observations.set(assignmentId, { ...old, state: 'stopped' });
    }
    return {
      commandId: `stop:${assignmentId}`,
      assignmentId,
      stage: this.stopStage,
      scope: 'local_assignment' as const,
    };
  }
  async detach(assignmentId: string) {
    return {
      commandId: `detach:${assignmentId}`,
      assignmentId,
      stage: 'confirmed' as const,
      scope: 'local_tracking' as const,
    };
  }
}
function fixture(onRouterContextInvalidated?: (taskId: string, deliveryIds: string[]) => void) {
  const db = new KernelDatabase(':memory:');
  dbs.push(db);
  let sequence = 0;
  const ids = { next: () => `memory-flow-${++sequence}` };
  const clock = { now: () => at };
  const identity = { agentId: 'x1', ownerId: 'owner' };
  const scope: AuthorizationScope = {
    id: 'owner-scope',
    revision: 1,
    actorId: 'owner',
    readScopes: [],
    writeScopes: [],
    allowedPeers: [],
    allowedAudience: [],
    allowMemory: true,
    allowRetention: true,
    allowExternal: false,
    allowedNodes: ['host'],
  };
  const operations = new OperationRunner({ operations: db.repository('operations'), uow: db, clock, ids });
  const repos: TaskRepositories = {
    tasks: db.repository('tasks'),
    inputs: db.repository('inputs'),
    assignments: db.repository('assignments'),
    decisions: db.repository('decisions'),
    followups: db.repository('followups'),
    dependencies: db.repository('dependencies'),
    assessments: db.repository('acceptances'),
    reports: db.repository('reports'),
  };
  const policy = new PolicyService({ identity, clock, rules: db.repository('policies') });
  const tasks = new TaskService({
    repos,
    uow: db,
    clock,
    ids,
    identity,
    operations,
    policy,
  });
  const gateway = new Gateway();
  const execution = new ExecutionService({
    executions: db.assignmentExecutions(),
    sessions: db.repository('sessions'),
    nodes: db.repository('nodes'),
    uow: db,
    clock,
    ids,
    gateway,
    onFact: () => {},
  });
  execution.registerNode({
    id: 'host',
    roles: ['harness'],
    harnesses: ['pi'],
    resources: [],
    lastSeenAt: at,
    bootId: 'boot',
  });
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
  const services = createMemoryServices(
    {
      repositories,
      uow: db,
      identity,
      clock,
      ids,
      hash: (text) => createHash('sha256').update(text).digest('hex'),
    },
    {
      authorizeRecall: (request) =>
        request.taskId
          ? tasks.get(request.taskId).authorization
          : request.role === 'router'
            ? request.authorization
            : scope,
      authorizeDisclosure: (taskId) => tasks.get(taskId).authorization,
    },
  );
  const flow = new RuntimeMemoryFlow({
    services,
    tasks,
    execution,
    policy,
    identity,
    clock,
    ids,
    uow: db,
    metadata: db.repository('metadata'),
    operations,
    ownerAuthorization: () => scope,
    onRouterContextInvalidated,
  });
  const create = () =>
    tasks.create({
      principal: owner,
      informationId: ids.next(),
      threadId: 'thread',
      text: 'Prepare language report',
      authorization: scope,
      criteria: [
        {
          id: 'content',
          description: 'Explain requested subject accurately',
          kind: 'content',
          required: true,
        },
      ],
    });
  const spec = (task: Task, assignmentId = task.currentAssignmentId!): AssignmentExecutionSpec => ({
    taskId: task.id,
    workerId: task.workerId,
    assignmentId: task.currentAssignmentId!,
    epoch: task.assignmentEpoch,
    placement: { nodeId: 'host', harness: 'pi' },
    modelProfileId: 'test',
    criteria: task.criteria.map((c) => c.description),
    inputs: tasks.inputs(task.id).map((input) => ({
      id: input.id,
      text: input.text,
      role: input.role,
      routeRevision: input.routeRevision,
      informationId: input.informationId,
    })),
    memory: [],
    authorization: {
      readResources: [],
      writeResources: [],
      httpOrigins: [],
      allowMemory: true,
      allowLearning: true,
      allowDelegation: false,
      externalPeers: [],
    },
  });
  const start = async (task: Task) => {
    const value = spec(task);
    await execution.start(value);
    tasks.executionFact({
      taskId: task.id,
      assignmentId: value.assignmentId,
      phase: 'started',
    });
    return value;
  };
  const learn = (text = 'Reports use Chinese') =>
    flow.ownerLearn(owner, { key: 'preference.language', text, sourceRefs: ['owner:preference'] });
  const information = (text = 'I prefer concise replies'): Information => ({
    id: ids.next(),
    actorId: 'peer',
    principal: { id: 'peer', kind: 'human', verified: true },
    sourceId: 'chat:1',
    sourceRef: { id: 'source:chat:1', actorId: 'peer', occurredAt: at, kind: 'message' },
    threadId: 'thread',
    text,
    kind: 'message',
    location: { kind: 'direct', id: 'dm', targetIds: ['x1'], audienceIds: ['peer', 'x1'] },
    correlationIds: [],
    followup: false,
    resourceRefs: [],
    status: 'received',
    createdAt: at,
  });
  return {
    db,
    flow,
    tasks,
    repos,
    execution,
    gateway,
    services,
    repositories,
    operations,
    scope,
    create,
    spec,
    start,
    learn,
    information,
  };
}

describe('memory application wiring with independent T, D and Q ownership', () => {
  it('does not recall default preferences for an ordinary task without prepared Router context', async () => {
    const f = fixture();
    f.learn();
    const task = f.create();
    expect(await f.flow.initialRecall(task.id, task.currentAssignmentId!, 'worker')).toEqual([]);
    expect(f.services.coordinator.deliveries()).toEqual([]);
  });
  it('supplies an updated previously used fact without stopping or rebuilding the native Session', async () => {
    const f = fixture();
    f.learn();
    const task = f.create();
    const spec = await f.start(task);
    expect(await f.flow.workerRecall(spec, '*', 'Use my report language')).toHaveLength(1);
    f.learn('Reports use English');
    expect(f.tasks.get(task.id).executionContextFence).toBeUndefined();
    await f.flow.processInvalidations();
    expect(f.gateway.stops).toEqual([]);
    expect(f.tasks.get(task.id).currentAssignmentId).toBe(spec.assignmentId);
    expect(f.gateway.delivered).toHaveLength(1);
    expect(f.gateway.delivered[0]).toMatchObject({
      assignmentId: spec.assignmentId,
      input: { role: 'reference', deliveryIntent: { timing: 'passive', wake: false } },
    });
    expect(JSON.stringify(f.gateway.delivered[0])).toContain('Reports use English');
    await f.flow.processInvalidations();
    expect(f.gateway.delivered).toHaveLength(1);
    f.flow.ownerForget(owner, 'preference.language');
    expect(f.tasks.get(task.id).executionContextFence).toBeDefined();
  });
  it('on a warm continuation supplies only changed versions of previously read Worker memory', async () => {
    const f = fixture();
    f.learn();
    const task = f.create();
    const first = await f.start(task);
    const old = await f.flow.workerRecall(first, '*', 'Use my report language');
    expect(old).toHaveLength(1);
    const next = f.tasks.assign(task.id);
    const count = f.services.coordinator.deliveries().length;
    expect(await f.flow.initialRecall(task.id, next.id, 'worker', task.workerId, old)).toEqual([]);
    expect(f.services.coordinator.deliveries()).toHaveLength(count);
    f.learn('Reports use English');
    const changed = await f.flow.initialRecall(task.id, next.id, 'worker', task.workerId, old);
    expect(changed).toEqual([
      expect.objectContaining({ id: old[0]!.id, version: 2, text: 'Reports use English' }),
    ]);
    expect(f.services.coordinator.deliveries().at(-1)).toMatchObject({
      assignmentId: next.id,
      refs: [{ id: old[0]!.id, version: 2 }],
    });
    expect(await f.flow.initialRecall(task.id, next.id, 'worker', task.workerId, [...changed, ...old])).toEqual([]);
  });
  it('does not block task processing when an optional Worker cannot accept passive memory updates', async () => {
    const f = fixture();
    f.gateway.passiveContext = false;
    f.learn();
    const task = f.create();
    const spec = await f.start(task);
    await f.flow.workerRecall(spec, '*', 'Use report language');
    f.learn('Reports use English');
    const before = f.services.coordinator.deliveries().length;
    await expect(f.flow.processInvalidations()).resolves.toEqual([]);
    await expect(f.flow.processInvalidations()).resolves.toEqual([]);
    expect(f.services.coordinator.deliveries()).toHaveLength(before);
    expect(f.tasks.get(task.id).status).toBe('running');
    expect(f.gateway.stops).toEqual([]);
    await f.flow.workerRecall(spec, '*', 'Use report language');
    await f.flow.processInvalidations();
    expect(f.gateway.delivered).toEqual([]);
  });
  it('retains an actual Router delivery across ordinary ownerLearn correction and transfers the current version', async () => {
    const reviews: Array<{ taskId: string; ids: string[] }> = [];
    const f = fixture((taskId, ids) => reviews.push({ taskId, ids }));
    f.learn();
    const result = await f.flow.routerRecall({
      requesterId: 'x1',
      contextId: 'retained-decision-context',
      authorization: f.scope,
      query: '*',
      purpose: 'Prepare current language context',
    });
    const task = f.create();
    f.flow.linkDecisionContext(task.id, [result.deliveryId]);
    f.learn('Reports use English');
    const q = f.services.coordinator;
    const retained = () => q.deliveries().find((delivery) => delivery.id === result.deliveryId)!;
    expect(retained().contextRetiredAt).toBeUndefined();
    expect(retained().refs[0].version).toBe(1);
    expect(f.flow.isRouterContextCurrent(['retained-decision-context'])).toBe(true);
    expect(() => q.retireInvalidatedRouterContext(task.id, [result.deliveryId])).toThrow(/current/i);
    await f.flow.processInvalidations();
    await f.flow.processInvalidations();
    expect(retained().contextRetiredAt).toBeUndefined();
    expect(reviews).toEqual([]);
    expect(f.tasks.get(task.id).executionContextFence).toBeUndefined();
    expect(f.tasks.decisions(task.id)).toEqual([]);
    const fragments = await f.flow.initialRecall(task.id, task.currentAssignmentId!, 'worker');
    expect(fragments).toEqual([expect.objectContaining({ version: 2, text: 'Reports use English' })]);
    expect(
      q
        .deliveries()
        .some(
          (delivery) =>
            delivery.assignmentId === task.currentAssignmentId &&
            delivery.reusedFrom === result.deliveryId &&
            delivery.refs[0]?.version === 2,
        ),
    ).toBe(true);
  });

  it.each(['withdrawal', 'restriction'] as const)(
    'retires actual %s Router context once under policy without inventing owner approval',
    async (kind) => {
      const reviews: Array<{ taskId: string; ids: string[] }> = [];
      const f = fixture((taskId, ids) => reviews.push({ taskId, ids }));
      f.learn();
      const result = await f.flow.routerRecall({
        requesterId: 'x1',
        contextId: 'decision-context',
        authorization: f.scope,
        query: '*',
        purpose: 'Define criteria',
      });
      const task = f.create();
      f.flow.linkDecisionContext(task.id, [result.deliveryId]);
      if (kind === 'withdrawal') f.flow.ownerForget(owner, 'preference.language');
      else
        f.flow.ownerLearn(owner, {
          key: 'preference.language',
          text: 'Reports use Chinese',
          internalAccess: false,
        });
      await f.flow.processInvalidations();
      await f.flow.processInvalidations();
      expect(reviews).toEqual([{ taskId: task.id, ids: [result.deliveryId] }]);
      const q = f.services.coordinator;
      expect(() =>
        q.retireRouterContext(task.id, { id: 'peer', kind: 'agent', verified: true }, 'review'),
      ).toThrow(/owner/);
      const old = q.deliveries().find((delivery) => delivery.id === result.deliveryId)!;
      expect(old.contextRetirementDecisionId).toBeUndefined();
      expect(old.contextRetiredBy).toBe('x1');
      expect(old.contextRetirementReason).toMatch(/changed|withdrawn/);
      expect(old.refs[0].version).toBe(1);
      expect(old.status).toBe('delivered');
      const fragments = await f.flow.initialRecall(task.id, task.currentAssignmentId!, 'worker');
      expect(fragments).toEqual([]);
      expect(f.services.knowledge.referenceUsable(old.refs[0])).toBe(false);
    },
  );
  it('detects withdrawn Router context even when withdrawal was processed before T accepted the binding', async () => {
    const reviews: string[][] = [];
    const f = fixture((_taskId, ids) => reviews.push(ids));
    f.learn();
    const recalled = await f.flow.routerRecall({
      requesterId: 'x1',
      contextId: 'pre-task',
      authorization: f.scope,
      query: '*',
      purpose: 'Propose task conditions',
    });
    f.flow.ownerForget(owner, 'preference.language');
    await f.flow.processInvalidations();
    expect(reviews).toEqual([]);
    const task = f.create();
    f.flow.linkDecisionContext(task.id, [recalled.deliveryId]);
    await f.flow.processInvalidations();
    expect(reviews).toEqual([[recalled.deliveryId]]);
  });
  it('credits the local performer of an incoming collaboration rather than its requester', async () => {
    const f = fixture();
    const requested = f.tasks.create({
      principal: { id: 'incoming-requester', kind: 'agent', verified: true },
      informationId: 'incoming-request',
      threadId: 'incoming-thread',
      text: 'Produce a response',
      authorization: f.scope,
      origin: { peerId: 'incoming-requester', collaborationId: 'their-task', threadId: 'incoming-thread' },
    });
    const decision = f.tasks.decisions(requested.id).find((item) => item.status === 'pending')!;
    const task = f.tasks.resolveDecision(decision.id, owner, { approved: true });
    const spec = await f.start(task);
    await f.tasks.submitResult(task.id, {
      assignmentId: spec.assignmentId,

      text: 'The requested response is correct',
      handledInputIds: spec.inputs.map((input) => input.id),
      evidenceRefs: [],
      artifacts: [],
    });
    const candidate = f.flow.completedEvidence(task.id, spec.assignmentId)!;
    expect(candidate.subjectId).toBe(task.workerId);
    expect(candidate.subjectId).not.toBe('incoming-requester');
    expect(candidate.evidenceProviderId).toBe('x1');
    expect(candidate.source).toBe('completion');
    expect(candidate.evidenceKind).toBe('reported-task');
    expect(candidate.sourceRefs).toContain(`task-requester:${task.id}:incoming-requester`);
  });
  it('credits an actual external executor from the completed Assignment placement rather than the local Worker handle', async () => {
    const f = fixture();
    const original = f.create();
    f.execution.registerNode({
      id: 'peer:actual-performer',
      roles: ['harness'],
      harnesses: ['external'],
      resources: [],
      lastSeenAt: at,
      bootId: 'external',
    });
    f.tasks.assign(original.id, { harness: 'external', nodeId: 'peer:actual-performer' });
    const task = f.tasks.get(original.id);
    const spec = f.spec(task);
    spec.placement = { harness: 'external', nodeId: 'peer:actual-performer' };
    await f.execution.start(spec);
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: spec.assignmentId,
      phase: 'started',
    });
    await f.tasks.submitResult(task.id, {
      assignmentId: spec.assignmentId,

      text: 'An externally reported result',
      handledInputIds: spec.inputs.map((input) => input.id),
      evidenceRefs: [{ id: 'external-report:proof', kind: 'report' }],
      artifacts: [],
    });
    const candidate = f.flow.completedEvidence(task.id, spec.assignmentId)!;
    expect(candidate.subjectId).toBe('actual-performer');
    expect(candidate.subjectId).not.toBe(task.workerId);
    expect(candidate.evidenceProviderId).toBe('x1');
    expect(candidate.evidenceKind).toBe('reported-task');
    expect(candidate.sourceRefs).toContain(`task-requester:${task.id}:owner`);
  });
  it('connects all five learning sources without presenting recorded completion as independently assessed content', async () => {
    const f = fixture();
    const explicit = f.learn();
    const info = f.information();
    expect(explicit.state).toBe('accepted');
    expect(f.flow.suggestInformation(info)?.state).toBe('pending');
    expect(f.flow.suggestInformation(f.information('Write a document'))).toBeUndefined();
    const proposed = f.flow.suggestDecision(info, {
      action: 'new',
      reason: 'relationship clue',
      learningSuggestions: [
        { text: 'Peer may know finance', subjectId: 'peer', sourceRefs: [info.sourceRef] },
      ],
    });
    expect(proposed[0].state).toBe('pending');
    const task = f.create();
    const spec = await f.start(task);
    const worker = f.flow.suggestWorker(spec, {
      text: 'Owner may prefer weekly reports',
      sourceRefs: ['document:claim'],
    });
    expect(worker.state).toBe('pending');
    expect(() => f.flow.completedEvidence(task.id, spec.assignmentId)).toThrow(/committed delivery intent/);
    await f.tasks.submitResult(task.id, {
      assignmentId: spec.assignmentId,
      text: 'PRIVATE RESULT BODY must not enter Core',
      handledInputIds: spec.inputs.map((input) => input.id),
      evidenceRefs: [{ id: 'document:evidence', kind: 'source' }],
      artifacts: [],
    });
    const accepted = f.flow.completedEvidence(task.id, spec.assignmentId);
    expect(accepted?.state).toBe('accepted');
    expect(accepted?.text).not.toContain('PRIVATE RESULT');
    expect(accepted?.source).toBe('completion');
    expect(accepted?.evidenceKind).toBe('reported-task');
    expect(accepted?.text).toContain('does not independently validate');
    expect(accepted?.text).not.toContain('criteria were evaluated');
    expect(accepted?.sourceRefs).toContain('document:evidence');
    expect(new Set(f.services.coordinator.candidates().map((c) => c.source)).size).toBe(5);
    expect(f.services.knowledge.currentFacts()).toHaveLength(2);
    expect(f.flow.completedEvidence(task.id, spec.assignmentId)?.id).toBe(accepted?.id);
    expect(f.operations.list().some((o) => o.kind === 'memory.project')).toBe(true);
  });
  it('records an earlier committed delivery after the same Task has continued, without attributing its later inputs', async () => {
    const f = fixture();
    const task = f.create();
    const spec = await f.start(task);
    await f.tasks.submitResult(task.id, {
      assignmentId: spec.assignmentId,

      text: 'First reply',
      handledInputIds: spec.inputs.map((input) => input.id),
      evidenceRefs: [{ id: 'first-reply-source', kind: 'source' }],
      artifacts: [],
    });
    f.tasks.addInput(task.id, owner, 'later-question', 'Where are you running?');
    expect(f.tasks.get(task.id).currentAssignmentId).not.toBe(spec.assignmentId);
    const candidate = f.flow.completedEvidence(task.id, spec.assignmentId)!;
    expect(candidate.assignmentId).toBe(spec.assignmentId);
    expect(candidate.sourceRefs).toContain('first-reply-source');
    expect(candidate.sourceRefs).not.toContain('later-question');
    expect(candidate.text).not.toContain('Where are you running?');
    expect(candidate.evidenceKind).toBe('reported-task');
    expect(f.flow.completedEvidence(task.id, spec.assignmentId)?.id).toBe(candidate.id);
    expect(f.services.knowledge.currentFacts()).toHaveLength(1);
  });
  it('learns the ready result through T committed delivery references instead of operation keys', async () => {
    const f = fixture();
    const task = f.create();
    const spec = await f.start(task);
    const result = {
      assignmentId: spec.assignmentId,
      handledInputIds: spec.inputs.map((input) => input.id),
      artifacts: [],
      evidenceRefs: [],
    };
    await f.tasks.submitResult(task.id, { ...result, replyId: 'native-final', text: 'Final answer' });
    const committed = f.tasks.committedResultDelivery(task.id, spec.assignmentId)!;
    expect(committed.result.replyId).toBe('native-final');
    const candidate = f.flow.completedEvidence(task.id, spec.assignmentId)!;
    expect(candidate.sourceRefs).toContain(`worker-report:${committed.reportId}`);
    expect(candidate.sourceRefs).toContain(`result-delivery-intent:${committed.deliveryOperationId}`);
    expect(f.flow.completedEvidence(task.id, spec.assignmentId)?.id).toBe(candidate.id);
  });
  it('requires trusted Host provenance for automatic completion learning and never upgrades its evidence kind', () => {
    const f = fixture();
    const proposal = {
      source: 'completion' as const,
      principal: { id: 'peer', kind: 'agent' as const, verified: true },
      authorization: f.scope,
      key: 'claimed.completed',
      text: 'A reported completion',
      sourceRefs: ['delivery-intent:claimed'],
      recordedDelivery: true,
      evidenceKind: 'owner-confirmed' as const,
    };
    const peerClaim = f.services.coordinator.submitLearning(proposal);
    expect(peerClaim.state).toBe('pending');
    expect(peerClaim.evidenceKind).toBe('reported-task');
    const host = { id: 'x1', kind: 'agent' as const, verified: true };
    expect(
      f.services.coordinator.submitLearning({
        ...proposal,
        key: 'unrecorded',
        principal: host,
        recordedDelivery: false,
      }).state,
    ).toBe('pending');
    const recorded = f.services.coordinator.submitLearning({ ...proposal, key: 'recorded', principal: host });
    expect(recorded.state).toBe('accepted');
    expect(f.services.knowledge.get(recorded.factId!)?.evidenceKind).toBe('reported-task');
    expect(
      f.services.coordinator.submitLearning({
        ...proposal,
        key: 'retention-disabled',
        principal: host,
        authorization: { ...f.scope, allowRetention: false },
      }).state,
    ).toBe('pending');
  });
  it('records inherited memory for nested native forks using actual ancestors, excluding sibling contexts', async () => {
    const f = fixture();
    f.learn();
    f.flow.ownerLearn(owner, { key: 'private.branch-a', text: 'Saffron background for branch A' });
    f.flow.ownerLearn(owner, { key: 'private.sibling', text: 'Willow background for unrelated sibling' });
    const task = f.create();
    const spec = await f.start(task);
    const record = (id: string, parentId?: string) =>
      f.execution.recordWork(spec.assignmentId, {
        id,
        parentId,
        taskId: task.id,
        assignmentId: spec.assignmentId,
        epoch: spec.epoch,
        kind: 'subagent',
        state: 'active',
        updatedAt: at,
      });
    record('child-a');
    record('sibling');
    record('child-b', 'child-a');
    await f.flow.workerRecall(spec, 'language', 'Main Worker context');
    await f.flow.workerRecall(spec, 'saffron', 'Branch A additional context', 'child-a');
    const parentDelivery = f.services.coordinator
      .deliveries()
      .find(
        (delivery) =>
          delivery.executionRecipientId === 'child-a' && delivery.query === 'saffron' && !delivery.reusedFrom,
      )!;
    await f.flow.workerRecall(spec, 'willow', 'Sibling-only context', 'sibling');
    const fragments = await f.flow.workerRecall(spec, 'unmatched-query-zz', 'Prepare nested fork', 'child-b');
    expect(fragments.map((fragment) => fragment.text)).toEqual(
      expect.arrayContaining(['Reports use Chinese', 'Saffron background for branch A']),
    );
    expect(fragments.map((fragment) => fragment.text)).not.toContain(
      'Willow background for unrelated sibling',
    );
    expect(f.services.coordinator.deliveries()).toContainEqual(
      expect.objectContaining({
        executionRecipientId: 'child-b',
        reusedFrom: parentDelivery.id,
        status: 'delivered',
        refs: expect.arrayContaining([expect.objectContaining({ version: 1 })]),
      }),
    );
  });
  it('rejects a cyclic native lineage before delivering inherited memory', async () => {
    const f = fixture();
    f.learn();
    const task = f.create();
    const spec = await f.start(task);
    for (const [id, parentId] of [
      ['child-a', 'child-b'],
      ['child-b', 'child-a'],
    ])
      f.execution.recordWork(spec.assignmentId, {
        id,
        parentId,
        taskId: task.id,
        assignmentId: spec.assignmentId,
        epoch: spec.epoch,
        kind: 'subagent',
        state: 'active',
        updatedAt: at,
      });
    await expect(f.flow.workerRecall(spec, '*', 'Invalid fork', 'child-b')).rejects.toThrow(/cycle/);
    expect(f.services.coordinator.deliveries()).toHaveLength(0);
  });
  it('derives Worker memory access from current T scope and rejects forged or stale RunSpecs', async () => {
    const f = fixture();
    f.learn();
    const task = f.create();
    const spec = await f.start(task);
    const fragments = await f.flow.workerRecall(
      { ...spec, authorization: { ...spec.authorization, allowMemory: false } },
      '*',
      'Prepare report',
    );
    expect(fragments).toHaveLength(1);
    const usage = f.services.coordinator.deliveries().at(-1)!;
    expect(usage.status).toBe('delivered');
    expect(usage.requesterId).toBe(task.workerId);
    expect(usage.authorizationId).toBe(task.authorization.id);
    expect(f.execution.sessionForAssignment(spec.assignmentId)?.memoryRefs).toContainEqual({
      id: fragments[0].id,
      version: 1,
    });
    await expect(f.flow.workerRecall({ ...spec, workerId: 'forged' }, '*', 'Forge access')).rejects.toThrow(
      /mismatched/,
    );
    const current = f.tasks.get(task.id);
    f.repos.tasks.save({
      ...current,
      authorization: { ...current.authorization, revision: 2, allowMemory: false },
    });
    await expect(
      f.flow.workerRecall(
        { ...spec, authorization: { ...spec.authorization, allowMemory: true } },
        '*',
        'Ignore revocation',
      ),
    ).rejects.toMatchObject({ code: 'MEMORY_AUTHORIZATION_REQUIRED', disposition: 'pending' });
    expect(
      f.tasks
        .decisions(task.id)
        .filter((item) => item.kind === 'memory_authorization' && item.status === 'pending'),
    ).toHaveLength(1);
    expect(f.tasks.get(task.id).authorization.allowMemory).toBe(false);
    await f.execution.requestStop(spec.assignmentId);
    await expect(f.flow.workerRecall(spec, '*', 'Late callback')).rejects.toThrow(/mismatched/);
  });
  it('enforces actual owner identity and routes Router access through trusted composition grants', async () => {
    const f = fixture();
    f.learn();
    expect(() =>
      f.flow.ownerLearn({ id: 'owner', kind: 'owner', verified: false }, { key: 'bad', text: 'x' }),
    ).toThrow(/Verified owner/);
    expect(() =>
      f.flow.ownerForget({ id: 'peer', kind: 'agent', verified: true }, 'preference.language'),
    ).toThrow(/Verified owner/);
    await expect(
      f.flow.routerRecall({
        requesterId: 'peer',
        contextId: 'ctx',
        authorization: f.scope,
        query: '*',
        purpose: 'Inspect owner',
      }),
    ).rejects.toThrow(/identity mismatch/);
    const result = await f.flow.routerRecall({
      requesterId: 'x1',
      contextId: 'ctx',
      authorization: { ...f.scope, allowMemory: false },
      query: '*',
      purpose: 'Trusted Router context',
    });
    expect(result.items).toHaveLength(0);
    expect(result.status).toBe('denied');
    const candidate = f.flow.suggestInformation(f.information())!;
    f.flow.resolveLearning(owner, candidate.id, 'accept');
    expect(f.services.knowledge.currentFacts()).toHaveLength(2);
  });
  it('withdraws facts immediately, fences affected Session lineage, and never treats stop acceptance as execution termination', async () => {
    const f = fixture();
    f.learn();
    const task = f.create();
    const spec = await f.start(task);
    const fragments = await f.flow.workerRecall(spec, '*', 'Work');
    f.gateway.stopStage = 'accepted';
    f.flow.ownerForget(owner, 'preference.language');
    expect(f.flow.validateFragments(fragments)).toBe(false);
    const affected = await f.flow.processInvalidations();
    expect(affected).toContain(spec.assignmentId);
    expect(f.tasks.get(task.id).status).toBe('recoverable');
    expect(f.execution.getExecution(spec.assignmentId).state).toBe('running');
    expect(f.execution.sessionForAssignment(spec.assignmentId)?.state).toBe('invalidated');
    expect(f.execution.listExecutions()).toHaveLength(1);
    expect(f.tasks.assignments(task.id)).toHaveLength(1);
    const stops = f.gateway.stops.length;
    await f.flow.processInvalidations();
    expect(f.gateway.stops).toHaveLength(stops);
    f.gateway.stopStage = 'confirmed';
    await f.execution.requestStop(spec.assignmentId);
    expect(f.execution.getExecution(spec.assignmentId).state).toBe('stopped');
    expect((await f.flow.ownerRecall(owner, '*')).items).toEqual([]);
  });
  it('keeps prepared Router-supplied deliveries recoverable when withdrawal occurs before a native Session exists', async () => {
    const f = fixture();
    f.learn();
    const task = f.create();
    const recalled = await f.flow.routerRecall({
      requesterId: 'x1',
      contextId: 'prepared',
      authorization: f.scope,
      query: '*',
      purpose: 'Prepare this task',
    });
    f.flow.linkDecisionContext(task.id, [recalled.deliveryId]);
    const spec = f.spec(task);
    spec.memory = await f.flow.initialRecall(task.id, spec.assignmentId, 'worker');
    expect(spec.memory).toHaveLength(1);
    expect(f.services.coordinator.deliveries().at(-1)).toMatchObject({
      taskId: task.id,
      assignmentId: spec.assignmentId,
    });
    expect(
      f.db
        .repository('metadata')
        .list()
        .some((item) => item.id.startsWith('memory-prepared-run:')),
    ).toBe(false);
    const other = f.create();
    const count = f.services.coordinator.deliveries().length;
    await expect(f.flow.initialRecall(other.id, spec.assignmentId, 'worker')).rejects.toThrow(
      /active Task assignment/,
    );
    expect(f.services.coordinator.deliveries()).toHaveLength(count);
    f.flow.ownerForget(owner, 'preference.language');
    await f.flow.processInvalidations();
    expect(f.tasks.get(task.id).status).toBe('recoverable');
    expect(f.tasks.get(task.id).executionContextFence).toMatchObject({
      assignmentId: spec.assignmentId,
    });
    expect(f.tasks.get(other.id).executionContextFence).toBeUndefined();
    expect(f.flow.validateFragments(spec.memory)).toBe(false);
    // A racing caller must check validateFragments. Even if it did not, the next invalidation pass fences it.
    await f.execution.start(spec);
    await f.flow.processInvalidations();
    expect(f.execution.getExecution(spec.assignmentId).state).toBe('stopped');
    expect(f.execution.sessionForAssignment(spec.assignmentId)?.state).toBe('invalidated');
  });
  it('withdraws memory and atomically persists projection work with the source mutation', async () => {
    const f = fixture();
    f.learn();
    const before = f.services.knowledge.state().sourceRevision;
    const forgotten = f.flow.ownerForget(owner, 'preference.language');
    expect(forgotten.active).toBe(false);
    expect(f.services.knowledge.state().sourceRevision).toBe(before + 1);
    expect((await f.flow.ownerRecall(owner, '*')).items).toEqual([]);
    const project = f.operations.list().filter((o) => o.kind === 'memory.project');
    expect(project).toHaveLength(2);
    expect(f.services.coordinator.invalidations()).toHaveLength(1);
  });
  it('does not attach a delayed pre-start invalidation to a newer Assignment', async () => {
    const f = fixture();
    f.learn();
    const task = f.create();
    const spec = f.spec(task);
    await f.flow.initialRecall(task.id, spec.assignmentId, 'worker');
    const next = f.tasks.assign(task.id);
    f.learn('Reports use English');
    await f.flow.processInvalidations();
    const current = f.tasks.get(task.id);
    expect(current.currentAssignmentId).toBe(next.id);
    expect(current.status).toBe('queued');
    expect(f.execution.executionForAssignment(next.id)).toBeUndefined();
  });
  it('treats a whole-task external executor as an actual memory audience before preparing its brief', async () => {
    const f = fixture();
    f.learn();
    const task = f.create();
    f.repos.tasks.save({
      ...task,
      authorization: {
        ...task.authorization,
        allowExternal: true,
        allowedPeers: ['peer'],
        allowedAudience: ['peer'],
      },
    });
    const context = await f.flow.routerRecall({
      requesterId: 'x1',
      contextId: 'external-preparation',
      authorization: f.scope,
      query: '*',
      purpose: 'Prepare external work',
    });
    f.flow.linkDecisionContext(task.id, [context.deliveryId]);
    expect(await f.flow.initialRecall(task.id, task.currentAssignmentId!, 'worker', 'peer')).toEqual([]);
    expect(f.services.coordinator.deliveries().at(-1)?.audience).toEqual(['peer']);
    f.flow.ownerLearn(owner, {
      key: 'preference.language',
      text: 'Reports use Chinese',
      allowedRecipients: ['owner', 'peer'],
    });
    const current = await f.flow.routerRecall({
      requesterId: 'x1',
      contextId: 'external-current',
      authorization: f.scope,
      query: '*',
      purpose: 'Prepare external work',
    });
    f.flow.linkDecisionContext(task.id, [current.deliveryId]);
    const fragments = await f.flow.initialRecall(task.id, task.currentAssignmentId!, 'worker', 'peer');
    expect(fragments).toHaveLength(1);
    expect(fragments[0].version).toBe(2);
  });
});
