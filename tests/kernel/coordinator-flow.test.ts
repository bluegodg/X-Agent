import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { systemClock } from '../../src/runtime/shared/system.js';
import type { CoordinationProposal, CoordinatorDriver } from '../../src/kernel/coordinator/index.js';
import type { AssignmentExecutionSpec, WorkerGateway } from '../../src/kernel/execution/contracts.js';
import type { Task } from '../../src/kernel/tasks/index.js';

type Runtime = Awaited<ReturnType<typeof createRuntime>>;
type Board = { id: string; status: string };
interface ReviewInput {
  event: { taskId?: string; id: string };
  board: Board[];
  sourceTask?: { goal: string; decisions: Array<{ id: string; status: string }> };
  events?: Array<{ id: string }>;
}
const runtimes: Runtime[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const runtime of runtimes.splice(0)) await runtime.api.close();
});
async function fixture(review: (input: ReviewInput) => Promise<CoordinationProposal>, coordinatorDriver?: CoordinatorDriver) {
  const root = await mkdtemp(join(tmpdir(), 'x-coordinator-flow-'));
  const specs = new Map<string, AssignmentExecutionSpec>();
  const stopped: string[] = [];
  const gateway: WorkerGateway = {
    capabilities: () => ({
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: false,
      learningProposal: false,
      cooperativeStop: true,
      detachable: true,
    }),
    start: async (spec) => {
      specs.set(spec.assignmentId, spec);
      return {
        commandId: spec.assignmentId,
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
      };
    },
    observe: async (assignmentId) => ({
      assignmentId,
      state: stopped.includes(assignmentId) ? 'stopped' : 'running',
      events: [],
      observedAt: new Date().toISOString(),
    }),
    deliverInput: async (assignmentId, _placement, input) => ({
      commandId: input.id,
      assignmentId,
      stage: 'delivered',
      scope: 'local_assignment',
    }),
    requestStop: async (assignmentId) => {
      stopped.push(assignmentId);
      return { commandId: assignmentId, assignmentId, stage: 'confirmed', scope: 'local_assignment' };
    },
    detach: async (assignmentId) => ({
      commandId: assignmentId,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_tracking',
    }),
  };
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: root.split(/[\\/]/).at(-1)!,
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: 'coordinator-test-private-token',
      X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'inbox'),
    }),
    {
      worker: () => gateway,
      decision: { decide: async () => ({ action: 'new', reason: 'Distinct work' }) },
      coordination: (input) => review(input as ReviewInput),
      ...(coordinatorDriver ? { coordinatorDriver } : { reviewReply: async (input: {text: string}) => input.text }),
    },
  );
  runtimes.push(runtime);
  const tick = async () => {
    for (let i = 0; i < 5; i++) await runtime.api.tick();
  };
  const create = async (text: string) => {
    const task = runtime.api.createTask({ sourceId: text, text }) as Task;
    await tick();
    return runtime.services.tasks.get(task.id);
  };
  const drain = async () => {
    await tick();
    await runtime.flows.coordinator!.drain();
    await tick();
  };
  return { runtime, specs, stopped, tick, create, drain };
}

