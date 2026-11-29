import { afterEach, describe, expect, it } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import {
  NodeControlBroker,
  type NodeBridgeRequest,
  type NodeControlRecord,
} from '../../src/runtime/adapters/execution/node-broker.js';
import type {
  NativeToolInvocation,
  AssignmentExecutionSpec,
  WorkerBridge,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';

const databases: KernelDatabase[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function run(): AssignmentExecutionSpec {
  return {
    taskId: 'task',
    workerId: 'worker',
    assignmentId: 'assignment',
    epoch: 1,
    placement: { nodeId: 'pc', harness: 'pi' },
    modelProfileId: 'default',
    agentProfileId: 'default',
    agentProfileRevision: '1',
    criteria: ['An actual artifact'],
    inputs: [{ id: 'initial-request', text: 'Complete assigned work' }],
    memory: [],
    authorization: {
      readResources: [],
      writeResources: [],
      httpOrigins: [],
      allowMemory: true,
      allowLearning: true,
      allowDelegation: false,
      externalPeers: [],
      nativeAgent: { profileId: 'default', revision: '1', trust: 'trusted-native' },
    },
  };
}
function call(id = 'tool-1', effect: NativeToolInvocation['effect'] = 'local'): NativeToolInvocation {
  return {
    toolCallId: id,
    toolName: 'write',
    input: { path: 'result.md', content: 'actual content' },
    effect,
  };
}
function request(kind: NodeBridgeRequest['kind'], input: Record<string, unknown>): NodeBridgeRequest {
  return { requestId: crypto.randomUUID(), assignmentId: 'assignment', epoch: 1, kind, input };
}
async function fixture(overrides: Partial<WorkerBridge> = {}) {
  const db = new KernelDatabase(':memory:');
  databases.push(db);
  const records = db.repository<NodeControlRecord>('node_commands');
  let active = true,
    beforeCount = 0,
    afterCount = 0;
  const broker = new NodeControlBroker({
    records,
    uow: db,
    clock: { now: () => new Date().toISOString() },
    ids: { next: () => crypto.randomUUID() },
    bridge: {
      checkActive: async () => active,
      beforeNativeTool: async () => {
        beforeCount++;
      },
      afterNativeTool: async () => {
        afterCount++;
      },
      requestNativeUi: async () => true,
      requestMemory: async () => [],
      proposeLearning: async () => ({ id: 'learning', state: 'pending' }),
      delegate: async () => ({ id: 'delegation', state: 'sent' }),
      ...overrides,
    },
  });
  const spec = run();
  broker.heartbeat('pc', {
    bootId: 'boot-1',
    agentProfiles: [{ harness: 'pi', id: 'default', revision: '1' }],
    harnessCapabilities: {
      pi: {
        persistentSession: true,
        liveInput: true,
        structuredIssues: true,
        memoryRequest: true,
        learningProposal: true,
        cooperativeStop: true,
        detachable: true,
        inputSteer: true,
        inputFollowup: true,
      },
    },
  });
  await broker.start(spec);
  return {
    broker,
    spec,
    records,
    setActive: (value: boolean) => {
      active = value;
    },
    counts: () => ({ beforeCount, afterCount }),
  };
}
function unknownObservation(): WorkerObservation {
  return {
    assignmentId: 'assignment',
    state: 'paused',
    events: [],
    observedAt: new Date().toISOString(),
    nativeEffects: [
      {
        toolCallId: 'tool-1',
        toolName: 'write',
        effect: 'local',
        state: 'unknown',
        startedAt: '2026-11-01T00:00:00.000Z',
      },
    ],
    report: {
      assignmentId: 'assignment',
      epoch: 1,
      outcome: 'paused',
      text: 'Original business report and evidence',
      artifacts: [],
    },
  };
}

describe('native execution facts over the durable node Broker', () => {
  it('preserves tracking-only scope and retries stops with old error or tracking-only confirmations', async () => {
    const { broker, spec } = await fixture();
    const start = await broker.start(spec);
    broker.receive('pc', { receipts: [{
      commandId: start.commandId, assignmentId: spec.assignmentId, stage: 'confirmed', scope: 'local_tracking',
    }] });
    expect((await broker.start(spec)).scope).toBe('local_tracking');
    const stop = await broker.requestStop(spec.assignmentId, spec.placement);
    for (const incomplete of [
      { scope: 'local_tracking' as const },
      { scope: 'local_assignment' as const, state: 'failed', error: 'Native stop failed' },
    ]) {
      broker.receive('pc', { receipts: [{
        commandId: stop.commandId, assignmentId: spec.assignmentId, stage: 'confirmed', ...incomplete,
      }] });
      const retry = await broker.requestStop(spec.assignmentId, spec.placement);
      expect(retry).toMatchObject({ commandId: stop.commandId, stage: 'accepted', state: 'queued' });
      if (incomplete.error) expect(retry.detail).toBe(incomplete.error);
    }
  });
  it('returns inactive as a boolean and rejects protected stale calls with a typed conflict', async () => {
    const f = await fixture();
    f.setActive(false);
    await expect(f.broker.bridge('pc', request('active', {}))).resolves.toBe(false);
    await expect(
      f.broker.bridge('pc', request('native_before', { call: call('stale') })),
    ).rejects.toMatchObject({ code: 'MODEL_CONTEXT_STALE', statusCode: 409 });
    expect(f.counts().beforeCount).toBe(0);
  });
  it('persists local profile descriptors and records a pending effect immediately after admission', async () => {
    const f = await fixture();
    expect(f.records.get('node:pc')).toMatchObject({ agentProfiles: [{ id: 'default', revision: '1' }] });
    await f.broker.bridge('pc', request('native_before', { call: call() }));
    expect(await f.broker.pendingEffects('assignment', f.spec.placement)).toBe(true);
    expect((await f.broker.observe('assignment', f.spec.placement)).nativeEffects).toEqual([
      expect.objectContaining({ toolCallId: 'tool-1', state: 'started', effect: 'local' }),
    ]);
    expect(f.counts().beforeCount).toBe(1);
  });

  it('records an authentic late result on its original Assignment while rejecting stale epoch, Assignment and node', async () => {
    const f = await fixture();
    await f.broker.bridge('pc', request('native_before', { call: call() }));
    f.setActive(false);
    await expect(f.broker.bridge('pc', request('native_before', { call: call('blocked') }))).rejects.toThrow(
      'no longer active',
    );
    await expect(
      f.broker.bridge(
        'pc',
        request('native_ui', { request: { id: 'q', kind: 'confirm', title: 'Question' } }),
      ),
    ).rejects.toThrow('no longer active');
    const after = request('native_after', { call: call(), result: { isError: false } });
    await expect(f.broker.bridge('pc', { ...after, epoch: 2 })).rejects.toThrow('authorized Assignment');
    await expect(f.broker.bridge('pc', { ...after, assignmentId: 'new-assignment' })).rejects.toThrow(
      'authorized Assignment',
    );
    await expect(f.broker.bridge('other-node', after)).rejects.toThrow('authorized Assignment');
    await f.broker.bridge('pc', after);
    expect(f.counts()).toEqual({ beforeCount: 1, afterCount: 1 });
    expect(await f.broker.pendingEffects('assignment', f.spec.placement)).toBe(false);
    expect((await f.broker.observe('assignment', f.spec.placement)).nativeEffects?.[0]).toMatchObject({
      toolCallId: 'tool-1',
      state: 'result',
    });
  });

  it('accepts a new turn of the same assignment and ignores an older terminal snapshot', async () => {
    const { broker, spec } = await fixture();
    const finished: WorkerObservation = {
      assignmentId: spec.assignmentId, state: 'result', events: [], observedAt: '2026-11-27T01:00:00Z',
    };
    broker.receive('pc', { observations: [finished] });
    const input = { id: 'finance-result', text: 'The confirmed figure is 28.' };
    await broker.deliverInput(spec.assignmentId, spec.placement, input);
    const resumed: WorkerObservation = {
      ...finished, state: 'running', observedAt: '2026-11-27T01:01:00Z',
      events: [{ id: 'resume-finance', type: 'started', inputId: input.id,
        assignmentId: spec.assignmentId, epoch: spec.epoch, at: '2026-11-27T01:01:00Z' }],
    };
    broker.receive('pc', { observations: [resumed, finished] });
    expect(await broker.observe(spec.assignmentId, spec.placement)).toMatchObject({
      state: 'running', events: resumed.events,
    });
    broker.receive('pc', { observations: [{ ...resumed, state: 'result' }, resumed] });
    expect((await broker.observe(spec.assignmentId, spec.placement)).state).toBe('result');
  });

  it('keeps an uncertain remote send distinct from an unavailable native Session, including on retry', async () => {
    const { broker, spec } = await fixture();
    const prior: WorkerObservation = {
      assignmentId: spec.assignmentId, state: 'result', events: [], observedAt: new Date().toISOString(),
    };
    broker.receive('pc', { observations: [prior] });
    const input = { id: 'followup', text: 'Use the new figures.' };
    const submitted = await broker.deliverInput(spec.assignmentId, spec.placement, input);
    broker.receive('pc', { receipts: [{
      commandId: submitted.commandId, assignmentId: spec.assignmentId, stage: 'confirmed',
      scope: 'local_assignment', state: 'failed', error: 'Native transport failed after dispatch',
    }] });
    await expect(broker.deliverInput(spec.assignmentId, spec.placement, input))
      .rejects.toThrow('Native transport failed after dispatch');
    expect(broker.listCommands('pc').filter(command => command.kind === 'input')).toHaveLength(1);
    const observed = await broker.observe(spec.assignmentId, spec.placement);
    expect(observed.events).toEqual([]);
    expect(observed.state).toBe('result');
  });

  it('requires confirmed execution evidence before reconciliation clears an unknown effect, preserving the old report', async () => {
    const f = await fixture();
    const old = unknownObservation();
    f.broker.receive('pc', { observations: [old] });
    const accepted = await f.broker.reconcileNativeTool(
      'assignment',
      f.spec.placement,
      'tool-1',
      'completed',
    );
    expect(accepted.stage).toBe('accepted');
    expect(await f.broker.pendingEffects('assignment', f.spec.placement)).toBe(true);
    f.broker.receive('pc', { receipts: [{ ...accepted, stage: 'delivered' }] });
    expect(await f.broker.pendingEffects('assignment', f.spec.placement)).toBe(true);
    expect(() => f.broker.receive('pc', { receipts: [{ ...accepted, stage: 'confirmed' }] })).toThrow(
      'confirmed execution fact',
    );
    expect(await f.broker.pendingEffects('assignment', f.spec.placement)).toBe(true);
    f.broker.receive('pc', {
      receipts: [
        {
          ...accepted,
          stage: 'confirmed',
          result: {
            observation: {
              assignmentId: 'assignment',
              state: 'paused',
              events: [],
              observedAt: old.observedAt,
              nativeEffects: [{ ...old.nativeEffects![0]!, state: 'result' }],
            },
          },
        },
      ],
    });
    const confirmed = await f.broker.reconcileNativeTool(
      'assignment',
      f.spec.placement,
      'tool-1',
      'completed',
    );
    expect(confirmed).toMatchObject({ commandId: accepted.commandId, stage: 'confirmed' });
    expect(await f.broker.pendingEffects('assignment', f.spec.placement)).toBe(false);
    expect((await f.broker.observe('assignment', f.spec.placement)).report?.text).toBe(old.report!.text);
    f.broker.receive('pc', { observations: [old] });
    expect(await f.broker.pendingEffects('assignment', f.spec.placement)).toBe(false);
    await expect(
      f.broker.reconcileNativeTool('assignment', f.spec.placement, 'tool-1', 'not_executed'),
    ).rejects.toThrow('identity conflict');
  });

  it('retains unknown effects after a failed reconciliation and retries the same durable command identity', async () => {
    const f = await fixture();
    f.broker.receive('pc', { observations: [unknownObservation()] });
    const first = await f.broker.reconcileNativeTool(
      'assignment',
      f.spec.placement,
      'tool-1',
      'not_executed',
    );
    f.broker.receive('pc', {
      receipts: [{ ...first, stage: 'confirmed', error: 'The native process is still alive' }],
    });
    expect(await f.broker.pendingEffects('assignment', f.spec.placement)).toBe(true);
    const retry = await f.broker.reconcileNativeTool(
      'assignment',
      f.spec.placement,
      'tool-1',
      'not_executed',
    );
    expect(retry).toMatchObject({ commandId: first.commandId, stage: 'accepted', state: 'queued' });
    const polled = f.broker.poll('pc').find((command) => command.id === first.commandId);
    expect(polled?.payload.reconciliation).toEqual({ toolCallId: 'tool-1', disposition: 'not_executed' });
    f.broker.heartbeat('pc', { bootId: 'boot-2' });
    const restartRetry = await f.broker.reconcileNativeTool(
      'assignment',
      f.spec.placement,
      'tool-1',
      'not_executed',
    );
    expect(restartRetry.commandId).toBe(first.commandId);
    expect(f.broker.listCommands().filter((command) => command.kind === 'native_reconcile')).toHaveLength(1);
  });

  it('tracks read-only intents without preventing migration and preserves typed native UI questions', async () => {
    const pending = Object.assign(new Error('Choose a recipient'), {
      code: 'NATIVE_INTERACTION_REQUIRED',
      decisionId: 'decision-1',
      question: 'Choose a recipient',
      disposition: 'pending',
      interactionKind: 'ui',
      taskId: 'task',
      assignmentId: 'assignment',
    });
    const f = await fixture({
      requestNativeUi: async () => {
        throw pending;
      },
    });
    await f.broker.bridge('pc', request('native_before', { call: call('read-1', 'read') }));
    expect(await f.broker.pendingEffects('assignment', f.spec.placement)).toBe(false);
    await expect(
      f.broker.bridge(
        'pc',
        request('native_ui', {
          request: { id: 'question-1', kind: 'select', title: 'Recipient', options: ['owner', 'colleague'] },
        }),
      ),
    ).rejects.toMatchObject({
      code: 'NATIVE_INTERACTION_REQUIRED',
      decisionId: 'decision-1',
      disposition: 'pending',
      interactionKind: 'ui',
    });
    await expect(
      f.broker.bridge(
        'pc',
        request('native_ui', { request: { id: 'bad', kind: 'unexpected', title: 'Wrong' } }),
      ),
    ).rejects.toThrow('Invalid native UI');
  });
});
