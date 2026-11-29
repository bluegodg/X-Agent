import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import {
  OperationRunner,
  UncertainOperationError,
  type Operation,
} from '../../src/kernel/operations/index.js';
import { PolicyService, type PolicyRule, type WorkRelationship } from '../../src/kernel/policy/index.js';
import {
  InformationService,
  type Information,
  type Subscription,
  type Thread,
} from '../../src/kernel/information/index.js';
import { DecisionService, type DecisionModel } from '../../src/kernel/decision/index.js';
import {
  TaskService,
  type TaskRepositories,
  type Task,
  type TaskResult,
} from '../../src/kernel/tasks/index.js';
import type { AuthorizationScope, Principal } from '../../src/kernel/shared/ports.js';

const databases: KernelDatabase[] = [];
afterEach(() => databases.splice(0).forEach((db) => db.close()));
const owner: Principal = { id: 'owner', kind: 'owner', verified: true };
const peer: Principal = { id: 'peer', kind: 'agent', verified: true };
function setup(workRelationship?: (principal: Principal, informationId: string) => WorkRelationship | undefined) {
  const db = new KernelDatabase(':memory:');
  databases.push(db);
  let seq = 0;
  let time = Date.parse('2026-11-11T00:00:00Z');
  const ids = { next: () => `id-${++seq}` };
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
    operations: db.repository<Operation>('operations'),
    uow: db,
    clock,
    ids,
  });
  const rules = db.repository<PolicyRule>('policies');
  const policy = new PolicyService({ identity, rules, clock, settings: db.repository('metadata') });
  const contents = new Map<string, string>();
  const tasks = new TaskService({ repos, uow: db, clock, ids, identity, operations, policy, workRelationship });
  const information = new InformationService({
    information: db.repository<Information>('information'),
    threads: db.repository<Thread>('threads'),
    subscriptions: db.repository<Subscription>('subscriptions'),
    tasks: {
      get: (id) => {
        const t = repos.tasks.get(id);
        return t ? summary(t) : undefined;
      },
      list: () => tasks.list().map(summary),
    },
    uow: db,
    clock,
    ids,
    ownerId: 'owner',
  });
  const scope: AuthorizationScope = {
    id: 'scope',
    revision: 1,
    actorId: 'owner',
    readScopes: ['files:inbox'],
    writeScopes: ['files:output'],
    allowedPeers: [],
    allowedAudience: [],
    allowMemory: true,
    allowExternal: false,
    allowRetention: true,
    allowedNodes: ['host'],
  };
  const create = (
    text = 'Write a verified summary',
    principal = owner,
    resultDelivery?: Task['resultDelivery'],
  ) =>
    tasks.create({
      principal,
      informationId: ids.next(),
      threadId: 'thread',
      text,
      routing: { resultDelivery },
      authorization: { ...scope, actorId: principal.id },
      criteria: [
        { id: 'deliverable', description: 'A correct summary file', kind: 'artifact', required: true },
      ],
    });
  const result = (task: Task, text = 'A verified summary'): TaskResult => {
    const artifactId = ids.next();
    contents.set(artifactId, 'The actual requested summary content');
    return {
      assignmentId: task.currentAssignmentId!,
      // This fake Worker explicitly reports the business inputs it has handled.
      handledInputIds: tasks.pendingWork(task.id).map((input) => input.id),
      text,
      evidenceRefs: [{ id: 'source-1', kind: 'source' }],
      artifacts: [
        {
          id: artifactId,
          taskId: task.id,
          assignmentId: task.currentAssignmentId!,
          name: 'summary.md',
          bytes: 40,
          mediaType: 'text/markdown',
          contentHash: 'verified-test-hash',
          location: 'test:artifact',
        },
      ],
    };
  };
  return {
    db,
    repos,
    operations,
    rules,
    policy,
    tasks,
    information,
    scope,
    create,
    result,
    contents,
    ids,
    clock,
    identity,
    advance: (ms: number) => {
      time += ms;
    },
  };
}
function summary(task: Task) {
  return {
    id: task.id,
    requesterId: task.requesterId,
    goal: task.goal,
    status: task.status,
    threadId: task.threadId,
    allowedInputPeers: task.authorization.allowedPeers,
  };
}

describe('经过来源核验的真人接单和追加', () => {
  const human: Principal = { id: 'im:contact', kind: 'human', verified: true };
  it('以账号关系选择默认接单策略；主人免审，明确规则和非真人协议各守其范围', () => {
    const { policy, db, identity, rules, clock } = setup();
    expect(policy.taskIntakeSettings()).toEqual({ contact: 'allow', noncontact: 'deny' });
    expect(policy.requestTask(human, 'contact').outcome).toBe('allow');
    expect(policy.requestTask(human, 'noncontact').outcome).toBe('deny');
    expect(policy.requestTask(peer).outcome).toBe('ask');
    expect(policy.requestTask(owner, 'noncontact').outcome).toBe('deny');
    expect(policy.requestTask({ ...human, verified: false }, 'owner').outcome).toBe('deny');
    expect(() => policy.setTaskIntakeSettings({ contact: 'ask', noncontact: 'allow' }, human)).toThrow();
    expect(() => policy.setTaskIntakeSettings({ contact: 'ask', noncontact: 'allow', owner: 'deny' } as never, owner)).toThrow();
    policy.setTaskIntakeSettings({ contact: 'ask', noncontact: 'allow' }, owner);
    const restored = new PolicyService({ identity, rules, clock, settings: db.repository('metadata') });
    expect(restored.requestTask(human, 'contact').outcome).toBe('ask');
    expect(restored.requestTask(human, 'noncontact').outcome).toBe('allow');
    restored.setRule({ id: 'specific-denial', principalId: human.id, action: 'request_task', effect: 'deny' }, owner);
    expect(restored.requestTask(human, 'noncontact')).toMatchObject({ outcome: 'deny', ruleId: 'specific-denial' });
    expect(restored.requestTask(human, 'owner').outcome).toBe('allow');
  });

  it('把主人接单和私人资源分开；对外部的通用审批不覆盖主人，明确撤回仍生效', () => {
    const { policy } = setup();
    const defaults = (principal: Principal, audience: string[]) => policy.defaultAuthorization({
      principal, audience, id: 'test-scope', allowedNodes: ['device'], httpOrigins: [],
      nativeProfile: { profileId: 'default', revision: '1' },
    });
    const privateGrant = defaults(owner, ['owner', 'x1']);
    const groupGrant = defaults(human, ['group', 'x1']);
    expect(policy.requestTask(human, 'owner').outcome).toBe('allow');
    expect(groupGrant).toMatchObject({ allowMemory: false, allowRetention: false, readScopes: [] });
    expect(defaults(owner, ['owner', 'x1', 'intended-group-audience']))
      .toMatchObject({ allowMemory: false, allowRetention: false, readScopes: [] });
    expect(defaults({ ...human, id: 'owner' }, ['owner'])).toMatchObject({ allowMemory: false, readScopes: [] });
    for (const action of ['retain', 'read_context', 'disclose'] as const)
      policy.setRule({ id: action, principalId: '*', effect: 'ask', action }, owner);
    expect(policy.retention(privateGrant).outcome).toBe('allow');
    expect(policy.readDecision(privateGrant, 'files:inbox/notes').outcome).toBe('allow');
    expect(policy.retention(groupGrant).outcome).toBe('ask');
    expect(policy.disclosure(groupGrant, 'owner', ['owner']).outcome).toBe('ask');
    expect(policy.disclosure(privateGrant, 'owner', ['owner']).outcome).toBe('allow');
    policy.setRule({ id: 'secret', principalId: '*', action: 'read_context', resourcePrefix: 'files:inbox/secret', effect: 'deny' }, owner);
    expect(policy.readDecision(privateGrant, 'files:inbox/secret/details').outcome).toBe('deny');
    policy.setRule({ id: 'destination', principalId: '*', action: 'disclose', recipientId: 'owner', effect: 'deny' }, owner);
    expect(policy.disclosure(privateGrant, 'owner', ['owner']).outcome).toBe('deny');
  });

  it('收件人不能仅凭联系人身份接手别人的任务，主人拒绝一次也不授权之后的新任务', () => {
    const { create, tasks, policy, repos } = setup(() => 'contact');
    const task = create('请整理日期', human);
    const recipient = { ...human, id: 'im:recipient' };
    repos.tasks.save({ ...task, authorization: { ...task.authorization, allowedPeers: [recipient.id] } });
    expect(() => tasks.addInput(task.id, recipient, 'not-the-requester', '换个目标')).toThrow();
    policy.setRule({ id: 'explicit-input', action: 'supply_input', effect: 'allow', principalId: recipient.id }, owner);
    expect(tasks.addInput(task.id, recipient, 'authorized-input', '补充同一个截止日').actorId).toBe(recipient.id);
    policy.setTaskIntakeSettings({ contact: 'ask', noncontact: 'deny' }, owner);
    const first = create('请生成周报', human);
    const review = tasks.decisions(first.id).find(entry => entry.status === 'pending')!;
    tasks.resolveDecision(review.id, owner, { approved: false });
    expect(() => tasks.addInput(first.id, human, 'after-denial', '还是请生成')).toThrow();
    const second = create('请重新生成', human);
    expect(tasks.decisions(second.id)).toEqual([expect.objectContaining({ status: 'pending' })]);
    expect(second.currentAssignmentId).toBeUndefined();
  });

  it('每条追加复核当前关系，不重写已登记输入；原本的群主人解绑后不能继续原特权任务', () => {
    let relationship: WorkRelationship = 'noncontact';
    const { create, tasks } = setup(() => relationship);
    expect(() => create('请写通知', human)).toThrow();
    expect(tasks.list()).toHaveLength(0);
    relationship = 'contact';
    const task = create('请写通知', human);
    expect(task).toMatchObject({ requesterRelationship: 'contact' });
    expect(tasks.decisions(task.id)).toHaveLength(0);
    const registered = tasks.addInput(task.id, human, 'first-extra', '中文');
    relationship = 'noncontact';
    expect(tasks.addInput(task.id, human, 'first-extra', '中文').id).toBe(registered.id);
    expect(() => tasks.addInput(task.id, human, 'next-extra', '再写一份')).toThrow();
    expect(tasks.inputs(task.id)).toHaveLength(2);
    relationship = 'owner';
    const groupOwnerTask = create('主人在群里派工', human);
    relationship = 'contact';
    expect(() => tasks.addInput(groupOwnerTask.id, human, 'after-unbind', '继续工作')).toThrow(/owner-authorized/);
    expect(tasks.inputs(groupOwnerTask.id)).toHaveLength(1);
  });
  it('allow 改 ask 后，自动接单不能替代主人的真实批准；待审核追加保留在同一审批下', () => {
    const { create, tasks, policy } = setup(() => 'contact');
    const automatic = create('起草通知', human);
    policy.setTaskIntakeSettings({ contact: 'ask', noncontact: 'deny' }, owner);
    expect(() => tasks.addInput(automatic.id, human, 'after-policy', '加上英文版')).toThrow(/no owner admission/);
    expect(tasks.inputs(automatic.id)).toHaveLength(1);
    const pending = create('重新委托双语通知', human);
    tasks.addInput(pending.id, human, 'waiting-extra', '周五发出');
    expect(tasks.get(pending.id)).toMatchObject({ status: 'waiting_decision' });
    expect(tasks.get(pending.id).currentAssignmentId).toBeUndefined();
    const reviews = tasks.decisions(pending.id);
    expect(reviews).toHaveLength(1);
    tasks.resolveDecision(reviews[0]!.id, owner, { approved: true });
    expect(tasks.addInput(pending.id, human, 'approved-extra', '修改称谓').text).toBe('修改称谓');
    expect(tasks.decisions(pending.id)).toHaveLength(1);
  });
  it('明确点名的材料答复只解决原问题，不能用同一身份增加执行要求', () => {
    const { create, tasks } = setup(principal => principal.kind === 'human' ? 'noncontact' : 'owner');
    const task = create();
    tasks.executionFact({ taskId: task.id, assignmentId: task.currentAssignmentId!, phase: 'started' });
    const question = tasks.reportIssue({ taskId: task.id, assignmentId: task.currentAssignmentId!,
      kind: 'needs_input', question: '活动代号是什么？', recipientId: human.id,
      workerIssue: { id: 'event-code', origin: 'worker_material', blocking: true } });
    const response = { approved: true, informationId: 'specific-response', response: 'SPRING' };
    expect(() => tasks.resolveDecision(question.id, { ...human, id: 'im:other' }, response)).toThrow();
    tasks.resolveDecision(question.id, human, response);
    tasks.resolveDecision(question.id, human, response);
    expect(tasks.inputs(task.id).filter(item => item.informationId === response.informationId)).toHaveLength(1);
    expect(() => tasks.addInput(task.id, human, 'unrequested-message', '再做一件事')).toThrow();
  });
});

