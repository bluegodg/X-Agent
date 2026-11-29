import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRuntime } from '../../src/runtime/composition.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import type { CommunicationMessage } from '../../src/communication/index.js';
import type { DeliveryEnvelope } from '../../src/runtime/flows/communication.js';
import type { Operation } from '../../src/kernel/operations/index.js';
import type { Task, DecisionRequest } from '../../src/kernel/tasks/index.js';
import type { WorkerGateway, WorkerObservation } from '../../src/kernel/execution/index.js';
import type { DecisionModel } from '../../src/kernel/decision/index.js';
import { originalInputContent, renderInputContent } from '../../src/adapters/harness/input-content.js';

type Runtime = Awaited<ReturnType<typeof createRuntime>>;
const runtimes: Runtime[] = [],
  roots: string[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.api.close();
  for (const root of roots.splice(0)) {
    const absolute = resolve(root);
    if (!absolute.startsWith(resolve(tmpdir()) + sep) || !basename(absolute).startsWith('xagent-question-'))
      throw Error('Unexpected fixture cleanup target');
    await rm(absolute, { recursive: true, force: true });
  }
});

async function fixture(peerTask: boolean | 'owner-private' | 'owner-group' | 'peer-group' = true, safeTicks = false, decision?: DecisionModel) {
  const root = await mkdtemp(join(tmpdir(), 'xagent-question-'));
  roots.push(root);
  const config = runtimeConfig({
    X_AGENT_ID: basename(root),
    X_AGENT_OWNER_ID: 'owner',
    X_AGENT_TOKEN: 'isolated-question-owner-token',
    X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'inbox'),
  });
  const overrides = {
    decision: decision ?? { decide: async () => ({ action: 'new' as const, reason: 'Isolated fixture owns work' }) },
    reviewReply: async (input: { text: string }) => input.text,
    ...(safeTicks
      ? {
          worker: () => {
            const observations = new Map<string, WorkerObservation>();
            const receipt = (assignmentId: string, stage: 'confirmed' | 'delivered' = 'confirmed') => ({
              commandId: `isolated:${assignmentId}`,
              assignmentId,
              stage,
              scope: 'local_assignment' as const,
            });
            return {
              capabilities: () => ({
                persistentSession: false,
                liveInput: true,
                cooperativeStop: true,
                structuredIssues: true,
                memoryRequest: false,
                learningProposal: false,
                detachable: true,
              }),
              start: async (spec) => {
                observations.set(spec.assignmentId, {
                  assignmentId: spec.assignmentId,
                  state: 'running',
                  events: [],
                  observedAt: new Date().toISOString(),
                });
                return receipt(spec.assignmentId);
              },
              observe: async (assignmentId) =>
                observations.get(assignmentId) ?? {
                  assignmentId,
                  state: 'unknown',
                  events: [],
                  observedAt: new Date().toISOString(),
                },
              deliverInput: async (assignmentId) => receipt(assignmentId, 'delivered'),
              requestStop: async (assignmentId) => {
                observations.set(assignmentId, {
                  assignmentId,
                  state: 'stopped',
                  events: [],
                  observedAt: new Date().toISOString(),
                });
                return receipt(assignmentId);
              },
              detach: async (assignmentId) => ({
                ...receipt(assignmentId),
                scope: 'local_tracking' as const,
              }),
            } satisfies WorkerGateway;
          },
        }
      : {}),
  };
  let runtime = await createRuntime(config, overrides);
  runtimes.push(runtime);
  runtime.api.registerPeer({ id: 'requester', kind: 'human', token: 'isolated-question-requester-token' });
  runtime.api.setPolicy({ principalId: 'requester', action: 'request_task', effect: 'allow' });
  let task: Task;
  if (peerTask) {
    const sender = peerTask === true || peerTask === 'peer-group' ? 'requester' : 'owner';
    const group = peerTask === 'owner-group' || peerTask === 'peer-group';
    const audience = group ? [sender, sender === 'owner' ? 'requester' : 'owner', config.agentId] : [sender, config.agentId];
    if (sender === 'owner' || group)
      runtime.api.registerPeer({
        id: sender,
        kind: 'human',
        token: sender === 'owner' ? 'isolated-communication-owner-token' : 'isolated-question-requester-token',
        endpoint: 'http://127.0.0.1:1',
        groups: group ? ['group-conversation', 'second-group'].map(id => ({ id, audienceIds: audience })) : undefined,
      });
    const source: CommunicationMessage = {
      id: 'source-' + randomUUID(),
      senderPeerId: sender,
      recipientPeerId: config.agentId,
      text: 'Prepare my report',
      threadId: 'original-thread',
      location: group ? { kind: 'group', id: 'group-conversation' } : { kind: 'direct', id: sender + '-conversation' },
      targetPeerIds: [config.agentId],
      audiencePeerIds: audience,
      createdAt: new Date().toISOString(),
    };
    await runtime.api.incoming(sender, source);
    await runtime.services.communication.processInbox();
    const information = runtime.services.information.list().find((info) => info.sourceId === source.id)!;
    await runtime.flows.information.decide(information.id);
    task = runtime.services.tasks.list()[0]!;
  } else
    task = runtime.api.createTask({ sourceId: 'owner-source', text: 'Prepare my private report' }) as Task;
  const owner = { id: 'owner', kind: 'owner' as const, verified: true };
  const question = (kind: 'needs_input' | 'needs_decision' = 'needs_input', recipientId?: string) =>
    runtime.services.tasks.reportIssue({
      taskId: task.id,
      assignmentId: runtime.services.tasks.get(task.id).currentAssignmentId!,
      kind,
      question: kind === 'needs_input' ? 'Which reporting month?' : 'May I use the external source?',
      ...(recipientId ? { recipientId } : {}),
    });
  const publish = async (question: DecisionRequest) => {
    await runtime.flows.communication.notification(
      task.id,
      question.recipientId,
      question.question,
      question.id,
    );
    return runtime.services.operations
      .list()
      .find(
        (operation) =>
          operation.kind === 'communication.prepare' && operation.payload.businessQuestionId === question.id,
      ) as Operation<'communication.prepare'> | undefined;
  };
  const prepare = async (operation: Operation<'communication.prepare'>) => {
    await runtime.flows.communication.prepare(operation);
    return runtime.services.memory.coordinator
      .disclosures()
      .filter((plan) => plan.text === operation.payload.text)
      .at(-1)!;
  };
  return {
    get runtime() {
      return runtime;
    },
    root,
    config,
    task,
    owner,
    question,
    publish,
    prepare,
    answer: (question: DecisionRequest) =>
      runtime.api.decide(question.id, { approved: true, response: 'November 2026' }),
    restart: async () => {
      await runtime.api.close();
      runtimes.splice(runtimes.indexOf(runtime), 1);
      runtime = await createRuntime(config, overrides);
      runtimes.push(runtime);
    },
  };
}

