import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PiHarness } from '../../src/adapters/harness/pi.js';
import type { WorkerHandle, WorkerReport, WorkerStart } from '../../src/adapters/harness/types.js';
import { PiWorkerGateway } from '../../src/runtime/adapters/execution/pi-gateway.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import type { MemoryCorePort } from '../../src/kernel/memory/index.js';
import type {
  AssignmentExecutionSpec,
  WorkerBridge,
  WorkerGateway,
  WorkerObservation,
  WorkerWorkRecord,
} from '../../src/kernel/execution/index.js';
import type { Task } from '../../src/kernel/tasks/index.js';

const gateways: PiWorkerGateway[] = [];
const runtimes: Awaited<ReturnType<typeof createRuntime>>[] = [];
afterEach(async () => {
  for (const gateway of gateways.splice(0)) await gateway.close();
  for (const runtime of runtimes.splice(0)) await runtime.api.close();
  vi.restoreAllMocks();
});

function nativeSpec(): AssignmentExecutionSpec {
  return {
    taskId: 'preparation-task',
    workerId: 'parent-worker',
    assignmentId: 'preparation-assignment',
    epoch: 1,
    placement: { nodeId: 'host', harness: 'pi' },
    modelProfileId: 'default',
    agentProfileId: 'default',
    agentProfileRevision: 'test-1',
    criteria: [],
    inputs: [{ id: 'initial-request', text: 'Prepare a report with a subagent' }],
    memory: [],
    authorization: {
      readResources: [],
      writeResources: [],
      httpOrigins: [],
      allowMemory: true,
      allowLearning: true,
      allowDelegation: false,
      externalPeers: [],
      nativeAgent: { profileId: 'default', revision: 'test-1', trust: 'trusted-native' },
    },
  };
}

async function runtimeFixture(memoryCore?: MemoryCorePort) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-worker-preparation-'));
  let bridge!: WorkerBridge;
  const specs: AssignmentExecutionSpec[] = [];
  const observations = new Map<string, WorkerObservation>();
  const work = new Map<string, WorkerWorkRecord>();
  const stops: string[] = [];
  const gateway: WorkerGateway = {
    capabilities: () => ({
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: true,
      learningProposal: true,
      cooperativeStop: true,
      detachable: true,
      backgroundWork: true,
      subagents: true,
    }),
    start: async (spec) => {
      specs.push(spec);
      const session = spec.session ?? {
        kind: 'native' as const,
        harness: 'pi',
        nodeId: 'host',
        opaqueRef: `native:${spec.taskId}`,
        contextGeneration: 1,
      };
      observations.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'running',
        session,
        events: [],
        observedAt: new Date().toISOString(),
      });
      return {
        commandId: 'start',
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
        session,
      };
    },
    observe: async (assignmentId) => ({
      ...observations.get(assignmentId)!,
      work: [...work.values()].filter((item) => item.assignmentId === assignmentId),
    }),
    requestStop: async (assignmentId) => {
      stops.push(assignmentId);
      const previous = observations.get(assignmentId)!;
      observations.set(assignmentId, { ...previous, state: 'stopped', observedAt: new Date().toISOString() });
      const pending = [...work.values()].some(
        (item) =>
          item.assignmentId === assignmentId && !['completed', 'failed', 'stopped'].includes(item.state),
      );
      return {
        commandId: 'stop',
        assignmentId,
        stage: pending ? 'accepted' : 'confirmed',
        scope: 'local_assignment',
      };
    },
    deliverInput: async (assignmentId) => ({
      commandId: 'input',
      assignmentId,
      stage: 'delivered',
      scope: 'local_assignment',
    }),
    detach: async (assignmentId) => ({
      commandId: 'detach',
      assignmentId,
      stage: 'confirmed',
      scope: 'local_tracking',
    }),
    controlWork: async (assignmentId, _placement, control) => {
      const previous = work.get(control.workId)!;
      const stopped: WorkerWorkRecord = {
        ...previous,
        state: 'stopped',
        updatedAt: new Date().toISOString(),
        resultWake: { stage: 'withdrawn' },
      };
      work.set(stopped.id, stopped);
      return {
        commandId: 'work-stop',
        assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
        work: stopped,
      };
    },
  };
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: 'worker-preparation-test',
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: 'worker-preparation-isolated-token',
      X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'input'),
    }),
    {
      decision: { decide: async () => ({ action: 'new', reason: 'Only explicit test tasks' }) },
      worker: (value) => {
        bridge = value;
        return gateway;
      },
      memoryCore,
    },
  );
  runtimes.push(runtime);
  const createTask = async () => {
    const task = runtime.api.createTask({ text: 'Prepare a report', sourceId: 'preparation-source' }) as Task;
    await runtime.api.tick();
    await runtime.api.tick();
    return { task, spec: specs.at(-1)! };
  };
  const register = (spec: AssignmentExecutionSpec, state: WorkerWorkRecord['state']) => {
    const item: WorkerWorkRecord = {
      id: 'controlled-child',
      kind: 'subagent',
      state,
      taskId: spec.taskId,
      assignmentId: spec.assignmentId,
      epoch: spec.epoch,
      workerId: spec.workerId,
      updatedAt: new Date().toISOString(),
    };
    work.set(item.id, item);
    runtime.services.execution.recordWork(spec.assignmentId, item);
    return item;
  };
  return { runtime, bridge, specs, work, stops, createTask, register };
}