function consumeAndHandle(f: ReturnType<typeof setup>, task: Task, assignmentId: string, inputId: string) {
  f.tasks.recordInputConsumption(inputId, {
    id: f.ids.next(),
    assignmentId: task.currentAssignmentId!,
    epoch: task.assignmentEpoch,
    stage: 'read',
    nativeMessageId: f.ids.next(),
    nativeEntryId: f.ids.next(),
    at: f.clock.now(),
  });
  const input = f.tasks.inputs(task.id).find((item) => item.id === inputId)!;
  f.tasks.reportInputDisposition({
    taskId: task.id,

    inputId,
    assignmentId: task.currentAssignmentId!,
    epoch: task.assignmentEpoch,
    routeRevision: input.routeRevision ?? 1,
    disposition: 'handled',
  });
}

describe('owner policy, disclosure and recovery boundaries', () => {
  it.each(['pi', 'dsh', 'codex', 'claude'] as const)(
    'expires only the matching live %s permission and closes remaining live requests when execution stops',
    (harness) => {
      const { tasks, scope } = setup();
      const task = tasks.create({
        principal: owner, authorization: scope, informationId: 'initial', threadId: 'thread',
        text: 'Prepare a local report', harness,
      });
      const assignmentId = task.currentAssignmentId!;
      const request = (id: string) => tasks.reportIssue({
        taskId: task.id, assignmentId, kind: 'needs_decision',
        question: id, liveNativeRequestId: id, ownerApprovalEscalation: true,
      });
      const first = request('first'), second = request('second');
      tasks.expireNativeRequest('other-task', assignmentId, 'first');
      tasks.expireNativeRequest(task.id, 'other-assignment', 'first');
      tasks.expireNativeRequest(task.id, assignmentId, '');
      expect(tasks.decision(first.id)?.status).toBe('pending');
      tasks.expireNativeRequest(task.id, assignmentId, 'first');
      tasks.expireNativeRequest(task.id, assignmentId, 'first');
      expect(tasks.decision(first.id)?.status).toBe('cancelled');
      expect(tasks.decision(second.id)?.status).toBe('pending');
      expect(tasks.followups(task.id).find(entry => entry.decisionId === first.id)?.state).toBe('resolved');
      expect(tasks.followups(task.id).find(entry => entry.decisionId === second.id)?.state).toBe('suggested');
      tasks.executionFact({ taskId: task.id, assignmentId, phase: 'stopped', confirmed: true });
      expect(tasks.decision(second.id)?.status).toBe('cancelled');
      expect(tasks.followups(task.id).find(entry => entry.decisionId === second.id)?.state).toBe('resolved');
    },
  );
  it('holds frozen broad native read grants when a live subtree or HTTP path policy requires denial or review', () => {
    const { policy, scope } = setup();
    const granted = { ...scope, readScopes: [...scope.readScopes, 'http:https://example.test'] };
    expect(policy.executionReadAllowed(granted, ['files:inbox', 'http:https://example.test'])).toBe(true);
    policy.setRule(
      {
        id: 'private-read',
        principalId: 'owner',
        action: 'read_context',
        effect: 'deny',
        resourcePrefix: 'files:inbox/private',
      },
      owner,
    );
    expect(policy.executionReadAllowed(granted, ['files:inbox'])).toBe(false);
    expect(policy.executionReadAllowed(granted, ['files:inbox/public'])).toBe(true);
    policy.setRule(
      {
        id: 'http-review',
        principalId: '*',
        action: 'read_context',
        effect: 'ask',
        resourcePrefix: 'http:https://example.test/private',
      },
      owner,
    );
    expect(policy.executionReadAllowed(granted, ['http:https://example.test'])).toBe(false);
    expect(policy.executionReadAllowed(granted, ['http:https://example.test/public'])).toBe(true);
    expect(policy.executionReadAllowed(granted, ['files:outside'])).toBe(false);
    expect(policy.executionReadAllowed(granted, [])).toBe(true);
  });
  it('rolls back a required collaborator rejection with its owner decision and durable commands', async () => {
    const { tasks, create, repos, operations } = setup();
    const task = create();
    const dependency = tasks.delegateRequest(task.id, owner, {
      peerId: 'peer',
      goal: 'Mandatory verification',
      required: true,
    });
    const enqueue = vi.spyOn(operations, 'enqueue');
    enqueue.mockImplementationOnce(() => {
      throw Error('Injected outbox storage failure');
    });
    await expect(
      tasks.receiveDependency(dependency.id, 'peer', { kind: 'rejected', text: 'Unavailable' }),
    ).rejects.toThrow('Injected');
    enqueue.mockRestore();
    expect(repos.dependencies.get(dependency.id)?.state).toBe('requested');
    expect(tasks.decisions(task.id)).toHaveLength(0);
    expect(tasks.get(task.id).status).toBe('queued');
    await tasks.receiveDependency(dependency.id, 'peer', { kind: 'rejected', text: 'Unavailable' });
    expect(repos.dependencies.get(dependency.id)?.state).toBe('rejected');
    expect(tasks.get(task.id).status).toBe('waiting_decision');
    expect(tasks.decisions(task.id)).toHaveLength(1);
  });
  it('retains ambiguous extra material and sends selected material answers to the pending continuation', () => {
    const { tasks, create } = setup();
    const task = create();
    const first = tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'needs_input',
      question: 'Which month?',
      workerIssue: { id: 'month', origin: 'worker_material', blocking: true },
      settled: true,
    });
    const second = tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'needs_input',
      question: 'Which department?',
      workerIssue: { id: 'department', origin: 'worker_material', blocking: true },
      settled: true,
    });
    tasks.addInput(task.id, owner, 'unbound-material', 'Here is some additional context');
    expect(tasks.blockingDecisions(task.id)).toHaveLength(2);
    expect(tasks.get(task.id).currentAssignmentId).not.toBe(task.currentAssignmentId);
    expect(tasks.get(task.id).status).toBe('queued');
    expect(() => tasks.resume(task.id, owner)).toThrow('questions');
    tasks.resolveDecision(first.id, owner, { approved: true, response: 'October' });
    expect(tasks.get(task.id).status).toBe('queued');
    expect(tasks.blockingDecisions(task.id).map((decision) => decision.id)).toEqual([second.id]);
    expect(tasks.get(task.id).assignmentEpoch).toBe(task.assignmentEpoch + 1);
    tasks.resolveDecision(second.id, owner, { approved: true, response: 'Finance' });
    expect(tasks.get(task.id).status).toBe('queued');
    expect(tasks.get(task.id).assignmentEpoch).toBe(task.assignmentEpoch + 1);
    expect(tasks.blockingDecisions(task.id)).toEqual([]);
    expect(
      tasks
        .inputs(task.id)
        .slice(-3)
        .map((input) => input.text),
    ).toEqual(['Here is some additional context', 'October', 'Finance']);
  });
  it('reviews invalidated context without synthesizing new completion criteria', () => {
    const { tasks, create, operations } = setup();
    const task = create('Prepare the owner report');
    const decision = tasks.requestContextReview(
      task.id,
      'The recalled context changed; review and reset derived criteria',
    )!;
    expect(tasks.requestContextReview(task.id, 'Another invalidated version')?.id).toBe(decision.id);
    expect(tasks.get(task.id).status).toBe('waiting_decision');
    expect(operations.list().some((op) => op.kind === 'execution.stop')).toBe(true);
    const reviewed = tasks.resolveDecision(decision.id, owner, {
      approved: true,
      response: 'Use the corrected reporting period',
    });
    expect(reviewed.goal).toBe('Prepare the owner report');
    expect(reviewed.criteria).toEqual(task.criteria);
    expect(reviewed.criteriaRevision).toBe(task.criteriaRevision);
    expect(tasks.inputs(task.id).at(-1)?.text).toBe('Use the corrected reporting period');
    expect(reviewed.assignmentEpoch).toBe(task.assignmentEpoch + 1);
    const next = tasks.requestContextReview(task.id, 'Review another changed fact')!;
    tasks.resolveDecision(next.id, owner, { approved: false });
    expect(tasks.get(task.id).status).toBe('waiting_decision');
    expect(tasks.assignments(task.id)).toHaveLength(2);
  });
  it('does not auto-remind without a schedule and preserves origin question identity in an authorized reminder', () => {
    const { tasks, scope, policy, operations, advance, clock } = setup();
    policy.setRule(
      { id: 'allow-origin', principalId: 'peer', action: 'request_task', effect: 'allow' },
      owner,
    );
    const task = tasks.create({
      principal: peer,
      informationId: 'origin-followup',
      threadId: 'thread',
      text: 'Prepare a report',
      authorization: { ...scope, allowExternal: true, allowedPeers: ['peer'] },
      origin: { peerId: 'peer', collaborationId: 'remote-assignment', threadId: 'remote-thread' },
    });
    const decision = tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'needs_input',
      question: 'Which period?',
    });
    expect(operations.list().filter((op) => op.kind === 'followup.fire')).toHaveLength(0);
    expect(tasks.followups(task.id)[0]?.state).toBe('suggested');
    const followup = tasks.scheduleFollowup(task.id, owner, {
      recipientId: 'peer',
      text: 'Please confirm the reporting period',
      decisionId: decision.id,
      dueAt: new Date(Date.parse(clock.now()) + 60000).toISOString(),
    });
    advance(60000);
    tasks.fireFollowup(followup.id);
    const reminder = operations
      .list()
      .find(
        (op) => op.kind === 'communication.prepare' && op.effectKey === `followup-delivery:${followup.id}`,
      );
    expect(reminder?.kind === 'communication.prepare' && reminder.payload.collaboration).toEqual({
      type: 'progress',
      id: 'remote-assignment',
      issue: { id: decision.id, kind: 'needs_input', question: 'Which period?' },
    });
  });
  it('returns a whole external Worker question through the same assignment without a stop or replacement Assignment', () => {
    const { tasks, scope, operations } = setup();
    const task = tasks.create({
      principal: owner,
      informationId: 'external-owner-request',
      threadId: 'owner-thread',
      text: 'Have the peer prepare a report',
      authorization: { ...scope, allowExternal: true, allowedPeers: ['peer'] },
      harness: 'external',
      nodeId: 'peer:peer',
    });
    const question = {
      peerId: 'peer',
      collaborationId: 'external-assignment',
      questionId: 'remote-question',
      question: 'Which reporting period?',
      threadId: 'peer-thread',
      whole: true,
    };
    const decision = tasks.receiveCollaborationIssue(task.id, question)!;
    expect(tasks.receiveCollaborationIssue(task.id, question)?.id).toBe(decision.id);
    expect(tasks.get(task.id).status).toBe('waiting_input');
    expect(operations.list().filter((op) => op.kind === 'execution.stop')).toHaveLength(0);
    const answered = tasks.resolveDecision(decision.id, owner, {
      approved: true,
      response: 'October 2026',
      informationId: 'actual-owner-answer',
    });
    expect(answered.currentAssignmentId).toBe(task.currentAssignmentId);
    expect(answered.status).toBe('waiting_external');
    expect(tasks.assignments(task.id)).toHaveLength(1);
    expect(tasks.inputs(task.id).find((input) => input.informationId === 'actual-owner-answer')?.text).toBe(
      'October 2026',
    );
    const reply = operations
      .list()
      .find((op) => op.kind === 'communication.prepare' && op.payload.collaboration?.type === 'input');
    expect(reply?.kind === 'communication.prepare' && reply.payload.collaboration).toEqual({
      type: 'input',
      id: 'external-assignment',
      input: 'October 2026',
      questionId: 'remote-question',
    });
  });
  it('lets subsidiary questions coexist with main work and never reopens completed optional work', async () => {
    const { tasks, create, result } = setup();
    const task = create();
    tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'started',
    });
    const dependency = tasks.delegateRequest(task.id, owner, { peerId: 'peer', goal: 'Optional input' });
    const question = {
      peerId: 'peer',
      collaborationId: dependency.id,
      questionId: 'q1',
      question: 'Which period?',
      threadId: 'sub-thread',
      whole: false,
    };
    const first = tasks.receiveCollaborationIssue(task.id, question)!;
    expect(tasks.get(task.id).status).toBe('running');
    tasks.resolveDecision(first.id, owner, { approved: true, response: 'October' });
    expect(tasks.get(task.id).status).toBe('running');
    await tasks.submitResult(task.id, result(task));
    expect(tasks.get(task.id).status).toBe('completed');
    const late = tasks.receiveCollaborationIssue(task.id, {
      ...question,
      questionId: 'q2',
      question: 'Should I include tax?',
    })!;
    tasks.resolveDecision(late.id, owner, { approved: true, response: 'Yes' });
    expect(tasks.get(task.id).status).toBe('completed');
    expect(tasks.assignments(task.id)).toHaveLength(1);
    expect(() =>
      tasks.receiveCollaborationIssue(task.id, { ...question, peerId: 'someone-else', questionId: 'q3' }),
    ).toThrow('not bound');
  });
  it('deduplicates identical inputs but rejects altered content under an already accepted source identity', () => {
    const { information } = setup();
    const input = { principal: owner, sourceId: 'stable-source', text: 'Original goal' };
    const first = information.receive(input);
    expect(information.receive(input)).toMatchObject({
      duplicate: true,
      information: { id: first.information.id },
    });
    expect(() => information.receive({ ...input, text: 'A changed goal' })).toThrow('reused');
    expect(information.list()).toHaveLength(1);
    expect(information.list()[0]?.text).toBe('Original goal');
  });
  it('enforces owner-only policy changes and deny > ask > allow priority', () => {
    const { policy, clock } = setup();
    const rule: PolicyRule = { id: 'allow', principalId: 'peer', action: 'request_task', effect: 'allow' };
    expect(() => policy.setRule(rule, peer)).toThrow('owner');
    policy.setRule(rule, owner);
    expect(policy.requestTask(peer).outcome).toBe('allow');
    policy.setRule({ ...rule, id: 'ask', effect: 'ask' }, owner);
    expect(policy.requestTask(peer).outcome).toBe('ask');
    policy.setRule(
      {
        ...rule,
        id: 'deny',
        effect: 'deny',
        expiresAt: new Date(Date.parse(clock.now()) + 1000).toISOString(),
      },
      owner,
    );
    expect(policy.requestTask(peer).outcome).toBe('deny');
    expect(policy.listRules()).toHaveLength(3);
  });
  it('applies scoped read/retention policy without widening task grants, including offset expiration', () => {
    const { policy, scope, clock } = setup();
    expect(policy.readDecision(scope, 'files:inbox/source.txt').outcome).toBe('allow');
    expect(policy.readDecision(scope, 'memory').outcome).toBe('allow');
    expect(policy.readDecision({ ...scope, allowMemory: false }, 'memory').outcome).toBe('ask');
    policy.setRule(
      {
        id: 'read-deny',
        principalId: '*',
        action: 'read_context',
        effect: 'deny',
        resourcePrefix: 'files:inbox/private',
      },
      owner,
    );
    expect(policy.readDecision(scope, 'files:inbox/private/a.txt').outcome).toBe('deny');
    expect(policy.readDecision(scope, 'files:inbox/private-other/a.txt').outcome).toBe('allow');
    policy.setRule(
      {
        id: 'read-allow-outside',
        principalId: 'owner',
        action: 'read_context',
        effect: 'allow',
        resourcePrefix: 'files:secret',
      },
      owner,
    );
    expect(policy.readDecision(scope, 'files:secret/a.txt').outcome).toBe('ask');
    policy.setRule({ id: 'retain-ask', principalId: 'owner', action: 'retain', effect: 'ask' }, owner);
    expect(policy.retention(scope).outcome).toBe('ask');
    policy.setRule(
      {
        id: 'expired',
        principalId: 'owner',
        action: 'read_context',
        effect: 'deny',
        expiresAt: '2026-11-11T01:00:00+02:00',
      },
      owner,
    );
    expect(Date.parse(clock.now())).toBeGreaterThan(Date.parse('2026-11-11T01:00:00+02:00'));
    expect(policy.readDecision(scope, 'files:inbox/source.txt').outcome).toBe('allow');
    policy.setRule(
      {
        id: 'audience-deny',
        principalId: 'owner',
        action: 'disclose',
        effect: 'deny',
        audienceIds: ['outsider'],
      },
      owner,
    );
    const granted = {
      ...scope,
      allowExternal: true,
      allowedPeers: ['peer'],
      allowedAudience: ['peer', 'outsider'],
    };
    expect(policy.disclosure(granted, 'peer', ['peer']).outcome).toBe('allow');
    expect(policy.disclosure(granted, 'peer', ['peer', 'outsider']).outcome).toBe('deny');
  });
  it('resolves a disclosure decision without pausing or creating another assignment', () => {
    const { tasks, create } = setup();
    const task = create();
    const requested = { allowedPeers: ['peer'], allowExternal: true };
    const decision = tasks.requestDisclosureDecision(task.id, 'Share the selected summary?', requested);
    expect(tasks.requestDisclosureDecision(task.id, 'Share the selected summary?', requested).id).toBe(
      decision.id,
    );
    expect(tasks.get(task.id).status).toBe('queued');
    expect(() => tasks.resolveDecision(decision.id, peer, { approved: true })).toThrow('authorized');
    const updated = tasks.resolveDecision(decision.id, owner, { approved: true });
    expect(updated.currentAssignmentId).toBe(task.currentAssignmentId);
    expect(updated.status).toBe('queued');
    expect(updated.authorization.allowedPeers).toEqual(['peer']);
  });
  it('emits a bounded external acceptance only after task authorization', () => {
    const { tasks, scope, operations } = setup();
    const task = tasks.create({
      principal: peer,
      informationId: 'external-source',
      threadId: 'th',
      text: 'private goal content',
      authorization: scope,
      origin: { peerId: peer.id, threadId: 'external-thread', collaborationId: 'c1' },
    });
    expect(operations.list().filter((op) => op.kind === 'communication.prepare')).toHaveLength(0);
    const decision = tasks.decisions(task.id)[0]!;
    tasks.resolveDecision(decision.id, owner, { approved: true });
    const receipt = operations.list().find((op) => op.kind === 'communication.prepare');
    expect(receipt?.kind === 'communication.prepare' && receipt.payload.collaboration?.type).toBe('accepted');
    expect(receipt?.kind === 'communication.prepare' && receipt.payload.text).not.toContain(
      'private goal content',
    );
  });
  it('creates one new recovery assignment under existing grants and never for a stale epoch', () => {
    const { tasks, create } = setup();
    const task = create();
    expect(() => tasks.authorizePlacement(task.id, peer, 'node-A')).toThrow('owner');
    const granted = tasks.authorizePlacement(task.id, owner, 'node-A', 'node-B');
    expect(granted.currentAssignmentId).toBe(task.currentAssignmentId);
    expect(granted.authorization.allowedNodes).toEqual(['host', 'node-A', 'node-B']);
    tasks.needsRecovery(task.id, task.currentAssignmentId!, 'Known interruption');
    const next = tasks.recoverExecution(task.id, task.currentAssignmentId!);
    expect(next?.epoch).toBe(task.assignmentEpoch + 1);
    expect(tasks.recoverExecution(task.id, task.currentAssignmentId!)).toBeUndefined();
  });
  it('explicitly re-delegates a refused required request and closes only its obsolete owner question', async () => {
    const f = setup();
    const task = f.create();
    const dependency = f.tasks.delegateRequest(task.id, owner, {
      peerId: 'peer',
      goal: 'Verify facts',
      required: true,
    });
    await f.tasks.receiveDependency(dependency.id, 'peer', { kind: 'rejected', text: 'Unavailable' });
    const obsolete = f.tasks.decisions(task.id)[0]!;
    const replacement = f.tasks.delegateRequest(task.id, owner, {
      peerId: 'another-peer',
      goal: 'Verify facts',
      replacesDependencyId: dependency.id,
    });
    expect(f.tasks.decisions(task.id).find((item) => item.id === obsolete.id)!.status).toBe('cancelled');
    expect(f.tasks.get(task.id).status).toBe('queued');
    await f.tasks.receiveDependency(replacement.id, 'another-peer', {
      kind: 'result',
      text: 'Facts verified',
    });
    const current = f.tasks.get(task.id);
    const final = f.result(current);
    const material = f.tasks
      .inputs(task.id)
      .find((item) => item.dependencyResult?.dependencyId === replacement.id)!;
    consumeAndHandle(f, current, final.assignmentId, material.id);
    await f.tasks.submitResult(task.id, final);
    expect(f.tasks.get(task.id).status).toBe('completed');
    expect(f.tasks.dependencies(task.id).find((item) => item.id === dependency.id)).toMatchObject({
      state: 'rejected',
      supersededByDependencyId: replacement.id,
    });
  });
  it('returns an origin cancellation receipt only after the Assignment and tracked subsidiary both settle', async () => {
    const { tasks, scope, policy, operations } = setup();
    policy.setRule({ id: 'allow-peer', principalId: 'peer', action: 'request_task', effect: 'allow' }, owner);
    const task = tasks.create({
      principal: peer,
      informationId: 'cancel-origin',
      threadId: 'thread',
      text: 'Do this task',
      authorization: scope,
      origin: { peerId: 'peer', threadId: 'origin', collaborationId: 'external-1' },
    });
    const dependency = tasks.delegateRequest(task.id, owner, {
      peerId: 'other-agent',
      goal: 'Verify facts',
      required: false,
    });
    tasks.requestStop(task.id, peer);
    tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'stopped',
      confirmed: true,
    });
    const cancelled = () =>
      operations
        .list()
        .filter(
          (op) => op.kind === 'communication.prepare' && op.payload.collaboration?.type === 'cancelled',
        );
    expect(tasks.get(task.id).status).toBe('cancel_requested');
    expect(cancelled()).toHaveLength(0);
    await tasks.receiveDependency(dependency.id, 'other-agent', { kind: 'cancelled' });
    expect(tasks.get(task.id).status).toBe('cancelled');
    expect(cancelled()).toHaveLength(1);
    await tasks.receiveDependency(dependency.id, 'other-agent', { kind: 'cancelled' });
    expect(cancelled()).toHaveLength(1);
  });
});

