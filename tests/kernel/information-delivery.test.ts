import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import {
  InformationService,
  type InformationInput,
  type Subscription,
} from '../../src/kernel/information/index.js';
import { FeedbackService } from '../../src/kernel/feedback/index.js';
import { DecisionService, type DecisionModel } from '../../src/kernel/decision/index.js';
import { TaskService, type TaskRepositories } from '../../src/kernel/tasks/index.js';
import { OperationRunner, type Operation } from '../../src/kernel/operations/index.js';
import { PolicyService, type PolicyRule } from '../../src/kernel/policy/index.js';
import type { AuthorizationScope, Principal } from '../../src/kernel/shared/ports.js';
import { InformationFlow } from '../../src/runtime/flows/information.js';

const owner: Principal = { id: 'owner', kind: 'owner', verified: true };
const databases: KernelDatabase[] = [];
afterEach(() => databases.splice(0).forEach((db) => db.close()));
function fixture(
  model: DecisionModel = { decide: async () => ({ action: 'new', reason: 'Independent work' }) },
) {
  const db = new KernelDatabase(':memory:');
  databases.push(db);
  let sequence = 0;
  const ids = { next: () => `delivery-${++sequence}` };
  const clock = { now: () => '2026-11-13T16:00:00.000Z' };
  const identity = { ownerId: owner.id, agentId: 'assistant' };
  const feedback = new FeedbackService({
    incidents: db.repository('feedback_incidents'),
    notices: db.repository('feedback_notices'),
    uow: db,
    ids,
    clock,
  });
  const authorization: AuthorizationScope = {
    id: 'owner-scope',
    revision: 1,
    actorId: owner.id,
    readScopes: [],
    writeScopes: [],
    allowedPeers: [],
    allowedAudience: [],
    allowedNodes: ['host'],
    allowMemory: false,
    allowExternal: false,
    allowRetention: false,
  };
  const repos: TaskRepositories = {
    tasks: db.repository('tasks'),
    inputs: db.repository('inputs'),
    assignments: db.repository('assignments'),
    decisions: db.repository('decisions'),
    followups: db.repository('followups'),
    dependencies: db.repository('dependencies'),
    reports: db.repository('reports'),
    assessments: db.repository('acceptances'),
  };
  const operations = new OperationRunner({
    operations: db.repository<Operation>('operations'),
    uow: db,
    ids,
    clock,
  });
  const policy = new PolicyService({ identity, clock, rules: db.repository<PolicyRule>('policies') });
  const tasks = new TaskService({ repos, uow: db, clock, ids, identity, operations, policy });
  const summary = (task: ReturnType<TaskService['get']>) => ({
    id: task.id,
    requesterId: task.requesterId,
    goal: task.goal,
    status: task.status,
    threadId: task.threadId,
    allowedInputPeers: task.authorization.allowedPeers,
  });
  const information = new InformationService({
    information: db.repository('information'),
    threads: db.repository('threads'),
    subscriptions: db.repository('subscriptions'),
    routing: db.repository('information_routing'),
    uow: db,
    clock,
    ids,
    ownerId: owner.id,
    tasks: {
      get: (id) => repos.tasks.get(id) && summary(tasks.get(id)),
      list: () => tasks.list().map(summary),
    },
  });
  const decisions = new DecisionService({
    model,
    ids,
    identity,
    memory: { recall: async () => ({ items: [] }) },
    context: {
      read: async () => {
        throw new Error('Unexpected context read');
      },
      query: async () => [],
    },
  });
  const routing: Array<Record<string, unknown>> = [];
  const flow = new InformationFlow({
    workerSelection: { select: (_principal, scope) => ({ authorization: scope }) },
    feedback,
    information,
    decisions,
    tasks,
    operations,
    identity,
    uow: db,
    authorization: () => authorization,
    learning: { suggestInformation: () => {}, suggestDecision: () => {} },
    onRouting: (event) => {
      routing.push(event);
    },
  });
  const message = (sourceId: string, threadId = 'shared'): InformationInput => ({
    principal: owner,
    sourceId,
    text: `Original ${sourceId}`,
    threadId,
  });
  const create = (name: string, thread = name) => {
    const info = information.receive(message(`seed-${name}`, thread)).information;
    const task = tasks.create({
      principal: owner,
      informationId: info.id,
      threadId: info.threadId,
      text: name,
      authorization,
    });
    information.bind(info.id, task.id);
    return { task, info };
  };
  return {
    db,
    repos,
    flow,
    information,
    tasks,
    operations,
    routing,
    create,
    message,
    authorization,
    decisions,
    feedback,
  };
}

