import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerHandle, WorkerStart } from '../../src/adapters/harness/types.js';
import type { AssignmentExecutionSpec, WorkerBridge } from '../../src/kernel/execution/contracts.js';
import { NativeWorkerGateway } from '../../src/runtime/adapters/execution/native-worker-gateway.js';
import type { NativeWorkController } from '../../src/runtime/adapters/execution/native-worker-port.js';
import { ExecutionService } from '../../src/kernel/execution/service.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

it('reports a read recovered on resume to the settled Assignment and preserves its original queue timing', async () => {
  const oldId = 'startup-assignment';
  const sessionRef = 'resumed-native-session';
  const delivery = {
    requestedTiming: 'followup',
    appliedTiming: 'followup',
    wake: true,
    busy: true,
  } as const;
  const f = await fixture('pi', async (input) => {
    const isOriginal = input.assignmentId === oldId;
    await input.onInputReceipt?.({
      id: isOriginal ? 'original-enqueue' : 'recovered-read',
      taskId: input.taskId,
      assignmentId: oldId,
      inputId: 'initial-input',
      sessionRef,
      nativeMessageId: 'original-message',
      at: new Date().toISOString(),
      ...(isOriginal
        ? { stage: 'queued' as const, delivery }
        : { stage: 'read' as const, evidence: 'native_history' as const, nativeEntryId: 'entry-original' }),
    });
    return {
      sessionRef,
      completion: Promise.resolve({ status: 'completed', text: '', sessionRef }),
      async addInput() {
        return { delivery: 'queued' };
      },
      async stop() {},
      dispose() {},
    };
  });
  const db = new KernelDatabase(':memory:');
  cleanup.push(() => db.close());
  const gateway = f.gateway();
  const service = new ExecutionService({
    executions: db.assignmentExecutions(),
    sessions: db.repository('sessions'),
    nodes: db.repository('nodes'),
    uow: db,
    clock: { now: () => new Date().toISOString() },
    ids: { next: randomUUID },
    gateway,
    onFact() {},
  });
  service.registerNode({
    id: 'edge',
    roles: ['harness'],
    harnesses: ['pi'],
    resources: [],
    bootId: 'test',
    lastSeenAt: new Date().toISOString(),
    harnessCapabilities: { pi: gateway.capabilities(f.spec.placement) },
  });
  const nextId = 'followup-assignment';
  for (const [index, id] of [oldId, nextId].entries())
    db.repository<{ id: string; taskId: string; workerId: string; epoch: number }>('assignments').save({
      id,
      taskId: f.spec.taskId,
      workerId: f.spec.workerId,
      epoch: index + 1,
    });
  const first = await service.start(f.spec);
  // The old queue receipt is durable on the device. The Host saw the end, but missed that receipt.
  service.applyObservation(oldId, {
    assignmentId: oldId,
    state: 'result',
    events: [],
    observedAt: new Date().toISOString(),
  });
  expect(service.getExecution(oldId).inputs ?? []).toEqual([]);
  await service.start({
    ...f.spec,
    assignmentId: nextId,
    epoch: 2,
    session: first.session,
    inputs: [{ ...f.spec.inputs[0], previousDelivery: { assignmentId: oldId } }],
  });
  const observe = vi.spyOn(gateway, 'observe');
  await service.poll();
  expect(observe.mock.calls.map(([id]) => id)).toEqual([nextId]);
  expect(service.getExecution(oldId).inputs).toMatchObject([
    {
      inputId: 'initial-input',
      assignmentId: oldId,
      epoch: 1,
      stage: 'read',
      nativeEntryId: 'entry-original',
      delivery,
    },
  ]);
  expect(service.getExecution(nextId).inputs ?? []).toEqual([]);
});

