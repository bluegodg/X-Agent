import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { systemClock } from '../../src/runtime/shared/system.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { RuntimeTaskHistoryReader } from '../../src/runtime/flows/task-history.js';
import type { DecisionModel } from '../../src/kernel/decision/index.js';
import type { Task } from '../../src/kernel/tasks/index.js';
import type { InformationRouting } from '../../src/kernel/information/index.js';
import type {
  ExecutionInput,
  ExecutionReport,
  AssignmentExecutionSpec,
  WorkerBridge,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';

type Runtime = Awaited<ReturnType<typeof createRuntime>>;
const runtimes: Runtime[] = [];
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const runtime of runtimes.splice(0)) await runtime.api.close();
  for (const root of roots.splice(0)) {
    const absolute = resolve(root);
    if (!absolute.startsWith(resolve(tmpdir()) + sep) || !basename(absolute).startsWith('xagent-routing-'))
      throw new Error('Unexpected test cleanup target');
    await rm(absolute, { recursive: true, force: true });
  }
});

class Harness implements WorkerGateway {
  specs = new Map<string, AssignmentExecutionSpec>();
  observations = new Map<string, WorkerObservation>();
  inputs = new Map<string, ExecutionInput[]>();
  stopped: string[] = [];
  capabilities() {
    return {
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: false,
      learningProposal: false,
      cooperativeStop: true,
      detachable: true,
      inputHandback: true,
    };
  }
  async start(spec: AssignmentExecutionSpec) {
    this.specs.set(spec.assignmentId, structuredClone(spec));
    if (!this.observations.has(spec.assignmentId))
      this.observations.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'running',
        events: [],
        observedAt: new Date().toISOString(),
      });
    return {
      commandId: `start:${spec.assignmentId}`,
      assignmentId: spec.assignmentId,
      stage: 'confirmed' as const,
      scope: 'local_assignment' as const,
      session: {
        kind: 'native' as const,
        harness: spec.placement.harness,
        nodeId: spec.placement.nodeId,
        opaqueRef: `test-session:${spec.taskId}`,
        contextGeneration: 1,
      },
    };
  }
  async observe(id: string) {
    return structuredClone(
      this.observations.get(id) ?? {
        assignmentId: id,
        state: 'unknown' as const,
        events: [],
        observedAt: new Date().toISOString(),
      },
    );
  }
  async deliverInput(id: string, _placement: unknown, input: ExecutionInput) {
    const snapshot = this.observations.get(id)!;
    if (snapshot.state === 'result') {
      const at = new Date().toISOString();
      this.observations.set(id, {
        ...snapshot, state: 'running', report: undefined, observedAt: at,
        events: [...snapshot.events, {
          id: 'resumed:' + input.id, type: 'started', inputId: input.id, at,
          assignmentId: id, epoch: this.specs.get(id)!.epoch,
        }],
      });
    }
    this.inputs.set(id, [...(this.inputs.get(id) ?? []), structuredClone(input)]);
    return {
      commandId: `input:${input.id}`,
      assignmentId: id,
      ...(input.nextAssignment
        ? {
            delivery: {
              requestedTiming: 'followup' as const,
              appliedTiming: 'followup' as const,
              busy: true,
              wake: false,
              deferredToNextAssignment: true,
            },
          }
        : {}),
      stage: 'delivered' as const,
      scope: 'local_assignment' as const,
    };
  }
  async requestStop(id: string) {
    this.stopped.push(id);
    this.observations.set(id, {
      ...(await this.observe(id)),
      state: 'stopped',
      observedAt: new Date().toISOString(),
    });
    return {
      commandId: `stop:${id}`,
      assignmentId: id,
      stage: 'confirmed' as const,
      scope: 'local_assignment' as const,
    };
  }
  async detach(id: string) {
    return {
      commandId: `detach:${id}`,
      assignmentId: id,
      stage: 'confirmed' as const,
      scope: 'local_tracking' as const,
    };
  }
  finish(
    spec: AssignmentExecutionSpec,
    handledInputIds: string[],
    text = 'Completed the work',
    options: Pick<ExecutionReport, 'progressOnly' | 'readyReported' | 'replyId'> = {},
  ) {
    this.observations.set(spec.assignmentId, {
      assignmentId: spec.assignmentId,
      state: 'result',
      events: this.observations.get(spec.assignmentId)?.events ?? [],
      observedAt: new Date().toISOString(),
      report: {
        assignmentId: spec.assignmentId,
        epoch: spec.epoch,
        outcome: 'result',
        text,
        artifacts: [],
        handledInputIds,
        ...options,
      },
    });
  }
  issue(spec: AssignmentExecutionSpec, question = 'Which period?') {
    this.observations.set(spec.assignmentId, {
      assignmentId: spec.assignmentId,
      state: 'running',
      observedAt: new Date().toISOString(),
      events: [
        {
          id: `question:${spec.assignmentId}`,
          assignmentId: spec.assignmentId,
          epoch: spec.epoch,
          type: 'needs_input',
          at: new Date().toISOString(),
          issue: { id: 'period', kind: 'needs_input', origin: 'worker_material', question, sourceRefs: [] },
        },
      ],
    });
  }
}

async function fixture(
  decide: DecisionModel['decide'] = async () => ({ action: 'new', reason: 'Independent original request' }),
) {
  const root = await mkdtemp(join(tmpdir(), 'xagent-routing-'));
  roots.push(root);
  const config = runtimeConfig({
    X_AGENT_ID: 'routing-agent',
    X_AGENT_OWNER_ID: 'owner',
    X_AGENT_TOKEN: 'routing-isolated-owner-token',
    X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'inbox'),
    X_AGENT_CONCURRENCY: '4',
  });
  const harness = new Harness();
  let bridge: WorkerBridge;
  const calls: Parameters<DecisionModel['decide']>[0][] = [];
  const overrides = {
    reviewReply: async (input: { text: string }) => input.text,
    decision: {
      decide: async (...args: Parameters<DecisionModel['decide']>) => {
        calls.push(structuredClone(args[0]));
        return decide(...args);
      },
    },
    worker: (value: WorkerBridge) => {
      bridge = value;
      return harness;
    },
  };
  let runtime = await createRuntime(config, overrides);
  runtimes.push(runtime);
  const tick = async (count = 6) => {
    for (let i = 0; i < count; i++) await runtime.api.tick();
  };
  const create = async (text: string, threadId = text) => {
    const task = runtime.api.createTask({ sourceId: `create:${text}`, text, threadId }) as Task;
    await tick();
    return runtime.services.tasks.get(task.id);
  };
  const spec = (taskId: string) =>
    [...harness.specs.values()].filter((value) => value.taskId === taskId).at(-1)!;
  const handback = async (taskId: string, inputId: string, remainderText?: string) => {
    const input = runtime.services.tasks.inputs(taskId).find((value) => value.id === inputId)!;
    return bridge!.handbackInput!(spec(taskId), {
      inputId,
      routeRevision: input.routeRevision ?? 1,
      reason: 'This belongs to another responsibility',
      ...(remainderText ? { remainderText } : {}),
    });
  };
  return {
    get runtime() {
      return runtime;
    },
    harness,
    calls,
    tick,
    create,
    spec,
    handback,
    bridge: () => bridge!,
    restart: async () => {
      await runtime.api.close();
      runtimes.splice(runtimes.indexOf(runtime), 1);
      runtime = await createRuntime(config, overrides);
      runtimes.push(runtime);
    },
  };
}