async function nativeChildFixture(
  spec: AssignmentExecutionSpec,
  recordWork: NonNullable<WorkerBridge['recordWork']>,
) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-worker-preparation-gateway-'));
  let parent!: WorkerStart;
  let finish!: (report: WorkerReport) => void;
  const completion = new Promise<WorkerReport>((resolve) => {
    finish = resolve;
  });
  const sessionRef = join(root, 'parent-session.jsonl');
  const handle: WorkerHandle = {
    sessionRef,
    completion,
    addInput: async () => ({ delivery: 'queued' }),
    stop: async () => {
      finish({ status: 'stopped', text: 'Parent stopped', sessionRef });
    },
    dispose: () => {},
  };
  const childSession = join(root, 'child-session.jsonl');
  let finishChild!: (report: WorkerReport) => void;
  const childCompletion = new Promise<WorkerReport>((resolve) => {
    finishChild = resolve;
  });
  const childStart = vi.spyOn(PiHarness.prototype, 'start').mockResolvedValue({
    sessionRef: childSession,
    completion: childCompletion,
    addInput: async () => ({ delivery: 'queued' }),
    stop: async () => {
      finishChild({ status: 'stopped', text: '', sessionRef: childSession });
    },
    dispose: () => {},
  });
  const recipients: string[] = [];
  const beforeNativeTool = vi.fn<NonNullable<WorkerBridge['beforeNativeTool']>>(async () => {});
  const afterNativeTool = vi.fn<NonNullable<WorkerBridge['afterNativeTool']>>(async () => {});
  const requestNativeUi = vi.fn<NonNullable<WorkerBridge['requestNativeUi']>>(async () => 'approved answer');
  const gateway = new PiWorkerGateway({
    nodeId: 'host',
    dataDir: join(root, 'data'),
    artifactRoot: join(root, 'artifacts'),
    resources: {},
    modelProfiles: { default: {} },
    agentProfiles: {
      default: {
        id: 'default',
        revision: 'test-1',
        mcp: false,
        managedWork: { jobs: false, subagents: true },
      },
    },
    harnessFactory: () => ({
      start: async (input) => {
        parent = input;
        return handle;
      },
    }),
    bridge: {
      checkActive: async () => true,
      recordWork,
      beforeNativeTool,
      afterNativeTool,
      requestNativeUi,
      requestMemory: async (_spec, _query, _purpose, recipient) => {
        if (!recipient)
          return [{ id: 'owner-note', version: 1, text: 'Private preference', sourceRef: 'owner' }];
        recipients.push(recipient);
        throw Object.assign(new Error('Owner approval is pending for child memory'), {
          code: 'MEMORY_AUTHORIZATION_REQUIRED',
          decisionId: 'real-task-decision',
        });
      },
      proposeLearning: async () => ({ id: 'learning', state: 'pending' }),
      delegate: async () => ({ id: 'collaboration', state: 'requested' }),
    },
  });
  gateways.push(gateway);
  await gateway.start(spec);
  const spawnChild = () =>
    parent
      .managedWorkTools!.find((tool) => tool.name === 'spawn_subagent')!
      .execute({ prompt: 'Prepare a section' }) as Promise<WorkerWorkRecord>;
  return {
    gateway,
    parent,
    spawnChild,
    childSession,
    childStart,
    recipients,
    beforeNativeTool,
    afterNativeTool,
    requestNativeUi,
  };
}