describe('independent reference fanout and central delivery decisions', () => {
  it('keeps the requested bundle across ordinary follow-ups until the requester changes delivery', async () => {
    const decide = vi.fn<DecisionModel['decide']>().mockResolvedValue({
      action: 'new',
      reason: 'Prepare the two versions together',
      resultDelivery: 'together',
      workerInstruction: '为主人准备可同时发给参会者的两个版本。',
    });
    const delivery = vi
      .fn<NonNullable<DecisionModel['delivery']>>()
      .mockResolvedValueOnce({ timing: 'followup', reason: 'Additional material' })
      .mockResolvedValueOnce({
        timing: 'steer',
        reason: 'The requester released the bundle',
        resultDelivery: 'independent',
      });
    const f = fixture({ decide, delivery });
    const receive = async (id: string, text: string) => {
      const info = f.flow.receive({ ...f.message(id), text }).information;
      await f.flow.decide(info.id);
      return f.tasks.get(f.information.get(info.id).taskId!);
    };
    const initial = await receive('request', '请准备中英文两版，齐了再一起给我。');
    expect(initial.resultDelivery).toBe('together');
    expect(f.tasks.inputs(initial.id)[0]).toMatchObject({
      text: '请准备中英文两版，齐了再一起给我。', workerInstruction: '为主人准备可同时发给参会者的两个版本。',
    });
    expect(await receive('material', '补充一下，会议在下午两点。')).toMatchObject({
      id: initial.id,
      resultDelivery: 'together',
    });
    expect(await receive('release', '不用等齐了，哪个版本先好就先发。')).toMatchObject({
      id: initial.id,
      resultDelivery: 'independent',
    });
    expect(decide).toHaveBeenCalledOnce();
    expect(delivery).toHaveBeenCalledTimes(2);
    expect(f.tasks.inputs(initial.id)[1]).not.toHaveProperty('workerInstruction');
  });
  it('explains invalid persisted reference policy privately without affecting queries, other references or ownership', async () => {
    const f = fixture();
    const good = f.create('Good background'),
      bad = f.create('Invalid background');
    const seed = f.information.receive(f.message('policy-seed')).information;
    f.flow.reference(good.task.id, { informationId: seed.id }, 'Good reference', true);
    f.flow.reference(bad.task.id, { informationId: seed.id }, 'Invalid reference', true);
    const subscriptions = f.db.repository<Subscription>('subscriptions');
    const subscription = subscriptions
      .list()
      .find((entry) => entry.taskId === bad.task.id && entry.role === 'reference')!;
    subscriptions.save({
      ...subscription,
      deliveryIntent: { timing: 'passive', wake: true, reason: 'Private legacy configuration' },
    });
    const queryOnly = f.information.receive(f.message('query-only')).information;
    expect(f.information.referenceTargets(queryOnly.id).map((task) => task.id)).toEqual([good.task.id]);
    expect(f.information.referenceDeliveries(queryOnly.id)).toHaveLength(1);
    expect(f.feedback.snapshot().notices).toEqual([]);

    for (const source of ['first-event', 'second-event']) {
      const received = f.flow.receive(f.message(source)).information;
      expect(f.tasks.inputs(good.task.id).some((input) => input.informationId === received.id)).toBe(true);
      expect(f.tasks.inputs(bad.task.id).some((input) => input.informationId === received.id)).toBe(false);
      await f.flow.decide(received.id);
      expect(f.information.get(received.id).status).toBe('bound');
      expect(f.information.get(received.id).taskId).not.toBe(bad.task.id);
    }
    expect(f.feedback.snapshot().notices).toMatchObject([
      {
        key: `reference-policy:${subscription.id}`,
        code: 'REFERENCE_DELIVERY_POLICY_INVALID',
        state: 'waiting',
        audience: 'owner',
        taskId: bad.task.id,
      },
    ]);
    expect(f.feedback.snapshot().notices[0]?.informationId).toBeUndefined();
    expect(f.feedback.snapshot().incidents[0]?.occurrences).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(f.feedback.snapshot())).not.toContain('Private legacy configuration');
    expect(f.tasks.get(bad.task.id).currentAssignmentId).toBe(bad.task.currentAssignmentId);
    expect(f.tasks.decisions(bad.task.id)).toEqual([]);
    expect(
      new Set(
        f.routing
          .filter((entry) => entry.kind === 'reference_failed' && entry.taskId === bad.task.id)
          .map((entry) => entry.informationId),
      ).size,
    ).toBe(2);

    subscriptions.save({
      ...subscription,
      deliveryIntent: { timing: 'passive', wake: false, reason: 'Fixed reference context' },
    });
    const next = f.flow.receive(f.message('after-fix')).information;
    expect(f.tasks.inputs(bad.task.id).find((input) => input.informationId === next.id)).toMatchObject({
      role: 'reference',
      deliveryIntent: { timing: 'passive', wake: false },
    });
    expect(f.feedback.snapshot().notices).toMatchObject([{ state: 'waiting' }, { state: 'resolved' }]);
    expect(f.feedback.snapshot().notices[1]?.message).toContain('配置已恢复有效');
  });

  it('keeps unauthorized reference filtering quiet without exposing a private subscription problem', () => {
    const f = fixture(),
      target = f.create('Private background');
    const location = {
      kind: 'group' as const,
      id: 'shared-group',
      audienceIds: ['owner', 'stranger', 'assistant'],
      targetIds: ['assistant'],
    };
    const seed = f.information.receive({ ...f.message('group-seed'), location }).information;
    f.flow.reference(target.task.id, { informationId: seed.id }, 'Owner-only reference', true);
    const subscriptions = f.db.repository<Subscription>('subscriptions');
    const subscription = subscriptions
      .list()
      .find((entry) => entry.taskId === target.task.id && entry.role === 'reference')!;
    subscriptions.save({
      ...subscription,
      deliveryIntent: { timing: 'passive', wake: true, reason: 'Invalid stored policy' },
    });
    const before = f.tasks.inputs(target.task.id).length;
    const received = f.flow.receive({
      ...f.message('outsider-message'),
      location,
      principal: { id: 'stranger', kind: 'human', verified: true },
    }).information;
    expect(f.information.referenceDeliveries(received.id)).toEqual([]);
    expect(f.tasks.inputs(target.task.id)).toHaveLength(before);
    expect(f.feedback.snapshot().notices).toEqual([]);
    expect(f.routing.filter((entry) => entry.kind === 'reference_failed')).toEqual([]);
    expect(f.tasks.list()).toHaveLength(1);
  });

  it('registers reference recipients before a slow primary decision without changing its pending ownership', async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const decide = vi.fn<DecisionModel['decide']>(async () => {
      await gate;
      return { action: 'new', reason: 'Separate work' };
    });
    const f = fixture({ decide });
    const target = f.create('Related background');
    const seed = f.information.receive(f.message('reference-seed')).information;
    f.flow.reference(target.task.id, { informationId: seed.id }, 'Follow for reference', true);
    const received = f.flow.receive(f.message('new-event')).information;
    expect(f.information.get(received.id).status).toBe('received');
    const reference = f.tasks.inputs(target.task.id).find((entry) => entry.informationId === received.id)!;
    expect(reference).toMatchObject({
      role: 'reference',
      disposition: 'pending',
      deliveryIntent: { timing: 'passive', wake: false },
    });
    const deciding = f.flow.decide(received.id);
    expect(decide).toHaveBeenCalledOnce();
    expect(f.information.get(received.id).taskId).toBeUndefined();
    expect(f.feedback.snapshot().notices).toEqual([]);
    release();
    await deciding;
    expect(f.information.get(received.id)).toMatchObject({ status: 'bound' });
    expect(
      f.tasks.inputs(target.task.id).filter((entry) => entry.informationId === received.id),
    ).toHaveLength(1);
    expect(f.tasks.inputs(target.task.id).find((entry) => entry.id === reference.id)?.disposition).toBe(
      'pending',
    );
  });

  it('isolates a failed reference receiver and still assigns the original message', async () => {
    const f = fixture();
    const good = f.create('Good reference'),
      bad = f.create('Unavailable reference');
    const seed = f.information.receive(f.message('seed')).information;
    f.flow.reference(good.task.id, { informationId: seed.id }, 'Good reference', true);
    f.flow.reference(bad.task.id, { informationId: seed.id }, 'Unavailable reference', true);
    const actual = f.tasks.addInput.bind(f.tasks);
    vi.spyOn(f.tasks, 'addInput').mockImplementation((...args) => {
      if (args[0] === bad.task.id) throw new Error('Reference permission changed');
      return actual(...args);
    });
    const received = f.flow.receive(f.message('new-event')).information;
    expect(f.tasks.inputs(good.task.id).some((entry) => entry.informationId === received.id)).toBe(true);
    expect(f.information.routingHistory(received.id).some((route) => route.taskId === bad.task.id)).toBe(
      false,
    );
    expect(f.routing.some((event) => event.kind === 'reference_failed' && event.taskId === bad.task.id)).toBe(
      true,
    );
    await f.flow.decide(received.id);
    expect(f.information.get(received.id).status).toBe('bound');
  });

  it('keeps explicit reference-only input separate and preserves its active subscription policy', () => {
    const f = fixture(),
      target = f.create('Background observer');
    const result = f.flow.reference(
      target.task.id,
      f.message('explicit-reference'),
      'Refresh related context',
      true,
      {
        timing: 'steer',
        wake: true,
        reason: 'The owner explicitly enabled active reference updates',
        source: 'rule',
      },
    );
    expect(result.information.status).toBe('reference');
    expect(result.information.taskId).toBeUndefined();
    expect(f.tasks.list()).toHaveLength(1);
    const received = f.flow.receive(f.message('automatic-reference')).information;
    expect(f.tasks.inputs(target.task.id).find((entry) => entry.informationId === received.id)).toMatchObject(
      {
        role: 'reference',
        deliveryIntent: { timing: 'steer', wake: true, source: 'rule' },
      },
    );
    expect(f.information.get(received.id).status).toBe('received');
  });

  it('does not turn a reference receipt into handled work when the same Task later becomes its owner', async () => {
    let targetId = '';
    const f = fixture({
      decide: async () => ({ action: 'attach', taskId: targetId, reason: 'This work belongs here' }),
    });
    const target = f.create('Possible owner');
    targetId = target.task.id;
    const seed = f.information.receive(f.message('seed')).information;
    f.flow.reference(targetId, { informationId: seed.id }, 'Related context', true);
    f.repos.tasks.save({ ...f.tasks.get(targetId), threadId: seed.threadId });
    const received = f.flow.receive(f.message('new-work')).information;
    await f.flow.decide(received.id);
    expect(f.information.get(received.id).taskId).toBe(targetId);
    const inputs = f.tasks.inputs(targetId).filter((entry) => entry.informationId === received.id);
    expect(inputs.map((entry) => entry.role).sort()).toEqual(['reference', 'work']);
    expect(inputs.every((entry) => entry.disposition === 'pending')).toBe(true);
  });

  it('can subscribe an already registered reference without rewriting its accepted delivery intent', () => {
    const f = fixture(),
      target = f.create('Reference observer');
    const first = f.flow.reference(target.task.id, f.message('initial-reference'), 'Keep this as context');
    f.flow.reference(target.task.id, { informationId: first.information.id }, 'Follow later updates', true, {
      timing: 'steer',
      wake: true,
      reason: 'Owner enabled active future updates',
      source: 'rule',
    });
    expect(f.information.routingHistory(first.information.id)[0]?.deliveryIntent?.timing).toBe('passive');
    const next = f.flow.receive(f.message('later-reference')).information;
    expect(
      f.tasks.inputs(target.task.id).find((entry) => entry.informationId === next.id)?.deliveryIntent,
    ).toMatchObject({ timing: 'steer', wake: true });
  });

  it('uses a central explicit intent on a strong route without a timing or ownership model call', async () => {
    const decide = vi.fn(),
      delivery = vi.fn();
    const f = fixture({ decide, delivery }),
      target = f.create('Current work', 'shared');
    const received = f.flow.receive({
      ...f.message('new-input'),
      deliveryIntent: {
        timing: 'steer',
        wake: true,
        reason: 'Verified owner selected an immediate update',
        source: 'rule',
      },
    }).information;
    await f.flow.decide(received.id);
    expect(decide).not.toHaveBeenCalled();
    expect(delivery).not.toHaveBeenCalled();
    expect(
      f.tasks.inputs(target.task.id).find((entry) => entry.informationId === received.id)?.deliveryIntent
        ?.timing,
    ).toBe('steer');
    expect(
      f.information.routingHistory(received.id).find((route) => route.role === 'work')?.deliveryIntent
        ?.reason,
    ).toContain('Verified owner');
  });

  it('uses a delivery-only model for a strong ordinary route without reconsidering its owner', async () => {
    const decide = vi.fn(),
      delivery = vi.fn<NonNullable<DecisionModel['delivery']>>(async () => ({
        timing: 'steer' as const,
        reason: 'The supplied facts correct the ongoing work',
      }));
    const f = fixture({ decide, delivery }),
      target = f.create('Current work', 'shared');
    const received = f.flow.receive(f.message('correction')).information;
    await f.flow.decide(received.id);
    expect(decide).not.toHaveBeenCalled();
    expect(delivery).toHaveBeenCalledOnce();
    expect(delivery.mock.calls[0]?.[0]).toMatchObject({ task: { id: target.task.id } });
    expect(f.information.get(received.id).taskId).toBe(target.task.id);
    expect(
      f.tasks.inputs(target.task.id).find((entry) => entry.informationId === received.id)?.deliveryIntent,
    ).toMatchObject({
      timing: 'steer',
      wake: true,
      source: 'router',
      reason: 'The supplied facts correct the ongoing work',
    });
  });
});
