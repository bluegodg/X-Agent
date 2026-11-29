import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import {
  NativeAgentFlow,
  NativeInteractionRequiredError,
  type NativeToolCall,
} from '../../src/runtime/flows/native-agent.js';
import { TaskService } from '../../src/kernel/tasks/index.js';
import { OperationRunner } from '../../src/kernel/operations/index.js';
import { PolicyService } from '../../src/kernel/policy/index.js';
import { createMemoryServices, type MemoryDependencies } from '../../src/kernel/memory/index.js';
import type { AuthorizationScope, Principal } from '../../src/kernel/shared/ports.js';
import type { AssignmentExecution, AssignmentExecutionSpec } from '../../src/kernel/execution/index.js';

const databases: KernelDatabase[] = [];
afterEach(() => databases.splice(0).forEach((database) => database.close()));
const owner: Principal = { id: 'owner', kind: 'owner', verified: true };
const nativeGrant = {
  profileId: 'personal',
  revision: 'configured-revision',
  trust: 'trusted-native' as const,
};
const local: NativeToolCall = {
  toolCallId: 'call-1',
  toolName: 'bash',
  input: { command: 'pwd' },
  effect: 'process',
};
const external: NativeToolCall = {
  toolCallId: 'call-external',
  toolName: 'mcp_mail.send',
  input: { to: 'peer@example.test', body: 'Technical reports use Chinese' },
  effect: 'external',
  recipientIds: ['peer'],
};