describe('managed Worker preparation and post-reconciliation ownership', () => {
  it('starts the local Pi child while Host observation is unavailable and authorizes memory only on demand', async () => {
    const spec = nativeSpec();
    let releaseHost!: () => void;
    let hostAvailable = false;
    const hostUnavailable = new Promise<void>((resolve) => {
      releaseHost = resolve;
    });
    const { gateway, spawnChild, childSession, childStart, recipients } = await nativeChildFixture(
      spec,
      async () => {
        if (!hostAvailable) {
          await hostUnavailable;
          throw new Error('Work observation temporarily unavailable');
        }
      },
    );
    const starting = spawnChild();
    try {
      await vi.waitFor(() => expect(childStart).toHaveBeenCalledOnce(), { timeout: 3000 });
      expect(recipients).toEqual([]);
      const child = childStart.mock.calls[0]![0];
      expect(child.managedWorkTools?.map((tool) => tool.name)).toContain('spawn_subagent');
      expect(child.tools?.map((tool) => tool.name)).not.toContain('report');
      expect(child.tools?.map((tool) => tool.name)).not.toContain('input_handback');
    } finally {
      hostAvailable = true;
      releaseHost();
    }
    const result = await starting;
    expect(result).toMatchObject({ state: 'active', kind: 'subagent', ref: childSession });
    const observed = await gateway.observe(spec.assignmentId, spec.placement);
    expect(observed.work).toEqual([
      expect.objectContaining({ id: result.id, state: 'active', ref: childSession }),
    ]);
    const child = childStart.mock.calls[0]![0];
    await expect(child.requestMemory!('Owner preference', 'Prepare a section')).rejects.toThrow(
      'Owner approval is pending',
    );
    expect(recipients).toEqual([result.id]);
  });

  it('keeps a Pi child tool call and interactive request bound to their actual work identity', async () => {
    const spec = nativeSpec();
    const fixture = await nativeChildFixture(spec, async () => {});
    const work = await fixture.spawnChild();
    const child = fixture.childStart.mock.calls[0]![0];
    const call = {
      toolName: 'read',
      input: { path: 'example.txt' },
      toolCallId: 'native-call',
      parentToolCallId: 'nested',
    };
    await child.beforeToolCall!(call);
    await child.afterToolCall!({ ...call, content: [], isError: false });
    const id = `${work.id}:native-call`;
    const parentToolCallId = `${work.id}:nested`;
    expect(fixture.beforeNativeTool.mock.calls[0]?.[1]).toMatchObject({ toolCallId: id, parentToolCallId });
    expect(fixture.afterNativeTool.mock.calls[0]?.[1]).toMatchObject({ toolCallId: id, parentToolCallId });
    expect(await child.requestUi!({ id: 'native-input', kind: 'input', title: 'Which folder?' })).toBe(
      'approved answer',
    );
    expect(fixture.requestNativeUi.mock.calls[0]?.[1].id).toBe(`${work.id}:native-input`);
  });
  it.each(['initial brief', 'retained Session', 'live parent recall'] as const)(
    'keeps a child unstarted when its parent holds private memory from its %s and preparation is denied',
    async (source) => {
      const spec = nativeSpec();
      if (source === 'initial brief') {
        spec.memory = [{ id: 'private', version: 1, text: 'Private owner information', sourceRef: 'owner' }];
      } else if (source === 'retained Session') {
        spec.session = {
          kind: 'native',
          nodeId: 'host',
          harness: 'pi',
          contextGeneration: 1,
          opaqueRef: 'existing-parent',
        };
        spec.sessionHasMemory = true;
      }
      const { gateway, parent, childStart, spawnChild, recipients } = await nativeChildFixture(
        spec,
        async () => {},
      );
      if (source === 'live parent recall') await parent.requestMemory!('Preference', 'Prepare this report');
      const result = await spawnChild();
      expect(childStart).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        state: 'failed',
        result: { error: expect.stringContaining('Owner approval is pending') },
      });
      expect(recipients).toEqual([result.id]);
      const observed = await gateway.observe(spec.assignmentId, spec.placement);
      expect(observed.work).toEqual([expect.objectContaining({ id: result.id, state: 'failed' })]);
      expect(await gateway.pendingEffects(spec.assignmentId, spec.placement)).toBe(false);
    },
  );

  it('finishes a pending cancellation after child reconciliation only after the parent stop is rechecked on tick', async () => {
    const f = await runtimeFixture();
    const { task, spec } = await f.createTask();
    const child = f.register(spec, 'unknown');
    await f.runtime.api.stop(task.id);
    await f.runtime.api.tick();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('cancel_requested');
    expect(f.runtime.services.execution.getExecution(spec.assignmentId).stopReceipt?.stage).toBe('accepted');
    const stopCalls = f.stops.length;
    await f.runtime.api.controlWork(task.id, spec.assignmentId, {
      requestId: 'owner-reconciliation',
      workId: child.id,
      action: 'reconcile',
      disposition: 'not_executed',
      summary: 'Owner verified no child remains alive',
    });
    expect(f.runtime.services.tasks.get(task.id).status).toBe('cancel_requested');
    await f.runtime.api.tick();
    await f.runtime.api.tick();
    expect(f.stops.length).toBeGreaterThan(stopCalls);
    expect(f.runtime.services.execution.getExecution(spec.assignmentId).stopReceipt?.stage).toBe('confirmed');
    expect(f.runtime.services.tasks.get(task.id).status).toBe('cancelled');
  });

  it('does not deliver or record a child recall as returned when the child stops during an actual asynchronous Core search', async () => {
    const rows = new Map<string, Array<{ id: string; sessionId: string; content: string }>>();
    let entered!: () => void;
    const searching = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const core: MemoryCorePort = {
      health: async () => ({ available: true, keywordIndex: true }),
      add: async (generation, sessionId, content) => {
        const id = `core-${[...rows.values()].flat().length + 1}`;
        rows.set(generation, [...(rows.get(generation) ?? []), { id, sessionId, content }]);
        return [id];
      },
      query: async (generation, sessionId) =>
        (rows.get(generation) ?? []).filter((row) => row.sessionId === sessionId),
      search: async (generation, query) => {
        if (query === 'private child material') {
          entered();
          await barrier;
        }
        return rows.get(generation) ?? [];
      },
      deleteSession: async (generation, sessionId) => {
        rows.set(
          generation,
          (rows.get(generation) ?? []).filter((row) => row.sessionId !== sessionId),
        );
      },
    };
    const f = await runtimeFixture(core);
    await f.runtime.api.learn({ key: 'preference.language', text: 'Use Chinese for reports' });
    await f.runtime.api.tick();
    expect(f.runtime.services.memory.knowledge.state().activeGenerationId).toBeTruthy();
    const { task, spec } = await f.createTask();
    const child = f.register(spec, 'active');
    const pending = f.bridge
      .requestMemory(spec, 'private child material', 'Prepare a child report section', child.id)
      .then(
        (value) => ({ value, error: undefined }),
        (error: unknown) => ({ value: undefined, error }),
      );
    await searching;
    await f.runtime.api.controlWork(task.id, spec.assignmentId, { workId: child.id, action: 'stop' });
    release();
    const answer = await pending;
    expect(answer.value).toBeUndefined();
    expect(answer.error).toBeInstanceOf(Error);
    expect((answer.error as Error).message).toMatch(/not an active managed subagent/);
    const childDeliveries = f.runtime.services.memory.coordinator
      .deliveries()
      .filter((delivery) => delivery.executionRecipientId === child.id);
    expect(childDeliveries).toHaveLength(1);
    expect(childDeliveries[0]!.status).toBe('prepared');
    expect(childDeliveries[0]!.evidence.some((item) => item.status === 'delivered')).toBe(false);
  });
});
