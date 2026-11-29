import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkerReport, WorkerStart } from '../../src/adapters/harness/types.js';
import type {
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';
import { PiWorkerGateway } from '../../src/runtime/adapters/execution/pi-gateway.js';
import { DshWorkerGateway } from '../../src/runtime/adapters/execution/dsh-gateway.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(harness: 'pi' | 'dsh') {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-worker-text-'));
  cleanups.push(async () => {
    const target = await realpath(root);
    const scoped = relative(await realpath(tmpdir()), target);
    if (!scoped.startsWith('x-agent-worker-text-') || isAbsolute(scoped) || scoped.startsWith('..'))
      throw new Error('Unexpected worker-text fixture cleanup');
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const starts = new Map<string, { input: WorkerStart; finish(text: string): void }>();
  const sessionRef = join(root, 'native-session');
  const common = {
    nodeId: 'host',
    dataDir: root,
    resources: {},
    artifactRoot: join(root, 'artifacts'),
    agentProfiles: { default: { id: 'default', revision: '1' } },
    modelProfiles: { default: { provider: 'fixture', model: 'fixture' } },
    bridge: {
      checkActive: async () => true,
      requestMemory: async () => [],
      proposeLearning: async () => ({ id: 'unused', state: 'pending' }),
      delegate: async () => ({ id: 'unused', state: 'pending' }),
    },
    harnessFactory: () => ({
      start: async (input: WorkerStart) => {
        let complete!: (value: WorkerReport) => void;
        const completion = new Promise<WorkerReport>((resolve) => {
          complete = resolve;
        });
        const finish = (text: string) => complete({ status: 'completed', text, sessionRef });
        starts.set(input.assignmentId, { input, finish });
        return {
          sessionRef,
          completion,
          addInput: async () => ({ delivery: 'queued' as const }),
          stop: async () => complete({ status: 'stopped', text: '', sessionRef }),
          dispose: async () => {},
        };
      },
    }),
  };
  const gateway = harness === 'pi' ? new PiWorkerGateway(common) : new DshWorkerGateway(common);
  cleanups.push(() => gateway.close());
  const spec: AssignmentExecutionSpec = {
    taskId: 'conversation-task',
    workerId: 'worker',
    assignmentId: 'a1',
    epoch: 1,
    placement: { harness, nodeId: 'host' },
    modelProfileId: 'default',
    agentProfileId: 'default',
    agentProfileRevision: '1',
    criteria: ['Respond appropriately to the current message'],
    inputs: [{ id: 'hello', text: '你好' }],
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
  return { gateway, spec, starts };
}

async function report(gateway: WorkerGateway, spec: AssignmentExecutionSpec): Promise<WorkerObservation> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const observation = await gateway.observe(spec.assignmentId, spec.placement);
    if (observation.report) return observation;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Worker result did not settle');
}

for (const harness of ['pi', 'dsh'] as const)
  describe(`${harness} Worker results reported ready`, () => {
    it('keeps native text out of business results until the Worker reports ready', async () => {
      const f = await fixture(harness);
      await f.gateway.start(f.spec);
      const native = f.starts.get(f.spec.assignmentId)!;
      expect(native.input.systemPrompt).toContain('including a greeting or revision');
      await native.input.onEvent?.({ type: 'reply', nativeMessageId: 'draft', text: '你好，我在。' });
      native.finish('你好，我在。');
      const observed = await report(f.gateway, f.spec);
      expect(observed.events.filter((event) => event.type === 'reply')).toHaveLength(0);
      expect(observed.report).toMatchObject({ progressOnly: true, unsubmittedText: '你好，我在。' });
      expect(observed.report!.text).not.toContain('你好');
      expect(observed.report!.replyId).toBeUndefined();
      expect(observed.report!.handledInputIds ?? []).toHaveLength(0);
      expect(observed.nativeEffects ?? []).toHaveLength(0);
      // A resumed Session may return the previous reply from its transcript without producing a new reply.
      const resumed = { ...f.spec, assignmentId: 'a2', epoch: 2, session: observed.session };
      await f.gateway.start(resumed);
      f.starts.get(resumed.assignmentId)!.finish('你好，我在。');
      expect((await report(f.gateway, resumed)).report!.unsubmittedText).toBeUndefined();
    });

    it('keeps valid explicit result coverage when only an unknown unread queue receipt arrives', async () => {
      const f = await fixture(harness);
      await f.gateway.start(f.spec);
      const native = f.starts.get(f.spec.assignmentId)!;
      const tool = native.input.tools!.find(
        (item) => item.name === 'report',
      )!;
      await tool.execute({ state: 'ready', text: 'OLD_GREETING_RESULT_481' });
      await native.input.onInputReceipt?.({
        id: 'new-message-queued',
        taskId: f.spec.taskId,
        assignmentId: f.spec.assignmentId,
        sessionRef: join('native', 'fresh-session'),
        inputId: 'followup',
        stage: 'queued',
        nativeMessageId: 'native-followup',
        at: new Date().toISOString(),
      });
      // The receipt names neither a known TaskInput nor a read native message.
      // A completion string alone does not establish a separate finalized reply.
      native.finish('这是针对补充消息的新回答 NEW_REPLY_481。');
      const result = (await report(f.gateway, f.spec)).report!;
      expect(result.text).toBe('OLD_GREETING_RESULT_481');
      expect(result.handledInputIds).not.toContain('followup');
    });

    it('keeps the first answer and accepts the next native turn submitting a separately covered answer', async () => {
      const f = await fixture(harness);
      f.spec.inputs.push({ id: 'followup', text: '你运行在哪里？' });
      const started = await f.gateway.start(f.spec);
      const native = f.starts.get(f.spec.assignmentId)!;
      const receipt = async (inputId: string, stage: 'queued' | 'read' | 'covered') =>
        native.input.onInputReceipt?.({
          id: `${inputId}:${stage}`,
          taskId: f.spec.taskId,
          assignmentId: f.spec.assignmentId,
          sessionRef: started.session!.opaqueRef,
          inputId,
          stage,
          nativeMessageId: `message-${inputId}`,
          ...(stage !== 'queued'
            ? {
                nativeEntryId: `entry-${inputId}`,
                evidence: stage === 'covered' ? ('turn_end' as const) : ('native_history' as const),
              }
            : {}),
          ...(stage === 'covered' ? { coveredByEntryId: 'second-final' } : {}),
          at: new Date().toISOString(),
        });
      await receipt('hello', 'read');
      await receipt('followup', 'queued');
      const tool = native.input.tools!.find(
        (item) => item.name === 'report',
      )!;
      await tool.execute({ state: 'ready', text: '你好，我在。', handledInputIds: ['hello'] });
      await native.input.onEvent?.({ type: 'reply', nativeMessageId: 'first-final', text: '你好，我在。' });
      await receipt('followup', 'read');
      await receipt('followup', 'covered');
      await native.input.onEvent?.({
        type: 'reply',
        nativeMessageId: 'second-final',
        text: 'Unreported intermediate answer',
      });
      await tool.execute({ state: 'ready', text: '我运行在已配置的执行节点上。' });
      native.finish('Incidental native ending');
      const observed = await report(f.gateway, f.spec);
      expect(
        observed.events
          .filter((event) => event.type === 'reply')
          .map((event) => event.report?.handledInputIds),
      ).toEqual([['hello'], ['followup']]);
      expect(observed.report).toMatchObject({
        outcome: 'result',
        text: '我运行在已配置的执行节点上。',
        handledInputIds: ['followup'],
      });
      expect(observed.report!.progressOnly).toBeUndefined();
    });

    it('retains the accepted result and its original coverage when a late native receipt is reconciled', async () => {
      const f = await fixture(harness);
      f.spec.inputs.push({ id: 'followup', text: 'After this answer, address my next question' });
      const started = await f.gateway.start(f.spec);
      const native = f.starts.get(f.spec.assignmentId)!;
      const receipt = async (inputId: string, stage: 'queued' | 'read' | 'covered') =>
        native.input.onInputReceipt?.({
          id: `${inputId}:${stage}`,
          taskId: f.spec.taskId,
          assignmentId: f.spec.assignmentId,
          sessionRef: started.session!.opaqueRef,
          inputId,
          stage,
          nativeMessageId: `message-${inputId}`,
          ...(stage !== 'queued'
            ? {
                nativeEntryId: `entry-${inputId}`,
                evidence: stage === 'covered' ? ('turn_end' as const) : ('native_history' as const),
              }
            : {}),
          ...(stage === 'covered' ? { coveredByEntryId: 'actual-later-assistant-entry' } : {}),
          at: new Date().toISOString(),
        });
      await receipt('hello', 'read');
      await receipt('followup', 'queued');
      await native.input
        .tools!.find((item) => item.name === 'report')!
        .execute({ state: 'ready', text: 'Result before the followup was read' });
      await receipt('followup', 'read');
      await receipt('followup', 'covered');
      native.finish('Current natural answer after consuming the followup');
      const observed = await report(f.gateway, f.spec);
      const submitted = observed.events.filter(event => event.type === 'reply').map(event => event.report);
      expect(submitted).toMatchObject([{
        readyReported: true,
        text: 'Result before the followup was read',
        handledInputIds: ['hello'],
      }]);
      expect(submitted[0]!.replyId).toBeTruthy();
      expect(observed.report).toMatchObject({ progressOnly: true });
      expect(observed.report!.readyReported).toBeUndefined();
    });

    it('does not let passive context invalidate a substantive explicit work result', async () => {
      const f = await fixture(harness);
      f.spec.inputs.push({ id: 'background', text: 'Background only', role: 'reference' });
      const started = await f.gateway.start(f.spec);
      const native = f.starts.get(f.spec.assignmentId)!;
      await native.input
        .tools!.find((item) => item.name === 'report')!
        .execute({ state: 'ready', text: 'Substantive verified result' });
      for (const stage of ['queued', 'read'] as const)
        await native.input.onInputReceipt?.({
          id: `background:${stage}`,
          taskId: f.spec.taskId,
          assignmentId: f.spec.assignmentId,
          sessionRef: started.session!.opaqueRef,
          inputId: 'background',
          stage,
          nativeMessageId: 'message-background',
          ...(stage === 'read'
            ? { nativeEntryId: 'entry-background', evidence: 'native_history' as const }
            : {}),
          delivery: { requestedTiming: 'passive', appliedTiming: 'passive', busy: true, wake: false },
          at: new Date().toISOString(),
        });
      native.finish('An incidental native ending');
      const result = (await report(f.gateway, f.spec)).report!;
      expect(result.text).toBe('Substantive verified result');
      expect(result.handledInputIds).not.toContain('background');
    });

    it('continues the same Session and answers a new question without repeating the earlier greeting', async () => {
      const f = await fixture(harness);
      await f.gateway.start(f.spec);
      const reportName = 'report';
      await f.starts
        .get('a1')!
        .input.tools!.find((tool) => tool.name === reportName)!
        .execute({
          state: 'ready',
          text: '你好，我在。',
        });
      f.starts.get('a1')!.finish('');
      const first = await report(f.gateway, f.spec);
      const next: AssignmentExecutionSpec = {
        ...f.spec,
        assignmentId: 'a2',
        epoch: 2,

        session: first.session,
        inputs: [...f.spec.inputs, { id: 'followup', text: '你运行在哪里？' }],
      };
      await f.gateway.start(next);
      expect(f.starts.get('a2')!.input.sessionRef).toBe(first.session!.opaqueRef);
      await f.starts
        .get('a2')!
        .input.tools!.find((tool) => tool.name === reportName)!
        .execute({
          state: 'ready',
          text: '我运行在本机执行节点。',
        });
      f.starts.get('a2')!.finish('');
      const second = await report(f.gateway, next);
      expect(second.report!.text).toBe('我运行在本机执行节点。');
      expect(second.report!.text).not.toContain('你好');
      expect(second.session!.opaqueRef).toBe(first.session!.opaqueRef);
      expect(first.report!.text).toBe('你好，我在。');
    });
  });
