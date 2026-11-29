import { afterEach, describe, expect, it } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { OperationRunner } from '../../src/kernel/operations/index.js';
import { PolicyService } from '../../src/kernel/policy/index.js';
import { TaskService, type TaskRepositories, type TaskResult } from '../../src/kernel/tasks/index.js';

const databases: KernelDatabase[] = [];
afterEach(() => databases.splice(0).forEach((database) => database.close()));

function fixture() {
  const db = new KernelDatabase(':memory:');
  databases.push(db);
  let sequence = 0;
  let time = Date.parse('2026-11-15T00:00:00Z');
  const ids = { next: () => `material-${++sequence}` };
  const clock = { now: () => new Date(time).toISOString() };
  const identity = { agentId: 'x1', ownerId: 'owner' };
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
  const operations = new OperationRunner({
    operations: db.repository('operations'),
    uow: db,
    clock,
    ids,
  });
  const tasks = new TaskService({
    repos,
    uow: db,
    clock,
    ids,
    identity,
    operations,
    policy: new PolicyService({ identity, rules: db.repository('policies'), clock }),
  });
  const owner = { id: 'owner', kind: 'owner' as const, verified: true };
  const initial = tasks.create({
    principal: owner,
    informationId: 'original',
    threadId: 'conversation',
    text: 'Ask for a code, then confirm it.',
    criteria: [],
    authorization: {
      id: 'scope',
      revision: 1,
      actorId: 'owner',
      readScopes: [],
      writeScopes: [],
      allowedPeers: [],
      allowedAudience: [],
      allowMemory: false,
      allowExternal: false,
      allowRetention: true,
      allowedNodes: ['host'],
    },
  });
  const start = () => {
    const task = tasks.get(initial.id);
    return tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'started',
    });
  };
  start();
  const issue = (id: string, blocking: boolean, origin = 'worker_material', settled = false) => {
    const task = tasks.get(initial.id);
    return tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'needs_input',
      question: `Question ${id}?`,
      workerIssue: { id, origin, blocking },
      settled,
    } as Parameters<TaskService['reportIssue']>[0]);
  };
  const result = (handledInputIds = tasks.pendingWork(initial.id).map((input) => input.id)) => {
    const task = tasks.get(initial.id);
    return {
      assignmentId: task.currentAssignmentId!,
      epoch: task.assignmentEpoch,
      handledInputIds,
      text: 'Code READY is confirmed.',
      evidenceRefs: [],
      artifacts: [],
    } satisfies TaskResult;
  };
  return {
    db,
    repos,
    tasks,
    operations,
    owner,
    initial,
    issue,
    result,
    start,
    advance: () => {
      time += 1000;
    },
  };
}