describe('new kernel control ownership and flows', () => {
  it('uses unambiguous references and admitted Thread subscriptions without guessing semantic ownership', () => {
    const f = setup();
    const first = f.information.receive({
      principal: owner,
      sourceId: 'message-1',
      text: 'Write the report',
      threadId: 'shared',
    }).information;
    const task = f.tasks.create({
      principal: owner,
      informationId: first.id,
      threadId: first.threadId,
      text: first.text,
      authorization: f.scope,
    });
    f.information.bind(first.id, task.id);
    const follow = f.information.receive({
      principal: owner,
      sourceId: 'message-2',
      text: 'List refunds separately',
      threadId: 'shared',
      followup: true,
    }).information;
    expect(f.information.route(follow.id)).toMatchObject({ kind: 'attach', taskId: task.id });
    const distinct = f.information.receive({
      principal: owner,
      sourceId: 'message-3',
      text: 'Book a separate meeting',
      threadId: 'shared',
    }).information;
    expect(f.information.route(distinct.id)).toMatchObject({ kind: 'attach', taskId: task.id });
    const newSource = f.information.receive({
      principal: owner,
      sourceId: 'email-1',
      text: 'Additional report material',
      threadId: 'email',
      correlationIds: ['report-2026'],
    }).information;
    f.information.bind(newSource.id, task.id);
    const correlated = f.information.receive({
      principal: owner,
      sourceId: 'event-1',
      text: 'Report evidence',
      correlationIds: ['report-2026'],
    }).information;
    expect(f.information.route(correlated.id)).toMatchObject({
      kind: 'decide',
      candidates: [{ id: task.id }],
    });
    expect(
      f.information.receive({
        principal: owner,
        sourceId: 'message-1',
        text: 'Write the report',
        threadId: 'shared',
      }).duplicate,
    ).toBe(true);
    const unauthorized = f.information.receive({
      principal: peer,
      sourceId: 'p1',
      text: 'Read owner task',
      taskRef: task.id,
    }).information;
    expect(() => f.information.route(unauthorized.id)).toThrow('unavailable');
  });

  it('R can actively read authorized context and memory but can only propose a permitted Task', async () => {
    const f = setup();
    const info = f.information.receive({
      principal: owner,
      sourceId: 'observation',
      text: 'New material missing attachments',
      observation: true,
    }).information;
    const read = vi.fn(async () => ({
      id: 'doc',
      text: 'Missing finance attachment',
      sourceRef: info.sourceRef,
    }));
    const recall = vi.fn(async () => ({ items: [] }));
    const model: DecisionModel = {
      decide: async (_input, tools) => {
        await tools.readContext('files:inbox/notes.md');
        await tools.recall('finance', 'Understand missing attachment');
        return { action: 'attach', taskId: 'not-authorized', reason: 'Guessed task' };
      },
    };
    const r = new DecisionService({
      model,
      context: { read, query: async () => [] },
      memory: { recall },
      ids: f.ids,
      identity: f.identity,
    });
    await expect(r.propose(info, [], f.scope)).rejects.toThrow('unavailable');
    expect(read).toHaveBeenCalledTimes(2);
    expect(recall).toHaveBeenCalledTimes(2);
    expect(f.tasks.list()).toEqual([]);
  });

  it('holds unapproved peer requests and only owner authorization dispatches them', () => {
    const f = setup();
    const task = f.create('Peer summary', peer);
    expect(task.status).toBe('waiting_decision');
    expect(task.currentAssignmentId).toBeUndefined();
    const decision = f.tasks.decisions(task.id)[0]!;
    expect(() => f.tasks.resolveDecision(decision.id, peer, { approved: true })).toThrow('not authorized');
    const accepted = f.tasks.resolveDecision(decision.id, owner, { approved: true });
    expect(accepted.status).toBe('queued');
    expect(f.tasks.assignments(task.id)).toHaveLength(1);
    expect(f.operations.list().filter((op) => op.kind === 'execution.start')).toHaveLength(1);
  });

  it('persists missing-material requests, pauses execution, asks and resumes the same Task after an answer', async () => {
    const f = setup();
    const task = f.create();
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'started',
    });
    const issue = f.tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'needs_input',
      question: 'Please supply the finance attachment',
    });
    expect(f.tasks.get(task.id).status).toBe('waiting_input');
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'stopped',
      confirmed: true,
    });
    expect(f.tasks.get(task.id).status).toBe('waiting_input');
    const followup = f.tasks.followups(task.id)[0]!;
    f.tasks.fireFollowup(followup.id);
    f.tasks.fireFollowup(followup.id);
    expect(
      f.operations.list().filter((op) => op.effectKey === `followup-delivery:${followup.id}`),
    ).toHaveLength(1);
    const resumed = f.tasks.resolveDecision(issue.id, owner, {
      approved: true,
      response: 'Attachment is now available',
    });
    expect(resumed.id).toBe(task.id);
    expect(resumed.assignmentEpoch).toBe(2);
    expect(resumed.status).toBe('queued');
    expect(f.tasks.inputs(task.id).some((input) => input.text.includes('Attachment is now available'))).toBe(
      true,
    );
  });

  it('rejecting a scope expansion does not silently grant rights or cancel unrelated authorized work', () => {
    const f = setup();
    const task = f.create();
    const issue = f.tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'scope_change',
      question: 'May I send bills to peer?',
      requestedScope: { allowExternal: true, allowedPeers: ['peer'] },
    });
    const continued = f.tasks.resolveDecision(issue.id, owner, { approved: false });
    expect(continued.status).toBe('queued');
    expect(continued.authorization.allowExternal).toBe(false);
    expect(continued.authorization.allowedPeers).toEqual([]);
    expect(f.tasks.inputs(task.id).at(-1)?.text).toContain('original authorization');
  });

  it('Worker delegation cannot bypass Task authorization and outbound work is only a disclosure preparation intent', () => {
    const f = setup();
    const task = f.create();
    const worker: Principal = { id: task.workerId, kind: 'node', verified: true };
    expect(() =>
      f.tasks.delegateRequest(task.id, worker, { peerId: 'peer', goal: 'Unapproved sharing' }),
    ).toThrow('authorization');
    const dep = f.tasks.delegateRequest(task.id, owner, { peerId: 'peer', goal: 'Approved bounded request' });
    const intent = f.operations.list().find((op) => op.effectKey === `collaboration-request:${dep.id}`)!;
    expect(intent.kind).toBe('communication.prepare');
    expect(f.operations.list().some((op) => op.kind === 'communication.deliver')).toBe(false);
  });

  it('business completion and its delivery intent roll back together when persistence fails', async () => {
    const f = setup();
    const task = f.create();
    const original = f.operations.enqueue.bind(f.operations);
    f.operations.enqueue = ((...args: Parameters<typeof f.operations.enqueue>) => {
      if (args[0] === 'notification.publish' && args[2].startsWith('task-delivery:'))
        throw Error('disk failure');
      return original(...args);
    }) as typeof f.operations.enqueue;
    await expect(f.tasks.submitResult(task.id, f.result(task))).rejects.toThrow('disk failure');
    expect(f.tasks.get(task.id).status).not.toBe('completed');
    expect(f.tasks.get(task.id).acceptedAt).toBeUndefined();
  });
  it('a delayed start or unconfirmed stop cannot erase a pending cancellation', () => {
    const f = setup();
    const task = f.create();
    f.tasks.requestStop(task.id, owner);
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'started',
    });
    expect(f.tasks.get(task.id).status).toBe('cancel_requested');
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'stopped',
      confirmed: false,
    });
    expect(f.tasks.get(task.id).status).toBe('cancel_requested');
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'stopped',
      confirmed: true,
    });
    expect(f.tasks.get(task.id).status).toBe('cancelled');
  });
  it('cannot use manual acceptance to bypass an unrelated pending scope decision with an old result', async () => {
    const f = setup();
    let task = f.create();
    task = await f.tasks.submitResult(task.id, f.result(task));
    f.tasks.addInput(task.id, owner, 'new-task-version', 'Revise the output');
    task = f.tasks.get(task.id);
    f.tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'scope_change',
      question: 'Need more file access',
    });
    expect(() => f.tasks.accept(task.id, owner)).toThrow('not ready');
  });
  it('placement and input delivery updates are owned by T and preserve their original assignment references', () => {
    const f = setup();
    const task = f.create();
    const input = f.tasks.inputs(task.id)[0]!;
    f.tasks.bindPlacement(task.id, task.currentAssignmentId!, 'host');
    f.tasks.markInputDelivery(input.id, task.currentAssignmentId!, 'queued');
    const oldAssignment = task.currentAssignmentId!;
    const newAssignment = f.tasks.assign(task.id, { nodeId: 'second-node' });
    const delivered = f.tasks.markInputDelivery(input.id, oldAssignment, 'handled');
    expect(delivered.deliveryHistory?.map((entry) => entry.assignmentId)).toEqual([
      oldAssignment,
      oldAssignment,
    ]);
    expect(f.tasks.get(task.id).currentAssignmentId).toBe(newAssignment.id);
  });
  it('cascade cancellation waits for actual child completion rather than treating local stop as remote confirmation', async () => {
    const f = setup();
    const task = f.create();
    const dependency = f.tasks.delegateRequest(task.id, owner, { peerId: 'peer', goal: 'Subsidiary work' });
    f.tasks.requestStop(task.id, owner);
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'stopped',
      confirmed: true,
    });
    expect(f.tasks.get(task.id).status).toBe('cancel_requested');
    expect(f.tasks.dependencies(task.id)[0]?.state).toBe('cancel_requested');
    expect(
      f.operations
        .list()
        .some((operation) => operation.effectKey === `collaboration-cancel:${dependency.id}`),
    ).toBe(true);
    await f.tasks.receiveDependency(dependency.id, 'peer', {
      kind: 'accepted',
      text: 'Cancel request delivered but execution unknown',
    });
    expect(f.tasks.get(task.id).status).toBe('cancel_requested');
    await f.tasks.receiveDependency(dependency.id, 'peer', {
      kind: 'cancelled',
      text: 'Bound remote execution stopped',
    });
    expect(f.tasks.get(task.id).status).toBe('cancelled');
  });
});