function fixture(authorization: Partial<AuthorizationScope> = {}) {
  const db = new KernelDatabase(':memory:');
  databases.push(db);
  let sequence = 0;
  const ids = { next: () => `native-${++sequence}` };
  const clock = { now: () => '2026-11-12T10:00:00.000Z' };
  const identity = { agentId: 'x1', ownerId: 'owner' };
  const policy = new PolicyService({ identity, rules: db.repository('policies'), clock });
  const operations = new OperationRunner({ operations: db.repository('operations'), uow: db, clock, ids });
  const tasks = new TaskService({
    repos: {
      tasks: db.repository('tasks'),
      inputs: db.repository('inputs'),
      assignments: db.repository('assignments'),
      decisions: db.repository('decisions'),
      followups: db.repository('followups'),
      dependencies: db.repository('dependencies'),
      assessments: db.repository('acceptances'),
      reports: db.repository('reports'),
    },
    uow: db,
    clock,
    ids,
    identity,
    policy,
    operations,
  });
  const grant: AuthorizationScope = {
    id: 'task-grant',
    revision: 1,
    actorId: 'owner',
    readScopes: [],
    writeScopes: [],
    allowedPeers: [],
    allowedAudience: [],
    allowMemory: true,
    allowExternal: false,
    allowRetention: true,
    allowedNodes: ['host'],
    nativeAgent: nativeGrant,
    ...authorization,
  };
  const initialTask = tasks.create({
    principal: owner,
    informationId: 'message:1',
    threadId: 'thread:1',
    text: 'Prepare a technical report',
    authorization: grant,
    harness: grant.nativeAgent?.harness,
  });
  const runs = db.assignmentExecutions<AssignmentExecution>();
  const refs = new Map<string, Array<{ id: string; version: number }>>();
  const execution = {
    getExecution(id: string) {
      const run = runs.get(id);
      if (!run) throw new Error('Assignment not found');
      return run;
    },
    memoryReferences(id: string) {
      return refs.get(id) ?? [];
    },
  };
  function start(session = 'session:one') {
    const task = tasks.get(initialTask.id);
    const assignmentId = task.currentAssignmentId!;
    const spec: AssignmentExecutionSpec = {
      taskId: task.id,
      workerId: task.workerId,
      assignmentId: task.currentAssignmentId!,
      epoch: task.assignmentEpoch,
      placement: { nodeId: 'host', harness: task.preferredHarness },
      modelProfileId: 'test-model',
      agentProfileId: task.authorization.nativeAgent?.profileId ?? 'personal',
      agentProfileRevision: task.authorization.nativeAgent?.revision ?? nativeGrant.revision,
      criteria: [],
      inputs: tasks.inputs(task.id).map(({ id, text }) => ({ id, text })),
      memory: [],
      authorization: {
        readResources: [],
        writeResources: [],
        httpOrigins: [],
        allowMemory: true,
        allowLearning: true,
        allowDelegation: false,
        externalPeers: task.authorization.allowedPeers,
        nativeAgent: task.authorization.nativeAgent,
      },
      session: { kind: 'native', harness: task.preferredHarness, nodeId: 'host', opaqueRef: session, contextGeneration: 1 },
    };
    runs.save({
      id: assignmentId,
      taskId: task.id,
      workerId: task.workerId,
      epoch: spec.epoch,
      placement: spec.placement,
      state: 'running',
      spec,
      session: spec.session,
      seenEventIds: [],
      startedAt: clock.now(),
      updatedAt: clock.now(),
    });
    tasks.executionFact({ taskId: task.id, assignmentId: spec.assignmentId, phase: 'started' });
    return spec;
  }
  const deps: MemoryDependencies = {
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
    uow: db,
    identity,
    clock,
    ids,
    hash: (text) => createHash('sha256').update(text).digest('hex'),
  };
  const memory = createMemoryServices(deps, {
    authorizeRecall: (request) => tasks.get(request.taskId!).authorization,
    authorizeDisclosure: (taskId, _assignmentId, recipients) => {
      const current = tasks.get(taskId).authorization;
      return recipients.every(
        (recipient) => policy.disclosure(current, recipient, recipients).outcome === 'allow',
      )
        ? current
        : { ...current, allowExternal: false };
    },
  });
  const flow = new NativeAgentFlow({
    tasks,
    execution,
    q: memory.coordinator,
    metadata: db.repository('metadata'),
    uow: db,
    identity,
    clock,
    ids,
  });
  const spec = start();
  const answer = (decisionId: string, response?: string, approved = true) => {
    const decision = tasks.decisions(initialTask.id).find((item) => item.id === decisionId)!;
    const task = tasks.resolveDecision(decisionId, owner, { approved, response });
    if (decision.status === 'pending') flow.applyOwnerDecision(decision, approved, task, owner);
  };
  const pause = (action: () => unknown) => {
    let failure: unknown;
    try {
      action();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(NativeInteractionRequiredError);
    return failure as NativeInteractionRequiredError;
  };
  return { db, tasks, policy, flow, memory, refs, runs, spec, start, answer, pause, identity };
}

describe('normal native Agent interaction under Router task ownership', () => {
  it.each([true, false])('delivers a one-time Codex answer (%s) to the same active request and Assignment', (approved) => {
    const f = fixture({ nativeAgent: { ...nativeGrant, harness: 'codex' } });
    const request = { kind: 'confirm' as const, id: 'codex:turn-1:item-2:rpc-3', title: 'Read the heading?' };
    const pending = f.pause(() => f.flow.requestUi(f.spec, request));
    expect(f.pause(() => f.flow.requestUi(f.spec, request)).decisionId).toBe(pending.decisionId);
    expect(f.tasks.get(f.spec.taskId).status).toBe('running');
    expect(f.tasks.blockingDecisions(f.spec.taskId)).toHaveLength(1);
    expect(f.db.repository<{id: string; kind: string}>('operations').list().map(op => op.kind)).not.toContain('execution.stop');
    expect(() => f.flow.requestUi(f.spec, { ...request, title: 'Run something else?' })).toThrow(/changed its content/);
    f.answer(pending.decisionId, undefined, approved);
    expect(f.flow.requestUi(f.spec, request)).toBe(approved);
    f.tasks.nativeDialogFact(f.spec.taskId, f.spec.assignmentId, request.id, 'returned');
    expect(f.tasks.assignments(f.spec.taskId)).toHaveLength(1);
    expect(f.tasks.inputs(f.spec.taskId)).toHaveLength(1);

    const next = f.pause(() => f.flow.requestUi(f.spec, { ...request, id: request.id + ':next' }));
    expect(next.decisionId).not.toBe(pending.decisionId);
    f.tasks.executionFact({ taskId: f.spec.taskId, assignmentId: f.spec.assignmentId, phase: 'stopped', confirmed: true });
    expect(f.tasks.decision(next.decisionId)).toMatchObject({ status: 'pending', closedNativeRequestId: request.id + ':next' });
    f.answer(next.decisionId);
    expect(f.tasks.assignments(f.spec.taskId)).toHaveLength(2);
    const newRequest = f.pause(() => f.flow.requestUi(f.start(), request));
    expect(newRequest.decisionId).not.toBe(pending.decisionId);
  });
  it('commits native-profile scope questions before interruption and resumes only the approved profile', () => {
    const f = fixture({ nativeAgent: undefined });
    const pending = f.pause(() => f.flow.beforeTool(f.spec, local));
    expect(pending.interactionKind).toBe('profile');
    expect(f.tasks.decisions(f.spec.taskId)).toHaveLength(1);
    expect(f.tasks.get(f.spec.taskId).status).toBe('waiting_decision');
    expect(f.pause(() => f.flow.beforeTool(f.spec, local)).decisionId).toBe(pending.decisionId);
    f.answer(pending.decisionId);
    const resumed = f.start();
    expect(f.tasks.get(resumed.taskId).authorization.nativeAgent).toEqual(nativeGrant);
    f.flow.beforeTool(resumed, local);
    f.flow.afterTool(resumed, local, { content: [{ type: 'text', text: 'C:/task' }] });
    expect(f.tasks.get(resumed.taskId).status).toBe('running');
    expect(() => f.flow.beforeTool(resumed, local)).toThrow(/finalized/);
  });

  it('returns real headless UI answers across Assignments in the same native Session, with rejection as a real false answer', () => {
    const f = fixture();
    const request = { kind: 'confirm' as const, id: 'question-stable', title: 'Use the project convention?' };
    const pending = f.pause(() => f.flow.requestUi(f.spec, request));
    expect(pending.interactionKind).toBe('ui');
    f.answer(pending.decisionId, undefined, false);
    const resumed = f.start();
    expect(f.flow.requestUi(resumed, request)).toBe(false);
    f.tasks.assign(resumed.taskId);
    const fresh = f.start('session:separate');
    const separate = f.pause(() => f.flow.requestUi(fresh, request));
    expect(separate.decisionId).not.toBe(pending.decisionId);
  });

  it('uses actual input, select and editor answers, and asks again for an invalid choice', () => {
    const f = fixture();
    const select = {
      kind: 'select' as const,
      id: 'choice',
      title: 'Report format',
      options: ['HTML', 'Markdown'],
    };
    const pending = f.pause(() => f.flow.requestUi(f.spec, select));
    f.answer(pending.decisionId, 'PDF');
    const resumed = f.start();
    const correction = f.pause(() => f.flow.requestUi(resumed, select));
    expect(correction.decisionId).not.toBe(pending.decisionId);
    f.answer(correction.decisionId, 'HTML');
    const selected = f.start();
    expect(f.flow.requestUi(selected, select)).toBe('HTML');
    const editor = { kind: 'editor' as const, id: 'edit', title: 'Edit draft', prefill: 'Draft' };
    const editing = f.pause(() => f.flow.requestUi(selected, editor));
    f.answer(editing.decisionId, '""');
    expect(f.flow.requestUi(f.start(), editor)).toBe('');
    const input = { kind: 'input' as const, id: 'input', title: 'Supply the report title' };
    const typing = f.pause(() => f.flow.requestUi(f.start(), input));
    f.answer(typing.decisionId, 'Quarterly results');
    expect(f.flow.requestUi(f.start(), input)).toBe('Quarterly results');
  });

  it('does not reuse native UI answers after a profile revision or identity changes in the same Session', () => {
    const f = fixture();
    const request = { kind: 'input' as const, id: 'shared-prompt', title: 'Enter the account name' };
    const first = f.pause(() => f.flow.requestUi(f.spec, request));
    f.answer(first.decisionId, 'first-profile-account');
    let current = f.start();
    expect(f.flow.requestUi(current, request)).toBe('first-profile-account');
    for (const grant of [
      { ...nativeGrant, revision: 'configured-revision-2' },
      { ...nativeGrant, profileId: 'other-personal', revision: 'configured-revision-2' },
    ]) {
      const permission = f.tasks.reportIssue({
        taskId: current.taskId,
        assignmentId: current.assignmentId,
        kind: 'scope_change',
        question: `Use profile ${grant.profileId}@${grant.revision}`,
        requestedScope: { nativeAgent: grant },
      });
      f.answer(permission.id);
      current = f.start();
      const next = f.pause(() => f.flow.requestUi(current, request));
      expect(next.decisionId).not.toBe(first.decisionId);
      f.answer(next.decisionId, `${grant.profileId}@${grant.revision}-account`);
      current = f.start();
      expect(f.flow.requestUi(current, request)).toBe(`${grant.profileId}@${grant.revision}-account`);
    }
  });

  it('registers exact external arguments, actual audience and all memory versions before execution', () => {
    const f = fixture();
    const pending = f.pause(() => f.flow.beforeTool(f.spec, external));
    const held = f.memory.coordinator.disclosures()[0];
    expect(held.text).toBe(
      '{"arguments":{"body":"Technical reports use Chinese","to":"peer@example.test"},"tool":"mcp_mail.send"}',
    );
    expect(held.recipientIds).toEqual(['peer']);
    expect(held.deliveryEvidence).toEqual([]);
    expect(held.state).toBe('needs_decision');
    expect(f.flow.ownsDisclosure(held.id)).toBe(true);
    f.answer(pending.decisionId);
    const resumed = f.start();
    f.flow.beforeTool(resumed, external);
    const admitted = f.memory.coordinator.disclosures().at(-1)!;
    expect(admitted.assignmentId).toBe(resumed.assignmentId);
    expect(admitted.deliveryEvidence.some((item) => item.stage === 'native_execution_admitted')).toBe(true);
    expect(admitted.state).toBe('prepared');
    f.flow.afterTool(resumed, external, { content: ['Sent'], isError: false });
    expect(f.memory.coordinator.disclosures().at(-1)?.state).toBe('delivered');
    expect(f.tasks.get(resumed.taskId).status).toBe('running');
  });

  it('asks for missing native external recipients and never turns an invalid response into an audited send', () => {
    const f = fixture({ allowExternal: true, allowedPeers: ['peer'] });
    const call = { ...external, recipientIds: undefined };
    const pending = f.pause(() => f.flow.beforeTool(f.spec, call));
    expect(pending.interactionKind).toBe('recipient');
    expect(f.memory.coordinator.disclosures()).toHaveLength(0);
    f.answer(pending.decisionId, 'Maybe somebody');
    const correction = f.pause(() => f.flow.beforeTool(f.start(), call));
    f.answer(correction.decisionId, '["peer"]');
    const resumed = f.start();
    f.flow.beforeTool(resumed, call);
    expect(f.memory.coordinator.disclosures()[0].recipientIds).toEqual(['peer']);
  });

  it('does not reuse an approved disclosure for changed body or audience and rechecks current policy', () => {
    const f = fixture();
    const pending = f.pause(() => f.flow.beforeTool(f.spec, external));
    f.answer(pending.decisionId);
    const resumed = f.start();
    f.policy.setRule(
      { id: 'deny-peer', principalId: 'owner', action: 'disclose', effect: 'deny', recipientId: 'peer' },
      owner,
    );
    const held = f.pause(() => f.flow.beforeTool(resumed, external));
    expect(held.disposition).toBe('rejected');
    expect(
      f.memory.coordinator
        .disclosures()
        .every((plan) => !plan.deliveryEvidence.some((item) => item.stage === 'native_execution_admitted')),
    ).toBe(true);
    f.policy.setRule(
      { id: 'deny-peer', principalId: 'owner', action: 'disclose', effect: 'allow', recipientId: 'peer' },
      owner,
    );
    f.tasks.assign(resumed.taskId);
    const changed = f.start();
    const body = {
      ...external,
      input: { ...external.input, body: 'Changed draft' },
      recipientIds: ['other-peer'],
    };
    const different = f.pause(() => f.flow.beforeTool(changed, body));
    expect(different.decisionId).not.toBe(pending.decisionId);
    expect(different.disposition).toBe('pending');
  });

  it('requires a new disclosure decision when Q adds newly used Router memory to otherwise identical native arguments', async () => {
    const f = fixture();
    const learn = (key: string, text: string) =>
      f.memory.gateway.submitCandidate({
        source: 'owner',
        principal: owner,
        authorization: f.tasks.get(f.spec.taskId).authorization,
        key,
        text,
        sourceRefs: [`owner:${key}`],
        explicit: true,
        allowedRecipients: ['owner'],
      });
    const routerRecall = (sessionId: string) =>
      f.memory.coordinator.prepareRecall({
        requesterId: f.identity.agentId,
        role: 'router',
        taskId: f.spec.taskId,
        sessionId,
        executionRecipientId: f.identity.agentId,
        purpose: 'Assess task requirements',
        query: '*',
        authorization: f.tasks.get(f.spec.taskId).authorization,
      });
    learn('owner.private.a', 'Private owner criterion A');
    await routerRecall('router-context-a');
    const first = f.pause(() => f.flow.beforeTool(f.spec, external));
    f.answer(first.decisionId);
    const resumed = f.start();
    learn('owner.private.b', 'New private owner criterion B');
    await routerRecall('router-context-b');
    const second = f.pause(() => f.flow.beforeTool(resumed, external));
    expect(second.disposition).toBe('pending');
    expect(second.decisionId).not.toBe(first.decisionId);
    expect(f.memory.coordinator.disclosures().at(-1)!.memoryRefs).toHaveLength(2);
    expect(f.memory.coordinator.disclosures().at(-1)!.deliveryEvidence).toEqual([]);
  });

  it('rolls back task permission, decision, assignment and Q approval together if native disclosure material changed', () => {
    const f = fixture();
    const learn = (text: string) =>
      f.memory.gateway.submitCandidate({
        source: 'owner',
        principal: owner,
        authorization: f.tasks.get(f.spec.taskId).authorization,
        key: 'private.owner.preference',
        text,
        sourceRefs: [`owner:${text}`],
        explicit: true,
        allowedRecipients: ['owner'],
      });
    learn('Original private preference');
    const fact = f.memory.knowledge.currentFacts()[0]!;
    f.refs.set(f.spec.assignmentId, [{ id: fact.id, version: fact.version }]);
    const pending = f.pause(() => f.flow.beforeTool(f.spec, external));
    const plan = f.memory.coordinator.disclosures()[0]!;
    const before = f.tasks.get(f.spec.taskId);
    const assignments = f.tasks.assignments(f.spec.taskId).length;
    f.memory.knowledge.forget('private.owner.preference', owner);
    expect(() => f.flow.approveDisclosure(plan.id)).toThrow(/references changed/);
    const after = f.tasks.get(f.spec.taskId);
    expect(after.status).toBe('waiting_decision');
    expect(after.currentAssignmentId).toBe(before.currentAssignmentId);
    expect(after.authorization).toEqual(before.authorization);
    expect(f.tasks.assignments(f.spec.taskId)).toHaveLength(assignments);
    expect(f.tasks.decisions(f.spec.taskId).find((item) => item.id === pending.decisionId)?.status).toBe(
      'pending',
    );
    const unchanged = f.memory.coordinator.disclosures()[0]!;
    expect(unchanged.state).toBe('needs_decision');
    expect(unchanged.approvalId).toBeUndefined();
    expect(unchanged.deliveryEvidence).toEqual([]);
  });

  it('retains late actual native outcomes with their issued memory version while forbidding a forged admission or future reuse', () => {
    const f = fixture({ allowExternal: true, allowedPeers: ['peer'] });
    f.memory.gateway.submitCandidate({
      source: 'owner',
      principal: owner,
      authorization: f.tasks.get(f.spec.taskId).authorization,
      key: 'preference.language',
      text: 'Technical reports use Chinese',
      sourceRefs: ['owner:preference'],
      explicit: true,
      allowedRecipients: ['owner', 'peer'],
    });
    const fact = f.memory.knowledge.currentFacts()[0];
    f.refs.set(f.spec.assignmentId, [{ id: fact.id, version: fact.version }]);
    f.flow.beforeTool(f.spec, external);
    const admitted = f.memory.coordinator.disclosures()[0];
    expect(admitted.memoryRefs).toEqual([{ id: fact.id, version: 1, sourceRefs: ['owner:preference'] }]);
    expect(() =>
      f.memory.coordinator.confirmIssuedDisclosure(admitted.id, 'forged', { stage: 'received' }),
    ).toThrow(/matching previously/);
    expect(() => f.memory.coordinator.recordIssuedDisclosure(admitted.id, 'second-call')).toThrow(
      /already admitted/,
    );
    f.memory.gateway.submitCandidate({
      source: 'owner',
      principal: owner,
      authorization: f.tasks.get(f.spec.taskId).authorization,
      key: 'preference.language',
      text: 'Technical reports use English',
      sourceRefs: ['owner:correction'],
      explicit: true,
      allowedRecipients: ['owner', 'peer'],
    });
    expect(f.memory.coordinator.readyDisclosure(admitted.id)).toBeDefined();
    f.memory.knowledge.forget('preference.language', owner);
    expect(f.memory.coordinator.readyDisclosure(admitted.id)).toBeUndefined();
    f.tasks.assign(f.spec.taskId);
    f.start();
    f.flow.afterTool(f.spec, external, {
      isError: false,
      content: ['Actual send completed before correction was observed'],
    });
    const history = f.memory.coordinator.disclosures()[0];
    expect(history.state).toBe('delivered');
    expect(history.memoryRefs[0].version).toBe(1);
    expect(history.reason).toMatch(/Memory changed/);
    expect(() => f.memory.coordinator.recordIssuedDisclosure(history.id, 'future-send')).toThrow(
      /currently authorized/,
    );
    expect(f.memory.coordinator.disclosures()[0].state).toBe('delivered');
    expect(() => f.flow.beforeTool(f.spec, external)).toThrow(/stale execution/);
  });

  it('binds immutable actual call identity and preserves errors as execution facts rather than successful task completion', () => {
    const f = fixture({ allowExternal: true, allowedPeers: ['peer'] });
    f.flow.beforeTool(f.spec, external);
    expect(() => f.flow.beforeTool(f.spec, { ...external, effect: 'read' })).toThrow(/effect changed/);
    expect(() => f.flow.beforeTool(f.spec, { ...external, recipientIds: ['different'] })).toThrow(
      /recipients changed/,
    );
    expect(() => f.flow.beforeTool(f.spec, { ...external, input: { body: 'other' } })).toThrow(
      /different arguments/,
    );
    const failure = { isError: true, error: 'Remote provider rejected the call', content: ['Rejected'] };
    f.flow.afterTool(f.spec, external, failure);
    f.flow.afterTool(f.spec, external, failure);
    expect(f.memory.coordinator.disclosures()[0].state).toBe('failed');
    expect(f.tasks.get(f.spec.taskId).status).toBe('running');
    expect(() => f.flow.afterTool(f.spec, external, { isError: false })).toThrow(/conflicts/);
    expect(() => f.flow.afterTool(f.spec, { ...external, toolCallId: 'unissued' }, {})).toThrow(
      /matching admitted/,
    );
  });
});
