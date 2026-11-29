import { afterEach, describe, expect, it } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import {
  TaskService,
  type Task,
  type TaskInput,
  type TaskRepositories,
  type InputRouting,
} from '../../src/kernel/tasks/index.js';
import { OperationRunner, type Operation } from '../../src/kernel/operations/index.js';
import { PolicyService, type PolicyRule } from '../../src/kernel/policy/index.js';
import type { AuthorizationScope, Principal } from '../../src/kernel/shared/ports.js';

const owner: Principal = { id: 'owner', kind: 'owner', verified: true };
const databases: KernelDatabase[] = [];
afterEach(() => databases.splice(0).forEach((db) => db.close()));

function fixture() {
  const db = new KernelDatabase(':memory:');
  databases.push(db);
  let sequence = 0;
  const ids = { next: () => `ownership-${++sequence}` };
  const clock = { now: () => '2026-11-13T08:00:00.000Z' };
  const identity = { ownerId: owner.id, agentId: 'assistant' };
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
    operations: db.repository<Operation>('operations'),
    uow: db,
    clock,
    ids,
  });
  const policy = new PolicyService({ identity, rules: db.repository<PolicyRule>('policies'), clock });
  const tasks = new TaskService({ repos, uow: db, clock, ids, identity, operations, policy });
  const authorization: AuthorizationScope = {
    id: 'grant',
    revision: 1,
    actorId: owner.id,
    readScopes: ['files:inbox'],
    writeScopes: [],
    allowedPeers: [],
    allowedAudience: [],
    allowExternal: false,
    allowMemory: false,
    allowRetention: true,
    allowedNodes: ['host'],
  };
  const create = (text = 'Work A', informationId = ids.next(), routing?: InputRouting) =>
    tasks.create({
      principal: owner,
      informationId,
      threadId: 'topic',
      text,
      authorization,
      routing,
    });
  const start = (task: Task) => {
    const current = tasks.get(task.id);
    tasks.executionFact({
      taskId: task.id,
      assignmentId: current.currentAssignmentId!,
      phase: 'started',
    });
    return tasks.get(task.id);
  };
  const disposition = (task: Task, input: TaskInput) => ({
    taskId: task.id,
    inputId: input.id,
    assignmentId: task.currentAssignmentId!,
    epoch: task.assignmentEpoch,
    routeRevision: input.routeRevision ?? 1,
  });
  const finish = (task: Task, handledInputIds: string[], replyId?: string) =>
    tasks.submitResult(task.id, {
      ...(replyId ? { replyId } : {}),
      assignmentId: task.currentAssignmentId!,
      epoch: task.assignmentEpoch,
      text: 'Worker result',
      artifacts: [],
      evidenceRefs: [],
      handledInputIds,
    });
  return { db, repos, tasks, operations, authorization, create, start, disposition, finish, ids };
}

