import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoordinatorService } from '../../src/kernel/coordinator/index.js';
import { DecisionService, type DecisionModel, type DecisionTools } from '../../src/kernel/decision/index.js';
import type { Information } from '../../src/kernel/information/index.js';
import { PiModelPorts } from '../../src/runtime/adapters/models.js';
import { runtimeConfig } from '../../src/runtime/config.js';

const native = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('../../src/adapters/harness/pi.js', () => ({
  PiHarness: class {
    start = native.start;
  },
}));
beforeEach(() => native.start.mockReset());

const config = runtimeConfig({ X_AGENT_TOKEN: 'isolated-routing-test-token' });
type RoutingInput = Parameters<DecisionModel['decide']>[0];
type Turn = Parameters<CoordinatorService['run']>[0];
function input(id = 'one', actorId = 'owner'): RoutingInput {
  const information: Information = {
    id,
    actorId,
    principal: { id: actorId, kind: actorId === 'owner' ? 'owner' : 'human', verified: true },
    sourceId: `source-${id}`,
    sourceRef: { id: `source-${id}`, actorId, kind: 'message', occurredAt: '2026-11-13T12:00:00Z' },
    threadId: `thread-${id}`,
    text: `Original request ${id}`,
    kind: 'message',
    location: { kind: 'direct', id: actorId, audienceIds: [actorId], targetIds: [] },
    correlationIds: [],
    resourceRefs: [],
    followup: false,
    status: 'received',
    createdAt: '2026-11-13T12:00:00Z',
  };
  return { information, candidates: [], contextId: `context-${id}` };
}
function tools(label: string): DecisionTools {
  return {
    findTasks: vi.fn(async () => ({
      tasks: [],
      attachableTaskIds: [],
      total: 0,
      offset: 0,
      limit: 20,
      reference: { id: label, operation: 'query' as const, taskIds: [], offset: 0, limit: 20, at: 'now' },
    })),
    readTaskHistory: vi.fn(async () => {
      throw new Error('No task selected');
    }),
    readContext: vi.fn(async () => ({
      id: label,
      text: label,
      sourceRef: { id: label, actorId: label, kind: 'test', occurredAt: 'now' },
    })),
    queryContext: vi.fn(async () => []),
    recall: vi.fn(async () => ({ label })),
  };
}
function result(text = '{"action":"new","complexity":"ordinary","reason":"Handle the original information"}') {
  return { text, sessionId: 'logical-main', turnId: 'turn', nativeRef: 'native-session', generation: 1 };
}
function ports(run: CoordinatorService['run'], fingerprint = (_information: Information) => 'context-v1') {
  return new PiModelPorts(config, { next: () => 'unused-ephemeral-id' }, undefined, {
    coordinator: { run } as unknown as CoordinatorService,
    scopeKey: (information) => `provided-scope:${information.actorId}`,
    fingerprint,
  });
}

