import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { TaskService, type TaskRepositories } from '../../src/kernel/tasks/index.js';
import { OperationRunner } from '../../src/kernel/operations/index.js';
import { PolicyService } from '../../src/kernel/policy/index.js';
import { ExecutionService } from '../../src/kernel/execution/service.js';
import type {
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';
import { ArtifactStore } from '../../src/runtime/adapters/artifacts.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { RuntimeExecutionFlow, type ExecutionInboxRecord } from '../../src/runtime/flows/execution.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'x-agent-handback-flow-'));
  const db = new KernelDatabase(join(directory, 'host.sqlite'));
  cleanup.push(async () => {
    db.close();
    const target = await realpath(directory),
      base = await realpath(tmpdir());
    const path = relative(base, target);
    if (!path || isAbsolute(path) || path.startsWith('..') || !path.startsWith('x-agent-handback-flow-'))
      throw new Error('Unsafe handback flow cleanup');
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  let sequence = 0;
  const ids = { next: () => `id-${++sequence}` },
    clock = { now: () => '2026-11-13T00:00:00.000Z' };
  const identity = { agentId: 'x1', ownerId: 'owner' };
  const owner = { id: 'owner', kind: 'owner' as const, verified: true };
  const operations = new OperationRunner({ operations: db.repository('operations'), uow: db, clock, ids });
  const repos: TaskRepositories = {
    tasks: db.repository('tasks'),
    inputs: db.repository('inputs'),
    assignments: db.repository('assignments'),
    decisions: db.repository('decisions'),
    followups: db.repository('followups'),
    dependencies: db.repository('dependencies'),
    assessments: db.repository('acceptances'),
    reports: db.repository('reports'),
  };
  const tasks = new TaskService({
    repos,
    uow: db,
    clock,
    ids,
    identity,
    operations,
    policy: new PolicyService({ identity, rules: db.repository('policies'), clock }),
  });
  const observations = new Map<string, WorkerObservation>();
  const gateway: WorkerGateway = {
    capabilities: () => ({
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: true,
      learningProposal: true,
      cooperativeStop: true,
      detachable: true,
    }),
    start: async (spec) => {
      observations.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'running',
        events: [],
        observedAt: clock.now(),
      });
      return {
        commandId: `start:${spec.assignmentId}`,
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
      };
    },
    observe: async (assignmentId) => observations.get(assignmentId)!,
    deliverInput: async (assignmentId) => ({
      commandId: `input:${assignmentId}`,
      assignmentId,
      stage: 'delivered',
      scope: 'local_assignment',
    }),
    requestStop: async (assignmentId) => ({
      commandId: `stop:${assignmentId}`,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_assignment',
    }),
    detach: async (assignmentId) => ({
      commandId: `detach:${assignmentId}`,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_tracking',
    }),
  };
  const events = db.repository<ExecutionInboxRecord>('runtime_events');
  const execution = new ExecutionService({
    executions: db.assignmentExecutions(),
    sessions: db.repository('sessions'),
    nodes: db.repository('nodes'),
    uow: db,
    clock,
    ids,
    gateway,
    onFact: (fact) => events.save({ id: fact.id, fact, state: 'pending' }),
  });
  execution.registerNode({
    id: 'host',
    roles: ['harness'],
    harnesses: ['pi'],
    resources: [],
    agentProfiles: [{ harness: 'pi', id: 'default', revision: '1' }],
    harnessCapabilities: { pi: gateway.capabilities({ nodeId: 'host', harness: 'pi' }) },
    bootId: 'boot',
    lastSeenAt: clock.now(),
  });
  const handback = vi.fn((input: Parameters<TaskService['returnInput']>[0]) => tasks.returnInput(input));
  const flow = new RuntimeExecutionFlow({
    tasks,
    execution,
    memory: { initialRecall: async () => [] },
    artifacts: new ArtifactStore(join(directory, 'artifacts'), db.repository('artifacts'), ids),
    uow: db,
    events,
    operations,
    config: runtimeConfig({ X_AGENT_TOKEN: 'handback-flow-fixture-token', X_AGENT_NEXT_DATA_DIR: directory }),
    onHandback: handback,
  });
  const task = tasks.create({
    principal: owner,
    informationId: 'original',
    threadId: 'thread',
    text: 'Work A',
    authorization: {
      id: 'scope',
      revision: 1,
      actorId: owner.id,
      readScopes: [],
      writeScopes: [],
      allowedPeers: [],
      allowedAudience: [],
      allowedNodes: ['host'],
      allowMemory: false,
      allowExternal: false,
      allowRetention: false,
    },
  });
  const run = (await flow.start(task.id, task.currentAssignmentId!))!;
  await flow.processFacts();
  return { task, tasks, owner, flow, execution, run, observations, handback };
}