describe('Task input ownership and business disposition', () => {
  it('provides the committed result for each Assignment independently of private operation keys', async () => {
    const f = fixture();
    const task = f.start(f.create());
    const first = f.tasks.inputs(task.id)[0]!;
    const reply = {
      replyId: 'answer-one',
      assignmentId: task.currentAssignmentId!,
      epoch: task.assignmentEpoch,
      text: 'First answer',
      handledInputIds: [first.id],
      artifacts: [],
      evidenceRefs: [],
    };
    expect(f.tasks.committedResultDelivery(task.id, reply.assignmentId, reply.replyId)).toBeUndefined();
    await f.tasks.submitResult(task.id, reply);
    const operation = f.operations.list().find((op) => op.kind === 'notification.publish')!;
    f.db
      .repository<Operation>('operations')
      .save({ ...operation, effectKey: 'opaque-application-owned-key' });
    const committed = f.tasks.committedResultDelivery(task.id, reply.assignmentId, reply.replyId)!;
    expect(committed.result).toEqual(reply);
    expect(committed.deliveryOperationId).toBe(operation.id);
    expect(committed.createdAt).toBe(operation.createdAt);
    expect(
      f.tasks.reportRecords(task.id).find((report) => report.id === committed.reportId)?.payload,
    ).toEqual(reply);
    expect(f.tasks.committedResultDelivery(task.id, reply.assignmentId, 'not-an-answer')).toBeUndefined();
    const next = f.tasks.addInput(task.id, owner, 'another', 'One more answer');
    const continuation = f.start(f.tasks.get(task.id));
    const second = {
      ...reply,
      assignmentId: continuation.currentAssignmentId!,
      epoch: continuation.assignmentEpoch,
      replyId: 'answer-two',
      text: 'Second answer',
      handledInputIds: [next.id],
    };
    await f.tasks.submitResult(task.id, second);
    expect(f.tasks.committedResultDelivery(task.id, reply.assignmentId, reply.replyId)?.result.text).toBe(
      'First answer',
    );
    expect(f.tasks.committedResultDelivery(task.id, second.assignmentId, second.replyId)?.result.text).toBe(
      'Second answer',
    );
    expect(f.tasks.committedResultDelivery(task.id, second.assignmentId)?.result).toEqual(second);
    expect(f.tasks.committedResultDelivery(task.id, second.assignmentId)?.deliveryOperationId).toBe(
      f.tasks.committedResultDelivery(task.id, second.assignmentId, second.replyId)?.deliveryOperationId,
    );
  });
  it('reconciles cancellation of an already paused Assignment without duplicating its confirmed stop report', () => {
    const f = fixture();
    const task = f.start(f.create());
    f.tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'needs_input',
      question: 'Which material?',
    });
    const stopped = {
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'stopped' as const,
      confirmed: true,
    };
    f.tasks.executionFact(stopped);
    expect(f.tasks.get(task.id).status).toBe('waiting_input');
    f.tasks.requestStop(task.id, owner);
    expect(f.tasks.get(task.id).status).toBe('cancel_requested');
    f.tasks.executionFact(stopped);
    expect(f.tasks.get(task.id).status).toBe('cancelled');
    expect(f.tasks.reportRecords(task.id).filter((report) => report.kind === 'stopped')).toHaveLength(1);
    const cancelled = f.tasks.get(task.id);
    f.tasks.executionFact(stopped);
    expect(f.tasks.get(task.id)).toEqual(cancelled);
  });

  it.each(['cancel_requested', 'cancelled'] as const)(
    'rejects new work in %s while retaining idempotent inputs, references and explicit resume',
    (status) => {
      const f = fixture();
      const task = f.start(f.create());
      const accepted = f.tasks.addInput(task.id, owner, 'accepted-before-stop', 'Already accepted');
      f.tasks.requestStop(task.id, owner);
      if (status === 'cancelled')
        f.tasks.executionFact({
          taskId: task.id,
          assignmentId: task.currentAssignmentId!,
          phase: 'stopped',
          confirmed: true,
        });
      expect(f.tasks.get(task.id).status).toBe(status);
      const inputs = f.tasks.inputs(task.id);
      const commands = f.operations.list();
      expect(() => f.tasks.addInput(task.id, owner, 'new-after-stop', 'Do new work')).toThrow('cancel');
      expect(f.tasks.inputs(task.id)).toEqual(inputs);
      expect(f.operations.list()).toEqual(commands);
      expect(f.tasks.addInput(task.id, owner, 'accepted-before-stop', 'Already accepted')).toEqual(accepted);
      expect(
        f.tasks.addInput(task.id, owner, 'reference-after-stop', 'Retained history', { role: 'reference' })
          .role,
      ).toBe('reference');
      expect(f.operations.list()).toEqual(commands);
      if (status === 'cancelled') {
        expect(f.tasks.resume(task.id, owner).status).toBe('queued');
        expect(f.tasks.addInput(task.id, owner, 'after-explicit-resume', 'Now continue').role).toBe('work');
      }
    },
  );

  it('keeps a read input pending across reassignment until the Worker reports handling it', async () => {
    const f = fixture();
    const task = f.start(f.create());
    const input = f.tasks.inputs(task.id)[0]!;
    expect(input).toMatchObject({ role: 'work', routeRevision: 1, disposition: 'pending' });
    f.tasks.recordInputConsumption(input.id, {
      id: f.ids.next(),
      assignmentId: task.currentAssignmentId!,
      epoch: task.assignmentEpoch,
      stage: 'covered',
      nativeMessageId: 'native-message',
      nativeEntryId: 'native-entry',
      at: '2026-11-13T08:00:00Z',
    });
    const continued = await f.finish(task, []);
    expect(continued.status).toBe('running');
    expect(continued.currentAssignmentId).toBe(task.currentAssignmentId);
    const replacement = f.tasks.assign(task.id, { nodeId: 'replacement-device' });
    expect(replacement.id).not.toBe(task.currentAssignmentId);
    expect(replacement.epoch).toBe(task.assignmentEpoch + 1);
    expect(f.tasks.inputs(task.id)[0]!.disposition).toBe('pending');
    expect(f.operations.list().some((op) => op.effectKey.startsWith('task-delivery:'))).toBe(false);
  });

  it('completes explicit current coverage and never requires repeating handled historical greetings', async () => {
    const f = fixture();
    let task = f.start(f.create('Hello'));
    const original = f.tasks.inputs(task.id)[0]!;
    expect((await f.finish(task, [original.id])).status).toBe('completed');
    const next = f.tasks.addInput(task.id, owner, 'runtime-question', 'Where do you run?');
    task = f.start(f.tasks.get(task.id));
    expect((await f.finish(task, [next.id])).status).toBe('completed');
    expect(f.tasks.inputs(task.id).every((input) => input.disposition === 'handled')).toBe(true);
    expect(f.tasks.get(task.id).criteriaRevision).toBe(1);
  });

  it('moves fully returned work to another Task only under a new route revision', async () => {
    const f = fixture();
    const first = f.start(f.create('Wrong target', 'source-original'));
    const input = f.tasks.inputs(first.id)[0]!;
    const second = f.create('Existing other work');
    expect(() => f.tasks.addInput(second.id, owner, input.informationId, input.text)).toThrow(
      'already belongs',
    );
    expect(() =>
      f.tasks.addInput(second.id, owner, input.informationId, input.text, { routeRevision: 2 }),
    ).toThrow('already belongs');
    const command = { ...f.disposition(first, input), reason: 'This request belongs to another task' };
    const returned = f.tasks.returnInput(command);
    expect(returned.disposition).toBe('returned');
    expect(f.tasks.get(first.id).status).toBe('transferred');
    expect(f.tasks.returnInput(command)).toEqual(returned);
    expect(() => f.tasks.returnInput({ ...command, reason: 'Changed reason' })).toThrow('conflicts');
    const received = f.tasks.addInput(second.id, owner, input.informationId, input.text, {
      routeRevision: 2,
    });
    expect(received).toMatchObject({
      informationId: input.informationId,
      routeRevision: 2,
      disposition: 'pending',
    });
    expect(f.tasks.addInput(second.id, owner, input.informationId, input.text, { routeRevision: 2 }).id).toBe(
      received.id,
    );
    expect(f.tasks.inputs(first.id)[0]!.consumptionHistory).toEqual(input.consumptionHistory);
    expect(
      f.operations
        .list()
        .filter((op) => op.kind === 'execution.stop' && op.payload.reason === 'input_transferred'),
    ).toHaveLength(1);
    expect(f.operations.list().some((op) => op.kind === 'memory.result_evidence')).toBe(false);
    await f.finish(first, [input.id]);
    expect(f.tasks.get(first.id).status).toBe('transferred');
  });

  it('creates a genuinely new Task after handback and makes retries find that route rather than the old Task', () => {
    const f = fixture();
    const old = f.start(f.create('New independent request', 'same-source'));
    const input = f.tasks.inputs(old.id)[0]!;
    f.tasks.returnInput({ ...f.disposition(old, input), reason: 'Independent work' });
    const created = f.create(input.text, input.informationId, { routeRevision: 2 });
    expect(created.id).not.toBe(old.id);
    expect(f.create(input.text, input.informationId, { routeRevision: 2 }).id).toBe(created.id);
    expect(() => f.create('Changed source', input.informationId, { routeRevision: 2 })).toThrow('conflicts');
    expect(f.tasks.list()).toHaveLength(2);
  });

  it('preserves other work after one input is returned and lets a transferred Task receive later work', async () => {
    const f = fixture();
    const task = f.start(f.create());
    const original = f.tasks.inputs(task.id)[0]!;
    const extra = f.tasks.addInput(task.id, owner, 'unrelated', 'Independent follow-up');
    f.tasks.returnInput({ ...f.disposition(task, extra), reason: 'Another responsibility' });
    expect(f.tasks.get(task.id).status).toBe('running');
    expect((await f.finish(task, [original.id])).status).toBe('completed');
    const alone = f.start(f.create('Only item'));
    const only = f.tasks.inputs(alone.id)[0]!;
    f.tasks.returnInput({ ...f.disposition(alone, only), reason: 'Wrong routing' });
    f.tasks.addInput(alone.id, owner, 'genuine-next', 'New in-scope work');
    expect(f.tasks.get(alone.id).status).toBe('queued');
    expect(f.tasks.get(alone.id).assignmentEpoch).toBe(2);
  });

  it('keeps original work pending after a partial handback until the Worker explicitly covers it', async () => {
    const f = fixture();
    const task = f.start(f.create('Rerun A and arrange a meeting', 'mixed-source'));
    const input = f.tasks.inputs(task.id)[0]!;
    const returned = f.tasks.returnInput({
      ...f.disposition(task, input),
      reason: 'Meeting is separate work',
      remainderText: 'arrange a meeting',
    });
    expect(returned).toMatchObject({
      disposition: 'pending',
      handback: { partial: true, remainderText: 'arrange a meeting' },
    });
    expect(f.tasks.get(task.id).status).toBe('running');
    const other = f.create('arrange a meeting', 'derived-meeting', {
      parentInformationId: input.informationId,
    });
    expect(f.tasks.inputs(other.id)[0]!.parentInformationId).toBe(input.informationId);
    expect((await f.finish(task, [input.id])).status).toBe('completed');
  });

  it('does not use the partial handback itself as coverage for an older uncovered result', async () => {
    const f = fixture();
    const task = f.start(f.create('Rerun A and arrange a meeting'));
    const input = f.tasks.inputs(task.id)[0]!;
    f.tasks.returnInput({
      ...f.disposition(task, input),
      reason: 'Meeting is separate',
      remainderText: 'arrange a meeting',
    });
    const continued = await f.finish(task, [], 'uncovered');
    expect(continued.status).toBe('running');
    expect(continued.currentAssignmentId).toBe(task.currentAssignmentId);
    expect(f.tasks.pendingWork(task.id).map((value) => value.id)).toEqual([input.id]);
    expect(f.operations.list().some((operation) => operation.effectKey.startsWith('task-delivery:'))).toBe(
      false,
    );
    expect((await f.finish(continued, [input.id], 'covered')).status).toBe('completed');
  });

  it('keeps references in multiple Tasks without waking them or requiring their disposition', async () => {
    const f = fixture();
    const first = f.start(f.create());
    const firstInput = f.tasks.inputs(first.id)[0]!;
    await f.finish(first, [firstInput.id]);
    const other = f.create('Other work');
    const before = f.operations.list().length;
    const reference = f.tasks.addInput(first.id, owner, 'budget', 'Budget background', { role: 'reference' });
    f.tasks.addInput(other.id, owner, 'budget', 'Budget background', { role: 'reference' });
    const added = f.operations.list().slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ kind: 'execution.input', payload: { taskId: other.id } });
    expect(f.tasks.assignments(other.id)).toHaveLength(1);
    expect(f.tasks.get(first.id).status).toBe('completed');
    expect(f.tasks.assignments(first.id)).toHaveLength(1);
    expect(reference.disposition).toBe('pending');
    expect(f.tasks.pendingWork(first.id)).toEqual([]);
    const running = f.start(other);
    expect(
      (
        await f.finish(
          running,
          f.tasks.pendingWork(other.id).map((input) => input.id),
        )
      ).status,
    ).toBe('completed');
    const referenceOnly = f.create('Background only', 'reference-only', { role: 'reference' });
    expect(f.tasks.assignments(referenceOnly.id)).toEqual([]);
  });

  it('validates current Assignment, epoch, input ownership, and route revision for dispositions', () => {
    for (const wrong of ['assignmentId', 'assignmentId', 'epoch', 'routeRevision', 'inputId'] as const) {
      const f = fixture();
      const task = f.start(f.create());
      const input = f.tasks.inputs(task.id)[0]!;
      const identity = f.disposition(task, input);
      const invalid = { ...identity, [wrong]: typeof identity[wrong] === 'number' ? 900 : 'wrong' };
      expect(() => f.tasks.returnInput({ ...invalid, reason: 'Invalid' })).toThrow('current responsible');
      expect(f.tasks.inputs(task.id)[0]!.disposition).toBe('pending');
    }
  });

  it('ordinary material resumes a naturally settled Worker and a ready result closes its question', async () => {
    const f = fixture();
    const task = f.start(f.create());
    const question = f.tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'needs_input',
      question: 'Which period?',
      workerIssue: { id: 'period', origin: 'worker_material' },
      settled: true,
    });
    expect(f.tasks.get(task.id).status).toBe('waiting_input');
    const answer = f.tasks.addInput(task.id, owner, 'material', 'November');
    expect(f.tasks.get(task.id).status).toBe('queued');
    expect(f.tasks.decisions(task.id).find((item) => item.id === question.id)!.status).toBe('pending');
    const resumed = f.start(f.tasks.get(task.id));
    await f.finish(
      resumed,
      f.tasks.pendingWork(task.id).map((input) => input.id),
    );
    expect(f.tasks.decisions(task.id).find((item) => item.id === question.id)!.status).toBe('resolved');
    expect(f.tasks.inputs(task.id).find((item) => item.id === answer.id)!.disposition).toBe('handled');
    expect(f.tasks.assignments(task.id)).toHaveLength(2);
  });

  it('does not let ordinary inputs or references dismiss scope authorization or explicit cancellation', () => {
    const f = fixture();
    const task = f.start(f.create());
    f.tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'scope_change',
      question: 'May I contact peer?',
    });
    f.tasks.addInput(task.id, owner, 'ordinary', 'Additional clue');
    expect(f.tasks.get(task.id).status).toBe('waiting_decision');
    expect(f.tasks.assignments(task.id)).toHaveLength(1);
    f.tasks.requestStop(task.id, owner);
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'stopped',
      confirmed: true,
    });
    expect(() => f.tasks.addInput(task.id, owner, 'after-stop', 'More context')).toThrow('cancel');
    expect(f.tasks.get(task.id).status).toBe('cancelled');
    expect(() =>
      f.tasks.addInput(
        task.id,
        { id: 'stranger', kind: 'human', verified: true },
        'bad',
        'Private reference',
        { role: 'reference' },
      ),
    ).toThrow('not authorized');
  });

  it('rolls back a handback and transferred status if durable stopping cannot be committed', () => {
    const f = fixture();
    const task = f.start(f.create());
    const input = f.tasks.inputs(task.id)[0]!;
    const enqueue = f.operations.enqueue.bind(f.operations);
    f.operations.enqueue = ((...args: Parameters<typeof f.operations.enqueue>) => {
      if (args[0] === 'execution.stop') throw new Error('Journal unavailable');
      return enqueue(...args);
    }) as typeof f.operations.enqueue;
    expect(() => f.tasks.returnInput({ ...f.disposition(task, input), reason: 'Another Task' })).toThrow(
      'Journal unavailable',
    );
    expect(f.tasks.get(task.id).status).toBe('running');
    expect(f.tasks.inputs(task.id)[0]!.handback).toBeUndefined();
    expect(f.tasks.inputs(task.id)[0]!.disposition).toBe('pending');
  });
});
