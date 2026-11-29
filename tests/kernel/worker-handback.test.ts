import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkerHandle,
  WorkerInput,
  NativeInputReceipt,
  WorkerReport,
  WorkerStart,
} from '../../src/adapters/harness/types.js';
import type {
  ExecutionInput,
  AssignmentExecutionSpec,
  WorkerBridge,
} from '../../src/kernel/execution/contracts.js';
import { NativeWorkerGateway } from '../../src/runtime/adapters/execution/native-worker-gateway.js';
import type { NativeWorkController } from '../../src/runtime/adapters/execution/native-worker-port.js';
import { renderInputContent } from '../../src/adapters/harness/input-content.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function fixture(harness: 'pi' | 'dsh', inputs: ExecutionInput[]) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-worker-handback-'));
  cleanup.push(async () => {
    const target = await realpath(root),
      base = await realpath(tmpdir());
    const path = relative(base, target);
    if (!path || isAbsolute(path) || path.startsWith('..') || !path.startsWith('x-agent-worker-handback-'))
      throw new Error('Unsafe Worker handback fixture cleanup');
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  let start!: WorkerStart;
  let finish!: (report: WorkerReport) => void;
  let active = true;
  const durableReceipts: NativeInputReceipt[] = [];
  const delivered: WorkerInput[] = [];
  const bridge: WorkerBridge = {
    checkActive: async () => active,
    requestMemory: async () => [],
    proposeLearning: async () => ({ id: 'learning', state: 'candidate' }),
    delegate: async () => ({ id: 'dependency', state: 'requested' }),
    handbackInput: vi.fn(async () => ({ state: 'returned', informationId: 'host-reroute-fact' })),
  };
  const consume = async (
    input: WorkerInput,
    stage: 'queued' | 'read' = 'read',
    originalAssignmentId?: string,
  ) => {
    const receipt: NativeInputReceipt = {
      id: `${input.id}:${stage}`,
      inputId: input.id,
      taskId: start.taskId,
      assignmentId: originalAssignmentId ?? start.assignmentId,
      sessionRef: 'native-session',
      nativeMessageId: `message:${input.id}`,
      ...(stage === 'read'
        ? { nativeEntryId: `entry:${input.id}`, evidence: 'native_history' as const }
        : {}),
      stage,
      at: new Date().toISOString(),
    };
    const index = durableReceipts.findIndex((value) => value.id === receipt.id);
    if (index < 0) durableReceipts.push(receipt);
    await start.onInputReceipt?.(receipt);
  };
  const stop = vi.fn(async () => {
    finish({ status: 'stopped', text: 'Stopped', sessionRef: 'native-session' });
  });
  const work: NativeWorkController = {
    register: () => {},
    tools: () => [],
    observations: async () => [],
    noteInput: async () => {},
    whenIdle: async () => false,
    awaitingResult: async () => false,
    unsettled: async () => false,
    stopAssignment: async () => true,
    control: async () => {
      throw new Error('No child work');
    },
    close: async () => {},
  };
  const gateway = new NativeWorkerGateway({
    harness,
    nodeId: 'edge',
    dataDir: root,
    resources: {},
    artifactRoot: join(root, 'artifacts'),
    modelProfiles: { default: {} },
    agentProfiles: { default: {} },
    bridge,
    work,
    runtimeFactory: () => ({
      start: async (input) => {
        start = input;
        const completion = new Promise<WorkerReport>((resolve) => {
          finish = resolve;
        });
        const handle: WorkerHandle = {
          sessionRef: 'native-session',
          completion,
          inputReceipts: () => durableReceipts,
          stop,
          dispose: () => {},
          addInput: async () => ({ delivery: 'queued' }),
          deliverInput: async (value) => {
            delivered.push(value);
            await consume(value, 'queued');
            return {
              id: `${value.id}:queued`,
              inputId: value.id,
              taskId: input.taskId,
              assignmentId: input.assignmentId,
              sessionRef: 'native-session',
              nativeMessageId: `message:${value.id}`,
              stage: 'queued',
              at: new Date().toISOString(),
            };
          },
        };
        return handle;
      },
    }),
  });
  cleanup.push(async () => {
    await stop();
    await gateway.close();
  });
  const spec: AssignmentExecutionSpec = {
    taskId: 'task-a',
    workerId: 'worker-a',
    assignmentId: 'assignment-a',
    epoch: 3,
    placement: { nodeId: 'edge', harness },
    modelProfileId: 'default',
    criteria: [],
    inputs,
    memory: [],
    authorization: {
      readResources: [],
      writeResources: [],
      httpOrigins: [],
      allowMemory: false,
      allowLearning: false,
      allowDelegation: false,
      externalPeers: [],
    },
  };
  await gateway.start(spec);
  const tool = (name: string) => {
    const found = start.tools!.find((value) => value.name === name);
    if (!found) throw new Error(`Tool ${name} not registered`);
    return found;
  };
  const settle = async (text = 'The work still assigned here is done', current = spec) => {
    finish({ status: 'completed', text, sessionRef: 'native-session' });
    for (let count = 0; count < 50; count++) {
      const observation = await gateway.observe(current.assignmentId, current.placement);
      if (observation.report) return observation.report;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw new Error('Native fixture did not settle');
  };
  return {
    gateway,
    spec,
    start,
    currentStart: () => start,
    bridge,
    tool,
    consume,
    settle,
    stop,
    delivered,
    setActive: (value: boolean) => {
      active = value;
    },
  };
}

describe.each(['pi', 'dsh'] as const)('%s Worker input responsibility tools', (harness) => {
  it('keeps a queued followup out of auxiliary model tools and the startup context', async () => {
    const f = await fixture(harness, [{ id: 'current', text: 'Prepare the financial summary.' }]);
    await f.consume(f.spec.inputs[0]!);
    const later: ExecutionInput = {
      id: 'colleague-result',
      text: 'Verified colleague result: unique-result-7291.',
      informationId: 'dependency:finance:result:1',
      deliveryIntent: { timing: 'followup', wake: true, reason: 'Use the result after this turn' },
    };
    await f.gateway.deliverInput(f.spec.assignmentId, f.spec.placement, later);
    expect(f.start.tools?.map((tool) => tool.name)).not.toContain('list_inputs');
    expect(f.start.prompt).not.toContain(later.text);
    expect(f.delivered).toEqual([later]);
    const queued = await f.gateway.observe(f.spec.assignmentId, f.spec.placement);
    expect(queued.inputs?.find((receipt) => receipt.inputId === later.id)?.stage).toBe('queued');
    await f.start.onEvent?.({
      type: 'reply',
      nativeMessageId: 'current-stage',
      text: 'Current stage prepared; awaiting the colleague result.',
    });
    const firstReplies = (await f.gateway.observe(f.spec.assignmentId, f.spec.placement)).events.filter(
      (event) => event.type === 'reply',
    );
    expect(firstReplies).toHaveLength(0);
    await f.consume(later);
    await f.tool('report').execute({
      state: 'ready',
      text: 'The final summary incorporates unique-result-7291.',
    });
    const replies = (await f.gateway.observe(f.spec.assignmentId, f.spec.placement)).events.filter(
      (event) => event.type === 'reply',
    );
    expect(replies.map((event) => event.report)).toMatchObject([
      {
        readyReported: true,
        text: 'The final summary incorporates unique-result-7291.',
        handledInputIds: ['current', later.id],
      },
    ]);
    expect(f.delivered).toHaveLength(1);
    expect(await f.settle('')).toMatchObject({
      readyReported: true,
      text: 'The final summary incorporates unique-result-7291.',
      handledInputIds: ['current', later.id],
    });
  });
  it.each([true, false])(
    'uses acknowledged original-Assignment reads from the retained native Session receipt view (retained=%s)',
    async (retained) => {
      const f = await fixture(harness, [
        { id: 'pending', text: 'An earlier read input still pending in business state', routeRevision: 1 },
      ]);
      await f.consume(f.spec.inputs[0]!);
      const originalReport = await f.settle();
      const resumed: AssignmentExecutionSpec = {
        ...f.spec,
        assignmentId: 'next-assignment',
        epoch: 4,
        ...(retained ? { session: originalReport.session } : { session: undefined, sessionGeneration: 2 }),
      };
      await f.gateway.start(resumed);
      // The old Assignment already acknowledged the proof; it is visible in the native inbox but no callback fires now.
      await f.tool('report').execute({ state: 'ready', text: 'Current continuation result' });
      const report = await f.settle('Current continuation result', resumed);
      expect(report.handledInputIds).toEqual(retained ? ['pending'] : []);
      expect(report.inputs ?? []).toEqual([]);
      const old = await f.gateway.observe(f.spec.assignmentId, f.spec.placement);
      expect(old.inputs?.[0]?.assignmentId).toBe(f.spec.assignmentId);
    },
  );

  it('does not broaden an explicit result when a native read acknowledgement arrives afterwards', async () => {
    const f = await fixture(harness, [
      { id: 'first', text: 'First question' },
      { id: 'second', text: 'Second question' },
    ]);
    await f.consume(f.spec.inputs[0]!);
    await f
      .tool('report')
      .execute({ state: 'ready', text: 'Only the first answer', handledInputIds: ['first'] });
    await f.consume(f.spec.inputs[1]!);
    const replies = (await f.gateway.observe(f.spec.assignmentId, f.spec.placement)).events.filter(event => event.type === 'reply');
    expect(replies.map(event => event.report)).toMatchObject([{
      readyReported: true,
      text: 'Only the first answer',
      handledInputIds: ['first'],
    }]);
    expect(await f.settle()).toMatchObject({ progressOnly: true });
  });

  it('preserves the sealed result and its coverage when a late read arrives', async () => {
    const f = await fixture(harness, [
      { id: 'first', text: 'First question' },
      { id: 'second', text: 'Second question' },
    ]);
    await f.consume(f.spec.inputs[0]!);
    await f
      .tool('report')
      .execute({ state: 'ready', text: 'Only the first answer', handledInputIds: ['first'] });
    await f
      .currentStart()
      .onEvent?.({ type: 'reply', nativeMessageId: 'first-final', text: 'Only the first answer' });
    await f.consume(f.spec.inputs[1]!);
    const replies = (await f.gateway.observe(f.spec.assignmentId, f.spec.placement)).events.filter(
      (event) => event.type === 'reply',
    );
    expect(replies.map((event) => event.report)).toMatchObject([
      {
        readyReported: true,
        text: 'Only the first answer',
        handledInputIds: ['first'],
      },
    ]);
    const result = await f.settle('The last completed answer is still the first one.');
    expect(result).toMatchObject({ progressOnly: true });
    expect(result.readyReported).toBeUndefined();
  });

  it('reopens the retained native Session for a late colleague result without repeating previous inputs or replies', async () => {
    const original = { id: 'original', text: 'Wait for finance and summarize.' };
    const result = { id: 'finance', text: 'Verified revenue: 7319.' };
    const f = await fixture(harness, [original]);
    await f.consume(original);
    await f.settle();
    await f.gateway.deliverInput(f.spec.assignmentId, f.spec.placement, result);
    expect(f.currentStart()).toMatchObject({
      assignmentId: f.spec.assignmentId, sessionRef: 'native-session', initialInputs: [result],
    });
    await f.consume(result);
    await f.tool('report').execute({ state: 'ready', text: 'Revenue was 7319.' }, undefined, { toolCallId: 'with-finance' });
    const final = await f.settle();
    expect(final).toMatchObject({ assignmentId: f.spec.assignmentId, replyId: 'with-finance', handledInputIds: [original.id, result.id] });
    const prior = f.currentStart();
    await f.gateway.deliverInput(f.spec.assignmentId, f.spec.placement, result);
    expect(f.currentStart()).toBe(prior);
    const observation = await f.gateway.observe(f.spec.assignmentId, f.spec.placement);
    expect(observation.events.filter(event => event.type === 'started').map(event => event.inputId)).toEqual([undefined, result.id]);
    expect(observation.events.filter(event => event.type === 'reply')).toHaveLength(1);
  });

  it('submits a later input on the next Assignment in the same Session', async () => {
    const f = await fixture(harness, [
      { id: 'first', text: 'First question' },
      { id: 'second', text: 'Second question' },
    ]);
    await f.consume(f.spec.inputs[0]!);
    await f
      .tool('report')
      .execute({ state: 'ready', text: 'The first substantive answer', handledInputIds: ['first'] });
    await f
      .currentStart()
      .onEvent?.({ type: 'reply', nativeMessageId: 'first-final', text: 'Recorded the first answer.' });
    const first = await f.settle();
    const next = {
      ...f.spec,
      assignmentId: 'dispatch-second',
      epoch: f.spec.epoch + 1,
      session: first.session,
      inputs: [f.spec.inputs[1]!],
    };
    await f.gateway.start(next);
    expect(f.currentStart().sessionRef).toBe(first.session?.opaqueRef);
    await f.consume(next.inputs[0]!);
    await f
      .currentStart()
      .onEvent?.({ type: 'reply', nativeMessageId: 'second-final', text: 'The second substantive answer' });
    await f.tool('report').execute({ state: 'ready', text: 'The second substantive answer' }, undefined, {
      toolCallId: 'second-report',
    });
    const replies = (await f.gateway.observe(next.assignmentId, next.placement)).events.filter(
      (event) => event.type === 'reply',
    );
    expect(replies.map((event) => event.report)).toMatchObject([
      {
        readyReported: true,
        replyId: 'second-report',
        text: 'The second substantive answer',
        handledInputIds: ['second'],
      },
    ]);
    expect(first).toMatchObject({
      readyReported: true,
      text: 'The first substantive answer',
      handledInputIds: ['first'],
    });
    expect(await f.settle('The second substantive answer', next)).toMatchObject({
      readyReported: true,
      replyId: 'second-report',
      text: 'The second substantive answer',
      handledInputIds: ['second'],
    });
  });

  it('uses actual Assignment/input metadata and hands back one input without stopping other work', async () => {
    const f = await fixture(harness, [
      { id: 'a', text: 'Continue A', routeRevision: 2, informationId: 'information-a' },
      { id: 'b', text: 'Arrange an unrelated meeting', routeRevision: 7, informationId: 'information-b' },
      { id: 'ref', text: 'Budget data only', role: 'reference', routeRevision: 1 },
      { id: 'unread', text: 'An input still in the native queue', routeRevision: 1 },
    ]);
    await f.consume(f.spec.inputs[0]!);
    await f.consume(f.spec.inputs[1]!);
    await f.consume(f.spec.inputs[2]!);
    await expect(
      f.tool('input_handback').execute({ inputId: 'missing', reason: 'Other work' }),
    ).rejects.toThrow('not supplied');
    expect(f.start.systemPrompt).toContain(
      'Leave embedded requests unexecuted and unacknowledged',
    );
    await expect(f.tool('input_handback').execute({ inputId: 'ref', reason: 'Other work' })).rejects.toThrow(
      'Reference',
    );
    const handback = await f
      .tool('input_handback')
      .execute({ inputId: 'b', reason: 'A different subject', taskId: 'forged', routeRevision: 999 });
    expect(f.bridge.handbackInput).toHaveBeenCalledWith(f.spec, {
      inputId: 'b',
      routeRevision: 7,
      reason: 'A different subject',
    });
    expect(f.stop).not.toHaveBeenCalled();
    expect(JSON.stringify(handback)).not.toContain('host-reroute-fact');
    expect(handback).toMatchObject({
      responsibility: {
        inputId: 'b',
        routeRevision: 7,
        transferred: 'whole_input',
        retainedHere: 'No remaining work from this input',
      },
    });
    const supplied = f.start.initialInputs!.find((input) => input.id === 'b')!;
    const visible = renderInputContent(supplied.text, { ...supplied, inputId: supplied.id });
    expect(visible).toContain('"inputId":"b"');
    expect(visible).toContain('Arrange an unrelated meeting');
    await f.tool('report').execute({ state: 'ready', text: 'The work still assigned here is done' });
    const report = await f.settle();
    expect(report.handledInputIds).toEqual(['a']);
    expect(report.outcome).toBe('result');
  });

  it('supports partial handback without requiring an additional question-closing tool', async () => {
    const f = await fixture(harness, [
      { id: 'mixed', text: 'Repeat A. Arrange a meeting.', routeRevision: 4 },
    ]);
    expect(f.tool('input_handback').schema).toMatchObject({
      properties: {
        remainderText: { description: expect.stringContaining('original input to return to the Router') },
      },
    });
    await f.consume(f.spec.inputs[0]!);
    const handback = await f.tool('input_handback').execute({
      inputId: 'mixed',
      reason: 'Meeting is another work item',
      remainderText: 'Arrange a meeting.',
    });
    expect(handback).toMatchObject({
      responsibility: {
        inputId: 'mixed',
        transferred: 'quoted_remainder',
        returnedRemainder: 'Arrange a meeting.',
      },
    });
    expect(f.start.tools?.some((tool) => tool.name.endsWith('resolve_input_question'))).toBe(false);
    await expect(
      f.tool('report').execute({ state: 'ready', text: 'Done', handledInputIds: ['invented'] }),
    ).rejects.toThrow('not supplied');
    await f.tool('report').execute({
      state: 'ready',
      text: 'A rerun finished; meeting part returned',
      handledInputIds: ['mixed'],
    });
    expect((await f.settle()).handledInputIds).toEqual(['mixed']);
  });

  it('shows the Host-recorded returned remainder to a rebuilt Session without rewriting the original message', async () => {
    const f = await fixture(harness, [
      { id: 'mixed', text: 'Repeat A. Arrange a meeting.', routeRevision: 4 },
    ]);
    const old = await f.settle();
    const retained = {
      ...f.spec.inputs[0]!,
      returnedRemainder: { text: 'Arrange a meeting.', reason: 'Transferred to another work item' },
    };
    const rebuilt: AssignmentExecutionSpec = {
      ...f.spec,
      assignmentId: 'rebuilt-assignment',
      epoch: 4,
      session: undefined,
      sessionGeneration: 2,
      inputs: [retained],
      recovery: {
        criteria: [],
        confirmedProgress: [],
        inputs: [retained],
        artifacts: [],
        unresolvedIssues: [],
        collaborations: [],
        memory: [],
        authorization: f.spec.authorization,
      },
    };
    await f.gateway.start(rebuilt);
    const start = f.currentStart();
    expect(start.sessionRef).toBeUndefined();
    expect(old.session?.contextGeneration).toBe(1);
    expect(start.initialInputs).toEqual([retained]);
    expect(start.prompt).toBe('');
    expect(start.startContext).not.toHaveProperty('priorTransfers');
    expect(start.startContext?.recovery).not.toHaveProperty('goal');
    expect(JSON.stringify(start.startContext)).not.toContain(retained.returnedRemainder.text);
    expect(start.systemPrompt).toContain('Skip any returnedRemainder already transferred');
    expect(start.systemPrompt).toContain('quote the out-of-scope passage verbatim and do the rest');
    const visible = renderInputContent(retained.text, { ...retained, inputId: retained.id });
    expect(visible).toContain('"inputId":"mixed"');
    expect(visible).toContain('"returnedRemainder"');
    expect(visible).toContain('Transferred to another work item');
    await f.settle('Only the retained A work is done', rebuilt);
  });

  it('restores past partial-transfer responsibility in a retained Session without presenting queued work early', async () => {
    const original = { id: 'mixed', text: 'Prepare the weekly report. Arrange a meeting.' };
    const f = await fixture(harness, [original]);
    await f.consume(original);
    const returnedRemainder = {
      text: 'Arrange a meeting.',
      reason: 'The meeting was transferred to the scheduling task',
    };
    await f.tool('input_handback').execute({
      inputId: original.id,
      reason: returnedRemainder.reason,
      remainderText: returnedRemainder.text,
    });
    const prior = await f.settle('The report outline is prepared.');
    const retained = { ...original, returnedRemainder };
    const queued: ExecutionInput = {
      id: 'queued-colleague-result',
      text: 'Unique not-yet-consumed collaborator payload: retained-session-result-83.',
      deliveryIntent: { timing: 'followup', wake: true, reason: 'Continue after the current work' },
    };
    const resumed: AssignmentExecutionSpec = {
      ...f.spec,
      assignmentId: 'retained-assignment',
      epoch: 4,
      session: prior.session,
      inputs: [retained, queued],
      recovery: {
        criteria: [],
        confirmedProgress: [],
        inputs: [retained, queued],
        artifacts: [],
        unresolvedIssues: [],
        collaborations: [],
        memory: [],
        authorization: f.spec.authorization,
      },
    };
    await f.gateway.start(resumed);
    const start = f.currentStart();
    expect(start.sessionRef).toBe(prior.session!.opaqueRef);
    expect(start.prompt).toBe('');
    expect(start.startContext).toMatchObject({
      priorTransfers: [{ inputId: original.id, returnedRemainder }],
    });
    expect(start.startContext).not.toHaveProperty('input_refs');
    expect(start.startContext?.recovery).not.toHaveProperty('goal');
    expect(JSON.stringify(start.startContext)).not.toContain(original.text);
    expect(JSON.stringify(start.startContext)).not.toContain(queued.text);
    expect(start.systemPrompt).toContain('Skip any returnedRemainder already transferred');
    expect(start.initialInputs).toEqual([retained, queued]);
    expect(f.delivered).toEqual([]);
    expect(start.tools?.some((tool) => tool.name.endsWith('list_inputs'))).toBe(false);
    await f.settle('Continuing only the retained report work.', resumed);
  });

  it('restores confirmed progress without inventing a work input for an empty fresh Session', async () => {
    const original = { id: 'original', text: 'Prepare the schedule for the book club.' };
    const f = await fixture(harness, [original]);
    await f.settle();
    const rebuilt = {
      ...f.spec,
      assignmentId: 'rebuild-without-input',
      epoch: f.spec.epoch + 1,
      inputs: [],
      recovery: {
        // An earlier Host may have persisted its task-level goal in this record.
        goal: 'A historic Host-only goal',
        criteria: [],
        confirmedProgress: ['The venue is reserved.'],
        inputs: [],
        artifacts: [],
        unresolvedIssues: [],
        collaborations: [],
        memory: [],
        authorization: f.spec.authorization,
      },
    };
    await f.gateway.start(rebuilt);
    const start = f.currentStart();
    expect(start.sessionRef).toBeUndefined();
    expect(start.initialInputs).toEqual([]);
    expect(start.startContext?.recovery).toEqual({
      confirmedProgress: ['The venue is reserved.'],
    });
    expect(JSON.stringify(start.startContext)).not.toContain(original.text);
    expect(JSON.stringify(start.startContext)).not.toContain('A historic Host-only goal');
    await f.settle('Schedule restored.', rebuilt);
  });

  it('retains live input routing metadata and freezes explicit result coverage before a later input', async () => {
    const f = await fixture(harness, [{ id: 'a', text: 'Hello', routeRevision: 1 }]);
    await f.consume(f.spec.inputs[0]!);
    await f.tool('report').execute({ state: 'ready', text: 'Hello back', handledInputIds: ['a'] });
    // A late read alone is not a declaration that an earlier result answered this new input.
    const late = { id: 'late', text: 'Another work item', routeRevision: 9, informationId: 'late-info' };
    const retained = await f.gateway.deliverInput(f.spec.assignmentId, f.spec.placement, late);
    expect(retained).toMatchObject({ stage: 'delivered' });
    expect(f.delivered).toContainEqual(late);
    await f.consume(late);
    const visible = renderInputContent(late.text, { ...late, inputId: late.id });
    expect(visible).toContain('"inputId":"late"');
    expect(visible).toContain('Another work item');
    await f.tool('input_handback').execute({ inputId: 'late', reason: 'Other work' });
    expect(f.bridge.handbackInput).toHaveBeenCalledWith(f.spec, {
      inputId: 'late',
      routeRevision: 9,
      reason: 'Other work',
    });
    const replies = (await f.gateway.observe(f.spec.assignmentId, f.spec.placement)).events.filter(event => event.type === 'reply');
    expect(replies.map(event => event.report?.handledInputIds)).toEqual([['a']]);
    await f.settle();
  });

  it('lets an idempotent disposition reach application validation after an acknowledgement gap', async () => {
    const f = await fixture(harness, [{ id: 'a', text: 'Unrelated work', routeRevision: 2 }]);
    await f.consume(f.spec.inputs[0]!);
    f.setActive(false);
    await f.start.beforeToolCall?.({
      toolName: 'mcp__x_agent__input_handback',
      toolCallId: 'retry-handback',
      input: {},
    });
    await f.tool('input_handback').execute({ inputId: 'a', reason: 'Another task' });
    expect(f.bridge.handbackInput).toHaveBeenCalledWith(f.spec, {
      inputId: 'a',
      routeRevision: 2,
      reason: 'Another task',
    });
    await expect(
      f.tool('report').execute({ state: 'progress', text: 'Should be blocked' }),
    ).rejects.toThrow();
  });
});