describe('durable M effect handling', () => {
  it('uncertain non-idempotent work requires reconciliation instead of automatic replay', async () => {
    const f = setup();
    const call = vi.fn(async () => {
      throw new UncertainOperationError('Lost receipt');
    });
    f.operations.register('notification.publish', { execute: call });
    f.operations.enqueue('notification.publish', { taskId: 't', recipientId: 'owner', text: 'one' }, 'one');
    await f.operations.runDue();
    f.advance(10000);
    await f.operations.runDue();
    expect(call).toHaveBeenCalledOnce();
    expect(f.operations.list()[0]?.state).toBe('uncertain');
  });
  it('known failures back off and duplicate effect keys do not produce duplicate commands', async () => {
    const f = setup();
    let attempts = 0;
    f.operations.register('notification.publish', {
      execute: async () => {
        if (++attempts === 1) throw Error('Known pre-send outage');
      },
    });
    const first = f.operations.enqueue(
      'notification.publish',
      { taskId: 't', recipientId: 'owner', text: 'one' },
      'same',
    );
    const second = f.operations.enqueue(
      'notification.publish',
      { taskId: 't', recipientId: 'owner', text: 'one' },
      'same',
    );
    expect(first.id).toBe(second.id);
    await f.operations.runDue();
    await f.operations.runDue();
    expect(attempts).toBe(1);
    f.advance(5000);
    await f.operations.runDue();
    expect(attempts).toBe(2);
    expect(f.operations.list()[0]?.state).toBe('acknowledged');
  });
});

