import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  NativeInputReceipt,
  WorkerHandle,
  WorkerReport,
  WorkerStart,
} from '../../src/adapters/harness/types.js';
import type {
  ExecutionInput,
  AssignmentExecutionSpec,
  WorkerBridge,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';
import { NativeWorkerGateway } from '../../src/runtime/adapters/execution/native-worker-gateway.js';
import type { NativeWorkController } from '../../src/runtime/adapters/execution/native-worker-port.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { renderInputContent } from '../../src/adapters/harness/input-content.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(harness: 'pi' | 'dsh', inputs: ExecutionInput[], title?: string) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-report-closure-'));
  cleanup.push(async () => {
    const target = await realpath(root),
      base = await realpath(tmpdir());
    const path = relative(base, target);
    if (!path || isAbsolute(path) || path.startsWith('..') || !path.startsWith('x-agent-report-closure-'))
      throw Error('Unsafe report closure fixture cleanup');
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  let start!: WorkerStart;
  let finish!: (value: WorkerReport) => void;
  const receipts: NativeInputReceipt[] = [];
  const bridge: WorkerBridge = {
    checkActive: async () => true,
    requestMemory: async () => [],
    proposeLearning: async () => ({ id: 'candidate', state: 'candidate' }),
    delegate: async () => ({ id: 'dependency', state: 'requested' }),
    handbackInput: async () => ({ state: 'returned' }),
  };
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
      throw Error('No managed work');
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
      start: async (value) => {
        start = value;
        const completion = new Promise<WorkerReport>((resolve) => {
          finish = resolve;
        });
        const handle: WorkerHandle = {
          sessionRef: 'closure-session',
          completion,
          inputReceipts: () => receipts,
          stop: async () => {
            finish({ status: 'stopped', text: 'Stopped', sessionRef: 'closure-session' });
          },
          dispose: () => {},
          addInput: async () => ({ delivery: 'queued' }),
        };
        return handle;
      },
    }),
  });
  cleanup.push(async () => {
    finish({ status: 'stopped', text: 'Stopped', sessionRef: 'closure-session' });
    await gateway.close();
  });
  const spec: AssignmentExecutionSpec = {
    taskId: 'task',
    workerId: 'worker',
    assignmentId: 'assignment',
    epoch: 2,
    placement: { nodeId: 'edge', harness },
    modelProfileId: 'default',
    title,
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
    const value = start.tools!.find((tool) => tool.name === name);
    if (!value) throw Error('Missing tool ' + name);
    return value;
  };
  const read = async (inputId: string, stage: 'read' | 'queued' = 'read') => {
    const receipt: NativeInputReceipt = {
      id: `${inputId}:${stage}`,
      inputId,
      taskId: spec.taskId,
      assignmentId: spec.assignmentId,
      sessionRef: 'closure-session',
      nativeMessageId: `message:${inputId}`,
      stage,
      ...(stage === 'read' ? { nativeEntryId: `entry:${inputId}`, evidence: 'native_history' as const } : {}),
      at: new Date().toISOString(),
    };
    receipts.push(receipt);
    await start.onInputReceipt?.(receipt);
  };
  const settle = async (current = spec) => {
    finish({ status: 'completed', text: 'Bookkeeping complete', sessionRef: 'closure-session' });
    for (let i = 0; i < 50; i++) {
      const observation = await gateway.observe(current.assignmentId, current.placement);
      if (observation.report) return observation.report;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw Error('Report closure fixture did not settle');
  };
  return { root, gateway, spec, tool, read, settle, start: () => start };
}