describe('business questions remain current from notification through actual transport', () => {
  it('keeps the original private message and adds the Router’s optional instruction to the same Worker input', async () => {
    const decide = vi.fn<DecisionModel['decide']>().mockResolvedValue({
      action: 'new', reason: '接办来信', workerInstruction: '供管家向这位联系人说明近期进展。',
    });
    const delivery = vi.fn<NonNullable<DecisionModel['delivery']>>().mockResolvedValue({
      timing: 'steer', reason: '补充内容', workerInstruction: '这里的“你”指这位联系人正在询问的个人管家。',
    });
    const { runtime, task, config } = await fixture(true, true, { decide, delivery });
    const text = '那你平时能帮我做什么？';
    const original = runtime.services.communication.listInbox()[0]!.message;
    const message = { ...original, id: randomUUID(), text, recipientPeerId: config.agentId };
    await runtime.api.incoming('requester', message);
    await runtime.services.communication.processInbox();
    const followup = runtime.services.information.list().find(info => info.sourceId === message.id)!;
    await runtime.flows.information.decide(followup.id);
    expect(decide).toHaveBeenCalledOnce();
    expect(delivery).toHaveBeenCalledOnce();
    expect(delivery.mock.calls[0]![0].fixedTiming).toBe('followup');
    const inputs = runtime.services.tasks.inputs(task.id);
    expect(inputs.map(input => input.text)).toEqual([original.text, text]);
    expect(inputs[0]!.workerInstruction).toContain('供管家向这位联系人说明近期进展。');
    expect(inputs[1]!.workerInstruction).toContain('这里的“你”指这位联系人正在询问的个人管家。');
    for (const input of inputs) expect(input.workerInstruction).toContain('这是外部委托。');
    expect(inputs[1]!.deliveryIntent?.timing).toBe('followup');
    expect(runtime.services.information.get(followup.id).text).toBe(text);
    const execution = await runtime.flows.execution.start(task.id, task.currentAssignmentId!);
    expect(execution?.spec.inputs).toHaveLength(1);
    const dispatch = vi.spyOn(runtime.services.execution, 'deliverInput');
    await runtime.flows.execution.input(task.id, inputs[1]!.id, task.currentAssignmentId!);
    expect(dispatch).toHaveBeenCalledOnce();
    for (const input of [...execution!.spec.inputs, dispatch.mock.calls[0]![1]]) {
      const identity = { ...input, inputId: input.id, presentation: 'work-v4' };
      const shown = renderInputContent(input.text, identity);
      expect(JSON.parse(shown)).toEqual({ inputId: input.id, text: input.text,
        workerInstruction: inputs.find(record => record.id === input.id)!.workerInstruction });
      expect(originalInputContent(shown, identity)).toBe(input.text);
    }
    expect(() => runtime.flows.information.handback({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      inputId: inputs[1]!.id,
      epoch: task.assignmentEpoch,
      routeRevision: inputs[1]!.routeRevision!,
      reason: '尝试交回调度说明',
      remainderText: inputs[1]!.workerInstruction!,
    })).toThrow(/original information/);
  });
  it('replays the same material answer and rejects a different answer through the owner endpoint', async () => {
    const host = await fixture(false, true);
    const question = host.runtime.services.tasks.reportIssue({
      taskId: host.task.id,
      assignmentId: host.task.currentAssignmentId!,
      kind: 'needs_input',
      question: 'Which reporting month?',
      workerIssue: { id: 'month', origin: 'worker_material', blocking: true },
    });
    const http = createRuntimeHttp(host.runtime.api, host.config.token);
    const answer = (response: string) => http.inject({
      method: 'POST',
      url: '/v1/decisions/' + question.id,
      headers: { authorization: 'Bearer ' + host.config.token },
      payload: { approved: true, response },
    });
    try {
      expect((await answer('October')).statusCode).toBe(200);
      const conflict = await answer('November');
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().error).toMatch(/different answer/i);
      expect((await answer(' October ')).statusCode).toBe(200);
      expect(host.runtime.services.tasks.decision(question.id)?.response).toBe('October');
      const inputs = host.runtime.services.tasks.inputs(host.task.id);
      expect(inputs.filter(input => input.informationId === 'decision:' + question.id).map(input => input.text))
        .toEqual(['October']);
    } finally {
      await http.close();
    }
  });
  it.each(['owner-private', 'owner-group', 'peer-private', 'workbench'] as const)(
    'delivers an already recorded native escalation only to the owner and applies the bound answer (%s)',
    async (origin) => {
      const scenario = await fixture(origin === 'workbench' ? false : origin === 'peer-private' ? true : origin);
      if (origin === 'workbench' || origin === 'peer-private')
        scenario.runtime.api.registerPeer({
          id: 'owner',
          kind: 'human',
          token: 'isolated-communication-owner-token',
          endpoint: 'http://127.0.0.1:1',
        });
      // 已持久化的审批（包括升级前的待办）仍须投递给正确的主人，并且只能回答一次。
      // 当前派工是否需要新建审批另由原生权限流程决定。
      const decision = scenario.runtime.services.tasks.reportIssue({
        taskId: scenario.task.id,
        assignmentId: scenario.task.currentAssignmentId!,
        kind: 'needs_decision',
        question: 'May the native Worker modify this resource?',
        liveNativeRequestId: 'native-control-request',
        ownerApprovalEscalation: true,
      });
      const operation = await scenario.publish(decision);
      expect(
        (scenario.runtime.api.snapshot() as { notifications: { decisionId: string; recipientId: string }[] })
          .notifications,
      ).toContainEqual(expect.objectContaining({ decisionId: decision.id, recipientId: 'owner' }));
      if (origin === 'workbench') {
        expect(operation).toBeUndefined();
        return;
      }
      const plan = await scenario.prepare(operation!);
      await scenario.runtime.flows.communication.deliver(plan.id);
      await scenario.publish(decision);
      await scenario.runtime.flows.communication.deliver(plan.id);
      const sent = scenario.runtime.services.communication.listOutbox().filter((record) => record.id === plan.id);
      expect(sent).toHaveLength(1);
      const prompt = sent[0]!.message;
      expect(prompt).toMatchObject({
        recipientPeerId: 'owner',
        location: { kind: 'direct' },
        targetPeerIds: ['owner'],
        threadId: origin === 'owner-private' ? 'original-thread' : 'approval:' + decision.id,
        text: expect.stringContaining('回复本条消息'),
      });
      expect([...prompt.audiencePeerIds].sort()).toEqual([scenario.config.agentId, 'owner'].sort());
      expect(prompt.replyTo).toBe(
        origin === 'owner-private' ? scenario.runtime.services.information.list()[0]!.sourceId : undefined,
      );
      scenario.runtime.flows.communication.preflight(prompt);
      const answer = async (sender: string, text: string, threadId = prompt.threadId) => {
        await scenario.runtime.api.incoming(sender, {
          id: randomUUID(),
          senderPeerId: sender,
          recipientPeerId: scenario.config.agentId,
          text,
          threadId,
          location: prompt.location,
          targetPeerIds: [scenario.config.agentId],
          audiencePeerIds: [sender, scenario.config.agentId],
          replyTo: prompt.id,
          createdAt: new Date().toISOString(),
        });
        await scenario.runtime.services.communication.processInbox();
      };
      const state = () => scenario.runtime.services.tasks.decision(decision.id)?.status;
      await answer('requester', '同意');
      await answer('owner', '同意', 'other-thread');
      expect(state()).toBe('pending');
      const approved = origin === 'owner-private';
      await answer('owner', approved ? '同意' : '拒绝');
      expect(state()).toBe(approved ? 'resolved' : 'rejected');
      await answer('owner', approved ? '拒绝' : '同意');
      expect(state()).toBe(approved ? 'resolved' : 'rejected');
      expect(scenario.runtime.services.tasks.inputs(scenario.task.id)).toHaveLength(1);
    },
  );
  it.each([true, false])(
    'keeps the first disclosure decision across duplicate and conflicting reminder responses, approved=%s',
    async (approved) => {
      const f = await fixture(false, true);
      const { id, text } = f.runtime.services.tasks.scheduleFollowup(f.task.id, f.owner, {
        recipientId: 'requester',
        text: 'Please confirm the finance figures',
        dueAt: new Date().toISOString(),
      });
      const advance = async () => {
        for (let pass = 0; pass < 4; pass++) {
          await f.runtime.services.operations.runDue(32, 'control');
          await f.runtime.services.operations.drain();
        }
      };
      await advance();
      expect(f.runtime.services.tasks.followups(f.task.id).find((item) => item.id === id)).toMatchObject({
        state: 'submitted',
        deliveryOperationId: expect.any(String),
      });
      const plan = f.runtime.services.memory.coordinator.disclosures().find((item) => item.text === text)!;
      expect(plan.state).toBe('needs_decision');
      const [decision] = f.runtime.services.tasks
        .decisions(f.task.id)
        .filter((item) => item.kind === 'disclosure');
      expect(decision).toMatchObject({ status: 'pending', recipientId: 'owner' });
      expect(f.runtime.services.communication.listOutbox().some((item) => item.message.text === text)).toBe(
        false,
      );

      await f.restart();
      const http = createRuntimeHttp(f.runtime.api, f.config.token);
      const answer = (value: boolean) =>
        http.inject({
          method: 'POST',
          url: '/v1/decisions/' + decision!.id,
          headers: { authorization: 'Bearer ' + f.config.token },
          payload: { approved: value },
        });
      const savedPlan = () =>
        f.runtime.services.memory.coordinator.disclosures().find((item) => item.id === plan.id);
      const savedDecision = () =>
        f.runtime.services.tasks.decisions(f.task.id).find((item) => item.id === decision!.id);
      try {
        expect((await answer(approved)).statusCode).toBe(200);
        const firstDecision = savedDecision();
        const firstPlan = savedPlan();
        expect(firstDecision?.status).toBe(approved ? 'resolved' : 'rejected');
        expect(firstPlan?.state).toBe(approved ? 'prepared' : 'failed');
        expect((await answer(approved)).statusCode).toBe(200);
        const conflict = await answer(!approved);
        expect(conflict.statusCode).toBe(409);
        expect(conflict.json().error).toContain(approved ? 'already approved' : 'already rejected');
        expect(savedDecision()).toEqual(firstDecision);
        expect(savedPlan()).toEqual(firstPlan);
        expect(f.runtime.services.communication.listOutbox()).toHaveLength(0);
      } finally {
        await http.close();
      }
      await advance();
      f.runtime.services.tasks.fireFollowup(id);
      expect(
        f.runtime.services.memory.coordinator.disclosures().filter((item) => item.text === text),
      ).toHaveLength(1);
      expect(
        f.runtime.services.communication.listOutbox().filter((item) => item.message.text === text),
      ).toHaveLength(approved ? 1 : 0);
      expect(
        f.runtime.services.tasks.decisions(f.task.id).filter((item) => item.kind === 'disclosure'),
      ).toHaveLength(1);
      if (!approved)
        expect(
          f.runtime.services.memory.coordinator.disclosures().find((item) => item.id === plan.id)?.state,
        ).toBe('failed');
    },
  );
  it('ends a policy-denied reminder with a single visible owner notice and no send', async () => {
    const f = await fixture(false, true);
    f.runtime.api.setPolicy({
      principalId: 'owner',
      action: 'disclose',
      recipientId: 'requester',
      effect: 'deny',
    });
    const reminder = f.runtime.services.tasks.scheduleFollowup(f.task.id, f.owner, {
      recipientId: 'requester',
      text: 'Please send the figures',
      dueAt: new Date().toISOString(),
    });
    await f.runtime.services.operations.runDue(32, 'control');
    await f.runtime.services.operations.drain();
    const retired = f.runtime.services.tasks.fireFollowup(reminder.id);
    expect(retired.state).toBe('resolved');
    expect(retired.deliveryOperationId).toBeUndefined();
    expect(
      f.runtime.services.feedback.snapshot().notices.filter((item) => item.key === `followup:${reminder.id}`),
    ).toMatchObject([{ audience: 'owner', code: 'FOLLOWUP_POLICY_DENIED' }]);
    expect(f.runtime.services.tasks.decisions(f.task.id)).toEqual([]);
    expect(f.runtime.services.communication.listOutbox()).toEqual([]);
  });
  it('retires a submitted reminder if its question is answered before delivery', async () => {
    const f = await fixture(false, true);
    const question = f.question();
    const reminder = f.runtime.services.tasks.scheduleFollowup(f.task.id, f.owner, {
      recipientId: question.recipientId,
      text: 'Are you still choosing a reporting month?',
      decisionId: question.id,
      dueAt: new Date().toISOString(),
    });
    const submitted = f.runtime.services.tasks.fireFollowup(reminder.id);
    const operation = f.runtime.services.operations
      .list()
      .find((item) => item.id === submitted.deliveryOperationId)!;
    if (operation.kind !== 'communication.prepare') throw Error('Reminder did not enter delivery');
    expect(operation.payload.businessQuestionId).toBe(question.id);
    const plan = await f.prepare(operation);
    await f.answer(question);
    await f.runtime.flows.communication.deliver(plan.id);
    const retired = f.runtime.services.memory.coordinator.disclosures().find((item) => item.id === plan.id);
    expect(retired?.state).toBe('cancelled');
    expect(retired?.deliveryEvidence.some((receipt) => receipt.stage === 'received')).toBe(false);
  });
  it('records a capacity failure without asking to widen authorization', async () => {
    const f = await fixture(true, true);
    const originalRevision = f.runtime.services.tasks.get(f.task.id).authorization.revision;
    const operation = f.runtime.services.operations.enqueue(
      'communication.prepare',
      {
        taskId: f.task.id,
        recipientId: 'requester',
        threadId: 'original-thread',
        audienceIds: ['requester'],
        text: 'x'.repeat(100_001),
        refs: [],
        purpose: 'Deliver requested report',
      },
      'capacity-only',
    );
    await f.runtime.flows.communication.prepare(operation);
    const plan = f.runtime.services.memory.coordinator.disclosures().at(-1)!;
    expect(plan.state).toBe('failed');
    expect(plan.recipientIds).toContain('requester');
    expect(plan.text).toHaveLength(100_001);
    expect(f.runtime.services.tasks.decisions(f.task.id)).toEqual([]);
    expect(f.runtime.services.tasks.get(f.task.id).authorization.revision).toBe(originalRevision);
    expect(f.runtime.services.communication.listOutbox()).toEqual([]);
  });
  it('waits for disclosure review without throwing a technical retry error', async () => {
    const f = await fixture(true, true);
    const operation = f.runtime.services.operations.enqueue(
      'communication.prepare',
      {
        taskId: f.task.id,
        recipientId: 'requester',
        threadId: 'original-thread',
        audienceIds: ['requester'],
        text: 'Answer',
        refs: [],
        purpose: 'Deliver requested report',
      },
      'waiting-only',
    );
    await f.runtime.flows.communication.prepare(operation);
    const plan = f.runtime.services.memory.coordinator.disclosures().at(-1)!;
    f.runtime.services.memory.coordinator.holdDisclosure(plan.id, 'Review actual recipient');
    await expect(f.runtime.flows.communication.deliver(plan.id)).resolves.toEqual({
      state: 'waiting',
      waitingFor: { kind: 'disclosure', id: plan.id },
    });
    expect(f.runtime.services.communication.listOutbox()).toEqual([]);
  });
  it.each([true, false])(
    'recovers a resolved disclosure wait approved=%s without sending during recovery',
    async (approved) => {
      const f = await fixture(true, true);
      const operation = f.runtime.services.operations.enqueue(
        'communication.prepare',
        {
          taskId: f.task.id,
          recipientId: 'requester',
          threadId: 'original-thread',
          audienceIds: ['requester'],
          text: 'Recover this exact answer',
          refs: [],
          purpose: 'Deliver requested report',
        },
        `recovery-wait:${approved}`,
      );
      await f.runtime.flows.communication.prepare(operation);
      const q = f.runtime.services.memory.coordinator;
      const plan = q.disclosures().at(-1)!;
      q.holdDisclosure(plan.id, 'Review pending');
      await f.runtime.services.operations.runDue(32, 'control');
      await f.runtime.services.operations.drain();
      const pending = f.runtime.services.operations
        .list()
        .find((item) => item.kind === 'communication.deliver' && item.payload.disclosureId === plan.id)!;
      expect(pending.state).toBe('waiting');
      expect(pending.lastError).toBeUndefined();
      const decision = f.runtime.services.tasks
        .decisions(f.task.id)
        .find((item) => item.kind === 'disclosure' && item.status === 'pending')!;
      f.runtime.services.tasks.resolveDecision(decision.id, f.owner, { approved });
      if (approved) q.approveDisclosure(plan.id, f.owner, decision.id);
      else q.rejectDisclosure(plan.id, f.owner, decision.id);
      f.runtime.flows.communication.resumeWaitingDeliveries();
      const resumed = f.runtime.services.operations.list().find((item) => item.id === pending.id)!;
      expect(resumed.state).toBe('pending');
      expect(resumed.attempts).toBe(pending.attempts);
      expect(f.runtime.services.communication.listOutbox()).toEqual([]);
    },
  );
  it('acknowledges an owner-UI result whose handled answer is an internal decision input', async () => {
    const f = await fixture(false, true);
    await f.runtime.api.tick();
    const started = f.runtime.services.tasks.get(f.task.id);
    const initial = f.runtime.services.tasks.inputs(f.task.id)[0]!;
    // The controlled Worker has already finished the original request's first part.
    f.runtime.services.tasks.reportInputDisposition({
      taskId: f.task.id,
      inputId: initial.id,
      assignmentId: started.currentAssignmentId!,
      epoch: started.assignmentEpoch,
      routeRevision: initial.routeRevision ?? 1,
      disposition: 'handled',
    });
    const question = f.runtime.services.tasks.reportIssue({
      taskId: f.task.id,
      assignmentId: started.currentAssignmentId!,
      kind: 'needs_input',
      question: 'What is the test confirmation code?',
    });
    await f.runtime.api.tick();
    await f.runtime.api.decide(question.id, { approved: true, response: 'OWNER_UI_CODE' });
    await f.runtime.api.tick();
    const resumed = f.runtime.services.tasks.get(f.task.id);
    const answer = f.runtime.services.tasks
      .inputs(f.task.id)
      .find((item) => item.informationId === `decision:${question.id}`)!;
    expect(answer).toBeDefined();
    expect(f.runtime.services.information.list().some((item) => item.id === answer.informationId)).toBe(
      false,
    );
    const text = 'The supplied confirmation code is OWNER_UI_CODE';
    await f.runtime.services.tasks.submitResult(f.task.id, {
      assignmentId: resumed.currentAssignmentId!,
      epoch: resumed.assignmentEpoch,
      handledInputIds: [answer.id],
      text,
      artifacts: [],
      evidenceRefs: [],
    });
    for (let index = 0; index < 3; index++) await f.runtime.api.tick();
    const operation = f.runtime.services.operations
      .list()
      .find((item) => item.effectKey === `task-delivery:${f.task.id}:${resumed.currentAssignmentId}`)!;
    expect(operation.state).toBe('acknowledged');
    expect(f.runtime.services.tasks.get(f.task.id).status).toBe('completed');
    expect(
      (
        f.runtime.api.snapshot() as { notifications: Array<{ taskId: string; text: string }> }
      ).notifications.some((item) => item.taskId === f.task.id && item.text === text),
    ).toBe(true);
    expect(f.runtime.services.communication.listOutbox().some((item) => item.message.text === text)).toBe(
      false,
    );
    expect(
      (f.runtime.api.feedback() as { incidents: Array<{ operationId?: string }> }).incidents.some(
        (item) => item.operationId === operation.id,
      ),
    ).toBe(false);
  });

  it('still delivers a result with a verified communication source to that source thread', async () => {
    const f = await fixture(true, true);
    await f.runtime.api.tick();
    const task = f.runtime.services.tasks.get(f.task.id);
    const input = f.runtime.services.tasks.inputs(task.id)[0]!;
    const source = f.runtime.services.information.get(input.informationId);
    const text = 'Result for the verified original communication request';
    await f.runtime.services.tasks.submitResult(task.id, {
      assignmentId: task.currentAssignmentId!,
      epoch: task.assignmentEpoch,
      handledInputIds: [input.id],
      text,
      artifacts: [],
      evidenceRefs: [],
    });
    for (let index = 0; index < 3; index++) await f.runtime.api.tick();
    const message = f.runtime.services.communication
      .listOutbox()
      .find((item) => item.message.text === text)!.message;
    expect(message.recipientPeerId).toBe('requester');
    expect(message.threadId).toBe(source.originalThreadRef);
    expect(message.replyTo).toBe(source.sourceId);
    expect(
      f.runtime.services.operations
        .list()
        .find((item) => item.effectKey === `task-delivery:${task.id}:${task.currentAssignmentId}`)?.state,
    ).toBe('acknowledged');
  });

  it.each([
    { sameGroup: true, bound: false }, { sameGroup: false, bound: false }, { sameGroup: false, bound: true },
  ])('routes a human result to a proven conversation (sameGroup=$sameGroup, bound=$bound)', async ({ sameGroup, bound }) => {
    const host = await fixture('peer-group', true);
    const { services, api, flows } = host.runtime;
    const original = services.communication.listInbox()[0]!.message;
    const followup = { ...original, id: randomUUID(), text: '请把附录补好。', ...(!sameGroup && {
      threadId: 'second-thread', location: { kind: 'group' as const, id: 'second-group' },
    }) };
    await api.incoming('requester', followup);
    await services.communication.processInbox();
    const info = services.information.list().find(info => info.sourceId === followup.id)!;
    const taskId = host.task.id;
    const additional = services.tasks.inputs(taskId).find(input => input.informationId === info.id) ??
      services.tasks.addInput(taskId, info.principal, info.id, info.text);
    services.information.bind(info.id, taskId, { inputId: additional.id });
    const task = services.tasks.get(taskId);
    const selected = bound ? additional : services.tasks.addInput(taskId, info.principal, 'decision:internal-answer', '同意');
    for (const input of services.tasks.inputs(taskId).filter(input => input.id !== selected.id))
      services.tasks.reportInputDisposition({ taskId, assignmentId: task.currentAssignmentId!, epoch: task.assignmentEpoch,
        inputId: input.id, routeRevision: input.routeRevision ?? 1, disposition: 'handled' });
    const text = '附录已经完成。';
    await services.tasks.submitResult(taskId, { assignmentId: task.currentAssignmentId!, epoch: task.assignmentEpoch,
      handledInputIds: [selected.id], text, artifacts: [], evidenceRefs: [] });
    const publish = () => flows.communication.notification(taskId, 'requester', text, undefined, task.currentAssignmentId);
    if (!bound && !sameGroup) {
      await expect(publish()).rejects.toThrow('多个来源会话');
      expect(services.operations.list().some(op => op.kind === 'communication.prepare' && op.payload.text === text)).toBe(false);
    } else {
      await publish();
      await publish();
      const intents = services.operations.list().filter(op => op.kind === 'communication.prepare' && op.payload.text === text);
      expect(intents).toMatchObject([{ payload: { recipientId: 'requester', sourceInformationId: info.id, threadId: followup.threadId } }]);
    }
  });

  it('does not clone a bound disclosure approval into another disclosure for a registered owner with stale memory', async () => {
    const f = await fixture(false, true);
    f.runtime.api.registerPeer({ id: 'owner', kind: 'human', token: 'isolated-platform-owner-token' });
    const message: CommunicationMessage = {
      id: 'owner-platform-source',
      senderPeerId: 'owner',
      recipientPeerId: f.config.agentId,
      text: 'Prepare my platform report',
      threadId: 'owner-platform-thread',
      location: { kind: 'direct', id: 'owner-platform-conversation' },
      targetPeerIds: [f.config.agentId],
      audiencePeerIds: ['owner', f.config.agentId],
      createdAt: new Date().toISOString(),
    };
    await f.runtime.api.incoming('owner', message);
    await f.runtime.services.communication.processInbox();
    const information = f.runtime.services.information.list().find((item) => item.sourceId === message.id)!;
    await f.runtime.flows.information.decide(information.id);
    const task = f.runtime.services.tasks.list().find((item) => item.id !== f.task.id)!;
    await f.runtime.api.learn({ key: 'report.preference', text: 'Prepare the report in Chinese' });
    for (let index = 0; index < 3; index++) await f.runtime.api.tick();
    const run = f.runtime.services.execution.listExecutions(task.id).at(-1)!;
    expect(
      await f.runtime.flows.memory.workerRecall(run.spec, '*', 'Prepare my platform report'),
    ).toHaveLength(1);
    const q = f.runtime.services.memory.coordinator;
    const recalled = await q.prepareRecall({
      taskId: task.id,
      requesterId: f.config.agentId,
      role: 'router',
      executionRecipientId: f.config.agentId,
      purpose: 'Prepare report context',
      query: '*',
      authorization: task.authorization,
    });
    expect(recalled.items).toHaveLength(1);
    const question = f.runtime.services.tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'needs_input',
      recipientId: 'requester',
      question: 'Which month should the report cover?',
    });
    // A changed Router binding is automatically retired. This question really came
    // from a Worker that had received v1, so its historical disclosure lineage stays.
    await f.runtime.api.learn({ key: 'report.preference', text: 'Prepare the report in English' });
    await f.runtime.flows.communication.notification(task.id, 'requester', question.question, question.id);
    const preparation = f.runtime.services.operations
      .list()
      .find(
        (item) => item.kind === 'communication.prepare' && item.payload.businessQuestionId === question.id,
      ) as Operation<'communication.prepare'>;
    await f.runtime.flows.communication.prepare(preparation);
    const plan = q.disclosures().find((item) => item.text === question.question)!;
    expect(plan.state).toBe('needs_decision');
    expect(plan.memoryRefs).toHaveLength(1);
    const approval = f.runtime.services.tasks
      .decisions(task.id)
      .find((item) => item.kind === 'disclosure' && item.question.includes(plan.id))!;
    await f.runtime.flows.communication.notification(task.id, 'owner', approval.question, approval.id);
    expect(
      f.runtime.services.operations
        .list()
        .some(
          (item) => item.kind === 'communication.prepare' && item.payload.businessQuestionId === approval.id,
        ),
    ).toBe(false);
    expect(
      (
        f.runtime.api.snapshot() as { notifications: Array<{ businessQuestionId?: string }> }
      ).notifications.some((item) => item.businessQuestionId === approval.id),
    ).toBe(true);
    for (let index = 0; index < 4; index++) await f.runtime.api.tick();
    const counts = () => ({
      plans: q.disclosures().length,
      approvals: f.runtime.services.tasks.decisions(task.id).filter((item) => item.kind === 'disclosure')
        .length,
      notices: (f.runtime.api.feedback() as { notices: unknown[] }).notices.length,
    });
    const stable = counts();
    for (let index = 0; index < 4; index++) await f.runtime.api.tick();
    expect(counts()).toEqual(stable);
    expect(q.disclosures().length).toBeLessThanOrEqual(3);
    await f.runtime.api.decide(question.id, { approved: true, response: 'November' });
    await f.runtime.flows.communication.deliver(plan.id);
    expect(q.disclosures().find((item) => item.id === plan.id)?.state).toBe('cancelled');
    expect(f.runtime.services.tasks.decisions(task.id).find((item) => item.id === approval.id)?.status).toBe(
      'cancelled',
    );
  });

  it.each(['needs_input', 'needs_decision'] as const)(
    'suppresses a resolved %s before notification preparation without touching business continuation',
    async (kind) => {
      const f = await fixture(false),
        question = f.question(kind);
      await f.answer(question);
      const continued = f.runtime.services.tasks.get(f.task.id);
      expect(continued.status).toBe('queued');
      expect(await f.publish(question)).toBeUndefined();
      expect(
        (
          f.runtime.api.snapshot() as { notifications: Array<{ businessQuestionId?: string }> }
        ).notifications.some((notice) => notice.businessQuestionId === question.id),
      ).toBe(false);
      expect(f.runtime.services.tasks.get(f.task.id)).toEqual(continued);
    },
  );

  it('rechecks an old preparation after the original business question was answered', async () => {
    const f = await fixture(),
      question = f.question();
    const operation = (await f.publish(question))!;
    expect(operation.payload.businessQuestionId).toBe(question.id);
    await f.answer(question);
    await f.runtime.flows.communication.prepare(operation);
    expect(f.runtime.services.memory.coordinator.disclosures()).toEqual([]);
    expect(f.runtime.services.communication.listOutbox()).toEqual([]);
  });

  it('keeps the original business question separate from its disclosure approval and retires only that approval', async () => {
    const f = await fixture(false),
      question = f.question('needs_input', 'requester');
    const operation = (await f.publish(question))!,
      plan = await f.prepare(operation);
    expect(plan.state).toBe('needs_decision');
    const disclosure = f.runtime.services.tasks
      .decisions(f.task.id)
      .find((item) => item.kind === 'disclosure' && item.status === 'pending')!;
    expect(disclosure.id).not.toBe(question.id);
    const other = f.runtime.services.tasks.reportIssue({
      taskId: f.task.id,
      assignmentId: f.task.currentAssignmentId!,
      kind: 'needs_decision',
      question: 'Keep this independent authorization decision pending',
    });
    await f.answer(question);
    const before = f.runtime.services.tasks.get(f.task.id);
    const authorization = before.authorization;
    await f.runtime.flows.communication.notification(f.task.id, 'owner', disclosure.question, disclosure.id);
    expect(
      (
        f.runtime.api.snapshot() as { notifications: Array<{ businessQuestionId?: string }> }
      ).notifications.some((notice) => notice.businessQuestionId === disclosure.id),
    ).toBe(false);
    await f.runtime.flows.communication.deliver(plan.id);
    expect(
      f.runtime.services.memory.coordinator.disclosures().find((item) => item.id === plan.id)?.state,
    ).toBe('cancelled');
    expect(
      f.runtime.services.tasks.decisions(f.task.id).find((item) => item.id === disclosure.id),
    ).toMatchObject({ status: 'cancelled', resolvedBy: f.config.agentId });
    expect(f.runtime.services.tasks.decisions(f.task.id).find((item) => item.id === other.id)?.status).toBe(
      'pending',
    );
    expect(f.runtime.services.tasks.get(f.task.id)).toEqual(before);
    expect(f.runtime.services.tasks.get(f.task.id).authorization).toEqual(authorization);
    expect(
      f.runtime.services.tasks.cancelDisclosureDecision(
        f.task.id,
        other.id,
        'Must not cancel unrelated business question',
      ),
    ).toBe(false);
  });

  it('cancels an enqueued old question in the preflight race and preserves a valid delayed result even with identical text', async () => {
    const f = await fixture(),
      question = f.question();
    const plan = await f.prepare((await f.publish(question))!);
    await f.runtime.flows.communication.deliver(plan.id);
    const message = f.runtime.services.communication
      .listOutbox()
      .find((entry) => entry.id === plan.id)!.message;
    expect(() => f.runtime.flows.communication.preflight(message)).not.toThrow();
    const resultOperation = f.runtime.services.operations.enqueue(
      'communication.prepare',
      {
        taskId: f.task.id,
        recipientId: 'requester',
        audienceIds: ['requester'],
        text: question.question,
        purpose: 'Deliver Worker-reported result',
        refs: [],
        threadId: 'original-thread',
      },
      'isolated-valid-old-result',
    );
    await f.answer(question);
    expect(() => f.runtime.flows.communication.preflight(message)).toThrow('no longer pending');
    expect(f.runtime.services.communication.listOutbox().find((entry) => entry.id === plan.id)?.state).toBe(
      'cancelled',
    );
    expect(
      f.runtime.services.memory.coordinator.disclosures().find((entry) => entry.id === plan.id)?.state,
    ).toBe('cancelled');
    await f.runtime.flows.communication.prepare(resultOperation);
    const result = f.runtime.services.memory.coordinator
      .disclosures()
      .find((entry) => entry.id !== plan.id && entry.text === question.question)!;
    expect(result).toBeDefined();
    await f.runtime.flows.communication.deliver(result.id);
    const resultMessage = f.runtime.services.communication
      .listOutbox()
      .find((entry) => entry.id === result.id)!;
    expect(resultMessage.state).toBe('pending');
    expect(() => f.runtime.flows.communication.preflight(resultMessage.message)).not.toThrow();
    expect(f.runtime.services.tasks.get(f.task.id).assignmentEpoch).toBeGreaterThan(1);
  });

  it.each(['complete', 'cancel'] as const)(
    'holds a prepared Peer reply at the network boundary without recording a technical failure, then honors %s',
    async (action) => {
      const f = await fixture(true, true);
      const { tasks, operations, communication } = f.runtime.services;
      const flow = f.runtime.flows.communication;
      f.runtime.api.registerPeer({
        id: 'requester',
        kind: 'human',
        endpoint: 'http://127.0.0.1:1',
        token: 'isolated-question-requester-token',
      });
      const run = await f.runtime.flows.execution.start(f.task.id, f.task.currentAssignmentId!);
      const reply = {
        assignmentId: f.task.currentAssignmentId!,
        epoch: f.task.assignmentEpoch,
        replyId: 'chinese',
        text: '会议定在明天。',
        evidenceRefs: [],
        artifacts: [],
        handledInputIds: [tasks.inputs(f.task.id)[0]!.id],
      };
      tasks.executionFact({
        taskId: f.task.id,
        assignmentId: reply.assignmentId,
        phase: 'started',
      });
      tasks.recordReadyReply(f.task.id, reply);
      await flow.notification(
        f.task.id,
        'requester',
        reply.text,
        undefined,
        reply.assignmentId,
        undefined,
        undefined,
        reply.replyId,
      );
      const operation = operations
        .list()
        .find(
          (op): op is Operation<'communication.prepare'> =>
            op.kind === 'communication.prepare' && op.payload.replyId === reply.replyId,
        )!;
      const plan = await f.prepare(operation);
      await flow.deliver(plan.id);
      const outgoing = () => communication.listOutbox().find((record) => record.id === plan.id)!;
      expect(outgoing()).toMatchObject({ state: 'pending', attempts: 0, message: { text: reply.text } });
      const extra = tasks.addInput(f.task.id, f.owner, 'grouped', '还有英文版，两份等我一起收。', {
        resultDelivery: 'together',
      });
      const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, request) => {
        const message: CommunicationMessage = JSON.parse(String(request?.body));
        return Response.json({ messageId: message.id, status: 'received' });
      });
      try {
        expect(await communication.flushOutbox('normal')).toBe(0);
        expect(network).not.toHaveBeenCalled();
        expect(outgoing()).toMatchObject({ state: 'pending', attempts: 0 });
        expect(outgoing().lastFailure).toBeUndefined();
        if (action === 'cancel') {
          tasks.requestStop(f.task.id, f.owner);
          expect(await communication.flushOutbox('normal')).toBe(0);
          expect(outgoing().state).toBe('cancelled');
          expect(
            f.runtime.services.memory.coordinator.disclosures().find((item) => item.id === plan.id)?.state,
          ).toBe('cancelled');
          expect(network).not.toHaveBeenCalled();
        } else {
          const next = tasks.get(f.task.id);
          expect(next.currentAssignmentId).not.toBe(reply.assignmentId);
          const english = {
            ...reply,
            assignmentId: next.currentAssignmentId!,
            epoch: next.assignmentEpoch,
            replyId: 'english',
            text: 'The meeting is tomorrow.',
            handledInputIds: [extra.id],
          };
          tasks.recordReadyReply(f.task.id, english);
          expect((await tasks.submitResult(f.task.id, english)).status).toBe('completed');
          expect(await communication.flushOutbox('normal')).toBe(1);
          expect(await communication.flushOutbox('normal')).toBe(0);
          expect(outgoing()).toMatchObject({ state: 'delivered', attempts: 1 });
          expect(network).toHaveBeenCalledTimes(1);
        }
      } finally {
        network.mockRestore();
      }
    },
  );

  it.each(['approve', 'replace'] as const)(
    'persists obsolete-question cancellation even when %s returns a caller-facing error',
    async (action) => {
      const f = await fixture(false),
        question = f.question('needs_input', 'requester');
      const plan = await f.prepare((await f.publish(question))!);
      expect(plan.state).toBe('needs_decision');
      const disclosure = f.runtime.services.tasks
        .decisions(f.task.id)
        .find((item) => item.kind === 'disclosure' && item.status === 'pending')!;
      await f.answer(question);
      const invoke = () =>
        action === 'approve'
          ? f.runtime.flows.communication.approveDisclosure(plan.id)
          : f.runtime.flows.communication.replaceDisclosure(plan.id, { text: 'Reviewed replacement' });
      expect(invoke).toThrow('no longer pending');
      await f.restart();
      expect(
        f.runtime.services.memory.coordinator.disclosures().find((item) => item.id === plan.id)?.state,
      ).toBe('cancelled');
      expect(
        f.runtime.services.tasks.decisions(f.task.id).find((item) => item.id === disclosure.id)?.status,
      ).toBe('cancelled');
    },
  );

  it('preserves pending questions across a new Assignment, but cancels them after an actual Task cancellation', async () => {
    const f = await fixture(),
      question = f.question();
    f.runtime.services.tasks.assign(f.task.id);
    const plan = await f.prepare((await f.publish(question))!);
    await f.runtime.flows.communication.deliver(plan.id);
    const message = f.runtime.services.communication
      .listOutbox()
      .find((entry) => entry.id === plan.id)!.message;
    expect(() => f.runtime.flows.communication.preflight(message)).not.toThrow();
    f.runtime.services.tasks.requestStop(f.task.id, f.owner);
    expect(() => f.runtime.flows.communication.preflight(message)).toThrow('no longer pending');
    expect(f.runtime.services.communication.listOutbox().find((entry) => entry.id === plan.id)?.state).toBe(
      'cancelled',
    );
  });

  it('recovers an old durable envelope without the new field after restart, using its exact preparation identity', async () => {
    const f = await fixture(),
      question = f.question();
    const operation = (await f.publish(question))!,
      plan = await f.prepare(operation);
    await f.runtime.flows.communication.deliver(plan.id);
    const db = new KernelDatabase(join(f.config.dataDir, 'kernel.sqlite'));
    try {
      const operations = db.repository<Operation<'communication.prepare'>>('operations');
      const legacy = operations.get(operation.id)!;
      delete legacy.payload.businessQuestionId;
      operations.save(legacy);
      const envelopes = db.repository<DeliveryEnvelope>('metadata');
      const envelope = envelopes.get(`disclosure-envelope:${plan.id}`)!;
      delete envelope.businessQuestionId;
      envelopes.save(envelope);
    } finally {
      db.close();
    }
    await f.answer(question);
    await f.restart();
    const message = f.runtime.services.communication
      .listOutbox()
      .find((entry) => entry.id === plan.id)!.message;
    expect(() => f.runtime.flows.communication.preflight(message)).toThrow('no longer pending');
    expect(
      f.runtime.services.memory.coordinator.disclosures().find((entry) => entry.id === plan.id)?.state,
    ).toBe('cancelled');
    expect(f.runtime.services.communication.listOutbox().find((entry) => entry.id === plan.id)?.state).toBe(
      'cancelled',
    );
  });

  it('rechecks owner-UI delivery and never rewrites an already delivered disclosure as cancelled', async () => {
    const f = await fixture(false),
      question = f.question();
    const operation = f.runtime.services.operations.enqueue(
      'communication.prepare',
      {
        taskId: f.task.id,
        businessQuestionId: question.id,
        recipientId: 'owner',
        audienceIds: ['owner'],
        text: question.question,
        purpose: 'Request missing information or decision',
        refs: [],
        threadId: f.task.threadId,
      },
      'isolated-ui-delivery',
    );
    const plan = await f.prepare(operation);
    await f.answer(question);
    await f.runtime.flows.communication.deliver(plan.id);
    expect(
      f.runtime.services.memory.coordinator.disclosures().find((item) => item.id === plan.id)?.state,
    ).toBe('cancelled');
    expect(
      (
        f.runtime.api.snapshot() as { notifications: Array<{ businessQuestionId?: string }> }
      ).notifications.some((notice) => notice.businessQuestionId === question.id),
    ).toBe(false);
    const later = f.question(),
      delivered = await f.prepare(
        f.runtime.services.operations.enqueue(
          'communication.prepare',
          {
            taskId: f.task.id,
            businessQuestionId: later.id,
            recipientId: 'owner',
            audienceIds: ['owner'],
            text: later.question,
            purpose: 'Request missing information or decision',
            refs: [],
            threadId: f.task.threadId,
          },
          'isolated-ui-delivered-fact',
        ),
      );
    await f.runtime.flows.communication.deliver(delivered.id);
    expect(
      f.runtime.services.memory.coordinator.disclosures().find((item) => item.id === delivered.id)?.state,
    ).toBe('delivered');
    await f.answer(later);
    await f.runtime.flows.communication.deliver(delivered.id);
    expect(
      f.runtime.services.memory.coordinator.disclosures().find((item) => item.id === delivered.id)?.state,
    ).toBe('delivered');
  });
});