describe('persistent coordinator report and application boundaries', () => {
  it.each([
    { action: 'keep' as const },
    { action: 'rewrite' as const, text: '你好，我是你的个人管家。' },
  ])('主人工作台只显示 Router 审阅的答复，保留 Worker 原文 ($action)', async decision => {
    const original = '你好，我是你的助手。';
    let reviews = 0;
    const coordination = vi.fn(async () => ({ summary: '无需跟进', actions: [] }));
    const f = await fixture(coordination, {
      async run(request) {
        expect(request.operation).toBe('reply_review');
        expect(request.sessionRef).toBeUndefined();
        expect(request.tools).toEqual([]);
        expect(request.prompt).toMatchObject({ channel: '主人工作台', verifiedOwner: true, runtimeDetails: 'only_if_owner_asks', requests: ['你是谁？'], workerReport: original });
        reviews++;
        const sessionRef = 'native:' + request.sessionId;
        await request.onSession(sessionRef);
        return { sessionRef, text: JSON.stringify(decision) };
      }, async close() {},
    });
    const task = await f.create('你是谁？');
    const assignmentId = task.currentAssignmentId!;
    const inputs = f.runtime.services.tasks.inputs(task.id);
    await f.runtime.services.tasks.submitResult(task.id, {
      assignmentId, text: original, handledInputIds: inputs.map(input => input.id), artifacts: [], evidenceRefs: [],
    });
    await f.drain();
    const expected = decision.action === 'keep' ? original : decision.text;
    expect(f.runtime.api.task(task.id)).toMatchObject({
      task: { result: { text: original } },
      deliveredResults: [{ ownerVisible: true, text: expected, deliveryState: 'acknowledged' }],
    });
    expect((f.runtime.api.snapshot() as {notifications: unknown[]}).notifications).toEqual([
      expect.objectContaining({ recipientId: 'owner', text: expected }),
    ]);
    expect(reviews).toBe(1);
    expect(coordination).not.toHaveBeenCalled();
    expect(f.runtime.services.coordinator.snapshot().events).toContainEqual(expect.objectContaining({
      kind: 'result', state: 'completed', attempts: 0,
    }));
  });
  it('终态结果和独立跟进同时入队时只处理后者', async () => {
    const coordination = vi.fn(async (_input: ReviewInput) => ({ summary: '主人主动复核', actions: [] }));
    const f = await fixture(coordination);
    const task = await f.create('整理资料');
    const result = {
      assignmentId: task.currentAssignmentId!, artifacts: [], evidenceRefs: [],
      handledInputIds: f.runtime.services.tasks.inputs(task.id).map(input => input.id),
    };
    await f.runtime.services.tasks.submitResult(task.id, { ...result, replyId: 'pending', text: '待核对', unresolved: ['一份资料'] });
    await f.runtime.services.tasks.submitResult(task.id, { ...result, replyId: 'final', text: '整理好了' });
    f.runtime.api.review(task.id);
    await f.drain();
    expect(coordination).toHaveBeenCalledTimes(1);
    expect(coordination.mock.calls[0]![0].events).toEqual([expect.objectContaining({ kind: 'owner_review' })]);
  });
  it('结果仍有未决事项时允许协调；思考期间任务结清则不再发布旧提醒', async () => {
    let finish!: (proposal: CoordinationProposal) => void;
    const coordination = vi.fn(() => new Promise<CoordinationProposal>(resolve => { finish = resolve; }));
    const f = await fixture(coordination);
    const task = await f.create('给出核实后的日期');
    const common = { assignmentId: task.currentAssignmentId!, artifacts: [], evidenceRefs: [],
      handledInputIds: f.runtime.services.tasks.inputs(task.id).map(input => input.id) };
    await f.runtime.services.tasks.submitResult(task.id, {
      ...common, replyId: 'tentative', text: '日期待定', unresolved: ['待核实日期'],
    });
    await f.tick();
    expect(coordination).toHaveBeenCalledOnce();
    await f.runtime.services.tasks.submitResult(task.id, {
      ...common, replyId: 'confirmed', text: '已确定为周四。',
    });
    expect(f.runtime.services.tasks.get(task.id).status).toBe('completed');
    finish({ summary: '日期待定', actions: [
      { kind: 'notice_owner', taskId: task.id, text: '日期还需核实。', reason: '此前的未决事项' },
    ] });
    await f.drain();
    expect(coordination).toHaveBeenCalledOnce();
    expect((f.runtime.api.snapshot() as {notifications: unknown[]}).notifications).toEqual([
      expect.objectContaining({ recipientId: 'owner', text: '已确定为周四。' }),
    ]);
  });
  it('审阅没有有效结论时保留原稿待重试，取得定稿才向主人发布', async () => {
    let reviewAvailable = false;
    const f = await fixture(async () => ({ summary: '无需跟进', actions: [] }), {
      async run(request) {
        const sessionRef = 'native:' + request.sessionId;
        await request.onSession(sessionRef);
        return { sessionRef, text: reviewAvailable ? '{"action":"rewrite","text":"资料已经整理好。"}' : '暂时缺少决定' };
      }, async close() {},
    });
    const task = await f.create('请整理资料');
    await f.runtime.services.tasks.submitResult(task.id, {
      assignmentId: task.currentAssignmentId!, text: 'Worker 已处理内部资料',
      handledInputIds: f.runtime.services.tasks.inputs(task.id).map(input => input.id), artifacts: [], evidenceRefs: [],
    });
    await f.drain();
    const notifications = () => (f.runtime.api.snapshot() as { notifications: Array<{text: string}> }).notifications;
    expect(f.runtime.services.coordinator.snapshot().turns).toContainEqual(expect.objectContaining({ kind: 'reply_review', state: 'failed' }));
    expect(notifications()).toHaveLength(0);
    reviewAvailable = true;
    await expect.poll(async () => { await f.tick(); return notifications().map(item => item.text); }, { timeout: 7000 }).toEqual(['资料已经整理好。']);
    expect(f.runtime.services.coordinator.snapshot().turns.filter(turn => turn.kind === 'reply_review')).toHaveLength(1);
  });
  it('consumes related pending reports in one thought and retains every source event', async () => {
    let calls = 0;
    let batchSize = 0;
    const f = await fixture(async (input) => {
      calls++;
      batchSize = input.events?.length ?? 1;
      return { summary: 'Both current questions observed', actions: [] };
    });
    const task = await f.create('Prepare two parts');
    for (const question of ['Which date?', 'Which room?'])
      f.runtime.services.tasks.reportIssue({
        taskId: task.id,
        assignmentId: task.currentAssignmentId!,
        kind: 'needs_input',
        question,
      });
    await f.drain();
    expect(calls).toBe(1);
    expect(batchSize).toBe(2);
    expect(f.runtime.services.coordinator.snapshot().events).toHaveLength(2);
    expect(
      f.runtime.services.coordinator.snapshot().events.every((event) => event.state === 'completed'),
    ).toBe(true);
  });

  it('records a resolved old question as consumed without asking the model to reconsider it', async () => {
    let calls = 0;
    const f = await fixture(async () => {
      calls++;
      return { summary: 'Not needed', actions: [] };
    });
    const task = await f.create('Use the supplied room');
    const question = f.runtime.services.tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'needs_input',
      question: 'Which room?',
    });
    await f.runtime.api.decide(question.id, { approved: true, response: 'Room A' });
    await f.drain();
    expect(calls).toBe(0);
    expect(f.runtime.services.coordinator.snapshot().events[0]).toMatchObject({ state: 'completed' });
  });

  it('applies a host-checked follow-up after unrelated Worker progress without model version bookkeeping', async () => {
    let release!: (value: CoordinationProposal) => void;
    let taskId = '';
    const f = await fixture(
      async () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const task = await f.create('Remind me in five minutes');
    taskId = task.id;
    f.runtime.api.review(taskId);
    await f.tick();
    f.runtime.services.tasks.executionFact({
      taskId,
      assignmentId: task.currentAssignmentId!,
      phase: 'progress',
      text: 'Drafting',
    });
    release({
      summary: 'Arrange the requested reminder',
      actions: [
        {
          kind: 'schedule_followup',
          taskId,
          text: 'Check the draft',
          dueAt: new Date(Date.now() + 300000).toISOString(),
          reason: 'Owner requested it',
        },
      ],
    });
    await f.drain();
    expect(f.runtime.services.coordinator.snapshot().actions).toMatchObject([
      { kind: 'schedule_followup', status: 'applied' },
    ]);
  });

  it('rejects a host-stale proposal when authorization changes while the Router is thinking', async () => {
    let release!: (value: CoordinationProposal) => void;
    let began = false;
    const f = await fixture(async () => {
      if (began) return { summary: 'No further change', actions: [] };
      began = true;
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const task = await f.create('Continue under current authorization');
    f.runtime.api.review(task.id);
    await f.tick();
    f.runtime.services.tasks.updateMemoryAuthorization(task.id, f.runtime.api.owner, false);
    release({
      summary: 'Old-context arrangement',
      actions: [
        {
          kind: 'schedule_followup',
          taskId: task.id,
          text: 'Use the old material',
          dueAt: new Date(Date.now() + 300000).toISOString(),
          reason: 'Previously discussed',
        },
      ],
    });
    await f.drain();
    expect(f.runtime.services.coordinator.snapshot().actions).toMatchObject([{ status: 'rejected' }]);
    expect(
      f.runtime.services.tasks.followups(task.id).filter((followup) => followup.state === 'scheduled'),
    ).toHaveLength(0);
  });
  it('stores important reports in the same transaction and applies a bounded owner follow-up once', async () => {
    const f = await fixture(async (input) => {
      const task = input.board.find((entry) => entry.id === input.event.taskId)!;
      return {
        summary: 'Owner asked for follow-up',
        actions: [
          {
            kind: 'schedule_followup',
            taskId: task.id,
            dueAt: new Date(Date.now() + 300000).toISOString(),
            text: 'Check the missing figures',
            reason: 'Explicit owner standing instruction',
          },
        ],
      };
    });
    const task = await f.create('If figures are missing, arrange a five-minute follow-up');
    f.runtime.services.tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'needs_input',
      question: 'Which figures?',
    });
    expect(f.runtime.services.coordinator.snapshot().events).toHaveLength(1);
    await f.drain();
    expect(f.runtime.services.coordinator.snapshot().events[0]!.state).toBe('completed');
    expect(f.runtime.services.coordinator.snapshot().actions).toMatchObject([
      { kind: 'schedule_followup', status: 'applied' },
    ]);
    expect(
      f.runtime.services.tasks.followups(task.id).filter((entry) => entry.state === 'scheduled'),
    ).toHaveLength(1);
    await f.drain();
    expect(
      f.runtime.services.tasks.followups(task.id).filter((entry) => entry.state === 'scheduled'),
    ).toHaveLength(1);
  });

  it('links a coordinator reminder to the actual open question and keeps an identical independent reminder', async () => {
    const dueAt = new Date(Date.now() + 300000).toISOString();
    const reminder = 'Check the date';
    const f = await fixture(async ({ event, sourceTask }) => {
      const question = sourceTask?.decisions.find((item) => item.status === 'pending');
      return {
        summary: 'Remind me only while the date is outstanding',
        actions: question
          ? [
              {
                kind: 'schedule_followup',
                taskId: event.taskId!,
                text: reminder,
                dueAt,
                decisionId: question.id,
                reason: 'Requested conditional reminder',
              },
            ]
          : [],
      };
    });
    const task = await f.create('Prepare the agenda');
    f.runtime.api.followup(task.id, { recipientId: 'owner', text: reminder, dueAt });
    const question = f.runtime.services.tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'needs_input',
      question: 'Which date?',
    });
    await f.drain();
    const scheduled = f.runtime.services.tasks
      .followups(task.id)
      .filter((item) => item.state === 'scheduled');
    expect(scheduled.map((item) => item.decisionId)).toEqual(
      expect.arrayContaining([undefined, question.id]),
    );
    await f.runtime.api.decide(question.id, { approved: true, response: 'Tuesday' });
    vi.spyOn(systemClock, 'now').mockReturnValue(dueAt);
    await f.drain();
    const notifications = (f.runtime.api.snapshot() as { notifications: Array<{ text: string }> })
      .notifications;
    expect(notifications.filter((item) => item.text === reminder)).toHaveLength(1);
    const conditional = scheduled.find((item) => item.decisionId === question.id)!;
    expect(
      f.runtime.services.tasks.followups(task.id).find((item) => item.id === conditional.id)?.state,
    ).toBe('resolved');
    expect(
      f.runtime.services.operations
        .list()
        .some((op) => op.effectKey === 'followup-delivery:' + conditional.id),
    ).toBe(false);
  });

  it('accepts an HTTP reminder for the same task and question recipient and skips it after the public answer', async () => {
    const f = await fixture(async () => ({ summary: 'No action', actions: [] }));
    const task = await f.create('Arrange the meeting');
    const otherTask = await f.create('Prepare another event');
    const question = f.runtime.services.tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'needs_input',
      question: 'Which date?',
    });
    const server = createRuntimeHttp(f.runtime.api, 'coordinator-test-private-token');
    const post = (url: string, payload: Record<string, unknown>) =>
      server.inject({
        method: 'POST',
        url,
        headers: { authorization: 'Bearer coordinator-test-private-token' },
        payload,
      });
    const dueAt = new Date(Date.now() + 300000).toISOString();
    const body = { recipientId: 'owner', text: 'Please send the date', dueAt, decisionId: question.id };
    const reminders = '/v1/tasks/' + task.id + '/followups';
    try {
      expect((await post('/v1/tasks/' + otherTask.id + '/followups', body)).statusCode).toBe(400);
      expect((await post(reminders, { ...body, recipientId: 'colleague' })).statusCode).toBe(400);
      expect((await post(reminders, { ...body, decisionId: 'absent' })).statusCode).toBe(400);
      const arranged = await post(reminders, body);
      expect(arranged.statusCode).toBe(200);
      expect(arranged.json()).toMatchObject({ decisionId: question.id, state: 'scheduled' });
      expect(
        (await post('/v1/decisions/' + question.id, { approved: true, response: 'Tuesday' })).statusCode,
      ).toBe(200);
      expect((await post(reminders, body)).statusCode).toBe(400);
      vi.spyOn(systemClock, 'now').mockReturnValue(dueAt);
      await f.drain();
      expect(
        f.runtime.services.tasks.followups(task.id).find((item) => item.id === arranged.json().id)?.state,
      ).toBe('resolved');
      expect(
        f.runtime.services.operations
          .list()
          .some((op) => op.effectKey === 'followup-delivery:' + arranged.json().id),
      ).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('keeps routine progress internal and does not consume the model', async () => {
    let calls = 0;
    const f = await fixture(async () => {
      calls++;
      return { summary: 'No changes', actions: [] };
    });
    const task = await f.create('Ordinary ongoing work');
    f.runtime.services.tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'progress',
      text: 'Still working',
    });
    await f.drain();
    expect(calls).toBe(0);
    expect(f.runtime.services.coordinator.snapshot().events).toHaveLength(0);
  });

  it('does not resurrect cancelled work even when the model asks to continue it', async () => {
    const f = await fixture(async (input) => {
      const task = input.board.find((entry) => entry.id === input.event.taskId)!;
      return {
        summary: 'Stale model advice',
        actions: [
          {
            kind: 'add_input',
            taskId: task.id,
            text: 'Resume this',
            reason: 'Model wants to resume',
          },
        ],
      };
    });
    const task = await f.create('Work that will be cancelled');
    await f.runtime.api.stop(task.id);
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('cancelled');
    const assignments = f.runtime.services.tasks.assignments(task.id);
    f.runtime.api.review(task.id);
    await f.drain();
    expect(f.runtime.services.coordinator.snapshot().actions.length).toBeGreaterThan(0);
    expect(
      f.runtime.services.coordinator.snapshot().actions.every((action) => action.status === 'rejected'),
    ).toBe(true);
    expect(f.runtime.services.tasks.get(task.id).status).toBe('cancelled');
    expect(f.runtime.services.tasks.assignments(task.id)).toEqual(assignments);
  });

  it('keeps control processing alive during a slow coordinating thought and rejects its stale advice', async () => {
    let release!: (value: CoordinationProposal) => void;
    let began = false;
    let captured: ReviewInput | undefined;
    const f = await fixture(async (input) => {
      if (began) return { summary: 'No additional change', actions: [] };
      began = true;
      captured = input;
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const task = await f.create('Must remain controllable');
    f.runtime.api.review(task.id);
    await f.tick();
    expect(began).toBe(true);
    await f.runtime.api.stop(task.id);
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('cancelled');
    release({
      summary: 'Old intent',
      actions: [
        {
          kind: 'add_input',
          taskId: task.id,
          text: 'Continue',
          reason: 'Before stop',
        },
      ],
    });
    await f.drain();
    expect(f.runtime.services.coordinator.snapshot().actions.length).toBeGreaterThan(0);
    expect(
      f.runtime.services.coordinator.snapshot().actions.every((action) => action.status === 'rejected'),
    ).toBe(true);
  });

  it('separates coordination notices from Worker result notices and never sends them to a Peer', async () => {
    const f = await fixture(async (input) => ({
      summary: 'Owner coordination',
      actions: [
        {
          kind: 'notice_owner',
          taskId: input.event.taskId!,
          text: 'A cross-task scheduling concern',
          reason: 'New global information',
        },
      ],
    }));
    const task = await f.create('Main work');
    f.runtime.api.review(task.id);
    await f.drain();
    const state = f.runtime.api.snapshot() as {
      notifications: Array<{ id: string; recipientId: string; text: string }>;
    };
    expect(
      state.notifications.some(
        (entry) =>
          entry.id.includes('coordination:') &&
          entry.text === 'A cross-task scheduling concern' &&
          entry.recipientId === 'owner',
      ),
    ).toBe(true);
    expect(f.runtime.services.communication.listOutbox()).toHaveLength(0);
  });
});