describe('information responsibility through real F/R/T/D application boundaries', () => {
  it('lets infrastructure routing failures reach durable retry instead of inventing a private-target deferral', async () => {
    const f = await fixture();
    const received = f.runtime.services.information.receive({
      principal: f.runtime.api.owner,
      sourceId: 'storage-failure',
      text: 'A normal message',
    });
    vi.spyOn(f.runtime.services.information, 'route').mockImplementationOnce(() => {
      throw new Error('Temporary repository read failure');
    });
    await expect(f.runtime.flows.information.decide(received.information.id)).rejects.toThrow(
      'Temporary repository',
    );
    expect(f.runtime.services.information.get(received.information.id).status).toBe('received');
  });

  it('retains a verified but unavailable explicit target as a visible domain deferral', async () => {
    const f = await fixture();
    const received = f.runtime.services.information.receive({
      principal: f.runtime.api.owner,
      sourceId: 'unavailable-target',
      taskRef: 'missing',
      text: 'Continue that work',
    });
    await f.runtime.flows.information.decide(received.information.id);
    expect(f.runtime.services.information.get(received.information.id).status).toBe('deferred');
    expect(
      f.runtime.services.feedback
        .snapshot()
        .incidents.some((notice) => notice.code === 'TASK_REFERENCE_UNAVAILABLE'),
    ).toBe(true);
  });
  it('keeps a repeatedly invalid attachment visible after bounded retries without creating a replacement Task', async () => {
    const f = await fixture(async () => ({
      action: 'attach',
      reason: 'A destination is remembered but no field was supplied',
    }));
    const received = (await f.runtime.api.receive({
      sourceId: 'never-valid-attach',
      text: 'Please continue my existing work',
    })) as { information: { id: string } };
    for (let attempt = 1; attempt <= 3; attempt++) {
      const op = f.runtime.services.operations
        .list()
        .find(
          (item) =>
            item.kind === 'information.decide' && item.payload.informationId === received.information.id,
        )!;
      const delay = Math.max(0, Date.parse(op.notBefore) - Date.now());
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay + 10));
      await f.tick();
      expect(f.calls).toHaveLength(attempt * 2);
      expect(f.runtime.services.tasks.list()).toEqual([]);
    }
    expect(f.runtime.services.information.get(received.information.id).status).toBe('deferred');
    expect(
      f.runtime.services.operations
        .list()
        .find(
          (item) =>
            item.kind === 'information.decide' && item.payload.informationId === received.information.id,
        ),
    ).toMatchObject({ state: 'failed', attempts: 3 });
    expect(
      (f.runtime.api.feedback() as { incidents: Array<Record<string, unknown>> }).incidents.find(
        (item) => item.informationId === received.information.id,
      ),
    ).toMatchObject({ state: 'failed', code: 'ROUTING_FAILED', requiresAction: true });
  });

  it('rolls back input registration if cancellation wins after the program target check but before T commits', async () => {
    let target = '',
      calls = 0,
      cancelAfterCheck = true;
    const f = await fixture(async () => {
      calls++;
      return calls === 1
        ? { action: 'attach', taskId: target, reason: 'A previously valid existing owner' }
        : { action: 'new', reason: 'The stopped owner cannot continue this independent input' };
    });
    const old = await f.create('Commit race old work', 'commit-race-old');
    // 单独推进业务时钟，确保在重试到期前可以观察并发取消造成的事务回滚。
    let now = systemClock.now();
    vi.spyOn(systemClock, 'now').mockImplementation(() => now);
    target = old.id;
    const priorInputs = f.runtime.services.tasks.inputs(target);
    const read = RuntimeTaskHistoryReader.prototype.readHistory;
    vi.spyOn(RuntimeTaskHistoryReader.prototype, 'readHistory').mockImplementation(async function (
      this: RuntimeTaskHistoryReader,
      input,
    ) {
      const view = await read.call(this, input);
      if (cancelAfterCheck && input.taskId === target && input.limit === 1) {
        cancelAfterCheck = false;
        f.runtime.services.tasks.requestStop(target, { id: 'owner', kind: 'owner', verified: true });
      }
      return view;
    });
    const received = (await f.runtime.api.receive({
      sourceId: 'commit-race-new',
      text: 'New information',
      threadId: 'commit-race-new',
    })) as { information: { id: string } };
    await f.tick();
    expect(calls).toBe(1);
    expect(f.runtime.services.tasks.inputs(target)).toEqual(priorInputs);
    expect(f.runtime.services.information.get(received.information.id).status).toBe('received');
    expect(f.runtime.api.routing(received.information.id)).toEqual([]);
    const command = f.runtime.services.operations
      .list()
      .find(
        (op) => op.kind === 'information.decide' && op.payload.informationId === received.information.id,
      )!;
    expect(command).toMatchObject({ state: 'pending', attempts: 1 });
    expect(Date.parse(command.notBefore)).toBeGreaterThan(Date.parse(now));
    now = command.notBefore;
    await f.tick();
    expect(calls).toBe(2);
    expect(f.runtime.services.information.get(received.information.id)).toMatchObject({ status: 'bound' });
    expect(f.runtime.services.information.get(received.information.id).taskId).not.toBe(target);
    expect(f.runtime.services.tasks.inputs(target)).toEqual(priorInputs);
  });

  it('pauses repeated whole-input handbacks durably, reports the problem and only resets the budget on explicit retry', async () => {
    const f = await fixture();
    const original = await f.create('An input which no Worker can yet own');
    const initial = f.runtime.services.tasks.inputs(original.id)[0]!;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const info = f.runtime.services.information.get(initial.informationId);
      const current = info.taskId!;
      const input = f.runtime.services.tasks.inputs(current).find((item) => item.informationId === info.id)!;
      await f.handback(current, input.id);
      if (attempt === 2) await f.restart();
      await f.tick();
    }
    const stopped = f.runtime.services.information.get(initial.informationId);
    expect(stopped).toMatchObject({ status: 'deferred', routeRevision: 4, consecutiveFullHandbacks: 3 });
    expect(stopped.taskId).toBeUndefined();
    expect(stopped.excludedTaskIds).toHaveLength(3);
    expect(f.runtime.services.tasks.list()).toHaveLength(3);
    const incident = (
      f.runtime.api.feedback() as { incidents: Array<Record<string, unknown>> }
    ).incidents.find((item) => item.informationId === initial.informationId);
    expect(incident).toMatchObject({
      code: 'INFORMATION_HANDOFF_LIMIT',
      requiresAction: true,
      state: 'waiting',
    });
    await f.restart();
    await f.tick();
    expect(f.runtime.services.information.get(initial.informationId)).toEqual(stopped);
    expect(f.runtime.services.tasks.list()).toHaveLength(3);
    f.runtime.api.retryInformation(initial.informationId);
    await f.tick();
    const retried = f.runtime.services.information.get(initial.informationId);
    expect(retried).toMatchObject({ status: 'bound', routeRevision: 5, consecutiveFullHandbacks: 0 });
    expect(retried.excludedTaskIds).toEqual(stopped.excludedTaskIds);
    expect(retried.taskId).not.toBe(original.id);
    expect(f.runtime.services.tasks.list()).toHaveLength(4);
    expect(
      (f.runtime.api.feedback() as { incidents: Array<Record<string, unknown>> }).incidents.find(
        (item) => item.id === incident!.id,
      ),
    ).toMatchObject({ state: 'resolved' });
  });

  it('does not turn a missing attachment target into a new Task while R corrects the same information', async () => {
    let destination = '';
    const f = await fixture(async (input) => {
      if (!('correction' in input))
        return { action: 'attach', reason: `The correct existing work is ${destination}` };
      return { action: 'attach', taskId: destination, reason: 'Corrected complete destination' };
    });
    const a = await f.create('Wrong work');
    const b = await f.create('Existing correct work');
    destination = b.id;
    const input = f.runtime.services.tasks.inputs(a.id)[0]!;
    await f.handback(a.id, input.id);
    await f.tick();
    expect(f.runtime.services.information.get(input.informationId)).toMatchObject({
      taskId: b.id,
      routeRevision: 2,
    });
    expect(f.runtime.services.tasks.list()).toHaveLength(2);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]!.contextId).not.toBe(f.calls[1]!.contextId);
  });

  it.each(['thread', 'reply', 'task'] as const)(
    'reroutes a new %s-linked message through R after the old Task is cancelled',
    async (hint) => {
      const f = await fixture();
      const old = await f.create('Cancelled responsibility', 'old-topic');
      const original = f.runtime.services.information.get(
        f.runtime.services.tasks.inputs(old.id)[0]!.informationId,
      );
      await f.runtime.api.stop(old.id);
      await f.tick();
      expect(f.runtime.services.tasks.get(old.id).status).toBe('cancelled');
      const assignments = f.runtime.services.tasks.assignments(old.id);
      const inputs = f.runtime.services.tasks.inputs(old.id);
      const received = (await f.runtime.api.receive({
        sourceId: `after-cancel:${hint}`,
        text: 'Please handle this new message',
        threadId: hint === 'thread' ? 'old-topic' : `new-topic:${hint}`,
        ...(hint === 'reply' ? { replyTo: original.sourceId } : {}),
        ...(hint === 'task' ? { taskId: old.id } : {}),
      })) as { information: { id: string } };
      expect(f.runtime.services.information.route(received.information.id).kind).toBe('decide');
      await f.tick();
      const info = f.runtime.services.information.get(received.information.id);
      expect(f.calls).toHaveLength(1);
      expect(info.status).toBe('bound');
      expect(info.taskId).not.toBe(old.id);
      expect(f.harness.specs.size).toBe(2);
      expect(f.runtime.services.tasks.get(old.id).status).toBe('cancelled');
      expect(f.runtime.services.tasks.assignments(old.id)).toEqual(assignments);
      expect(f.runtime.services.tasks.inputs(old.id)).toEqual(inputs);
      const next = f.runtime.services.tasks.get(info.taskId!);
      f.harness.finish(
        f.spec(next.id),
        f.runtime.services.tasks.pendingWork(next.id).map((input) => input.id),
        'Reply to the new message',
      );
      await f.tick();
      expect(f.runtime.services.tasks.get(next.id).status).toBe('completed');
    },
  );

  it('sends a message to R while the only subscribed Task is still cancelling', async () => {
    const f = await fixture();
    const task = await f.create('Cancellation still in progress', 'cancelling-topic');
    await f.runtime.api.stop(task.id);
    expect(f.runtime.services.tasks.get(task.id).status).toBe('cancel_requested');
    const received = (await f.runtime.api.receive({
      sourceId: 'during-single-cancel',
      text: 'A fresh request',
      threadId: 'cancelling-topic',
    })) as { information: { id: string } };
    expect(f.runtime.services.information.route(received.information.id).kind).toBe('decide');
    expect(() => f.runtime.services.information.bind(received.information.id, task.id)).toThrow('cancel');
    await f.tick();
    expect(f.calls).toHaveLength(1);
    expect(f.runtime.services.information.get(received.information.id).taskId).not.toBe(task.id);
  });

  it('does not attach during cancellation and leaves a surviving work subscription usable', async () => {
    const f = await fixture();
    const a = await f.create('Stopping work', 'shared-topic');
    const b = await f.create('Surviving work', 'shared-topic');
    await f.runtime.api.stop(a.id);
    expect(f.runtime.services.tasks.get(a.id).status).toBe('cancel_requested');
    const received = (await f.runtime.api.receive({
      sourceId: 'during-cancel',
      text: 'Continue the surviving work',
      threadId: 'shared-topic',
    })) as { information: { id: string } };
    expect(f.runtime.services.information.route(received.information.id)).toMatchObject({
      kind: 'attach',
      taskId: b.id,
    });
    await f.tick();
    expect(f.calls).toHaveLength(0);
    expect(f.runtime.services.information.get(received.information.id).taskId).toBe(b.id);
    expect(f.runtime.services.tasks.inputs(a.id)).toHaveLength(1);
  });

  it('keeps the old subscription for explicit resume without reviving it from ordinary input', async () => {
    const f = await fixture();
    const task = await f.create('Explicitly resumable work', 'resume-topic');
    await f.runtime.api.stop(task.id);
    await f.tick();
    const inputs = f.runtime.services.tasks.inputs(task.id);
    expect(() =>
      f.runtime.services.tasks.addInput(task.id, f.runtime.api.owner, 'blocked-direct', 'Implicit resume'),
    ).toThrow('cancel');
    expect(f.runtime.services.tasks.inputs(task.id)).toEqual(inputs);
    await f.runtime.api.resume(task.id);
    await f.tick();
    const received = (await f.runtime.api.receive({
      sourceId: 'after-explicit-resume',
      text: 'Continue now',
      threadId: 'resume-topic',
    })) as { information: { id: string } };
    await f.tick();
    expect(f.calls).toHaveLength(0);
    expect(f.runtime.services.information.get(received.information.id).taskId).toBe(task.id);
    expect(f.runtime.services.tasks.get(task.id).status).toBe('running');
  });

  it('rechecks a stale R attachment when cancellation wins and corrects the decision before committing input', async () => {
    let target = '';
    let attempts = 0;
    const f = await fixture(async (_input, tools) => {
      attempts++;
      const found = await tools.findTasks('Race destination');
      if (attempts === 1) {
        expect(found.attachableTaskIds).toContain(target);
        await f.runtime.api.stop(target);
        return { action: 'attach', taskId: target, reason: 'The model read it before cancellation' };
      }
      expect(found.tasks.some((task) => task.id === target)).toBe(true);
      expect(found.attachableTaskIds).not.toContain(target);
      expect((await tools.readTaskHistory(target)).attachable).toBe(false);
      return { action: 'new', reason: 'Stopped work is history; give this message a fresh owner' };
    });
    const task = await f.create('Race destination', 'race-original');
    target = task.id;
    const priorInputs = f.runtime.services.tasks.inputs(task.id);
    const received = (await f.runtime.api.receive({
      sourceId: 'race-source',
      text: 'A newly arrived request',
      threadId: 'race-new',
    })) as { information: { id: string } };
    await f.tick();
    expect(attempts).toBe(2);
    expect(f.runtime.services.tasks.inputs(task.id)).toEqual(priorInputs);
    const command = f.runtime.services.operations
      .list()
      .find(
        (operation) =>
          operation.kind === 'information.decide' &&
          operation.payload.informationId === received.information.id,
      )!;
    expect(command).toMatchObject({ state: 'acknowledged', attempts: 1 });
    expect(f.runtime.services.tasks.get(task.id).status).toBe('cancelled');
    const info = f.runtime.services.information.get(received.information.id);
    expect(info.status).toBe('bound');
    expect(info.taskId).not.toBe(task.id);
    expect(f.runtime.services.tasks.inputs(task.id)).toEqual(priorInputs);
    expect(f.runtime.services.tasks.assignments(task.id)).toHaveLength(1);
  });

  it('hands A back to an existing B after authorized history lookup without changing source identity', async () => {
    let target = '';
    const f = await fixture(async (input, tools) => {
      expect(input.information.excludedTaskIds).toHaveLength(1);
      const found = await tools.findTasks('Finance B');
      expect(found.tasks.some((task) => task.id === target)).toBe(true);
      await tools.readTaskHistory(target, 'inputs');
      return { action: 'attach', taskId: target, reason: 'Source refers to Finance B' };
    });
    const a = await f.create('Task A');
    const b = await f.create('Finance B');
    target = b.id;
    await f.runtime.api.receive({
      sourceId: 'misrouted',
      text: 'Finance update for B',
      taskId: a.id,
      threadId: 'A-topic',
    });
    await f.tick();
    const input = f.runtime.services.tasks
      .inputs(a.id)
      .find((value) => value.text === 'Finance update for B')!;
    expect(input.delivery).toBe('accepted');
    const assignmentId = f.spec(a.id).assignmentId;
    expect(f.harness.inputs.get(assignmentId)).toContainEqual(expect.objectContaining({ id: input.id }));
    await f.handback(a.id, input.id);
    await f.tick();
    expect(f.runtime.services.tasks.inputs(a.id).find((value) => value.id === input.id)!.disposition).toBe(
      'returned',
    );
    const received = f.runtime.services.tasks
      .inputs(b.id)
      .find((value) => value.informationId === input.informationId)!;
    expect(received.routeRevision).toBe(2);
    expect(f.runtime.services.information.get(input.informationId)).toMatchObject({
      taskId: b.id,
      actorId: 'owner',
      text: input.text,
    });
    const history = f.runtime.api.routing(input.informationId) as InformationRouting[];
    expect(history.map((route) => route.state)).toEqual(['returned', 'active']);
    expect(f.runtime.services.tasks.get(a.id).status).toBe('running');
    expect(f.runtime.services.tasks.get(a.id).currentAssignmentId).toBe(assignmentId);
  });

  it('creates a fresh Task when no existing work fits and will not attach back to excluded A', async () => {
    let oldTask = '';
    const f = await fixture(async (input, tools) => {
      expect(input.information.excludedTaskIds).toContain(oldTask);
      const found = await tools.findTasks('');
      expect(found.attachableTaskIds).not.toContain(oldTask);
      if (input.correction)
        return { action: 'new', reason: 'No permitted prior owner fits this independent work' };
      // An invalid old-model suggestion needs an explicit corrected action.
      return { action: 'attach', taskId: oldTask, reason: 'Incorrect attempt to return to sender' };
    });
    const a = await f.create('New independent work');
    oldTask = a.id;
    const input = f.runtime.services.tasks.inputs(a.id)[0]!;
    await f.handback(a.id, input.id);
    await f.tick();
    const owner = f.runtime.services.information.get(input.informationId).taskId!;
    expect(owner).not.toBe(a.id);
    expect(f.runtime.services.tasks.list()).toHaveLength(2);
    expect(f.runtime.services.tasks.get(a.id).status).toBe('transferred');
    expect(f.harness.stopped).toContain(f.spec(a.id).assignmentId);
    expect(f.runtime.services.tasks.inputs(owner)[0]!.informationId).toBe(input.informationId);
    expect(f.calls).toHaveLength(2);
  });

  it('keeps a required collaboration with the original task after handing back its only pending additional input', async () => {
    const scenario = await fixture();
    const { tasks, operations } = scenario.runtime.services;
    const finance = await scenario.create('Summarize the confirmed financial figures', 'finance-thread');
    const original = tasks.inputs(finance.id)[0]!;
    const firstRun = scenario.spec(finance.id);
    const owner = { id: 'owner', kind: 'owner' as const, verified: true };
    const dependency = tasks.delegateRequest(finance.id, owner, {
      peerId: 'accountant',
      goal: 'Confirm the financial figures',
      required: true,
    });
    scenario.harness.finish(firstRun, [original.id], 'Prepared the summary, awaiting confirmation.', {
      readyReported: true, replyId: 'premature',
    });
    await scenario.tick();
    expect(tasks.get(finance.id).status).toBe('waiting_external');

    await scenario.runtime.api.receive({
      sourceId: 'stray-hotel-request',
      text: 'Change the hotel booking to Saturday',
      threadId: 'finance-thread',
    });
    await scenario.tick();
    const [hotel] = tasks.pendingWork(finance.id);
    expect(hotel?.text).toBe('Change the hotel booking to Saturday');
    const handbackRun = scenario.spec(finance.id);
    expect(handbackRun.assignmentId).toBe(firstRun.assignmentId);
    await scenario.handback(finance.id, hotel!.id);
    expect(tasks.get(finance.id).status).not.toBe('transferred');
    expect(
      operations
        .list()
        .some(
          (operation) =>
            operation.kind === 'execution.stop' &&
            operation.payload.assignmentId === handbackRun.assignmentId,
        ),
    ).toBe(false);
    scenario.harness.finish(handbackRun, [], 'Returned the unrelated booking.', { progressOnly: true });
    await scenario.tick();
    expect(tasks.get(finance.id).status).toBe('waiting_external');
    expect(scenario.runtime.services.information.get(hotel!.informationId).taskId).not.toBe(finance.id);
    expect(
      (scenario.runtime.api.task(finance.id) as { deliveredResults: unknown[] }).deliveredResults,
    ).toEqual([]);

    await tasks.receiveDependency(dependency.id, 'accountant', {
      kind: 'result',
      text: 'Confirmed profit: 28',
    });
    await scenario.tick();
    const resumed = scenario.spec(finance.id);
    const material = tasks
      .inputs(finance.id)
      .find((entry) => entry.dependencyResult?.dependencyId === dependency.id)!;
    expect([
      ...(resumed.inputs ?? []),
      ...(scenario.harness.inputs.get(resumed.assignmentId) ?? []),
    ]).toContainEqual(expect.objectContaining({ id: material.id, role: 'work' }));
    expect(resumed.workerId).toBe(firstRun.workerId);
    expect(resumed.assignmentId).toBe(firstRun.assignmentId);
    expect(scenario.runtime.services.execution.getExecution(resumed.assignmentId).session?.opaqueRef)
      .toBe('test-session:' + finance.id);
    scenario.harness.finish(resumed, [material.id], 'Final financial summary: confirmed profit 28.', {
      readyReported: true, replyId: 'confirmed',
    });
    await scenario.tick();
    expect(tasks.get(finance.id)).toMatchObject({ workerId: finance.workerId, status: 'completed' });
    expect(
      (scenario.runtime.api.task(finance.id) as { deliveredResults: unknown[] }).deliveredResults,
    ).toEqual([
      expect.objectContaining({
        assignmentId: resumed.assignmentId,
        text: 'Final financial summary: confirmed profit 28.',
        deliveryState: 'acknowledged',
      }),
    ]);
  });

  it('retains the original work when the only remaining input is an unrelated follow-up', async () => {
    const scenario = await fixture();
    const { tasks } = scenario.runtime.services;
    const finance = await scenario.create('Prepare the financial summary', 'finance-thread');
    const original = tasks.inputs(finance.id)[0]!;
    const run = scenario.spec(finance.id);
    tasks.reportInputDisposition({
      taskId: finance.id,
      inputId: original.id,
      assignmentId: run.assignmentId,
      epoch: run.epoch,
      routeRevision: original.routeRevision ?? 1,
      disposition: 'handled',
    });
    await scenario.runtime.api.receive({
      sourceId: 'hotel-follow-up',
      text: 'Move my hotel reservation',
      threadId: 'finance-thread',
    });
    await scenario.tick();
    const [hotel] = tasks.pendingWork(finance.id);
    expect(hotel?.text).toBe('Move my hotel reservation');
    expect(hotel?.delivery).toBe('accepted');
    const followup = scenario.spec(finance.id);
    expect(followup.assignmentId).toBe(run.assignmentId);
    await scenario.handback(finance.id, hotel!.id);
    await scenario.tick();
    expect(tasks.get(finance.id)).toMatchObject({
      status: 'running',
      currentAssignmentId: followup.assignmentId,
    });
    expect(scenario.harness.stopped).not.toContain(followup.assignmentId);
    expect(scenario.runtime.services.information.get(hotel!.informationId).taskId).not.toBe(finance.id);
  });

  it('derives only an exact unhandled fragment and retains its parent while A can finish its own part', async () => {
    const f = await fixture();
    const a = await f.create('Rerun A, and arrange Friday meeting');
    const input = f.runtime.services.tasks.inputs(a.id)[0]!;
    await expect(f.handback(a.id, input.id, 'Invented additional request')).rejects.toThrow();
    await f.handback(a.id, input.id, 'arrange Friday meeting');
    await f.tick();
    const derived = f.runtime.services.information
      .list()
      .find((value) => value.parentInformationId === input.informationId)!;
    expect(derived.text).toBe('arrange Friday meeting');
    expect(derived.actorId).toBe('owner');
    expect(derived.taskId).not.toBe(a.id);
    expect(f.runtime.services.tasks.inputs(derived.taskId!)[0]!.parentInformationId).toBe(
      input.informationId,
    );
    expect(f.runtime.services.tasks.inputs(a.id)[0]!).toMatchObject({
      disposition: 'pending',
      handback: { partial: true },
    });
    f.harness.finish(f.spec(a.id), [input.id], 'A rerun completed');
    await f.tick();
    expect(f.runtime.services.tasks.get(a.id).status).toBe('completed');
  });

  it('stores reference context without waking completed work or making it a completion obligation', async () => {
    const f = await fixture();
    const a = await f.create('Summarize budget');
    f.harness.finish(
      f.spec(a.id),
      f.runtime.services.tasks.pendingWork(a.id).map((input) => input.id),
    );
    await f.tick();
    expect(f.runtime.services.tasks.get(a.id).status).toBe('completed');
    f.runtime.api.reference(a.id, {
      sourceId: 'budget-context',
      text: 'Budget changed to 100',
      reason: 'Background only',
    });
    await f.tick();
    expect(f.runtime.services.tasks.get(a.id).status).toBe('completed');
    expect(f.runtime.services.tasks.assignments(a.id)).toHaveLength(1);
    expect(f.runtime.services.tasks.inputs(a.id).at(-1)!.role).toBe('reference');
    expect(f.calls).toHaveLength(0);
  });

  it('continues an authorized same-Thread work subscription without the legacy followup flag', async () => {
    const f = await fixture();
    const a = await f.create('Work in one topic', 'shared-topic');
    await f.runtime.api.receive({
      sourceId: 'same-topic-next',
      text: 'Use the newly observed error and rerun',
      threadId: 'shared-topic',
    });
    await f.tick();
    expect(f.calls).toHaveLength(0);
    expect(f.runtime.services.tasks.list()).toHaveLength(1);
    const info = f.runtime.services.information.list().find((value) => value.sourceId === 'same-topic-next')!;
    expect(info.followup).toBe(false);
    expect(info.taskId).toBe(a.id);
    const original = f.spec(a.id);
    const input = f.runtime.services.tasks.inputs(a.id).find((value) => value.informationId === info.id)!;
    expect(input.delivery).toBe('accepted');
    expect(f.harness.inputs.get(original.assignmentId)).toEqual([
      expect.objectContaining({ id: input.id, text: input.text }),
    ]);
    f.harness.finish(original, f.runtime.services.tasks.pendingWork(a.id).map(item => item.id), 'Rerun complete.', {
      readyReported: true, replyId: 'rerun',
    });
    await f.tick();
    expect(f.spec(a.id).assignmentId).toBe(original.assignmentId);
    expect(f.runtime.services.tasks.get(a.id).status).toBe('completed');
  });

  it('delivers three accepted followups once to the same Assignment after its first native turn ends', async () => {
    const host = await fixture();
    const { api, flows, services } = host.runtime;
    const task = await host.create('用中文写一则通知');
    const initial = services.tasks.inputs(task.id)[0]!;
    const original = host.spec(task.id);
    const additions = ['法语', '英语', '德语'].map((language) =>
      services.tasks.addInput(task.id, api.owner, language, `再给一份${language}通知`),
    );
    expect(additions.every((input) => !input.deliveryHistory?.length)).toBe(true);
    // Apply the ready receipt before the queued append commands reach their original dispatch.
    host.harness.finish(original, [initial.id], '明天下午开会。', {
      replyId: 'chinese',
      readyReported: true,
    });
    await services.execution.poll();
    await flows.execution.processFacts();
    expect(services.tasks.get(task.id).currentAssignmentId).toBe(original.assignmentId);
    await host.tick();
    expect(host.harness.inputs.get(original.assignmentId)?.map(input => input.id)).toEqual(
      additions.map(input => input.id),
    );
    for (const input of services.tasks.pendingWork(task.id)) {
      expect(input.delivery).toBe('accepted');
      expect(input.consumptionHistory ?? []).toEqual([]);
    }
    host.harness.finish(original, [], 'Native turn ended without a ready submission', { progressOnly: true });
    await host.tick();
    expect(services.tasks.get(task.id).status).toBe('idle');
    expect(services.tasks.assignments(task.id)).toHaveLength(1);
    expect(services.tasks.pendingWork(task.id).map((input) => input.id)).toEqual(
      additions.map((input) => input.id),
    );
    expect((api.task(task.id) as { deliveredResults: Array<{ replyId: string }> }).deliveredResults)
      .toMatchObject([{ replyId: 'chinese' }]);
  });

  it('lets new material reach the Worker and closes the material wait on its normal result', async () => {
    const f = await fixture();
    const a = await f.create('Prepare November report');
    f.harness.issue(f.spec(a.id));
    await f.tick();
    const question = f.runtime.services.tasks.decisions(a.id).find((value) => value.kind === 'needs_input')!;
    expect(question.status).toBe('pending');
    await f.runtime.api.receive({
      sourceId: 'period-answer',
      text: 'November',
      taskId: a.id,
      threadId: 'question-topic',
    });
    await f.tick();
    expect(f.runtime.services.tasks.decisions(a.id).find((value) => value.id === question.id)!.status).toBe(
      'pending',
    );
    const answer = f.runtime.services.tasks.inputs(a.id).find((value) => value.text === 'November')!;
    const spec = f.spec(a.id);
    f.harness.finish(
      spec,
      f.runtime.services.tasks.pendingWork(a.id).map((input) => input.id),
      'Summary period: November',
    );
    await f.tick();
    expect(f.runtime.services.tasks.decisions(a.id).find((value) => value.id === question.id)!.status).toBe(
      'resolved',
    );
  });

  it('recovers a committed handback and pending reroute after Host restart', async () => {
    const f = await fixture();
    const a = await f.create('Independent request');
    const input = f.runtime.services.tasks.inputs(a.id)[0]!;
    await f.handback(a.id, input.id);
    expect(f.runtime.services.information.get(input.informationId).status).toBe('received');
    await f.restart();
    await f.tick();
    const info = f.runtime.services.information.get(input.informationId);
    expect(info.taskId).not.toBe(a.id);
    expect(f.runtime.services.tasks.list()).toHaveLength(2);
    expect(f.runtime.api.routing(info.id)).toHaveLength(2);
  });

  it('keeps an old Assignment late result historical after responsibility has transferred', async () => {
    const f = await fixture();
    const a = await f.create('Wrongly assigned source');
    const input = f.runtime.services.tasks.inputs(a.id)[0]!;
    const oldSpec = f.spec(a.id);
    await f.handback(a.id, input.id);
    await f.tick();
    const newOwner = f.runtime.services.information.get(input.informationId).taskId;
    f.harness.finish(oldSpec, [input.id], 'Late result from former owner');
    await f.tick();
    expect(f.runtime.services.information.get(input.informationId).taskId).toBe(newOwner);
    expect(f.runtime.services.tasks.get(a.id).status).toBe('transferred');
    const detail = f.runtime.api.task(a.id) as { deliveredResults: unknown[] };
    expect(detail.deliveredResults).toEqual([]);
  });

  it('makes concurrent identical full handbacks idempotent across rerouting', async () => {
    const f = await fixture();
    const a = await f.create('One transferred responsibility');
    const input = f.runtime.services.tasks.inputs(a.id)[0]!;
    const results = await Promise.all([f.handback(a.id, input.id), f.handback(a.id, input.id)]);
    expect(results.map((value) => (value as { duplicate: boolean }).duplicate).sort()).toEqual([false, true]);
    await f.tick();
    const newOwner = f.runtime.services.information.get(input.informationId).taskId;
    await f.handback(a.id, input.id);
    await f.tick();
    expect(f.runtime.services.information.get(input.informationId).taskId).toBe(newOwner);
    expect(f.runtime.services.tasks.list()).toHaveLength(2);
    expect(f.runtime.api.routing(input.informationId)).toHaveLength(2);
  });

  it('deduplicates partial handback retries and preserves source conflict checks', async () => {
    const f = await fixture();
    const a = await f.create('Rerun A and book a meeting', 'mixed-topic');
    const input = f.runtime.services.tasks.inputs(a.id)[0]!;
    await Promise.all([
      f.handback(a.id, input.id, 'book a meeting'),
      f.handback(a.id, input.id, 'book a meeting'),
    ]);
    await f.tick();
    await f.handback(a.id, input.id, 'book a meeting');
    await f.tick();
    expect(
      f.runtime.services.information.list().filter((value) => value.parentInputId === input.id),
    ).toHaveLength(1);
    expect(f.runtime.services.tasks.list()).toHaveLength(2);
    await expect(
      f.runtime.api.receive({
        sourceId: 'create:Rerun A and book a meeting',
        text: 'Changed original text',
        threadId: 'mixed-topic',
      }),
    ).rejects.toThrow('Source identity');
    expect(f.runtime.services.information.get(input.informationId).text).toBe(input.text);
  });

  it('does not let a reference assignment replace a primary owner or promote a foreign source identity', async () => {
    const f = await fixture();
    const a = await f.create('Private A');
    const b = await f.create('Private B');
    const input = f.runtime.services.tasks.inputs(a.id)[0]!;
    f.runtime.api.reference(b.id, { informationId: input.informationId, reason: 'Read-only background' });
    expect(f.runtime.services.information.get(input.informationId).taskId).toBe(a.id);
    expect(
      (f.runtime.api.routing(input.informationId) as InformationRouting[]).filter(
        (value) => value.role === 'work' && value.state === 'active',
      ),
    ).toHaveLength(1);
    f.runtime.api.registerPeer({ id: 'colleague', kind: 'human', token: 'isolated-colleague-routing-token' });
    await f.runtime.api.incoming('colleague', {
      id: 'colleague-source',
      senderPeerId: 'colleague',
      recipientPeerId: 'routing-agent',
      text: 'Private colleague material',
      threadId: 'colleague-topic',
      location: { kind: 'direct', id: 'colleague' },
      targetPeerIds: ['routing-agent'],
      audiencePeerIds: ['colleague', 'routing-agent'],
      createdAt: new Date().toISOString(),
    });
    await f.tick();
    const foreign = f.runtime.services.information.list().find((value) => value.actorId === 'colleague')!;
    expect(() => f.runtime.api.reference(a.id, { informationId: foreign.id })).toThrow('not authorized');
    expect(
      (f.runtime.api.routing(foreign.id) as InformationRouting[]).some((value) => value.taskId === a.id),
    ).toBe(false);
    expect(f.runtime.services.tasks.inputs(a.id).some((value) => value.informationId === foreign.id)).toBe(
      false,
    );
  });

  it('upgrades a reference subscription to work when an explicit request assigns that Thread to the same Task', async () => {
    const f = await fixture();
    const b = await f.create('Existing B', 'B-original-topic');
    f.runtime.api.reference(b.id, {
      sourceId: 'reference-seed',
      text: 'Background',
      threadId: 'new-topic',
      subscribe: true,
    });
    await f.runtime.api.receive({
      sourceId: 'explicit-B-work',
      text: 'Now process this as B work',
      taskId: b.id,
      threadId: 'new-topic',
    });
    await f.tick();
    await f.runtime.api.receive({
      sourceId: 'B-work-followup',
      text: 'Continue B with this detail',
      threadId: 'new-topic',
    });
    await f.tick();
    const followup = f.runtime.services.information
      .list()
      .find((value) => value.sourceId === 'B-work-followup')!;
    expect(followup.taskId).toBe(b.id);
    expect(f.runtime.services.tasks.list()).toHaveLength(1);
    expect(f.calls).toHaveLength(0);
  });

  it('enforces one active primary responsibility in SQLite independently of domain checks', () => {
    const db = new KernelDatabase(':memory:');
    try {
      const routes = db.repository<InformationRouting>('information_routing');
      const first: InformationRouting = {
        id: 'route-A',
        informationId: 'source',
        taskId: 'A',
        role: 'work',
        revision: 1,
        state: 'active',
        reason: 'A owns it',
        createdAt: '2026-11-13T08:00:00Z',
      };
      routes.save(first);
      routes.save({ ...first, id: 'reference-B', taskId: 'B', role: 'reference' });
      expect(() => routes.save({ ...first, id: 'route-B', taskId: 'B', revision: 2 })).toThrow(/UNIQUE/);
      expect(routes.list().filter((value) => value.role === 'work' && value.state === 'active')).toHaveLength(
        1,
      );
      routes.save({ ...first, state: 'returned' });
      routes.save({ ...first, id: 'route-B', taskId: 'B', revision: 2 });
      expect(routes.list().find((value) => value.role === 'work' && value.state === 'active')!.taskId).toBe(
        'B',
      );
    } finally {
      db.close();
    }
  });

  it('keeps an input route unique in a fresh database and after reopening it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'xagent-routing-'));
    roots.push(root);
    const path = join(root, 'routes.sqlite');
    const row = {
      taskId: 'task',
      informationId: 'source',
      actorId: 'owner',
      text: 'Original greeting',
      createdAt: '2026-11-12T08:00:00.000Z',
      role: 'work' as const,
      routeRevision: 1,
      disposition: 'pending' as const,
    };
    const first = new KernelDatabase(path);
    try {
      first
        .repository<import('../../src/kernel/tasks/types.js').TaskInput>('inputs')
        .save({ id: 'first', ...row });
    } finally {
      first.close();
    }
    const reopened = new KernelDatabase(path);
    try {
      const inputs = reopened.repository<import('../../src/kernel/tasks/types.js').TaskInput>('inputs');
      expect(() => inputs.save({ id: 'duplicate', ...row })).toThrow(/UNIQUE/);
      expect(inputs.list()).toEqual([{ id: 'first', ...row }]);
    } finally {
      reopened.close();
    }
  });

  it('delivers an owner request transferred across Tasks back to its original information and Thread', async () => {
    let destination = '';
    const f = await fixture(async (_input, tools) => {
      await tools.readTaskHistory(destination, 'overview');
      return { action: 'attach', taskId: destination, reason: 'Continue the existing destination work' };
    });
    const a = await f.create('Original owner request', 'owner-source-thread');
    const b = await f.create('Existing destination work', 'B-unrelated-thread');
    destination = b.id;
    const source = f.runtime.services.tasks.inputs(a.id)[0]!;
    const original = f.runtime.services.information.get(source.informationId);
    await f.handback(a.id, source.id);
    await f.tick();
    const text = 'Result for the original owner request';
    f.harness.finish(
      f.spec(b.id),
      f.runtime.services.tasks.pendingWork(b.id).map((input) => input.id),
      text,
    );
    await f.tick();
    expect(f.runtime.services.tasks.get(b.id).status).toBe('completed');
    const notifications = (f.runtime.api.snapshot() as { notifications: Array<Record<string, unknown>> })
      .notifications;
    const delivered = notifications.find((value) => value.taskId === b.id && value.text === text)!;
    expect(delivered).toMatchObject({
      recipientId: 'owner',
      sourceInformationId: original.id,
      threadId: original.threadId,
    });
    expect(delivered.threadId).not.toBe(b.threadId);
  });

  it.each([false, true])(
    'returns one result for a transferred Peer delegation through disclosure review (multiple ready replies: %s)',
    async (multiple) => {
      let destination = '';
      const f = await fixture(async (_input, tools) => {
        const found = await tools.findTasks('');
        expect(found.attachableTaskIds).toContain(destination);
        return {
          action: 'attach',
          taskId: destination,
          reason: 'The request belongs to this authorized work',
        };
      });
      const b = await f.create('Owner-private destination goal', 'B-owner-thread');
      f.runtime.api.registerPeer({
        id: 'requester',
        kind: 'agent',
        token: 'isolated-requester-routing-token',
      });
      f.runtime.api.setPolicy({ principalId: 'requester', action: 'request_task', effect: 'allow' });
      const spec = f.spec(b.id);
      const access = f.runtime.services.tasks.reportIssue({
        taskId: b.id,
        assignmentId: spec.assignmentId,
        kind: 'scope_change',
        question: 'Allow requester to supply inputs?',
        requestedScope: { allowedPeers: ['requester'] },
      });
      await f.runtime.api.decide(access.id, { approved: true });
      await f.tick();
      await f.runtime.api.incoming('requester', {
        id: 'peer-original',
        senderPeerId: 'requester',
        recipientPeerId: 'routing-agent',
        text: 'Help produce my report',
        threadId: 'peer-original-thread',
        location: { kind: 'direct', id: 'peer-direct' },
        targetPeerIds: ['routing-agent'],
        audiencePeerIds: ['requester', 'routing-agent'],
        createdAt: new Date().toISOString(),
        collaboration: { type: 'request', id: 'original-delegation', goal: 'Help produce my report' },
      });
      await f.tick();
      const a = f.runtime.services.tasks
        .list()
        .find((task) => task.origin?.collaborationId === 'original-delegation')!;
      const source = f.runtime.services.tasks.inputs(a.id)[0]!;
      // This grants only the already-visible Peer material, never B's private owner history.
      f.runtime.api.reference(b.id, {
        informationId: source.informationId,
        reason: 'Shared source context for routing',
      });
      destination = b.id;
      await f.handback(a.id, source.id);
      await f.tick();
      const text = 'Public result for requester';
      const { tasks, operations } = f.runtime.services;
      const collaborationResults = () =>
        operations
          .list()
          .filter(
            (operation) =>
              operation.kind === 'communication.prepare' &&
              operation.payload.recipientId === 'requester' &&
              operation.payload.collaboration?.type === 'result' &&
              operation.payload.collaboration.id === 'original-delegation',
          );
      if (multiple) {
        const input = tasks.pendingWork(b.id).find((item) => item.informationId === source.informationId)!;
        for (const [replyId, replyText] of [
          ['public-draft', 'Earlier public reply'],
          ['public-final', text],
        ] as const) {
          const targetRun = f.spec(b.id);
          const observed = await f.harness.observe(targetRun.assignmentId);
          const at = new Date().toISOString();
          observed.events.push({
            id: replyId,
            at,
            type: 'reply',
            assignmentId: targetRun.assignmentId,
            epoch: targetRun.epoch,
            report: {
              replyId,
              text: replyText,
              assignmentId: targetRun.assignmentId,
              epoch: targetRun.epoch,
              readyReported: true,
              outcome: 'result',
              artifacts: [],
              handledInputIds: [input.id],
            },
          });
          f.harness.observations.set(targetRun.assignmentId, {
            ...observed,
            observedAt: at,
          });
          await f.tick();
        }
        const submitted = tasks.reportRecords(b.id).filter((item) => item.kind === 'reply' && !item.stale);
        expect(submitted).toHaveLength(2);
        expect(new Set(submitted.map((item) => item.assignmentId))).toEqual(new Set([f.spec(b.id).assignmentId]));
        expect(tasks.get(b.id).status).not.toBe('completed');
        expect(collaborationResults()).toHaveLength(0);
      }
      f.harness.finish(
        f.spec(b.id),
        tasks.pendingWork(b.id).map((input) => input.id),
        multiple ? 'Owner-private final result' : text,
      );
      await f.tick();
      expect(collaborationResults()).toHaveLength(1);
      const [preparation] = collaborationResults();
      if (preparation?.kind !== 'communication.prepare') throw new Error('Missing routed result disclosure');
      expect(preparation.payload).toMatchObject({
        taskId: b.id,
        recipientId: 'requester',
        ...(multiple ? { replyId: 'public-final' } : {}),
        sourceInformationId: source.informationId,
        threadId: 'peer-original-thread',
        collaboration: { type: 'result', id: 'original-delegation', result: text },
      });
      expect(preparation.payload.recipientId).not.toBe(b.requesterId);
      expect(
        f.runtime.services.tasks
          .decisions(b.id)
          .some((decision) => decision.kind === 'disclosure' && decision.status === 'pending'),
      ).toBe(true);
      expect(
        f.runtime.services.communication.listOutbox().some((record) => record.message.text === text),
      ).toBe(false);
      const plan = f.runtime.services.memory.coordinator
        .disclosures()
        .find(
          (entry) => entry.taskId === b.id && entry.recipientIds.includes('requester') && entry.text === text,
        )!;
      await f.runtime.api.approveDisclosure(plan.id);
      await f.tick();
      const outgoing = f.runtime.services.communication
        .listOutbox()
        .filter(
          ({ message }) =>
            message.recipientPeerId === 'requester' &&
            message.collaboration?.type === 'result' &&
            message.collaboration.id === 'original-delegation',
        );
      expect(outgoing.map(({ message }) => message.text)).toEqual([text]);
    },
  );

  it('preserves pending original work and its transferred remainder in a recovery Assignment context', async () => {
    const f = await fixture();
    const a = await f.create('Rerun A and arrange a meeting');
    const input = f.runtime.services.tasks.inputs(a.id)[0]!;
    await f.handback(a.id, input.id, 'arrange a meeting');
    await f.tick();
    const old = f.spec(a.id);
    f.harness.observations.set(old.assignmentId, {
      assignmentId: old.assignmentId,
      state: 'interrupted',
      events: [],
      observedAt: new Date().toISOString(),
      report: {
        assignmentId: old.assignmentId,
        epoch: old.epoch,
        outcome: 'interrupted',
        text: 'The previous native process stopped',
        artifacts: [],
      },
    });
    await f.tick();
    const recovered = f.spec(a.id);
    expect(recovered.assignmentId).not.toBe(old.assignmentId);
    const material = recovered.inputs.find((value) => value.id === input.id)!;
    expect(material).toMatchObject({
      role: 'work',
      text: input.text,
      returnedRemainder: { text: 'arrange a meeting', reason: 'This belongs to another responsibility' },
    });
    expect(f.runtime.services.tasks.inputs(a.id).find((value) => value.id === input.id)!.disposition).toBe(
      'pending',
    );
    expect(
      f.runtime.services.information.list().find((value) => value.parentInputId === input.id)!.taskId,
    ).not.toBe(a.id);
  });
});