async function fixture(harness: 'pi' | 'dsh' | 'codex' | 'claude', lowStart: (input: WorkerStart) => Promise<WorkerHandle>) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-start-boundary-'));
  cleanup.push(async () => {
    const base = await realpath(tmpdir());
    const target = await realpath(root);
    const rel = relative(base, target);
    if (!rel || isAbsolute(rel) || rel.startsWith('..') || !rel.startsWith('x-agent-start-boundary-'))
      throw new Error('Unsafe native startup test cleanup');
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const bridge: WorkerBridge = {
    checkActive: async () => true,
    requestMemory: async () => [],
    proposeLearning: async () => ({ id: 'unused', state: 'candidate' }),
    delegate: async () => ({ id: 'unused', state: 'requested' }),
  };
  const start = vi.fn(lowStart);
  function gateway() {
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
        throw new Error('No managed subwork in startup boundary test');
      },
      close: async () => {},
    };
    const result = new NativeWorkerGateway({
      harness,
      nodeId: 'edge',
      dataDir: root,
      resources: {},
      artifactRoot: join(root, 'artifacts'),
      modelProfiles: { default: {} },
      agentProfiles: { default: { id: 'default', revision: '1' } },
      runtimeFactory: () => ({ start }),
      work,
      bridge,
    });
    cleanup.push(() => result.close());
    return result;
  }
  const spec: AssignmentExecutionSpec = {
    taskId: 'startup-task',
    workerId: 'startup-worker',
    assignmentId: 'startup-assignment',
    epoch: 1,
    placement: { nodeId: 'edge', harness },
    modelProfileId: 'default',
    agentProfileId: 'default',
    agentProfileRevision: '1',
    criteria: [],
    inputs: [{ id: 'initial-input', text: 'A stable business input' }],
    memory: [],
    authorization: {
      readResources: [],
      writeResources: [],
      httpOrigins: [],
      allowMemory: false,
      allowLearning: false,
      allowDelegation: false,
      externalPeers: [],
      nativeAgent: { harness, profileId: 'default', revision: '1', trust: 'trusted-native' },
    },
  };
  return { root, spec, start, gateway, bridge };
}

it.each(['pi', 'dsh', 'codex', 'claude'] as const)('keeps the live %s question open across a pending node bridge response', async harness => {
  let answer!: boolean | string | undefined;
  let responding!: Promise<void>;
  let ask!: () => void;
  let done!: () => void;
  const stop = vi.fn(async () => { done(); });
  const f = await fixture(harness, async (input) => {
    const completion = new Promise<void>((resolve) => { done = resolve; });
    ask = () => {
      responding = input.requestUi!({ id: 'question-1', title: 'Uppercase or lowercase?', kind: 'input' })
        .then((value) => { answer = value; });
    };
    return { sessionRef: 'codex:test', completion: completion.then(() => ({ status: 'completed', text: '', sessionRef: 'codex:test' })),
      addInput: async () => ({delivery: 'queued'}), dispose: done, stop };
  });
  const request = vi.fn().mockRejectedValueOnce(Object.assign(new Error('Waiting for owner'), {
    code: 'NATIVE_INTERACTION_REQUIRED', interactionKind: 'ui', disposition: 'pending',
  })).mockResolvedValue('lowercase');
  f.bridge.requestNativeUi = request;
  await f.gateway().start(f.spec);
  ask();
  await responding;
  expect(answer).toBe('lowercase');
  expect(stop).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[0]).toEqual(request.mock.calls[1]);
  done();
});

it.each([503, 403])('records the actual native dialog outcome after a node bridge HTTP %i', async statusCode => {
  let ask!: NonNullable<WorkerStart['requestUi']>;
  let finish!: () => void;
  const stop = vi.fn(async () => { finish(); });
  const f = await fixture('pi', async input => {
    ask = input.requestUi!;
    const completed = new Promise<void>(resolve => { finish = resolve; });
    return { sessionRef: 'pi:node-dialog', stop, dispose: finish, addInput: async () => ({ delivery: 'queued' }),
      completion: completed.then(() => ({ status: 'completed', text: '', sessionRef: 'pi:node-dialog' })) };
  });
  const error = Object.assign(new Error(`Node control request failed (${statusCode})`), { statusCode });
  const retry = vi.fn().mockRejectedValueOnce(Object.assign(new Error('Waiting for owner'), {
    code: 'NATIVE_INTERACTION_REQUIRED', interactionKind: 'ui', disposition: 'pending',
  })).mockRejectedValueOnce(error).mockResolvedValue('lowercase');
  f.bridge.requestNativeUi = retry;
  const gateway = f.gateway();
  await gateway.start(f.spec);
  const request = { id: 'case-choice', title: 'Uppercase or lowercase?', kind: 'input' as const };
  const result = ask(request);
  if (statusCode === 503) await expect(result).resolves.toBe('lowercase');
  else await expect(result).rejects.toBe(error);
  expect(retry).toHaveBeenCalledTimes(statusCode === 503 ? 3 : 2);
  expect(retry.mock.calls.every(([, dialog]) => dialog.id === request.id)).toBe(true);
  const observation = await gateway.observe(f.spec.assignmentId, f.spec.placement);
  expect(observation.events.filter(event => event.type === 'native_dialog').map(event => event.nativeDialog))
    .toEqual([{ requestId: request.id, state: statusCode === 503 ? 'returned' : 'closed' }]);
  expect(stop).not.toHaveBeenCalled();
  finish();
});