describe('D validates Worker input responsibility before application callbacks', () => {
  it('preserves a partial transfer in a recovery package while retaining the original text and unfinished A responsibility', async () => {
    const f = await setup();
    const mixed = 'Continue the A diagnostic. Arrange Friday meeting.';
    const input = f.tasks.addInput(f.task.id, f.owner, 'mixed', mixed, { routeRevision: 3 });
    await f.flow.input(f.task.id, input.id, f.run.id);
    await f.flow.handbackInput(f.run.spec, {
      inputId: input.id,
      routeRevision: 3,
      reason: 'Meeting is separate from the A diagnostic',
      remainderText: 'Arrange Friday meeting.',
    });
    const retained = f.tasks.inputs(f.task.id).find((value) => value.id === input.id)!;
    expect(retained.text).toBe(mixed);
    expect(retained.disposition).toBe('pending');
    const next = f.tasks.assign(f.task.id);
    const rebuilt = (await f.flow.start(f.task.id, next.id))!;
    expect(rebuilt.spec.session).toBeUndefined();
    for (const payload of [rebuilt.spec.inputs, rebuilt.spec.recovery!.inputs]) {
      expect(payload).toContainEqual(
        expect.objectContaining({
          id: input.id,
          text: mixed,
          role: 'work',
          routeRevision: 3,
          returnedRemainder: {
            text: 'Arrange Friday meeting.',
            reason: 'Meeting is separate from the A diagnostic',
          },
        }),
      );
    }
    expect(f.tasks.inputs(f.task.id).find((value) => value.id === input.id)?.text).toBe(mixed);
  });

  it('rejects unsupplied live input and permits it after actual delivery to the current Assignment', async () => {
    const f = await setup();
    const input = f.tasks.addInput(f.task.id, f.owner, 'late', 'Another item', { routeRevision: 5 });
    await expect(
      f.flow.handbackInput(f.run.spec, { inputId: input.id, routeRevision: 5, reason: 'Other work' }),
    ).rejects.toThrow('not supplied');
    expect(f.handback).not.toHaveBeenCalled();
    await f.flow.input(f.task.id, input.id, f.run.id);
    await f.flow.handbackInput(f.run.spec, { inputId: input.id, routeRevision: 5, reason: 'Other work' });
    expect(f.handback).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: f.task.id,
        assignmentId: f.run.id,
        epoch: f.run.epoch,
        inputId: input.id,
        routeRevision: 5,
      }),
    );
    expect(f.tasks.get(f.task.id).status).toBe('running');
  });

  it('keeps a persisted handback retry idempotent after the Task transferred, but rejects a changed replay', async () => {
    const f = await setup();
    const input = f.tasks.inputs(f.task.id)[0]!;
    const request = { inputId: input.id, routeRevision: 1, reason: 'This request belongs elsewhere' };
    await f.flow.handbackInput(f.run.spec, request);
    expect(f.tasks.get(f.task.id).status).toBe('transferred');
    await expect(f.flow.handbackInput(f.run.spec, request)).resolves.toMatchObject({
      disposition: 'returned',
    });
    await expect(
      f.flow.handbackInput(f.run.spec, { ...request, reason: 'Changed reason' }),
    ).rejects.toThrow();
    expect(f.handback).toHaveBeenCalledTimes(2);
  });

  it('rejects reference, wrong revision and a superseded Assignment without changing responsibility', async () => {
    const f = await setup();
    const input = f.tasks.inputs(f.task.id)[0]!;
    const reference = f.tasks.addInput(f.task.id, f.owner, 'reference', 'Data only', { role: 'reference' });
    await expect(
      f.flow.handbackInput(f.run.spec, { inputId: reference.id, routeRevision: 1, reason: 'Other work' }),
    ).rejects.toThrow('invalid work input');
    await expect(
      f.flow.handbackInput(f.run.spec, { inputId: input.id, routeRevision: 22, reason: 'Other work' }),
    ).rejects.toThrow('routing revision');
    f.tasks.assign(f.task.id);
    await expect(
      f.flow.handbackInput(f.run.spec, { inputId: input.id, routeRevision: 1, reason: 'Other work' }),
    ).rejects.toThrow('stale or inactive');
    expect(f.handback).not.toHaveBeenCalled();
    expect(f.tasks.inputs(f.task.id).find((value) => value.id === input.id)?.disposition).toBe('pending');
  });

  it('does not claim that launch inputs were handled just because a terminal report arrived', async () => {
    const f = await setup();
    f.observations.set(f.run.id, {
      assignmentId: f.run.id,
      state: 'result',
      events: [],
      observedAt: '2026-11-13T00:00:00.000Z',
      report: {
        assignmentId: f.run.id,
        epoch: f.run.epoch,
        outcome: 'result',
        text: 'A result without declared input coverage',
        artifacts: [],
      },
    });
    await f.execution.poll();
    await f.flow.processFacts();
    expect(f.tasks.get(f.task.id).status).not.toBe('completed');
    expect(f.tasks.inputs(f.task.id)[0]?.disposition).toBe('pending');
  });
});