describe('Worker material questions follow the normal report lifecycle', () => {
  it('continues an ordinary material wait when the requested collaborator result arrives', async () => {
    const f = fixture();
    const question = f.issue('figures', true, 'worker_material', true);
    const dependency = f.tasks.delegateRequest(f.initial.id, f.owner, {
      peerId: 'finance',
      goal: 'Calculate revenue 47 minus cost 19.',
      required: true,
    });
    const epoch = f.tasks.get(f.initial.id).assignmentEpoch;
    f.advance();
    await f.tasks.receiveDependency(dependency.id, 'finance', { kind: 'result', text: '47 - 19 = 28' });
    const material = f.tasks.inputs(f.initial.id).find((input) => input.dependencyResult)!;
    expect(material).toMatchObject({ disposition: 'pending', actorId: 'finance' });
    expect(f.tasks.get(f.initial.id)).toMatchObject({ status: 'running', assignmentEpoch: epoch });
    expect(f.repos.decisions.get(question.id)?.status).toBe('pending');
    await f.tasks.receiveDependency(dependency.id, 'finance', { kind: 'result', text: '47 - 19 = 28' });
    expect(f.tasks.inputs(f.initial.id).filter((input) => input.dependencyResult)).toHaveLength(1);
    expect(f.tasks.assignments(f.initial.id)).toHaveLength(1);
    f.start();
    const completed = await f.tasks.submitResult(f.initial.id, {
      ...f.result(),
      text: 'The collaborator confirmed profit 28.',
    });
    expect(completed.status).toBe('completed');
    expect(f.repos.decisions.get(question.id)?.status).toBe('resolved');
  });

  it('delivers new collaborator material into an active continuation without first resolving its old material question', async () => {
    const f = fixture();
    const question = f.issue('figures', true, 'worker_material', true);
    f.tasks.addInput(f.initial.id, f.owner, 'figures', 'Revenue 47, cost 19. Wait for the collaborator.');
    f.start();
    const before = f.tasks.get(f.initial.id);
    const dependency = f.tasks.delegateRequest(f.initial.id, f.owner, {
      peerId: 'finance',
      goal: 'Calculate the figures.',
      required: true,
    });
    await f.tasks.receiveDependency(dependency.id, 'finance', { kind: 'result', text: '47 - 19 = 28' });
    const material = f.tasks.inputs(f.initial.id).find((input) => input.dependencyResult)!;
    expect(
      f.operations
        .list()
        .filter(
          (operation) => operation.kind === 'execution.input' && operation.payload.inputId === material.id,
        ),
    ).toEqual([
      expect.objectContaining({
        payload: { taskId: before.id, inputId: material.id, assignmentId: before.currentAssignmentId },
      }),
    ]);
    expect(f.repos.decisions.get(question.id)?.status).toBe('pending');
    expect(f.tasks.get(f.initial.id).currentAssignmentId).toBe(before.currentAssignmentId);
  });

  it('schedules pending work after a current result even when an older material question remains open', async () => {
    const f = fixture();
    const question = f.issue('figures', true, 'worker_material', true);
    f.tasks.addInput(f.initial.id, f.owner, 'figures', 'Revenue 47, cost 19. Wait for the collaborator.');
    f.start();
    const current = f.tasks.get(f.initial.id);
    const alreadyRead = f.tasks.inputs(current.id).map((input) => input.id);
    const dependency = f.tasks.delegateRequest(current.id, f.owner, {
      peerId: 'finance',
      goal: 'Calculate the figures.',
      required: true,
    });
    await f.tasks.receiveDependency(dependency.id, 'finance', { kind: 'result', text: '47 - 19 = 28' });
    const continuing = await f.tasks.submitResult(current.id, {
      ...f.result(alreadyRead),
      replyId: 'draft',
      text: 'The draft is ready; I am still waiting for the collaborator result.',
    });
    expect(continuing).toMatchObject({ status: 'running', currentAssignmentId: current.currentAssignmentId });
    expect(f.tasks.pendingWork(current.id)).toHaveLength(1);
    expect(f.repos.decisions.get(question.id)?.status).toBe('pending');
    f.start();
    expect((await f.tasks.submitResult(current.id, { ...f.result(), replyId: 'final' })).status).toBe('completed');
    expect(f.repos.decisions.get(question.id)?.status).toBe('resolved');
  });

  it('reconciles a repeated collaborator result whose durable input was saved without a delivery operation', async () => {
    const f = fixture();
    const question = f.issue('figures', false);
    const task = f.tasks.get(f.initial.id);
    const dependency = f.tasks.delegateRequest(task.id, f.owner, {
      peerId: 'finance',
      goal: 'Calculate figures.',
    });
    // Represent already accepted state from a Host that saved the result before its delivery could be scheduled.
    f.repos.dependencies.save({
      ...dependency,
      state: 'result_received',
      result: '47 - 19 = 28',
      resultRevision: 1,
    });
    const original = f.tasks.inputs(task.id)[0]!;
    const input = {
      ...original,
      id: 'durable-collaborator-result',
      actorId: 'finance',
      informationId: `dependency:${dependency.id}:result:1`,
      text: `Collaborator result (dependency ${dependency.id}, revision 1, provider finance): 47 - 19 = 28`,
      dependencyResult: { dependencyId: dependency.id, resultRevision: 1 },
    };
    f.repos.inputs.save(input);
    const repeat = () =>
      f.tasks.receiveDependency(dependency.id, 'finance', { kind: 'result', text: '47 - 19 = 28' });
    await repeat();
    await repeat();
    expect(f.tasks.inputs(task.id).filter((item) => item.dependencyResult)).toHaveLength(1);
    expect(
      f.operations
        .list()
        .filter(
          (operation) => operation.kind === 'execution.input' && operation.payload.inputId === input.id,
        ),
    ).toHaveLength(1);
    expect(f.tasks.get(task.id).currentAssignmentId).toBe(task.currentAssignmentId);
    expect(f.repos.decisions.get(question.id)?.status).toBe('pending');
  });

  it('does not replay a handled collaborator result into a later active execution', async () => {
    const f = fixture();
    const task = f.tasks.get(f.initial.id);
    const dependency = f.tasks.delegateRequest(task.id, f.owner, {
      peerId: 'finance',
      goal: 'Calculate figures.',
    });
    await f.tasks.receiveDependency(dependency.id, 'finance', { kind: 'result', text: '47 - 19 = 28' });
    const material = f.tasks.inputs(task.id).find((input) => input.dependencyResult)!;
    f.tasks.reportInputDisposition({
      taskId: task.id,
      inputId: material.id,
      assignmentId: task.currentAssignmentId!,
      epoch: task.assignmentEpoch,
      routeRevision: material.routeRevision ?? 1,
      disposition: 'handled',
    });
    f.tasks.needsRecovery(task.id, task.currentAssignmentId!, 'Host restarted');
    f.tasks.recoverExecution(task.id, task.currentAssignmentId!);
    f.start();
    await f.tasks.receiveDependency(dependency.id, 'finance', { kind: 'result', text: '47 - 19 = 28' });
    expect(f.tasks.inputs(task.id).filter((input) => input.dependencyResult)).toHaveLength(1);
    expect(
      f.operations
        .list()
        .filter(
          (operation) => operation.kind === 'execution.input' && operation.payload.inputId === material.id,
        ),
    ).toHaveLength(1);
    expect(f.tasks.inputs(task.id).find((input) => input.id === material.id)?.disposition).toBe('handled');
  });

  it('recovers a settled Assignment when an owner answer was queued before its material wait became blocking', () => {
    const f = fixture();
    const question = f.issue('code', false);
    const task = f.tasks.get(f.initial.id);
    f.advance();
    const answer = f.tasks.addInput(task.id, f.owner, 'owner-answer', 'The code is READY.');
    f.issue('code', true, 'worker_material', true);
    f.tasks.needsRecovery(
      task.id,
      task.currentAssignmentId!,

      'A new input requires a new execution',
    );
    expect(f.tasks.recoverExecution(task.id, task.currentAssignmentId!, answer.id)).toMatchObject({
      epoch: task.assignmentEpoch + 1,
    });
    expect(f.tasks.get(task.id).status).toBe('queued');
    expect(f.repos.decisions.get(question.id)?.status).toBe('pending');
  });

  it('does not automatically restart a settled material wait without a new work input', () => {
    const f = fixture();
    f.issue('code', true, 'worker_material', true);
    const task = f.tasks.get(f.initial.id);
    f.tasks.needsRecovery(task.id, task.currentAssignmentId!, 'Worker was paused');
    expect(f.tasks.recoverExecution(task.id, task.currentAssignmentId!)).toBeUndefined();
    expect(f.tasks.assignments(task.id)).toHaveLength(1);
    expect(f.tasks.get(task.id).status).toBe('waiting_input');
  });

  it('dispatches a deferred followup after the earlier work settles, including across a material wait', () => {
    const f = fixture();
    const first = f.tasks.get(f.initial.id);
    const followup = f.tasks.addInput(first.id, f.owner, 'next', 'Please translate the notice.');
    f.tasks.markInputDelivery(followup.id, first.currentAssignmentId!, 'deferred');
    const question = f.issue('language', false);
    const next = f.tasks.settleWithoutResult(
      first.id,
      first.currentAssignmentId!,

      'Earlier work turn ended',
      'Unsubmitted draft',
    );
    expect(next).toMatchObject({
      id: first.id,
      workerId: first.workerId,
      assignmentEpoch: first.assignmentEpoch + 1,
      status: 'queued',
    });
    expect(next.currentAssignmentId).not.toBe(first.currentAssignmentId);
    expect(f.tasks.inputs(first.id).find((item) => item.id === followup.id)).toMatchObject({
      delivery: 'deferred',
      disposition: 'pending',
    });
    expect(f.tasks.decisions(first.id).find((item) => item.id === question.id)?.status).toBe('pending');
    expect(f.tasks.reportRecords(first.id)).toContainEqual(
      expect.objectContaining({
        kind: 'idle',
        assignmentId: first.currentAssignmentId,
        payload: { text: 'Unsubmitted draft' },
      }),
    );
  });

  it('advances the remaining deferred input from an earlier Assignment after the next turn settles', () => {
    const f = fixture();
    const first = f.tasks.get(f.initial.id);
    const next = f.tasks.addInput(first.id, f.owner, 'second', 'Second independent followup');
    const last = f.tasks.addInput(first.id, f.owner, 'third', 'Third independent followup');
    for (const input of [next, last])
      f.tasks.markInputDelivery(input.id, first.currentAssignmentId!, 'deferred');
    f.tasks.settleWithoutResult(
      first.id,
      first.currentAssignmentId!,

      'First turn ended',
    );
    const second = f.start();
    f.tasks.markInputDelivery(next.id, second.currentAssignmentId!, 'accepted');
    f.tasks.markInputDelivery(next.id, first.currentAssignmentId!, 'unconfirmed');
    expect(f.tasks.inputs(first.id).find((item) => item.id === next.id)?.delivery).toBe('accepted');
    const third = f.tasks.settleWithoutResult(
      first.id,
      second.currentAssignmentId!,

      'Second turn ended',
    );
    expect(third).toMatchObject({
      id: first.id,
      assignmentEpoch: first.assignmentEpoch + 2,
      status: 'queued',
    });
  });

  it('starts the deferred work once when its remote receipt arrives after the original turn went idle', () => {
    const f = fixture();
    const first = f.tasks.get(f.initial.id);
    const input = f.tasks.addInput(first.id, f.owner, 'next', 'Please translate the notice.');
    f.tasks.markInputDelivery(input.id, first.currentAssignmentId!, 'accepted');
    expect(f.tasks.settleWithoutResult(first.id, first.currentAssignmentId!, 'Done').status).toBe('idle');
    for (let attempt = 0; attempt < 2; attempt++)
      f.tasks.markInputDelivery(input.id, first.currentAssignmentId!, 'deferred');
    expect(f.tasks.get(first.id)).toMatchObject({
      status: 'queued',
      assignmentEpoch: first.assignmentEpoch + 1,
    });
    expect(f.tasks.assignments(first.id)).toHaveLength(2);
    expect(
      f.tasks.inputs(first.id).find((value) => value.id === input.id)?.consumptionHistory,
    ).toBeUndefined();
  });

  it('recovers after idle without a ready report when a followup was queued before settlement', () => {
    const f = fixture();
    const task = f.tasks.get(f.initial.id);
    const input = f.tasks.addInput(task.id, f.owner, 'queued-followup', 'Please finish the previous work.');
    expect(f.operations.list()).toContainEqual(
      expect.objectContaining({
        kind: 'execution.input',
        payload: expect.objectContaining({ inputId: input.id }),
      }),
    );
    expect(f.tasks.settleWithoutResult(task.id, task.currentAssignmentId!, 'Waiting').status).toBe('idle');
    expect(f.tasks.decisions(task.id)).toEqual([]);
    expect(f.tasks.recoverExecution(task.id, task.currentAssignmentId!)).toBeUndefined();
    expect(f.tasks.recoverExecution(task.id, task.currentAssignmentId!, input.id)).toMatchObject({
      epoch: task.assignmentEpoch + 1,
    });
    expect(f.tasks.get(task.id).status).toBe('queued');
  });

  it('keeps an unanswered material question waiting when a turn ends without ready', () => {
    const f = fixture();
    const task = f.tasks.get(f.initial.id);
    const question = f.issue('figures', false);
    expect(f.tasks.get(task.id).status).toBe('running');
    const settled = f.tasks.settleWithoutResult(
      task.id,
      task.currentAssignmentId!,

      'End',
    );
    expect(settled.status).toBe('waiting_input');
    expect(f.repos.decisions.get(question.id)?.status).toBe('pending');
  });

  it.each([
    { required: false, status: 'idle' },
    { required: true, status: 'waiting_external' },
  ])(
    'settles to $status when an outstanding collaboration is required=$required',
    async ({ required, status }) => {
      const f = fixture();
      const task = f.tasks.get(f.initial.id);
      const dependency = f.tasks.delegateRequest(task.id, f.owner, {
        peerId: 'finance',
        goal: 'Report sales.',
        required,
      });
      const settled = f.tasks.settleWithoutResult(
        task.id,
        task.currentAssignmentId!,

        'End',
      );
      expect(settled.status).toBe(status);
      expect(f.tasks.assignments(task.id)).toHaveLength(1);

      await f.tasks.receiveDependency(dependency.id, 'finance', {
        kind: 'result',
        text: 'Sales rose by 6%.',
      });
      const continued = f.tasks.get(task.id);
      expect(continued).toMatchObject({
        status: required ? 'running' : 'queued',
        workerId: task.workerId,
        assignmentEpoch: required ? task.assignmentEpoch : task.assignmentEpoch + 1,
      });
      if (required) {
        expect(continued.currentAssignmentId).toBe(task.currentAssignmentId);
        const input = f.tasks.inputs(task.id).find((item) => item.dependencyResult?.dependencyId === dependency.id)!;
        expect(f.operations.list()).toContainEqual(expect.objectContaining({
          kind: 'execution.input',
          payload: { taskId: task.id, inputId: input.id, assignmentId: task.currentAssignmentId },
        }));
      }
      const resumed = f.start();
      const draft = 'Sales rose by 6% according to finance.';
      const after = f.tasks.settleWithoutResult(
        task.id,
        resumed.currentAssignmentId!,

        'End',
        draft,
      );
      expect(after.status).toBe('idle');
      expect(after.result).toBeUndefined();
      expect(f.tasks.reportRecords(task.id)).toContainEqual(
        expect.objectContaining({
          kind: 'idle',
          assignmentId: resumed.currentAssignmentId,
          payload: { text: draft },
        }),
      );
    },
  );

  it.each(['native_ui', 'legacy', 'needs_decision', 'scope_change'] as const)(
    'keeps the %s boundary when ordinary messages and collaborator material arrive',
    async (boundary) => {
      const f = fixture();
      const task = f.tasks.get(f.initial.id);
      const dependency = f.tasks.delegateRequest(task.id, f.owner, {
        peerId: 'finance',
        goal: 'Calculate figures.',
      });
      const question =
        boundary === 'native_ui'
          ? f.issue('native', true, 'native_ui')
          : f.tasks.reportIssue({
              taskId: task.id,
              assignmentId: task.currentAssignmentId!,
              kind: boundary === 'legacy' ? 'needs_input' : boundary,
              question: 'A real interaction or approval is required.',
            });
      const ownerInput = f.tasks.addInput(task.id, f.owner, 'followup', 'Here are more financial figures.');
      await f.tasks.receiveDependency(dependency.id, 'finance', { kind: 'result', text: '47 - 19 = 28' });
      expect(f.tasks.assignments(task.id)).toHaveLength(1);
      expect(f.repos.decisions.get(question.id)?.status).toBe('pending');
      expect(f.operations.list().filter((operation) => operation.kind === 'execution.input')).toEqual([]);
      expect(ownerInput.disposition).toBe('pending');
      expect(f.tasks.recoverExecution(task.id, task.currentAssignmentId!, ownerInput.id)).toBeUndefined();
    },
  );

  it('retains a late collaborator result without restarting cancelled work', async () => {
    const f = fixture();
    f.issue('figures', true);
    const dependency = f.tasks.delegateRequest(f.initial.id, f.owner, {
      peerId: 'finance',
      goal: 'Calculate figures.',
    });
    f.tasks.requestStop(f.initial.id, f.owner);
    await f.tasks.receiveDependency(dependency.id, 'finance', { kind: 'result', text: '47 - 19 = 28' });
    expect(f.tasks.get(f.initial.id).status).toBe('cancel_requested');
    expect(f.tasks.assignments(f.initial.id)).toHaveLength(1);
    expect(f.tasks.inputs(f.initial.id).filter((input) => input.dependencyResult)).toHaveLength(1);
    expect(f.operations.list().filter((operation) => operation.kind === 'execution.input')).toEqual([]);
  });

  it('keeps a material question open and outside result delivery until a ready report covers the owner answer', async () => {
    const f = fixture();
    const question = f.issue('code', true, 'worker_material', true);
    const first = { ...f.result(), replyId: 'stage', text: 'I need the code before I can finish.' };
    expect(first.handledInputIds).toEqual([question.workerIssue?.afterInputId]);
    expect((await f.tasks.submitResult(f.initial.id, first)).status).toBe('waiting_input');
    expect(f.tasks.committedResultDelivery(f.initial.id, first.assignmentId, first.replyId)).toBeUndefined();
    expect(f.repos.decisions.get(question.id)?.status).toBe('pending');
    expect(f.tasks.get(f.initial.id).status).toBe('waiting_input');
    f.tasks.addInput(f.initial.id, f.owner, 'owner-answer', 'The code is READY.');
    f.start();
    const second = { ...f.result(), replyId: 'answer', text: 'Code READY is confirmed.' };
    await f.tasks.submitResult(f.initial.id, second);
    expect(f.tasks.committedResultDelivery(f.initial.id, second.assignmentId, second.replyId)).toBeDefined();
    expect(f.repos.decisions.get(question.id)?.status).toBe('resolved');
    expect(f.tasks.get(f.initial.id).status).toBe('completed');
  });
  it.each([true, false])(
    'returns an ordinary business decision (%s) to its original Worker without expanding authorization',
    (approved) => {
      const f = fixture();
      const current = f.tasks.get(f.initial.id);
      const before = structuredClone(current.authorization);
      const question = f.tasks.reportIssue({
        taskId: current.id,
        assignmentId: current.currentAssignmentId!,
        kind: 'needs_decision',
        question: 'Should I prepare the formal version?',
      });
      f.tasks.resolveDecision(question.id, f.owner, {
        approved,
        response: approved ? 'Use the formal version.' : 'Keep it as a draft.',
      });
      const task = f.tasks.get(current.id);
      expect(task.authorization).toEqual(before);
      expect(task.status).toBe('queued');
      expect(task.workerId).toBe(current.workerId);
      expect(f.tasks.inputs(current.id).at(-1)?.text).toContain(
        approved ? 'Use the formal version.' : 'Keep it as a draft.',
      );
      expect(f.tasks.blockingDecisions(current.id)).toEqual([]);
      expect(f.tasks.assignments(current.id)).toHaveLength(2);
    },
  );
  it('records a nonblocking question without stopping other authorized work, then closes it on ready', async () => {
    const f = fixture();
    const question = f.issue('code', false);
    expect(f.tasks.get(f.initial.id).status).toBe('running');
    expect(f.tasks.blockingDecisions(f.initial.id)).toEqual([]);
    expect(f.operations.list().filter((operation) => operation.kind === 'execution.stop')).toEqual([]);
    const completed = await f.tasks.submitResult(f.initial.id, f.result());
    expect(completed.status).toBe('completed');
    expect(f.repos.decisions.get(question.id)).toMatchObject({
      status: 'resolved',
      resolvedBy: completed.workerId,
      response: 'Code READY is confirmed.',
      workerIssue: { origin: 'worker_material', resolvedByReportId: expect.any(String) },
    });
    expect(f.tasks.followups(completed.id).every((followup) => followup.state === 'resolved')).toBe(true);
  });

  it('upgrades the same question to a real wait when its Assignment ends waiting', () => {
    const f = fixture();
    const first = f.issue('code', false);
    const waiting = f.issue('code', true, 'worker_material', true);
    expect(waiting.id).toBe(first.id);
    expect(waiting).toMatchObject({ workerIssue: { id: 'code', origin: 'worker_material', blocking: true } });
    expect(f.tasks.get(f.initial.id).status).toBe('waiting_input');
    expect(f.tasks.blockingDecisions(f.initial.id).map((question) => question.id)).toEqual([first.id]);
    expect(f.operations.list().filter((operation) => operation.kind === 'execution.stop')).toEqual([]);
  });

  it.each([false, true])(
    'sends a card answer to the active Assignment of a material question (blocking=%s)',
    (blocking) => {
      const f = fixture();
      const current = f.tasks.get(f.initial.id);
      const question = f.issue('code', blocking);
      expect(f.tasks.get(current.id).status).toBe('running');
      f.tasks.resolveDecision(question.id, f.owner, { approved: true, response: 'The code is READY.' });
      expect(f.tasks.get(current.id)).toMatchObject({
        status: 'running',
        currentAssignmentId: current.currentAssignmentId,
      });
      expect(f.repos.decisions.get(question.id)).toMatchObject({
        status: 'resolved',
        response: 'The code is READY.',
        answerInformationId: `decision:${question.id}`,
      });
      const answer = f.tasks
        .inputs(current.id)
        .find((input) => input.informationId === `decision:${question.id}`);
      expect(answer).toMatchObject({ text: 'The code is READY.', disposition: 'pending' });
      expect(f.operations.list().filter((operation) => operation.kind === 'execution.input')).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({
            inputId: answer!.id,
            assignmentId: current.currentAssignmentId,
          }),
        }),
      ]);
      expect(f.operations.list().filter((operation) => operation.kind === 'execution.stop')).toEqual([]);
      expect(f.tasks.assignments(current.id)).toHaveLength(1);
    },
  );

  it('accepts a plain answer and closes an old Worker question on the next normal result', async () => {
    const f = fixture();
    const question = f.issue('code', true, 'worker_material', true);
    f.advance();
    f.tasks.addInput(f.initial.id, f.owner, 'answer', 'The code is READY.');
    const continued = f.start();
    expect(continued.currentAssignmentId).not.toBe(question.assignmentId);
    const completed = await f.tasks.submitResult(f.initial.id, f.result());
    expect(completed.status).toBe('completed');
    expect(f.repos.decisions.get(question.id)).toMatchObject({
      status: 'resolved',
      resolvedBy: completed.workerId,
    });
    expect(f.tasks.assignments(completed.id)).toHaveLength(2);
  });

  it('closes all ordinary material waits only when the Worker reports its complete current work', async () => {
    const f = fixture();
    const first = f.issue('code', false);
    const second = f.issue('address', false);
    expect((await f.tasks.submitResult(f.initial.id, f.result())).status).toBe('completed');
    expect([first, second].map((question) => f.repos.decisions.get(question.id)?.status)).toEqual([
      'resolved',
      'resolved',
    ]);
  });

  it('does not use a partial report to clear material waits or silently finish remaining work', async () => {
    const f = fixture();
    const question = f.issue('code', false);
    f.tasks.addInput(f.initial.id, f.owner, 'second', 'Also confirm the delivery address.');
    const original = f.tasks.inputs(f.initial.id).find((input) => input.informationId === 'original')!;
    expect((await f.tasks.submitResult(f.initial.id, f.result([original.id]))).status).toBe('running');
    expect(f.repos.decisions.get(question.id)?.status).toBe('pending');
    expect(f.tasks.pendingWork(f.initial.id)).toHaveLength(1);
  });

  it('keeps explicitly unresolved results waiting without clearing their material question', async () => {
    const f = fixture();
    const question = f.issue('code', false);
    const reported = { ...f.result(), unresolved: ['The code is still missing.'] };
    expect((await f.tasks.submitResult(f.initial.id, reported)).status).toBe('waiting_input');
    expect(f.repos.decisions.get(question.id)?.status).toBe('pending');
  });

  it.each(['native_ui', undefined])(
    'never automatically resolves %s/legacy material-looking questions',
    async (origin) => {
      const f = fixture();
      const task = f.tasks.get(f.initial.id);
      const question = origin
        ? f.issue('ui', true, origin)
        : f.tasks.reportIssue({
            taskId: task.id,
            assignmentId: task.currentAssignmentId!,
            kind: 'needs_input',
            question: 'Legacy interaction with no trusted origin',
          });
      expect((await f.tasks.submitResult(task.id, f.result())).status).toBe('waiting_input');
      expect(f.repos.decisions.get(question.id)?.status).toBe('pending');
    },
  );

  it.each(['needs_decision', 'scope_change'] as const)(
    'does not clear %s even with forged nonblocking material metadata',
    async (kind) => {
      const f = fixture();
      const task = f.tasks.get(f.initial.id);
      const question = f.tasks.reportIssue({
        taskId: task.id,
        assignmentId: task.currentAssignmentId!,
        kind,
        question: 'May I extend the authorization?',
        workerIssue: { id: 'approval', origin: 'worker_material', blocking: false },
      } as Parameters<TaskService['reportIssue']>[0]);
      expect(f.tasks.get(task.id).status).toBe('waiting_decision');
      expect((await f.tasks.submitResult(task.id, f.result())).status).toBe('waiting_decision');
      expect(f.repos.decisions.get(question.id)?.status).toBe('pending');
    },
  );

  it('keeps memory authorization pending even when ordinary Worker materials are complete', async () => {
    const f = fixture();
    const task = f.tasks.get(f.initial.id);
    const permission = f.tasks.requestMemoryDecision({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      workerId: task.workerId,
      deliveryId: 'recall-request',
      query: 'Owner preferences',
      purpose: 'Prepare the answer',
    });
    expect((await f.tasks.submitResult(task.id, f.result())).status).toBe('waiting_decision');
    expect(f.repos.decisions.get(permission.id)?.status).toBe('pending');
  });

  it.each(['collaboration', 'dependencyReview'] as const)(
    'does not clear a %s issue carrying a material marker',
    async (boundary) => {
      const f = fixture();
      const question = f.issue('external', true);
      f.repos.decisions.save({
        ...question,
        ...(boundary === 'collaboration'
          ? {
              collaboration: {
                id: 'delegation',
                peerId: 'peer',
                questionId: 'remote-question',
                threadId: 'peer-thread',
                whole: true,
              },
            }
          : { dependencyReview: { dependencyId: 'dependency', resultRevision: 1, criteriaRevision: 1 } }),
      });
      await f.tasks.submitResult(f.initial.id, f.result());
      expect(f.repos.decisions.get(question.id)?.status).toBe('pending');
    },
  );

  it('does not reopen a material question when its delayed paused fact repeats after resolution', async () => {
    const f = fixture();
    const question = f.issue('code', false);
    await f.tasks.submitResult(f.initial.id, f.result());
    expect(() => f.issue('code', true)).toThrow('no longer accepting');
    expect(f.repos.decisions.get(question.id)?.status).toBe('resolved');
    expect(f.tasks.get(f.initial.id).status).toBe('completed');
  });
});