describe.each(['pi', 'dsh'] as const)('%s Worker result closure receipt', (harness) => {
  it('rejects explicit coverage for work that is supplied but still only queued', async () => {
    const f = await fixture(harness, [
      { id: 'read', text: 'Current work.' },
      { id: 'queued', text: 'A future message not yet read.' },
    ]);
    await f.read('read');
    await f.read('queued', 'queued');
    await expect(
      f
        .tool('report')
        .execute({ state: 'ready', text: 'A future message is done.', handledInputIds: ['queued'] }),
    ).rejects.toThrow('not actually read');
    await f.tool('report').execute({ state: 'ready', text: 'Only the current work is done.' });
    expect((await f.settle()).handledInputIds).toEqual(['read']);
  });

  it('accepts explicit coverage proven by the same retained Session even when the read belongs to an older Assignment', async () => {
    const f = await fixture(harness, [{ id: 'original', text: 'An original request.' }]);
    await f.read('original');
    const first = await f.settle();
    const resumed: AssignmentExecutionSpec = {
      ...f.spec,
      assignmentId: 'resumed-assignment',
      epoch: f.spec.epoch + 1,
      session: first.session,
    };
    await f.gateway.start(resumed);
    const receipt = await f.tool('report').execute({
      state: 'ready',
      text: 'The original request has now been completed.',
      handledInputIds: ['original'],
    });
    expect(receipt).toEqual({ recorded: true });
    const final = await f.settle(resumed);
    expect(final.handledInputIds).toEqual(['original']);
    expect(final.inputs ?? []).toEqual([]);
  });

  it('anchors a reassigned input to the actual current Task without rewriting its source text or blocking genuine handback', async () => {
    const original =
      'I sent this to the wrong place: this is not a book-club agenda addition. Please give the welcome-message owner this change: make it one English sentence.';
    const f = await fixture(
      harness,
      [{ id: 'misaddressed', text: original, role: 'work', routeRevision: 2 }],
      'New colleague welcome',
    );
    const snapshot = await f.gateway.observe(f.spec.assignmentId, f.spec.placement);
    expect(snapshot.state).toBe('running');
    expect(f.start().tools?.some((tool) => tool.name.endsWith('list_inputs'))).toBe(false);
    const supplied = f.start().initialInputs![0]!;
    const visible = renderInputContent(supplied.text, { ...supplied, inputId: supplied.id });
    expect(visible).toContain('"inputId":"misaddressed"');
    expect(visible).toContain('already reassigned');
    expect(supplied.text).toBe(original);
    expect(f.start().prompt).toBe('');
    expect(f.start().startContext).toMatchObject({ taskId: f.spec.taskId, title: 'New colleague welcome' });
    expect(f.start().startContext).not.toHaveProperty('currentRequest');
    expect(f.start().startContext).not.toHaveProperty('goal');
    expect(JSON.stringify(f.start().startContext)).not.toContain(original);
    expect(f.start().systemPrompt).toContain('Judge reassigned input by the work you now own');
    await f.read('misaddressed');
    const handback = await f.tool('input_handback').execute({
      inputId: 'misaddressed',
      reason: 'The remaining substantive requirement is genuinely outside this Task.',
    });
    expect(handback).toMatchObject({ recorded: true, responsibility: { transferred: 'whole_input' } });
  });

  it('acknowledges the same ready invocation once and rejects a different submission for its sealed Assignment', async () => {
    const f = await fixture(harness, [
      { id: 'original', text: 'Confirm once I provide the code.' },
      { id: 'answer', text: 'The code is 7319.' },
    ]);
    await f.read('original');
    await f.read('answer');
    const text = 'The supplied code is 7319; the requested confirmation is complete.';
    const first = await f
      .tool('report')
      .execute({ state: 'ready', text, handledInputIds: ['answer'] }, undefined, {
        toolCallId: 'submitted-answer',
      });
    expect(first).toEqual({ recorded: true });
    const reportTool = f.tool('report');
    expect(
      await reportTool.execute({ state: 'ready', text, handledInputIds: ['answer'] }, undefined, {
        toolCallId: 'submitted-answer',
      }),
    ).toEqual({ recorded: true });
    await expect(
      reportTool.execute({ state: 'ready', text: 'Changed after acceptance' }, undefined, {
        toolCallId: 'submitted-answer',
      }),
    ).rejects.toThrow(/changed its submitted reply/);
    await expect(
      reportTool.execute({ state: 'ready', text }, undefined, { toolCallId: 'confirmed-original' }),
    ).rejects.toThrow(/already has a ready result/);
    const report = await f.settle();
    expect(report.assignmentId).toBe(f.spec.assignmentId);
    expect(report.handledInputIds).toEqual(['answer']);
    expect(report.text).toBe(text);
    const replies = (await f.gateway.observe(f.spec.assignmentId, f.spec.placement)).events
      .filter((event) => event.type === 'reply')
      .map((event) => event.report);
    expect(replies).toMatchObject([
      { readyReported: true, replyId: 'submitted-answer', text, handledInputIds: ['answer'] },
    ]);
  });

  it('accepts two distinct ready calls for successively read inputs in one assignment and retains both on retry', async () => {
    const f = await fixture(harness, [
      { id: 'draft', text: 'Write the weekly report.' },
      { id: 'revision', text: 'Reorganize it into two sections.' },
    ]);
    const report = f.tool('report');
    const first = { state: 'ready', text: 'First weekly report' };
    await f.read('draft');
    await report.execute(first, undefined, { toolCallId: 'draft-reply' });
    await f.read('revision');
    await report.execute({ state: 'ready', text: 'Revised report with two sections' }, undefined, { toolCallId: 'revision-reply' });
    await report.execute(first, undefined, { toolCallId: 'draft-reply' });
    expect(await f.settle()).toMatchObject({ replyId: 'revision-reply', handledInputIds: ['revision'] });
    const observed = await f.gateway.observe(f.spec.assignmentId, f.spec.placement);
    expect(observed.events.filter(event => event.type === 'reply').map(event => [event.report?.replyId, event.report?.handledInputIds]))
      .toEqual([['draft-reply', ['draft']], ['revision-reply', ['revision']]]);
  });

  it('keeps a deliberate partial result partial rather than completing other read work', async () => {
    const f = await fixture(harness, [
      { id: 'weekly', text: 'Write the weekly report.' },
      { id: 'invoice', text: 'Check the invoice.' },
    ]);
    await f.read('weekly');
    await f.read('invoice');
    const receipt = await f.tool('report').execute({
      state: 'ready',
      text: 'The weekly report is ready. The invoice still needs investigation.',
      handledInputIds: ['weekly'],
    });
    expect(receipt).toEqual({ recorded: true });
    expect((await f.settle()).handledInputIds).toEqual(['weekly']);
  });

  it('excludes reference, wholly returned and merely queued inputs from automatic ready coverage', async () => {
    const f = await fixture(harness, [
      { id: 'original', text: 'Complete the current work.' },
      { id: 'answer', text: 'A needed detail.' },
      { id: 'context', text: 'Private reference material', role: 'reference' },
      { id: 'other', text: 'An unrelated request.' },
      { id: 'queued', text: 'A future question.' },
    ]);
    for (const id of ['original', 'answer', 'context', 'other']) await f.read(id);
    await f.read('queued', 'queued');
    await f.tool('input_handback').execute({ inputId: 'other', reason: 'Another responsibility' });
    const receipt = await f.tool('report').execute({ state: 'ready', text: 'Current answer.' });
    expect(receipt).toEqual({ recorded: true });
    expect((await f.settle()).handledInputIds).toEqual(['original', 'answer']);
  });

  it('keeps the retained part of a partial handback for a subsequent Assignment', async () => {
    const original = 'A'.repeat(900) + ' Arrange a meeting.';
    const f = await fixture(harness, [
      { id: 'mixed', text: original },
      { id: 'answer', text: 'The latest detail.' },
    ]);
    await f.read('mixed');
    await f.read('answer');
    await f.tool('input_handback').execute({
      inputId: 'mixed',
      reason: 'The meeting belongs elsewhere',
      remainderText: 'Arrange a meeting.',
    });
    const receipt = await f
      .tool('report')
      .execute({ state: 'ready', text: 'Partial report.', handledInputIds: ['answer'] });
    expect(receipt).toEqual({ recorded: true });
    const first = await f.settle();
    expect(first.handledInputIds).toEqual(['answer']);
    const resumed: AssignmentExecutionSpec = {
      ...f.spec,
      assignmentId: 'dispatch-retained',
      epoch: f.spec.epoch + 1,
      session: first.session,
      inputs: [
        {
          id: 'mixed',
          text: original,
          returnedRemainder: {
            text: 'Arrange a meeting.',
            reason: 'The meeting belongs elsewhere',
          },
        },
      ],
    };
    await f.gateway.start(resumed);
    expect(f.start().initialInputs).toEqual(resumed.inputs);
    const corrected = await f
      .tool('report')
      .execute({ state: 'ready', text: 'The retained work is complete.' });
    expect(corrected).toEqual({ recorded: true });
    expect((await f.settle(resumed)).handledInputIds).toEqual(['mixed']);
  });
});

