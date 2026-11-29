import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  NativeInputReceipt,
  WorkerHandle,
  WorkerReport,
  WorkerStart,
} from '../../src/adapters/harness/types.js';
import type { AssignmentExecutionSpec, WorkerBridge } from '../../src/kernel/execution/contracts.js';
import { NativeWorkerGateway } from '../../src/runtime/adapters/execution/native-worker-gateway.js';
import type { NativeWorkController } from '../../src/runtime/adapters/execution/native-worker-port.js';
import { dshManagementPlugin } from '../../src/adapters/harness/dsh-plugin.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(harness: 'pi' | 'dsh') {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-material-lifecycle-'));
  cleanups.push(async () => {
    const target = await realpath(root);
    const scoped = relative(await realpath(tmpdir()), target);
    if (!scoped.startsWith('x-agent-material-lifecycle-') || scoped.startsWith('..') || isAbsolute(scoped))
      throw new Error('Unexpected material lifecycle fixture cleanup');
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  let start!: WorkerStart;
  let finish!: (report: WorkerReport) => void;
  const receipts: NativeInputReceipt[] = [];
  const stop = vi.fn(async () => finish({ status: 'stopped', text: '', sessionRef: 'session' }));
  const bridge: WorkerBridge = {
    checkActive: async () => true,
    requestMemory: async () => [],
    proposeLearning: async () => ({ id: 'learning', state: 'candidate' }),
    delegate: async () => ({ id: 'dependency', state: 'requested' }),
    readArtifact: async (_spec, id) => ({ id, text: 'artifact text', name: id }),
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
      throw Error('No work');
    },
    close: async () => {},
  };
  const gateway = new NativeWorkerGateway({
    harness,
    nodeId: 'node',
    dataDir: root,
    resources: { input: root },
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
          sessionRef: 'session',
          completion,
          stop,
          dispose: () => {},
          inputReceipts: () => receipts,
          addInput: async () => ({ delivery: 'queued' }),
          deliverInput: async (input) => ({
            id: `${input.id}:queued`,
            inputId: input.id,
            taskId: start.taskId,
            assignmentId: start.assignmentId,
            sessionRef: 'session',
            nativeMessageId: `message:${input.id}`,
            stage: 'queued',
            at: new Date().toISOString(),
          }),
        };
        return handle;
      },
    }),
  });
  cleanups.push(async () => {
    finish({ status: 'stopped', text: '', sessionRef: 'session' });
    await gateway.close();
  });
  const spec: AssignmentExecutionSpec = {
    taskId: 'task',
    workerId: 'worker',
    assignmentId: 'assignment',
    epoch: 1,
    placement: { nodeId: 'node', harness },
    modelProfileId: 'default',
    criteria: [],
    inputs: [{ id: 'request', text: 'Ask for the code then confirm it.' }],
    memory: [],
    authorization: {
      readResources: ['input'],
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
    const value = start.tools!.find((item) => item.name === name);
    if (!value) throw Error('Missing tool ' + name);
    return value;
  };
  const consume = async (id: string) => {
    const receipt: NativeInputReceipt = {
      id: `${id}:read`,
      inputId: id,
      taskId: spec.taskId,
      assignmentId: spec.assignmentId,
      sessionRef: 'session',
      nativeMessageId: `message:${id}`,
      stage: 'read',
      nativeEntryId: `entry:${id}`,
      evidence: 'native_history',
      at: new Date().toISOString(),
    };
    receipts.push(receipt);
    await start.onInputReceipt?.(receipt);
  };
  const settle = async (text: string) => {
    finish({ status: 'completed', text, sessionRef: 'session' });
    for (let i = 0; i < 100; i++) {
      const observation = await gateway.observe(spec.assignmentId, spec.placement);
      if (observation.report) return observation;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw Error('Worker did not settle');
  };
  const journal = async () =>
    JSON.parse(
      await readFile(
        join(
          root,
          'execution-journal',
          createHash('sha256').update(spec.assignmentId).digest('hex') + '.json',
        ),
        'utf8',
      ),
    );
  return { root, start, spec, gateway, bridge, stop, tool, consume, settle, journal };
}

describe.each(['pi', 'dsh'] as const)('%s material questions and bounded evidence', (harness) => {
  it('keeps the generated DSH management plugin valid standalone JavaScript', async () => {
    const f = await fixture(harness);
    const file = join(f.root, 'management.mjs');
    await writeFile(file, dshManagementPlugin);
    const checked = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', windowsHide: true });
    expect(checked.status, checked.stderr).toBe(0);
  });
  it('does not register a separate material-question resolution tool or require it in instructions', async () => {
    const f = await fixture(harness);
    expect(
      f.start.tools?.map((tool) => tool.name).some((name) => name.endsWith('resolve_input_question')),
    ).toBe(false);
    expect(f.start.systemPrompt).not.toContain('resolve_input_question');
  });

  it('allows authorized work after asking an ordinary material question and uses one normal result report', async () => {
    const f = await fixture(harness);
    await f.consume('request');
    expect(
      await f.tool('report').execute({ state: 'progress', question: 'What is the code?' }),
    ).toMatchObject({
      blocking: false,
    });
    f.start.onEvent?.({ type: 'tool_end', toolName: 'report' });
    expect(f.stop).not.toHaveBeenCalled();
    await f
      .tool('report')
      .execute({ state: 'progress', text: 'Prepared the confirmation format while awaiting the code.' });
    expect(
      await f.gateway.deliverInput(f.spec.assignmentId, f.spec.placement, {
        id: 'answer',
        text: 'The code is ABC.',
        role: 'work',
        deliveryIntent: {
          timing: 'steer',
          wake: true,
          reason: 'Actual answer to the pending material question.',
        },
      }),
    ).toMatchObject({ stage: 'delivered' });
    await f.consume('answer');
    await f.tool('report').execute({ state: 'ready', text: 'The code ABC is confirmed.' });
    const observed = await f.settle('The code ABC is confirmed.');
    expect(observed.report).toMatchObject({
      outcome: 'result',
      text: 'The code ABC is confirmed.',
      handledInputIds: ['request', 'answer'],
    });
    expect(observed.events).toContainEqual(
      expect.objectContaining({
        type: 'needs_input',
        issue: expect.objectContaining({
          origin: 'worker_material',
          blocking: false,
          afterInputId: 'request',
        }),
      }),
    );
  });

  it('ends in a reliable wait when its new material question still has no ready result', async () => {
    const f = await fixture(harness);
    await f.tool('report').execute({ state: 'progress', question: 'What is the code?' });
    const observed = await f.settle('What is the code?');
    expect(observed.report).toMatchObject({
      outcome: 'paused',
      issue: {
        kind: 'needs_input',
        question: 'What is the code?',
        origin: 'worker_material',
        blocking: true,
      },
    });
  });

  it('does not turn optional scope metadata on a material question into an authorization gate', async () => {
    const f = await fixture(harness);
    await f.consume('request');
    expect(
      (f.tool('report').schema as { properties: Record<string, unknown> }).properties,
    ).not.toHaveProperty('requestedScope');
    await f.tool('report').execute({ state: 'progress', question: 'What is the code?', requestedScope: [] });
    await f.tool('report').execute({ state: 'ready', text: 'The supplied code is confirmed.' });
    const observed = await f.settle('The supplied code is confirmed.');
    const question = observed.events?.find((event) => event.type === 'needs_input')?.issue;
    expect(question).toMatchObject({ origin: 'worker_material', blocking: false });
    expect(question?.requestedScope).toBeUndefined();
    expect(observed.report?.outcome).toBe('result');
  });

  it.each(['progress', 'blocked'] as const)(
    'lets a required material question (%s) settle naturally',
    async (state) => {
      const f = await fixture(harness);
      await f.consume('request');
      expect(
        await f
          .tool('report')
          .execute({ state, question: 'Cannot continue without the source.', blocking: true }),
      ).toMatchObject({ status: 'recorded', blocking: true });
      f.start.onEvent?.({ type: 'tool_end', toolName: 'report' });
      expect(f.stop).not.toHaveBeenCalled();
      expect(
        await f.tool('report').execute({ state: 'ready', text: 'Cannot bypass a true wait.' }),
      ).toMatchObject({ recorded: false });
      expect(await f.gateway.observe(f.spec.assignmentId, f.spec.placement)).toMatchObject({
        state: 'running',
      });
      expect((await f.settle('Waiting')).report).toMatchObject({
        outcome: 'paused',
        issue: { origin: 'worker_material', blocking: true, afterInputId: 'request' },
      });
      expect(f.stop).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: 'needs_decision', requestedScope: undefined },
    { kind: 'scope_change', requestedScope: ['http:https://example.test'] },
  ])('preserves the hard stop for $kind through the decision entry', async ({ kind, requestedScope }) => {
    const f = await fixture(harness);
    await f.tool('request_decision').execute({ question: 'Owner authorization is needed.', requestedScope });
    f.start.onEvent?.({ type: 'tool_end', toolName: 'request_decision' });
    expect(f.stop).toHaveBeenCalledOnce();
    expect((await f.settle('Waiting')).report).toMatchObject({ outcome: 'paused', issue: { kind } });
  });

  it('reports an unavailable native UI bridge without stopping the Worker', async () => {
    const f = await fixture(harness);
    await expect(
      f.start.requestUi?.({ id: 'native-question', kind: 'input', title: 'Native extension input' }),
    ).rejects.toThrow(/bridge.*unavailable/);
    f.start.onEvent?.({ type: 'tool_end', toolName: 'native_extension' });
    expect(f.stop).not.toHaveBeenCalled();
    const observed = await f.settle('Could not present the native question');
    expect(observed.events).toContainEqual(expect.objectContaining({ type: 'error', text: expect.stringMatching(/bridge.*unavailable/) }));
    expect(observed.report?.issue).toBeUndefined();
  });

  it('does not promote a native final to ready even after the input was consumed', async () => {
    const f = await fixture(harness);
    await f.consume('request');
    expect((await f.settle('Hello, I am here.')).report).toMatchObject({
      outcome: 'result',
      progressOnly: true,
    });
  });

  it('keeps the seventeenth authorized read available without introducing an owner decision', async () => {
    const f = await fixture(harness);
    for (let i = 0; i < 17; i++) {
      const path = `source-${i}.txt`,
        text = `Source ${i} actual contents.`;
      await writeFile(join(f.root, path), text);
      expect(await f.tool('get_resource').execute({ resource: `files:inbox/${path}` })).toMatchObject({ text });
    }
    await f.tool('report').execute({ state: 'ready', text: 'All seventeen sources were read.' });
    const observed = await f.settle('All seventeen sources were read.');
    expect(observed.report?.outcome).toBe('result');
    expect(observed.events?.some((event) => event.type === 'needs_decision')).toBe(false);
    expect(observed.events).toContainEqual(
      expect.objectContaining({ type: 'progress', text: expect.stringContaining('snapshot') }),
    );
    expect(observed.report?.sources?.length).toBeLessThanOrEqual(16);
    const journal = await f.journal();
    expect(journal.sourceReferences).toContainEqual(
      expect.objectContaining({ resource: 'files:input/source-16.txt', bytes: 26 }),
    );
  });

  it('bounds the evidence journal while returning the actual large reads and stable source references', async () => {
    const f = await fixture(harness);
    for (let i = 0; i < 4; i++) {
      const path = `large-${i}.txt`,
        text = `SOURCE_${i}:` + '汉'.repeat(150_000);
      await writeFile(join(f.root, path), text);
      expect(await f.tool('get_resource').execute({ resource: `files:inbox/${path}` })).toMatchObject({ text });
    }
    const journal = await f.journal();
    expect(journal.sources.length).toBeLessThanOrEqual(16);
    expect(
      journal.sources.reduce(
        (total: number, source: { text: string }) => total + Buffer.byteLength(source.text),
        0,
      ),
    ).toBeLessThanOrEqual(1_000_000);
    expect(journal.sourceReferences).toHaveLength(4);
    expect(journal.events.some((event: { type: string }) => event.type === 'needs_decision')).toBe(false);
    await f
      .tool('report')
      .execute({ state: 'ready', text: 'Large materials read without an artificial approval.' });
    expect((await f.settle('Done')).report?.outcome).toBe('result');
  });

  it('captures only a bounded excerpt from a large legitimate artifact result without changing that result', async () => {
    const f = await fixture(harness);
    const text = 'Large artifact.' + '文'.repeat(500_000);
    f.bridge.readArtifact = async (_spec, id) => ({ id, name: id, text });
    expect(await f.tool('get_resource').execute({ resource: 'artifact:large-artifact' })).toMatchObject({
      resource: 'artifact:large-artifact',
      text,
    });
    const journal = await f.journal();
    expect(journal.sources[0].text).toContain('Evidence snapshot excerpt');
    expect(Buffer.byteLength(journal.sources[0].text)).toBeLessThanOrEqual(64_000);
    expect(journal.sources[0].contentHash).toBe(
      createHash('sha256').update(journal.sources[0].text).digest('hex'),
    );
    expect(journal.sourceReferences[0]).toMatchObject({
      resource: 'artifact:large-artifact',
      bytes: Buffer.byteLength(text),
      contentHash: createHash('sha256').update(text).digest('hex'),
    });
    expect(journal.events.some((event: { type: string }) => event.type === 'needs_decision')).toBe(false);
  });

  it('does not overflow the capture count for an empty seventeenth source or duplicate repeated reads', async () => {
    const f = await fixture(harness);
    for (let i = 0; i < 16; i++) await f.tool('get_resource').execute({ resource: `artifact:artifact-${i}` });
    await f.tool('get_resource').execute({ resource: 'artifact:artifact-0' });
    f.bridge.readArtifact = async (_spec, id) => ({ id, name: id, text: '' });
    await f.tool('get_resource').execute({ resource: 'artifact:empty-source' });
    const journal = await f.journal();
    expect(journal.sources).toHaveLength(16);
    expect(journal.sourceReferences).toHaveLength(17);
    expect(journal.sourceReferences.at(-1)).toMatchObject({
      resource: 'artifact:empty-source',
      bytes: 0,
      capturedBytes: 0,
    });
    expect(journal.sourceReferences.at(-1)).not.toHaveProperty('capturedSourceId');
  });

  it('gives different captured excerpts distinct evidence identities while retaining the same full-source hash', async () => {
    const text = 'Actual original full source.' + 'x'.repeat(100_000);
    const first = await fixture(harness);
    first.bridge.readArtifact = async (_spec, id) => ({ id, name: id, text });
    await first.tool('get_resource').execute({ resource: 'artifact:target' });
    const second = await fixture(harness);
    second.bridge.readArtifact = async (_spec, id) => ({
      id,
      name: id,
      text: id === 'target' ? text : id + 'y'.repeat(100_000),
    });
    for (let i = 0; i < 15; i++) await second.tool('get_resource').execute({ resource: `artifact:filler-${i}` });
    await second.tool('get_resource').execute({ resource: 'artifact:target' });
    const a = await first.journal(),
      b = await second.journal();
    const captureA = a.sources.find((source: { resource: string }) => source.resource === 'artifact:target');
    const captureB = b.sources.find((source: { resource: string }) => source.resource === 'artifact:target');
    expect(captureA.id).not.toBe(captureB.id);
    expect(captureA.contentHash).not.toBe(captureB.contentHash);
    for (const capture of [captureA, captureB])
      expect(capture.contentHash).toBe(createHash('sha256').update(capture.text).digest('hex'));
    const refA = a.sourceReferences.find(
      (source: { resource: string }) => source.resource === 'artifact:target',
    );
    const refB = b.sourceReferences.find(
      (source: { resource: string }) => source.resource === 'artifact:target',
    );
    expect(refA.id).toBe(refB.id);
    expect(refA.contentHash).toBe(refB.contentHash);
    expect(refA.capturedSourceId).toBe(captureA.id);
    expect(refB.capturedSourceId).toBe(captureB.id);
  });
});