describe('persistent R model integration', () => {
  it.each(['routing', 'delivery'] as const)('uses the native schedule tool for owner private %s and preserves its validated decision', async kind => {
    const request = input();
    request.information.sourceRef.kind = 'authenticated-communication';
    request.conversation = { kind: 'direct' };
    request.scheduleRequestTime = '2026-11-29T02:00:00Z';
    const args = { frequency: 'weekly', timeZone: 'Asia/Shanghai', timeOfDay: '09:00', weekday: 1, instruction: '整理本周待办' };
    let saved: string | undefined;
    const run = vi.fn<CoordinatorService['run']>(async turn => {
      if (saved) return result(saved);
      expect((turn.prompt as RoutingInput).scheduleRequestTime).toBe(request.scheduleRequestTime);
      const tool = turn.tools.find(item => item.name === 'schedule_recurring')!;
      await expect(tool.execute({ ...args, timeZone: 'Invalid/Zone' })).rejects.toThrow();
      expect(turn.toolDecision?.()).toBeUndefined();
      expect(await tool.execute(args)).toMatchObject({ prepared: true, nextOccurrence: '2026-11-30T01:00:00.000Z' });
      saved = turn.toolDecision!()!;
      turn.validateOutput!(saved);
      return result(saved);
    });
    const model = ports(run).decision;
    const invoke = () => kind === 'routing' ? model.decide(request, tools('owner')) :
      model.delivery!({ ...request, task: { id: 'task', threadId: 'thread', goal: 'previous work',
        requesterId: 'owner', status: 'active', allowedInputPeers: [] } }, tools('owner')).then(out => out.conversationAnswer);
    const expected = { action: 'schedule_recurring', instruction: args.instruction,
      schedule: { frequency: 'weekly', timeZone: 'Asia/Shanghai', timeOfDay: '09:00', weekday: 1 } };
    expect(await invoke()).toMatchObject(expected);
    expect(await invoke()).toMatchObject(expected);
  });
  it('disallows a schedule claimed only in model text and hides the tool outside the verified owner channel', async () => {
    let calls = 0;
    const model = ports(async turn => {
      const names = turn.tools.map(tool => tool.name);
      if (calls++ === 0) expect(names).toContain('schedule_recurring');
      else expect(names).not.toContain('schedule_recurring');
      const text = '{"action":"schedule_recurring","instruction":"归档","reason":"已设置"}';
      turn.validateOutput?.(text);
      return result(text);
    }).decision;
    const request = input();
    request.information.sourceRef.kind = 'authenticated-communication';
    request.conversation = { kind: 'direct' };
    request.scheduleRequestTime = request.information.createdAt;
    await expect(model.decide(request, tools('owner'))).rejects.toThrow('schedule_recurring tool');
    await expect(model.decide({ ...request, scheduleRequestTime: undefined }, tools('owner'))).rejects.toThrow();
    await expect(model.decide({ ...input('other', 'friend'), conversation: { kind: 'direct' },
      scheduleRequestTime: request.scheduleRequestTime }, tools('friend'))).rejects.toThrow();
  });
  it('keeps public group discussion in its existing shared session with no retrieval tools', async () => {
    const run = vi.fn<CoordinatorService['run']>(async () => result('{"action":"reply","reason":"有人向管家问好","text":"你好呀！"}'));
    const model = ports(run);
    for (const actor of ['one', 'two']) {
      const message = input(actor, actor);
      message.information.location = { kind: 'group', id: 'qq-room', audienceIds: [actor, 'qq-room'], targetIds: ['x1'] };
      const group = { mentionedSelf: true, repliedToSelf: false, senderName: actor };
      expect(await model.decision.decide({ ...message, conversation: { kind: 'group', group } }, tools(actor))).toEqual({
        action: 'reply', reason: '有人向管家问好', text: '你好呀！',
      });
    }
    for (const [turn] of run.mock.calls) {
      expect(turn.scopeKey).toBe('group-conversation:qq-room');
      expect(turn.currentFingerprint?.()).toBe(turn.scopeKey);
      expect(turn.tools).toEqual([]);
      expect(turn.prompt).toMatchObject({ conversation: { kind: 'group', group: { mentionedSelf: true } } });
      const instruction = (turn.prompt as { formatReminder: string }).formatReminder;
      for (const action of ['reply', 'silent', 'new', 'attach'])
        expect(instruction).toContain('{"action":"' + action + '"');
      expect(turn.systemPrompt).toContain('你自己用 reply');
      expect(turn.systemPrompt).not.toContain('简短答复、明确的小修改');
    }
  });
  it('keeps external private chat separate from internal work turns while reusing the same conversation across routing and delivery', async () => {
    const run = vi.fn<CoordinatorService['run']>(async () => result('{"action":"silent","reason":"conversation ended"}'));
    const model = ports(run);
    const message = { ...input('one', 'contact'), conversation: { kind: 'direct' as const } };
    expect((await model.decision.decide(message, tools('contact'))).action).toBe('silent');
    expect(await model.decision.delivery!({
      ...message, task: { id: 'known', status: 'running', threadId: 'thread-one', requesterId: 'contact', allowedInputPeers: [], goal: 'accepted work' }
    }, tools('contact'))).toEqual({ conversationAnswer: { action: 'silent', reason: 'conversation ended' } });
    for (const [turn] of run.mock.calls) {
      expect(turn.scopeKey).toBe('human-conversation:provided-scope:contact');
      expect(turn.tools).toEqual([]);
    }
  });
  it('asks for a missing new-task complexity once in the same routing session and accepts a committed legacy result on replay', async () => {
    const oldText = '{"action":"new","reason":"Independent work"}';
    let replay = false;
    const run = vi.fn<CoordinatorService['run']>(async turn => {
      if (replay) return result(oldText);
      const text = (turn.prompt as RoutingInput).correction
        ? '{"action":"new","complexity":"complex","reason":"Multiple systems need verification"}' : oldText;
      turn.validateOutput!(text);
      return result(text);
    });
    let next = 0;
    const model = ports(run);
    const service = new DecisionService({ model: model.decision, ids: { next: () => String(++next) },
      identity: { ownerId: 'owner', agentId: 'assistant' }, memory: { recall: vi.fn() },
      context: { read: vi.fn(), query: vi.fn() } });
    await expect(service.propose(input().information, [], {
      id: 'scope', actorId: 'owner', revision: 1, readScopes: [], writeScopes: [], allowedPeers: [],
      allowedAudience: [], allowedNodes: [], allowExternal: false, allowMemory: false, allowRetention: false,
    })).resolves.toMatchObject({ action: 'new', complexity: 'complex' });
    expect(run.mock.calls.map(([turn]) => turn.scopeKey)).toEqual(['provided-scope:owner', 'provided-scope:owner']);
    expect(run.mock.calls[1]![0].prompt).toMatchObject({ currentOperation: 'routing',
      correction: { code: 'INVALID_ROUTING_PROPOSAL', message: expect.stringContaining('complexity') } });
    replay = true;
    await expect(model.decision.decide(input(), tools('owner'))).resolves.toEqual({ action: 'new', reason: 'Independent work' });
  });
  it('corrects a cached malformed turn with a new durable key while retaining the persistent Session scope', async () => {
    const cache = new Map<string, ReturnType<typeof result>>();
    const run = vi.fn<CoordinatorService['run']>(async (turn) => {
      const cached = cache.get(turn.key);
      if (cached) return cached;
      const prompt = turn.prompt as RoutingInput;
      const value = prompt.correction
        ? result('{"action":"attach","taskId":"remembered-task","reason":"Corrected existing work"}')
        : result('{"action":"attach","reason":"Existing work but omitted the ID"}');
      cache.set(turn.key, value);
      return value;
    });
    const model = ports(run);
    let seq = 0;
    const service = new DecisionService({
      model: model.decision,
      ids: { next: () => `routing-context-${++seq}` },
      identity: { agentId: 'x1', ownerId: 'owner' },
      context: { read: vi.fn(), query: vi.fn() },
      memory: { recall: vi.fn() },
      taskHistory: {
        query: vi.fn(),
        readHistory: async () => ({
          task: {
            id: 'remembered-task',
            requesterId: 'owner',
            goal: 'Welcome text',
            status: 'completed',
            threadId: 'prior',
            allowedInputPeers: [],
          },
          attachable: true,
          section: 'overview',
          entries: [],
          offset: 0,
          limit: 1,
          total: 0,
          reference: {
            id: 'program-check',
            operation: 'read',
            taskIds: ['remembered-task'],
            at: 'now',
            offset: 0,
            limit: 1,
          },
        }),
      },
    });
    expect(
      await service.propose(input().information, [], {
        id: 'owner',
        actorId: 'owner',
        revision: 1,
        readScopes: [],
        writeScopes: [],
        allowedPeers: [],
        allowedAudience: [],
        allowedNodes: ['host'],
        allowExternal: false,
        allowMemory: false,
        allowRetention: false,
      }),
    ).toMatchObject({ action: 'attach', taskId: 'remembered-task' });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.map(([turn]) => turn.key)).toEqual([
      'routing:routing-context-1',
      'routing:routing-context-2:correction',
    ]);
    expect(run.mock.calls.map(([turn]) => turn.scopeKey)).toEqual([
      'provided-scope:owner',
      'provided-scope:owner',
    ]);
    expect((run.mock.calls[1]![0].prompt as RoutingInput).correction).toMatchObject({
      code: 'ATTACH_TARGET_REQUIRED',
      previousProposal: { action: 'attach', reason: 'Existing work but omitted the ID' },
    });
    expect(native.start).not.toHaveBeenCalled();
  });

  it('exposes an incomplete attach as a correctable contract error rather than a valid routing proposal', async () => {
    const model = ports(async () =>
      result('{"action":"attach","reason":"Use the remembered existing task"}'),
    );
    await expect(model.decision.decide(input(), tools('current'))).rejects.toMatchObject({
      code: 'ATTACH_TARGET_REQUIRED',
      previousProposal: { action: 'attach', reason: 'Use the remembered existing task' },
    });
  });

  it('delegates routing to the coordinator with the supplied scope and per-context durable key', async () => {
    const run = vi.fn<CoordinatorService['run']>(async () =>
      result('```json\n{"action":"new","complexity":"ordinary","reason":"Original work"}\n```'),
    );
    const model = ports(run);
    const request = input();
    expect(await model.decision.decide(request, tools('owner-current'))).toEqual({
      action: 'new',
      complexity: 'ordinary',
      reason: 'Original work',
    });
    const turn = run.mock.calls[0]![0];
    expect(turn).toMatchObject({
      scopeKey: 'provided-scope:owner',
      fingerprint: 'context-v1',
      key: 'routing:context-one',
      kind: 'routing',
      prompt: request,
    });
    expect(turn.systemPrompt).toContain('受主人委托持续协调工作');
    expect(turn.systemPrompt).toContain('完整 taskId');
    expect(turn.systemPrompt).not.toContain('只裁决眼前这一次原生操作');
    expect(turn.tools.map((tool) => tool.name)).toEqual([
      'find_tasks',
      'read_task_history',
      'read_context',
      'query_context',
      'recall_context',
    ]);
    expect(turn.currentFingerprint()).toBe('context-v1');
    expect(native.start).not.toHaveBeenCalled();
  });

  it('rebuilds every read-tool closure for its own caller instead of reusing prior turn capabilities', async () => {
    const turns: Turn[] = [];
    const model = ports(async (turn) => {
      turns.push(turn);
      return result();
    });
    const first = tools('owner-turn'),
      second = tools('peer-turn');
    await model.decision.decide(input('owner', 'owner'), first);
    await model.decision.decide(input('peer', 'peer'), second);
    expect(turns.map((turn) => turn.scopeKey)).toEqual(['provided-scope:owner', 'provided-scope:peer']);
    expect(turns[0]!.tools).not.toBe(turns[1]!.tools);
    await turns[0]!.tools.find((tool) => tool.name === 'find_tasks')!.execute({ query: 'owner search' });
    await turns[1]!.tools.find((tool) => tool.name === 'find_tasks')!.execute({ query: 'peer search' });
    await turns[1]!.tools
      .find((tool) => tool.name === 'recall_context')!
      .execute({ query: 'peer background' });
    expect(first.findTasks).toHaveBeenCalledExactlyOnceWith('owner search');
    expect(second.findTasks).toHaveBeenCalledExactlyOnceWith('peer search');
    expect(first.recall).not.toHaveBeenCalled();
    expect(second.recall).toHaveBeenCalledWith(
      'peer background',
      'Router task attribution and proactive assessment',
    );
  });

  it('provides a live context-fingerprint check and propagates rejection without falling back to a fresh session', async () => {
    let fingerprint = 'context-v1';
    const model = ports(
      async (turn) => {
        expect(turn.fingerprint).toBe('context-v1');
        fingerprint = 'context-v2';
        expect(turn.currentFingerprint()).toBe('context-v2');
        throw new Error('Coordinator context became stale');
      },
      () => fingerprint,
    );
    await expect(model.decision.decide(input(), tools('current'))).rejects.toThrow('context became stale');
    expect(native.start).not.toHaveBeenCalled();
  });

  it.each(['not JSON', '{"action":"send_direct_reply","reason":"Bypass Worker"}'])(
    'keeps existing JSON/schema validation for persistent output: %s',
    async (text) => {
      const model = ports(async () => result(text));
      await expect(model.decision.decide(input(), tools('current'))).rejects.toThrow();
      expect(native.start).not.toHaveBeenCalled();
    },
  );

  it('preserves the temporary Pi path when persistence is not configured', async () => {
    const dispose = vi.fn(async () => {});
    native.start.mockResolvedValue({
      completion: Promise.resolve({
        status: 'completed',
        text: '{"action":"new","complexity":"complex","reason":"Temporary compatible path"}',
      }),
      dispose,
      stop: vi.fn(),
    });
    const model = new PiModelPorts(config, { next: () => 'temporary-test' });
    const request = input();
    expect(await model.decision.decide(request, tools('current'))).toEqual({
      action: 'new',
      complexity: 'complex',
      reason: 'Temporary compatible path',
    });
    expect(native.start).toHaveBeenCalledOnce();
    expect(native.start.mock.calls[0]![0]).toMatchObject({
      taskId: 'decision-temporary-test',
      assignmentId: 'temporary-test',
    });
    expect(JSON.parse(native.start.mock.calls[0]![0].prompt)).toMatchObject({
      ...request, currentOperation: 'routing', formatReminder: expect.stringContaining('complexity'),
    });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('selects timing in the same persistent coordinator with a fixed Task and fresh read tools', async () => {
    const run = vi.fn<CoordinatorService['run']>(async () =>
      result(
        '{"timing":"steer","reason":"The sender wants the parts held together","resultDelivery":"together","workerInstruction":"Prepare one complete notice."}',
      ),
    );
    const model = ports(run);
    const request = input();
    const task = {
      id: 'fixed-task',
      requesterId: 'owner',
      goal: 'Existing work',
      status: 'running',
      threadId: 'prior',
      allowedInputPeers: [],
    };
    const resultIntent = await model.decision.delivery!(
      { information: request.information, task, contextId: request.contextId },
      tools('current'),
    );
    expect(resultIntent).toMatchObject({
      timing: 'steer',
      wake: true,
      source: 'router',
      resultDelivery: 'together',
      workerInstruction: 'Prepare one complete notice.',
    });
    expect(run.mock.calls[0]![0]).toMatchObject({
      scopeKey: 'provided-scope:owner',
      key: 'delivery:context-one',
      kind: 'routing',
      prompt: {
        task,
        currentOperation: 'delivery',
        responseSchema: expect.objectContaining({ required: ['timing', 'reason'] }),
      },
    });
    const { systemPrompt } = run.mock.calls[0]![0];
    expect(systemPrompt).toContain('受主人委托持续协调工作');
    expect(systemPrompt).toContain('当前工作已经归属指定 Task');
    expect(systemPrompt).toContain('workerInstruction');
    expect(systemPrompt).not.toContain('完整 taskId');
    expect(native.start).not.toHaveBeenCalled();
  });

  it('returns an ownership and delivery proposal together from a single persistent round', async () => {
    const run = vi.fn<CoordinatorService['run']>(async () =>
      result(
        '{"action":"attach","taskId":"task","reason":"Send each as it finishes","resultDelivery":"independent","deliveryIntent":{"timing":"followup","reason":"Wait until the current turn finishes"},"workerInstruction":"Prepare a second notice for the volunteers."}',
      ),
    );
    const model = ports(run);
    expect(await model.decision.decide(input(), tools('current'))).toMatchObject({
      action: 'attach',
      deliveryIntent: { timing: 'followup', wake: true, source: 'router' },
      resultDelivery: 'independent',
      workerInstruction: 'Prepare a second notice for the volunteers.',
    });
    expect(run).toHaveBeenCalledOnce();
  });
});