describe('Worker report closure and completed Task input history', () => {
  it('uses the actual execution projection so a completed greeting is reference, not missing work in a followup report', async () => {
    const source = await fixture('pi', []);
    const specs: AssignmentExecutionSpec[] = [];
    const observations = new Map<string, WorkerObservation>();
    const worker: WorkerGateway = {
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
        specs.push(spec);
        observations.set(spec.assignmentId, {
          assignmentId: spec.assignmentId,
          state: 'result',
          events: [],
          observedAt: new Date().toISOString(),
          report: {
            assignmentId: spec.assignmentId,
            epoch: spec.epoch,
            outcome: 'result',
            text: specs.length === 1 ? 'Hello back.' : 'I run on the configured execution node.',
            artifacts: [],
            handledInputIds: spec.inputs.filter((i) => i.role !== 'reference').map((i) => i.id),
          },
        });
        return {
          commandId: spec.assignmentId,
          assignmentId: spec.assignmentId,
          stage: 'confirmed',
          scope: 'local_assignment',
        };
      },
      observe: async (id) => observations.get(id)!,
      deliverInput: async (id) => ({
        commandId: id,
        assignmentId: id,
        stage: 'delivered',
        scope: 'local_assignment',
      }),
      requestStop: async (id) => ({
        commandId: id,
        assignmentId: id,
        stage: 'confirmed',
        scope: 'local_assignment',
      }),
      detach: async (id) => ({
        commandId: id,
        assignmentId: id,
        stage: 'confirmed',
        scope: 'local_tracking',
      }),
    };
    const runtime = await createRuntime(
      runtimeConfig({
        X_AGENT_ID: 'report-history-' + randomUUID(),
        X_AGENT_OWNER_ID: 'owner',
        X_AGENT_TOKEN: 'isolated-worker-report-history',
        X_AGENT_NEXT_DATA_DIR: join(source.root, 'state'),
        X_AGENT_ACTIVATION_DIR: join(source.root, 'activation'),
        X_AGENT_READ_ROOT: join(source.root, 'inbox'),
      }),
      {
        decision: { decide: async () => ({ action: 'new', reason: 'Controlled history fixture' }) },
        reviewReply: async input => input.text,
        worker: () => worker,
      },
    );
    cleanup.push(() => runtime.api.close());
    const task = runtime.api.createTask({ text: 'Hello.', sourceId: 'hello', threadId: 'conversation' }) as {
      id: string;
    };
    for (let i = 0; i < 6; i++) await runtime.api.tick();
    expect(runtime.services.tasks.get(task.id).status).toBe('completed');
    await runtime.api.receive({
      text: 'Where are you running?',
      sourceId: 'where',
      taskId: task.id,
      threadId: 'conversation',
    });
    for (let i = 0; i < 6; i++) await runtime.api.tick();
    expect(specs).toHaveLength(2);
    expect(runtime.services.tasks.inputs(task.id)[0]?.disposition).toBe('handled');
    expect(specs[1]!.inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: 'Hello.', role: 'reference' }),
        expect.objectContaining({ text: 'Where are you running?', role: 'work' }),
      ]),
    );

    const native = await fixture('pi', specs[1]!.inputs);
    for (const input of native.spec.inputs) await native.read(input.id);
    const current = native.spec.inputs.find((i) => i.role === 'work')!;
    const receipt = await native.tool('report').execute({
      state: 'ready',
      text: 'I run on the configured execution node.',
      handledInputIds: [current.id],
    });
    expect(receipt).toEqual({ recorded: true });
    expect(await native.settle()).toMatchObject({
      text: 'I run on the configured execution node.',
      handledInputIds: [current.id],
    });
  });
});