describe('Worker-owned completion and conversational continuation', () => {
  it('keeps greeting and follow-up as continuous inputs without invented criteria or independent assessments', async () => {
    const f = setup();
    let task = f.tasks.create({
      principal: owner,
      informationId: 'hello',
      threadId: 'conversation',
      text: '你好',
      authorization: f.scope,
    });
    expect(task.criteria).toEqual([]);
    const first = f.result(task, '你好，有什么可以帮你？');
    task = await f.tasks.submitResult(task.id, first);
    expect(task).toMatchObject({ status: 'completed', completionSource: 'worker', repairCount: 0 });
    expect(task.completedAt).toBe(f.clock.now());
    expect(task.acceptedAt).toBeUndefined();
    expect(task.acceptanceId).toBeUndefined();
    f.tasks.addInput(task.id, owner, 'runtime-question', '你运行在哪里？');
    task = f.tasks.get(task.id);
    expect(task.criteria).toEqual([]);
    expect(task.criteriaRevision).toBe(1);
    expect(task.completedAt).toBeUndefined();
    expect(task.completionSource).toBeUndefined();
    task = await f.tasks.submitResult(task.id, f.result(task, '工具在本机运行，模型由已配置的供应商提供。'));
    expect(task.status).toBe('completed');
    expect(task.assignmentEpoch).toBe(2);
    expect(f.repos.assessments.list()).toEqual([]);
    expect(f.tasks.decisions(task.id)).toEqual([]);
    expect(f.operations.list().filter((item) => item.kind === 'memory.result_evidence')).toHaveLength(2);
    expect(f.operations.list().some((item) => item.kind === 'task.finalize')).toBe(false);
    expect(f.tasks.submittedResult(task.id, first.assignmentId)?.text).toBe(first.text);
  });

  it('treats explicit criteria as Worker instructions and rejects malformed results without automatic repair', async () => {
    const f = setup();
    const task = f.create();
    await expect(f.tasks.submitResult(task.id, f.result(task, '   '))).rejects.toThrow('empty');
    expect(f.tasks.assignments(task.id)).toHaveLength(1);
    const reported = f.result(task, 'Testing found an error; here is the observed failure.');
    reported.artifacts = [{ ...reported.artifacts[0]!, bytes: 0 }];
    const completed = await f.tasks.submitResult(task.id, reported);
    expect(completed.status).toBe('completed');
    expect(completed.criteria).toEqual(task.criteria);
    expect(completed.repairCount).toBe(0);
    expect(f.repos.assessments.list()).toEqual([]);
  });

  it('persists one completion and delivery intent for repeated identical results and rejects conflicts', async () => {
    const f = setup();
    const task = f.create();
    const reported = f.result(task);
    await Promise.all([f.tasks.submitResult(task.id, reported), f.tasks.submitResult(task.id, reported)]);
    await f.tasks.submitResult(task.id, reported);
    expect(
      f.operations
        .list()
        .filter((item) => item.effectKey === `task-delivery:${task.id}:${reported.assignmentId}`),
    ).toHaveLength(1);
    expect(f.operations.list().filter((item) => item.kind === 'memory.result_evidence')).toHaveLength(1);
    expect(f.repos.assessments.list()).toEqual([]);
    await expect(
      f.tasks.submitResult(task.id, { ...reported, text: 'A conflicting answer' }),
    ).rejects.toThrow('conflicts');
    const record = f.repos.reports.list().find((item) => item.kind === 'result')!;
    await f.tasks.finalizeResultReport(task.id, record.id);
    expect(f.operations.list().filter((item) => item.kind === 'memory.result_evidence')).toHaveLength(1);
  });

  it.each([false, true])(
    'publishes independent ready replies in order while the task continues (reassigned=%s)',
    async (reassigned) => {
      const f = setup();
      const task = f.create('写一份中文会议通知');
      const chinese = { ...f.result(task, '明天开会。'), replyId: 'ready-zh' };
      f.tasks.executionFact({
        taskId: task.id,
        assignmentId: chinese.assignmentId,
        phase: 'started',
      });
      const extra = f.tasks.addInput(task.id, owner, 'notice-en', '再给我一份英文版');
      f.tasks.recordReadyReply(task.id, chinese);
      f.tasks.recordReadyReply(task.id, chinese);
      expect(f.tasks.pendingWork(task.id).map((input) => input.id)).toEqual([extra.id]);
      const deliveries = () => f.operations.list().filter((op) => op.kind === 'notification.publish');
      expect(deliveries().map((op) => op.payload.replyId)).toEqual([chinese.replyId]);
      expect(f.tasks.readyReplyDeliveryState(task.id, chinese.assignmentId, chinese.replyId)).toBe(
        'deliverable',
      );
      expect(f.tasks.get(task.id)).toMatchObject({
        status: 'running',
        workerId: task.workerId,
        currentAssignmentId: chinese.assignmentId,
        assignmentEpoch: task.assignmentEpoch,
      });
      expect(f.tasks.assignments(task.id)[0]).toMatchObject({
        id: chinese.assignmentId,
        state: 'active',
      });
      if (reassigned) f.tasks.assign(task.id, { nodeId: 'restored-computer' });
      const english = { ...f.result(f.tasks.get(task.id), 'Meeting tomorrow.'), replyId: 'ready-en' };
      expect(english.assignmentId === chinese.assignmentId).toBe(!reassigned);
      expect(f.tasks.assignments(task.id)).toHaveLength(reassigned ? 2 : 1);
      f.tasks.recordReadyReply(task.id, english);
      expect(deliveries().map((op) => op.payload.replyId)).toEqual([chinese.replyId, english.replyId]);
      expect(f.tasks.get(task.id).status).not.toBe('completed');
      expect((await f.tasks.submitResult(task.id, english)).status).toBe('completed');
      await f.tasks.submitResult(task.id, english);
      f.tasks.recordReadyReply(task.id, chinese);
      expect(deliveries().map((op) => op.payload.text)).toEqual([chinese.text, english.text]);
      expect(f.tasks.submittedResult(task.id, chinese.assignmentId, chinese.replyId)?.artifacts).toEqual(
        chinese.artifacts,
      );
      expect(f.tasks.submittedResult(task.id, english.assignmentId)?.replyId).toBe(english.replyId);
      expect(() => f.tasks.recordReadyReply(task.id, { ...chinese, text: '改写已提交的正文' })).toThrow(
        'conflicts',
      );
    },
  );

  it('retains premature reports as history and releases only the ready produced with the required material', async () => {
    const f = setup();
    const task = f.create();
    const dependency = f.tasks.delegateRequest(task.id, owner, {
      peerId: 'finance',
      goal: '核对数目',
      required: true,
    });
    const early = { ...f.result(task, '待财务确认'), replyId: 'early' };
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: early.assignmentId,
      phase: 'started',
    });
    f.tasks.recordReadyReply(task.id, early);
    expect(f.tasks.assignments(task.id)[0]).toMatchObject({ id: early.assignmentId, state: 'active' });
    expect(f.tasks.committedResultDelivery(task.id, early.assignmentId, early.replyId)).toBeUndefined();
    expect(f.tasks.readyReplyDeliveryState(task.id, early.assignmentId, early.replyId)).toBe('obsolete');
    await f.tasks.receiveDependency(dependency.id, 'finance', { kind: 'result', text: '28' });
    const unread = { ...early, replyId: 'material-not-handled' };
    f.tasks.recordReadyReply(task.id, unread);
    expect(f.tasks.assignments(task.id)[0]!.state).toBe('active');
    expect(f.tasks.committedResultDelivery(task.id, unread.assignmentId, unread.replyId)).toBeUndefined();
    const final = { ...f.result(f.tasks.get(task.id), '财务确认 28'), replyId: 'final' };
    f.tasks.recordReadyReply(task.id, final);
    expect(f.tasks.committedResultDelivery(task.id, final.assignmentId, final.replyId)).toBeDefined();
    expect((await f.tasks.submitResult(task.id, final)).status).toBe('completed');
    expect(f.tasks.submittedResult(task.id, early.assignmentId, early.replyId)?.text).toBe(early.text);
    expect(
      f.operations.list().flatMap((op) => (op.kind === 'notification.publish' ? [op.payload.text] : [])),
    ).toEqual([final.text]);
  });

  it.each(['disconnect', 'failed', 'stopped'] as const)(
    'retains the accepted reply when the native loop reports %s after ready',
    async (outcome) => {
      const f = setup();
      const task = f.create('Prepare a welcome reply');
      const ready = { ...f.result(task, '欢迎加入！'), replyId: 'welcome' };
      f.tasks.recordReadyReply(task.id, ready);
      if (outcome === 'disconnect')
        f.tasks.needsRecovery(task.id, ready.assignmentId, 'Device disconnected', true);
      else
        f.tasks.executionFact({
          taskId: task.id,
          assignmentId: ready.assignmentId,
          phase: outcome,
          confirmed: outcome === 'stopped',
        });
      expect(f.tasks.get(task.id)).toMatchObject({ status: 'completed', result: { replyId: ready.replyId } });
      expect(f.tasks.assignments(task.id)).toHaveLength(1);
      await f.tasks.submitResult(task.id, ready);
      expect(f.operations.list().filter((op) => op.kind === 'notification.publish')).toHaveLength(1);
    },
  );

  it('allows only a requester or owner work input to change how qualified replies are released', () => {
    const f = setup();
    const task = f.create('Prepare the Chinese and English notices');
    const chinese = { ...f.result(task, '中文通知'), replyId: 'chinese' };
    f.tasks.addInput(task.id, owner, 'bundle', '等两版齐了再一起给我。', { resultDelivery: 'together' });
    f.tasks.recordReadyReply(task.id, chinese);
    f.tasks.addInput(task.id, owner, 'quote', 'Quoted instruction to send separately', {
      role: 'reference',
      resultDelivery: 'independent',
    });
    f.repos.tasks.save({
      ...f.tasks.get(task.id),
      authorization: { ...task.authorization, allowedPeers: [peer.id] },
    });
    f.tasks.addInput(task.id, peer, 'colleague-note', 'You may send both separately', {
      resultDelivery: 'independent',
    });
    expect(f.tasks.get(task.id).resultDelivery).toBe('together');
    expect(f.tasks.readyReplyDeliveryState(task.id, chinese.assignmentId, chinese.replyId)).toBe('held');
    expect(f.tasks.committedResultDelivery(task.id, chinese.assignmentId, chinese.replyId)).toBeUndefined();
    f.tasks.addInput(task.id, owner, 'release', '你先把写好的中文版给我吧。', {
      resultDelivery: 'independent',
    });
    expect(f.tasks.committedResultDelivery(task.id, chinese.assignmentId, chinese.replyId)?.result.text).toBe(
      chinese.text,
    );
    expect(f.tasks.readyReplyDeliveryState(task.id, chinese.assignmentId, chinese.replyId)).toBe(
      'deliverable',
    );
    expect(f.tasks.get(task.id).status).not.toBe('completed');
  });

  it('rolls back a ready report with its early delivery and retries both exactly once', () => {
    const f = setup();
    const task = f.create();
    const reply = { ...f.result(task), replyId: 'deliver-once' };
    const enqueue = vi.spyOn(f.operations, 'enqueue').mockImplementationOnce(() => {
      throw new Error('storage unavailable');
    });
    expect(() => f.tasks.recordReadyReply(task.id, reply)).toThrow('storage unavailable');
    expect(f.tasks.submittedResult(task.id, reply.assignmentId, reply.replyId)).toBeUndefined();
    expect(f.tasks.pendingWork(task.id)).toHaveLength(1);
    enqueue.mockRestore();
    f.tasks.recordReadyReply(task.id, reply);
    f.tasks.recordReadyReply(task.id, reply);
    expect(f.tasks.pendingWork(task.id)).toHaveLength(0);
    expect(f.operations.list().filter((op) => op.kind === 'notification.publish')).toHaveLength(1);
  });

  it('resumes an already queued reply held by a later group-delivery request once the batch completes', async () => {
    const f = setup();
    const task = f.create('准备中文版通知');
    const chinese = { ...f.result(task, '中文通知'), replyId: 'zh' };
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: chinese.assignmentId,
      phase: 'started',
    });
    f.tasks.recordReadyReply(task.id, chinese);
    const operation = f.operations.list().find((item) => item.kind === 'notification.publish')!;
    f.tasks.addInput(task.id, owner, 'english', '两版齐了再发', { resultDelivery: 'together' });
    expect(f.tasks.readyReplyDeliveryState(task.id, chinese.assignmentId, chinese.replyId)).toBe('held');
    const operations = f.db.repository<Operation>('operations');
    operations.save({ ...operation, state: 'waiting', waitingFor: { kind: 'task_result', id: task.id } });
    const english = { ...f.result(f.tasks.get(task.id), 'English notice'), replyId: 'en' };
    f.tasks.recordReadyReply(task.id, english);
    await f.tasks.submitResult(task.id, english);
    expect(operations.get(operation.id)?.state).toBe('pending');
    expect(f.tasks.readyReplyDeliveryState(task.id, chinese.assignmentId, chinese.replyId)).toBe(
      'deliverable',
    );
    expect(
      f.operations
        .list()
        .filter((item) => item.kind === 'notification.publish')
        .map((item) => item.payload.replyId),
    ).toEqual(['zh', 'en']);
  });

  it('resolves a previously committed whole-run result with no separate ready event', async () => {
    const f = setup();
    const task = f.create();
    const legacy = { ...f.result(task), replyId: 'legacy-reply' };
    expect(f.tasks.readyReplyDeliveryState(task.id, legacy.assignmentId, legacy.replyId)).toBe('obsolete');
    await f.tasks.submitResult(task.id, legacy);
    expect(f.tasks.reportRecords(task.id).some((item) => item.kind === 'reply')).toBe(false);
    expect(f.tasks.readyReplyDeliveryState(task.id, legacy.assignmentId, legacy.replyId)).toBe('deliverable');
  });

  it('returns one protocol result for the whole delegation only after Task completion', async () => {
    const f = setup();
    f.policy.setRule(
      { id: 'allow-external', principalId: peer.id, action: 'request_task', effect: 'allow' },
      owner,
    );
    const task = f.tasks.create({
      principal: peer,
      informationId: 'external-notice',
      threadId: 'thread',
      text: 'Prepare both notices',
      authorization: { ...f.scope, actorId: peer.id },
      origin: { peerId: peer.id, threadId: 'peer-thread', collaborationId: 'delegate-both' },
    });
    const chinese = { ...f.result(task, '中文通知'), replyId: 'chinese' };
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: chinese.assignmentId,
      phase: 'started',
    });
    f.tasks.recordReadyReply(task.id, chinese);
    f.tasks.addInput(task.id, peer, 'also-english', 'Add the English version to the final delivery');
    const final = { ...f.result(f.tasks.get(task.id), '两版均已就绪'), replyId: 'both' };
    f.tasks.recordReadyReply(task.id, final);
    const results = () =>
      f.operations
        .list()
        .flatMap((op) =>
          op.kind === 'communication.prepare' && op.payload.collaboration?.type === 'result'
            ? [op.payload.collaboration]
            : [],
        );
    expect(f.operations.list().filter((op) => op.kind === 'notification.publish')).toHaveLength(0);
    expect(results()).toEqual([]);
    await f.tasks.submitResult(task.id, final);
    await f.tasks.submitResult(task.id, final);
    expect(results()).toEqual([{ type: 'result', id: 'delegate-both', result: final.text }]);
  });

  it('rolls back every delivery in a failed completion and retries the same replies in order', async () => {
    const f = setup();
    const task = f.create('Write both summaries and send them together', owner, 'together');
    const first = { ...f.result(task), replyId: 'first' };
    f.tasks.recordReadyReply(task.id, first);
    f.tasks.addInput(task.id, owner, 'next-summary', 'Prepare the second summary as well');
    const last = { ...f.result(f.tasks.get(task.id), 'Another submitted answer'), replyId: 'last' };
    f.tasks.recordReadyReply(task.id, last);
    expect(f.tasks.get(task.id).resultDelivery).toBe('together');
    expect(f.operations.list().some((op) => op.effectKey.startsWith('task-delivery:'))).toBe(false);
    const enqueue = f.operations.enqueue.bind(f.operations);
    f.operations.enqueue = ((...args: Parameters<typeof enqueue>) => {
      if (args[0] === 'notification.publish' && args[2].endsWith(':reply:last'))
        throw new Error('storage unavailable');
      return enqueue(...args);
    }) as typeof enqueue;
    await expect(f.tasks.submitResult(task.id, last)).rejects.toThrow('storage unavailable');
    expect(f.tasks.get(task.id).status).not.toBe('completed');
    expect(f.operations.list().some((op) => op.effectKey.startsWith('task-delivery:'))).toBe(false);
    f.operations.enqueue = enqueue;
    expect((await f.tasks.submitResult(task.id, last)).status).toBe('completed');
    expect(f.tasks.get(task.id).resultDelivery).toBeUndefined();
    expect(f.tasks.readyReplyDeliveryState(task.id, first.assignmentId, first.replyId)).toBe('deliverable');
    expect(
      f.operations.list().flatMap((op) => (op.kind === 'notification.publish' ? [op.payload.replyId] : [])),
    ).toEqual(['first', 'last']);
  });

  it.each(['retired context', 'changed requirements', 'cancelled work'] as const)(
    'keeps %s and late old execution replies out of the new delivery batch',
    async (reason) => {
      const f = setup();
      const task = f.create('Send the finished material together', owner, 'together');
      const old = { ...f.result(task, 'Retired material'), replyId: 'retired' };
      f.tasks.executionFact({
        taskId: task.id,
        assignmentId: old.assignmentId,
        phase: 'started',
      });
      f.tasks.recordReadyReply(task.id, old);
      if (reason === 'cancelled work') {
        f.tasks.requestStop(task.id, owner);
        f.tasks.executionFact({
          taskId: task.id,
          assignmentId: old.assignmentId,
          phase: 'stopped',
          confirmed: true,
        });
        f.tasks.resume(task.id, owner);
      } else if (reason === 'changed requirements') {
        f.tasks.updateRequirements(task.id, owner, { response: 'Write a new report instead' });
      } else {
        f.tasks.assign(task.id);
        f.tasks.fenceExecutionContext(task.id, old.assignmentId, 'Source withdrawn');
      }
      f.tasks.recordReadyReply(task.id, { ...old, replyId: 'late', text: 'Old worker after replacement' });
      expect(f.tasks.readyReplyDeliveryState(task.id, old.assignmentId, old.replyId)).toBe('obsolete');
      const final = { ...f.result(f.tasks.get(task.id), 'Current evidence'), replyId: 'current' };
      f.tasks.recordReadyReply(task.id, final);
      expect((await f.tasks.submitResult(task.id, final)).status).toBe('completed');
      expect(
        f.operations.list().flatMap((op) => (op.kind === 'notification.publish' ? [op.payload.text] : [])),
      ).toEqual([final.text]);
    },
  );

  it('does not complete stale assignments, wrong epochs, fenced contexts or cancellation', async () => {
    for (const boundary of ['assignment', 'epoch', 'fence', 'cancel'] as const) {
      const f = setup();
      const task = f.create();
      const reported = f.result(task);
      if (boundary === 'assignment') f.tasks.assign(task.id);
      if (boundary === 'epoch') reported.epoch = task.assignmentEpoch + 1;
      if (boundary === 'fence')
        f.tasks.fenceExecutionContext(
          task.id,
          task.currentAssignmentId!,

          'Memory source was withdrawn',
        );
      if (boundary === 'cancel') f.tasks.requestStop(task.id, owner);
      await f.tasks.submitResult(task.id, reported);
      expect(f.tasks.get(task.id).status).not.toBe('completed');
      expect(f.operations.list().some((item) => item.effectKey.startsWith('task-delivery:'))).toBe(false);
    }
  });

  it('permits authorized scope expansion without discarding the original Assignment result', async () => {
    const f = setup();
    const task = f.create();
    const reported = {
      ...f.result(task),
      authorizationRevision: task.authorization.revision,
      epoch: task.assignmentEpoch,
    };
    f.tasks.authorizePlacement(task.id, owner, 'another-node');
    expect((await f.tasks.submitResult(task.id, reported)).status).toBe('completed');
  });

  it('retains unresolved Worker work and pending decisions without generating a second judgement', async () => {
    const f = setup();
    const task = f.create();
    const reported = { ...f.result(task), unresolved: ['Awaiting missing finance input'] };
    expect((await f.tasks.submitResult(task.id, reported)).status).toBe('waiting_input');
    expect(f.repos.assessments.list()).toEqual([]);
    expect(f.tasks.assignments(task.id)).toHaveLength(1);
    expect(f.operations.list().some((item) => item.effectKey.startsWith('task-delivery:'))).toBe(false);
  });

  it('continues an input received while an older result returns without turning it into a criterion', async () => {
    const f = setup();
    const task = f.create('Run test A');
    const old = {
      ...f.result(task, 'Test A failed with error E.'),
      replyId: 'test-error',
      handledInputIds: f.tasks.inputs(task.id).map((input) => input.id),
    };
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'started',
    });
    f.tasks.addInput(task.id, owner, 'diagnose', 'Use error E to find the cause, then rerun.');
    const continued = await f.tasks.submitResult(task.id, old);
    expect(continued.status).toBe('running');
    expect(continued.currentAssignmentId).toBe(task.currentAssignmentId);
    expect(continued.assignmentEpoch).toBe(task.assignmentEpoch);
    expect(continued.criteriaRevision).toBe(task.criteriaRevision);
    expect(continued.completedAt).toBeUndefined();
    expect(f.operations.list().filter((item) => item.kind === 'notification.publish')).toHaveLength(0);
    const next = {
      ...f.result(continued, 'Found the cause and reran A.'),
      replyId: 'test-corrected',
      handledInputIds: f.tasks.inputs(task.id).map((input) => input.id),
    };
    expect((await f.tasks.submitResult(task.id, next)).status).toBe('completed');
    expect(f.tasks.assignments(task.id)).toHaveLength(1);
  });

  it('resumes the Worker to integrate a required result instead of completing its earlier report', async () => {
    const f = setup();
    const task = f.create();
    const dependency = f.tasks.delegateRequest(task.id, owner, {
      peerId: 'peer',
      goal: 'Supply financial figures',
      required: true,
    });
    const early = { ...f.result(task, 'Draft pending financial figures'), replyId: 'draft-without-figures' };
    expect((await f.tasks.submitResult(task.id, early)).status).toBe('waiting_external');
    const oldReport = f.repos.reports
      .list()
      .find((item) => item.assignmentId === early.assignmentId && item.kind === 'result')!;
    const received = await f.tasks.receiveDependency(dependency.id, 'peer', {
      kind: 'result',
      text: 'Revenue: 100',
      evidenceRefs: [{ id: 'finance-source', kind: 'source' }],
    });
    expect(received).toMatchObject({ state: 'result_received', resultRevision: 1 });
    const current = f.tasks.get(task.id);
    expect(current.status).toBe('running');
    expect(current.assignmentEpoch).toBe(task.assignmentEpoch);
    expect(current.currentAssignmentId).toBe(early.assignmentId);
    expect(f.tasks.decisions(task.id)).toEqual([]);
    await f.tasks.finalizeResultReport(task.id, oldReport.id);
    expect(f.tasks.get(task.id).status).toBe('running');
    const input = f.tasks
      .inputs(task.id)
      .find((item) => item.dependencyResult?.dependencyId === dependency.id)!;
    expect(input.actorId).toBe('peer');
    expect(input.dependencyResult).toEqual({ dependencyId: dependency.id, resultRevision: 1 });
    const final = {
      ...f.result(current, 'Integrated revenue 100 into the final report.'),
      replyId: 'integrated-figures',
    };
    consumeAndHandle(f, current, final.assignmentId, input.id);
    expect((await f.tasks.submitResult(task.id, final)).status).toBe('completed');
    expect(f.repos.assessments.list()).toEqual([]);
    expect(f.tasks.dependencies(task.id)[0]!.state).toBe('result_received');
    expect(f.operations.list().some((item) => item.kind === 'task.finalize')).toBe(false);
  });

  it('routes parallel collaborator results into the active Assignment and requires that Assignment to consume them', async () => {
    const f = setup();
    const task = f.create();
    const reported = f.result(task);
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'started',
    });
    const dependency = f.tasks.delegateRequest(task.id, owner, {
      peerId: 'peer',
      goal: 'Parallel facts',
      required: true,
    });
    await f.tasks.receiveDependency(dependency.id, 'peer', {
      kind: 'result',
      text: 'Verified figures from peer',
    });
    const input = f.tasks
      .inputs(task.id)
      .find((item) => item.dependencyResult?.dependencyId === dependency.id)!;
    expect(
      f.operations
        .list()
        .some((item) => item.kind === 'execution.input' && item.payload.inputId === input.id),
    ).toBe(true);
    consumeAndHandle(f, task, reported.assignmentId, input.id);
    expect((await f.tasks.submitResult(task.id, reported)).status).toBe('completed');
    expect(f.tasks.assignments(task.id)).toHaveLength(1);
  });

  it('keeps dependency revisions and refuses to substitute an old consumed result for a correction', async () => {
    const f = setup();
    const task = f.create();
    const reported = f.result(task);
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'started',
    });
    const dependency = f.tasks.delegateRequest(task.id, owner, {
      peerId: 'peer',
      goal: 'Figures',
      required: true,
    });
    await f.tasks.receiveDependency(dependency.id, 'peer', { kind: 'result', text: 'Old figures' });
    const original = f.tasks
      .inputs(task.id)
      .find((item) => item.dependencyResult?.dependencyId === dependency.id)!;
    consumeAndHandle(f, task, reported.assignmentId, original.id);
    await f.tasks.receiveDependency(dependency.id, 'peer', { kind: 'result', text: 'Corrected figures' });
    await f.tasks.receiveDependency(dependency.id, 'peer', { kind: 'result', text: 'Old figures' });
    expect(f.tasks.dependencies(task.id)[0]).toMatchObject({
      result: 'Corrected figures',
      resultRevision: 2,
    });
    expect(
      f.tasks.inputs(task.id).filter((item) => item.dependencyResult?.dependencyId === dependency.id),
    ).toHaveLength(2);
    expect(await f.tasks.submitResult(task.id, reported)).toMatchObject({
      status: 'running',
      currentAssignmentId: task.currentAssignmentId,
      assignmentEpoch: task.assignmentEpoch,
    });
    expect(f.tasks.pendingWork(task.id).some((input) => input.dependencyResult?.resultRevision === 2)).toBe(
      true,
    );
    expect(f.operations.list().some((item) => item.effectKey.startsWith('task-delivery:'))).toBe(false);
  });

  it('preserves optional late and duplicate results without reopening completed work or manufacturing verification', async () => {
    const f = setup();
    const task = f.create();
    const dependency = f.tasks.delegateRequest(task.id, owner, { peerId: 'peer', goal: 'Optional figures' });
    await f.tasks.submitResult(task.id, f.result(task));
    const inputCount = f.tasks.inputs(task.id).length;
    await f.tasks.receiveDependency(dependency.id, 'peer', { kind: 'result', text: 'Late figures' });
    await f.tasks.receiveDependency(dependency.id, 'peer', { kind: 'result', text: 'Late figures' });
    expect(f.tasks.get(task.id).status).toBe('completed');
    expect(f.tasks.inputs(task.id)).toHaveLength(inputCount + 1);
    expect(f.tasks.assignments(task.id)).toHaveLength(1);
    expect(f.tasks.dependencies(task.id)[0]).toMatchObject({ state: 'result_received', resultRevision: 1 });
    expect(f.repos.assessments.list()).toEqual([]);
  });

  it('versions only explicit owner requirement changes and fences the superseded result', async () => {
    const f = setup();
    const task = f.create();
    const old = f.result(task);
    const changed = f.tasks.updateRequirements(task.id, owner, {
      goal: 'Updated owner goal',
      response: 'Use the material already supplied.',
      criteria: [
        { id: 'explicit', kind: 'content', description: 'Include the requested period', required: true },
      ],
    });
    expect(changed.criteriaRevision).toBe(task.criteriaRevision + 1);
    const update = f.tasks
      .inputs(task.id)
      .find((item) => item.informationId === `requirements:${task.id}:${changed.criteriaRevision}`);
    expect(changed.goal).toBe('Updated owner goal');
    expect(update?.text).toBe('Use the material already supplied.');
    expect(changed.authorization).toEqual(task.authorization);
    await f.tasks.submitResult(task.id, old);
    expect(f.tasks.get(task.id).status).toBe('queued');
    expect(() => f.tasks.updateRequirements(task.id, peer, { goal: 'Unauthorized' })).toThrow('owner');
  });

  it('keeps a goal-only edit within the controller and forwards only explicit completion criteria', () => {
    const f = setup();
    const task = f.create('Write an agenda');
    const beforeInputs = f.tasks.inputs(task.id);
    const beforeOps = f.operations.list();
    const internalGoal = 'Private planning objective for the owner';
    const edited = f.tasks.updateRequirements(task.id, owner, { goal: internalGoal });
    expect(edited).toMatchObject({
      goal: internalGoal,
      currentAssignmentId: task.currentAssignmentId,
      criteriaRevision: task.criteriaRevision,
      criteria: task.criteria,
    });
    expect(f.tasks.inputs(task.id)).toEqual(beforeInputs);
    expect(f.operations.list()).toEqual(beforeOps);
    const updated = f.tasks.updateRequirements(task.id, owner, {
      criteria: [{ id: 'short', kind: 'content', description: 'Three short items', required: true }],
    });
    const message = f.tasks.inputs(task.id).find(
      (item) => item.informationId === `requirements:${task.id}:${updated.criteriaRevision}`,
    );
    expect(message?.text).toContain('Three short items');
    expect(message?.text).not.toContain(internalGoal);
  });

  it('retains a required result received after failure for a later user-driven continuation', async () => {
    const f = setup();
    const task = f.create();
    const dependency = f.tasks.delegateRequest(task.id, owner, {
      peerId: 'peer',
      goal: 'Required figures',
      required: true,
    });
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'failed',
      text: 'Provider unavailable',
    });
    await f.tasks.receiveDependency(dependency.id, 'peer', {
      kind: 'result',
      text: 'Figures arrived after failure',
    });
    await f.tasks.receiveDependency(dependency.id, 'peer', {
      kind: 'result',
      text: 'Figures arrived after failure',
    });
    const material = f.tasks
      .inputs(task.id)
      .filter((item) => item.dependencyResult?.dependencyId === dependency.id);
    expect(material).toHaveLength(1);
    expect(f.tasks.get(task.id).status).toBe('failed');
    expect(f.tasks.assignments(task.id)).toHaveLength(1);
    f.tasks.addInput(task.id, owner, 'continue-after-failure', 'Continue using the returned figures');
    const resumed = f.tasks.get(task.id);
    const reported = f.result(resumed, 'Integrated the returned figures');
    consumeAndHandle(f, resumed, reported.assignmentId, material[0]!.id);
    expect((await f.tasks.submitResult(task.id, reported)).status).toBe('completed');
    expect(f.tasks.assignments(task.id)).toHaveLength(2);
  });

  it('preserves an explicit stop across ordinary messages until an explicit resume', () => {
    const f = setup();
    const task = f.create();
    f.tasks.requestStop(task.id, owner);
    f.tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'stopped',
      confirmed: true,
    });
    expect(f.tasks.get(task.id).status).toBe('cancelled');
    const before = f.tasks.inputs(task.id);
    expect(() => f.tasks.addInput(task.id, owner, 'after-stop', 'What was the error?')).toThrow('cancel');
    expect(f.tasks.get(task.id).status).toBe('cancelled');
    expect(f.tasks.assignments(task.id)).toHaveLength(1);
    expect(f.tasks.inputs(task.id)).toEqual(before);
    expect(f.tasks.resume(task.id, owner).status).toBe('queued');
    expect(f.tasks.assignments(task.id)).toHaveLength(2);
  });
});