describe.each(['pi', 'dsh'] as const)('%s native startup outcome boundaries', (harness) => {
  it.each([undefined, 'EIO'])(
    'keeps an unclassified %s startup error unknown and retains prior callback facts after restart',
    async (code) => {
      const f = await fixture(harness, async (input) => {
        // Simulate a low-level adapter that reached native callbacks before startup failed.
        await input.onResources?.({
          cwd: input.cwd!,
          agentDir: 'configured-profile',
          skills: [],
          extensions: [],
          prompts: [],
          contextFiles: [],
          diagnostics: [],
        });
        await input.onInputReceipt?.({
          id: 'native-read-proof',
          inputId: 'initial-input',
          taskId: input.taskId,
          assignmentId: input.assignmentId,
          sessionRef: 'partially-started-session',
          nativeMessageId: 'native-message',
          nativeEntryId: 'native-entry:1',
          stage: 'read',
          evidence: 'native_history',
          at: '2026-11-12T10:00:00.000Z',
        });
        throw Object.assign(new Error('Low-level startup failed after native callback admission'), { code });
      });
      const first = f.gateway();
      await expect(first.start(f.spec)).rejects.toMatchObject({
        code: 'HARNESS_START_UNCERTAIN',
        message: 'Low-level startup failed after native callback admission',
      });
      const observation = await first.observe(f.spec.assignmentId, f.spec.placement);
      expect(observation.state).toBe('unknown');
      expect(observation.report).toBeUndefined();
      expect(observation.inputs).toContainEqual(
        expect.objectContaining({ inputId: 'initial-input', stage: 'read' }),
      );
      expect(observation.events).toContainEqual(
        expect.objectContaining({ type: 'error', text: expect.stringContaining('reconciled') }),
      );
      await first.close();

      const restarted = f.gateway();
      const persisted = await restarted.observe(f.spec.assignmentId, f.spec.placement);
      expect(persisted.state).toBe('unknown');
      expect(persisted.report).toBeUndefined();
      expect(persisted.inputs).toEqual(observation.inputs);
      expect(await restarted.start(f.spec)).toMatchObject({ state: 'unknown' });
      expect(f.start).toHaveBeenCalledTimes(1);
    },
  );

  it('does not treat a configured resource ENOENT as proof that an existing native Session is missing', async () => {
    const f = await fixture(harness, async () => {
      throw Object.assign(new Error('Configured Skill file could not be read after native startup'), {
        code: 'ENOENT',
        path: 'profile/skills/unavailable/SKILL.md',
        syscall: 'open',
      });
    });
    f.spec.session = {
      kind: 'native',
      harness,
      nodeId: 'edge',
      opaqueRef: 'existing-native-session',
      contextGeneration: 3,
    };
    const gateway = f.gateway();
    await expect(gateway.start(f.spec)).rejects.toMatchObject({ code: 'HARNESS_START_UNCERTAIN' });
    expect(f.start.mock.calls[0][0].sessionRef).toBe('existing-native-session');
    const observation = await gateway.observe(f.spec.assignmentId, f.spec.placement);
    expect(observation.state).toBe('unknown');
    expect(observation.report).toBeUndefined();
  });

  it('passes an explicit missing-session classification through for recovery instead of reclassifying it as uncertainty', async () => {
    const f = await fixture(harness, async () => {
      throw Object.assign(new Error('The native Session log is positively unavailable'), {
        code: 'SESSION_UNAVAILABLE',
      });
    });
    f.spec.session = {
      kind: 'native',
      harness,
      nodeId: 'edge',
      opaqueRef: 'missing-native-session',
      contextGeneration: 3,
    };
    const gateway = f.gateway();
    await expect(gateway.start(f.spec)).rejects.toMatchObject({ code: 'SESSION_UNAVAILABLE' });
    expect(f.start).toHaveBeenCalledTimes(1);
    expect((await gateway.observe(f.spec.assignmentId, f.spec.placement)).report?.outcome).not.toBe('failed');
  });

  it('creates a failed report only for an explicit known-not-started outcome', async () => {
    const f = await fixture(harness, async () => {
      throw Object.assign(new Error('The adapter rejected configuration before invoking its runtime'), {
        code: 'NOT_STARTED',
      });
    });
    const gateway = f.gateway();
    await expect(gateway.start(f.spec)).rejects.toMatchObject({ code: 'NOT_STARTED' });
    expect(await gateway.observe(f.spec.assignmentId, f.spec.placement)).toMatchObject({
      state: 'failed',
      report: { outcome: 'failed', error: 'The adapter rejected configuration before invoking its runtime' },
    });
  });
});
