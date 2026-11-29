import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import type {
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';

type Runtime = Awaited<ReturnType<typeof createRuntime>>;
interface ReviewInput {
  event: { kind: string; taskId?: string; id: string };
  sourceTask?: { goal: string };
}
const runtimes: Runtime[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.api.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(afterRecall?: (runtime: Runtime) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'x-memory-context-refresh-'));
  roots.push(root);
  const specs: AssignmentExecutionSpec[] = [];
  const observations = new Map<string, WorkerObservation>();
  const stops: string[] = [];
  const reviews: ReviewInput[] = [];
  const delivered: Array<{ assignmentId: string; input: unknown }> = [];
  let stopConfirmed = true;
  const worker: WorkerGateway = {
    capabilities: () => ({
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: true,
      learningProposal: true,
      cooperativeStop: true,
      detachable: true,
      passiveContext: true,
    }),
    async start(spec) {
      specs.push(spec);
      const session = spec.session ?? {
        kind: 'native' as const,
        harness: 'pi',
        nodeId: 'host',
        opaqueRef: `isolated:${spec.assignmentId}`,
        contextGeneration: spec.sessionGeneration ?? 1,
      };
      observations.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'running',
        session,
        events: [],
        observedAt: new Date().toISOString(),
      });
      return {
        commandId: spec.assignmentId,
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
        session,
      };
    },
    async observe(assignmentId) {
      return (
        observations.get(assignmentId) ?? {
          assignmentId,
          state: 'unknown' as const,
          events: [],
          observedAt: new Date().toISOString(),
        }
      );
    },
    async deliverInput(assignmentId, _placement, input) {
      delivered.push({ assignmentId, input });
      return { commandId: input.id, assignmentId, stage: 'delivered', scope: 'local_assignment' };
    },
    async requestStop(assignmentId) {
      stops.push(assignmentId);
      if (stopConfirmed) {
        const old = observations.get(assignmentId)!;
        observations.set(assignmentId, { ...old, state: 'stopped' });
      }
      return {
        commandId: `stop:${assignmentId}`,
        assignmentId,
        stage: stopConfirmed ? 'confirmed' : 'accepted',
        scope: 'local_assignment',
      };
    },
    async detach(assignmentId) {
      return {
        commandId: `detach:${assignmentId}`,
        assignmentId,
        stage: 'confirmed',
        scope: 'local_tracking',
      };
    },
  };
  let runtime!: Runtime;
  runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: root.split(/[\\/]/).at(-1)!,
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: 'isolated-memory-context-test-token',
      X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'inbox'),
    }),
    {
      worker: () => worker,
      decision: {
        decide: async (_input, tools) => {
          await tools.recall('*', 'Understand current owner preferences for this work');
          await afterRecall?.(runtime);
          return { action: 'new', reason: 'Isolated work under current owner authorization' };
        },
      },
      coordination: async (input) => {
        reviews.push(input as ReviewInput);
        return { summary: 'Reviewed current facts; no new owner decision is needed', actions: [] };
      },
    },
  );
  runtimes.push(runtime);
  const tick = async () => {
    for (let i = 0; i < 8; i++) {
      await runtime.api.tick();
      await runtime.flows.coordinator!.drain();
    }
  };
  const learn = async (text: string) => runtime.api.learn({ key: 'preference.report-language', text });
  const create = async () => {
    await runtime.api.receive({
      sourceId: 'request:report',
      threadId: 'thread:report',
      text: 'Prepare the requested report using my current language preference.',
    });
    await tick();
    return runtime.services.tasks.list()[0];
  };
  return {
    runtime,
    specs,
    stops,
    reviews,
    delivered,
    tick,
    learn,
    create,
    stopConfirmed(value: boolean) {
      stopConfirmed = value;
    },
  };
}

describe('automatic refresh of invalidated Router memory under existing authority', () => {
  it('supplements two ordinary updates within the retained Worker Session without new owner decisions', async () => {
    const f = await fixture();
    await f.learn('Report language is Chinese');
    const original = await f.create();
    expect(f.specs).toHaveLength(1);
    const first = f.runtime.services.execution.listExecutions(original.id)[0];
    const old = f.runtime.services.memory.coordinator
      .deliveries()
      .find((delivery) => delivery.taskId === original.id && delivery.role === 'router')!;
    expect(old.refs).toHaveLength(1);

    await f.learn('Report language is English');
    await f.tick();
    const updated = f.runtime.services.tasks.get(original.id);
    expect(f.runtime.services.tasks.decisions(original.id)).toEqual([]);
    expect(updated.goal).toBe(original.goal);
    expect(updated.criteria).toEqual(original.criteria);
    expect(updated.authorization).toEqual(original.authorization);
    expect(updated.status).toBe('running');
    expect(f.specs).toHaveLength(1);
    expect(f.stops).toEqual([]);
    expect(f.runtime.services.execution.sessionForAssignment(first.id)?.state).toBe('active');
    expect(JSON.stringify(f.delivered)).toContain('Report language is English');
    const retained = f.runtime.services.memory.coordinator.deliveries().find((d) => d.id === old.id)!;
    expect(retained.contextRetiredAt).toBeUndefined();
    expect(retained.refs).toEqual(old.refs);
    expect(retained.status).toBe(old.status);
    expect(f.reviews.filter((review) => review.event.kind === 'memory_context_changed')).toHaveLength(0);
    const noticeCount = (f.runtime.api.snapshot() as { notifications: unknown[] }).notifications.length;

    await f.learn('Report language is French');
    await f.tick();
    await f.tick();
    expect(f.specs).toHaveLength(1);
    expect(JSON.stringify(f.delivered)).toContain('Report language is French');
    expect(f.runtime.services.tasks.decisions(original.id)).toEqual([]);
    expect((f.runtime.api.snapshot() as { notifications: unknown[] }).notifications).toHaveLength(
      noticeCount,
    );
    expect(f.reviews.filter((review) => review.event.kind === 'memory_context_changed')).toHaveLength(0);
  });

  it('refreshes an actual withdrawal without reviving withdrawn facts or requesting approval', async () => {
    const f = await fixture();
    await f.learn('Report language is Chinese');
    const task = await f.create();
    const binding = f.runtime.services.memory.coordinator
      .deliveries()
      .find((delivery) => delivery.role === 'router' && delivery.taskId === task.id)!;
    await f.runtime.api.forget('preference.report-language');
    await f.tick();
    expect(f.runtime.services.tasks.decisions(task.id)).toEqual([]);
    expect(f.runtime.services.tasks.get(task.id).status).toBe('running');
    expect(f.specs).toHaveLength(2);
    expect(f.specs[1].memory).toEqual([]);
    const retired = f.runtime.services.memory.coordinator.deliveries().find((d) => d.id === binding.id)!;
    expect(retired.contextRetiredAt).toBeTruthy();
    expect(retired.contextRetiredBy).toBe(f.runtime.config.agentId);
    expect(retired.contextRetirementDecisionId).toBeUndefined();
    expect(retired.refs).toEqual(binding.refs);
    expect(f.reviews.some((review) => review.event.kind === 'memory_context_changed')).toBe(true);
  });

  it('uses the current version after a correction raced routing without retiring historical recall', async () => {
    const f = await fixture(async (runtime) => {
      await runtime.api.learn({ key: 'preference.report-language', text: 'Report language is English' });
    });
    await f.learn('Report language is Chinese');
    const task = await f.create();
    expect(f.runtime.services.tasks.decisions(task.id)).toEqual([]);
    expect(f.specs).toHaveLength(1);
    expect(f.specs[0].memory.map((fragment) => fragment.text)).toContain('Report language is English');
    expect(f.reviews.filter((review) => review.event.kind === 'memory_context_changed')).toHaveLength(0);
    expect(
      f.runtime.services.memory.coordinator
        .deliveries()
        .filter((delivery) => delivery.role === 'router' && delivery.taskId === task.id)
        .every((delivery) => !delivery.contextRetiredAt),
    ).toBe(true);
  });

  it('preserves an existing owner hold while supplementing ordinary Router context', async () => {
    const f = await fixture();
    await f.learn('Report language is Chinese');
    const task = await f.create();
    const hold = f.runtime.services.tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'needs_decision',
      question: 'Owner explicitly asked to wait for confirmation before continuing.',
    });
    await f.learn('Report language is English');
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('waiting_decision');
    expect(f.runtime.services.tasks.decisions(task.id)).toHaveLength(1);
    expect(f.runtime.services.tasks.decisions(task.id)[0]).toMatchObject({ id: hold.id, status: 'pending' });
    expect(f.specs).toHaveLength(1);
  });

  it('does not rebuild withdrawn context while the old execution stop remains unconfirmed', async () => {
    const f = await fixture();
    await f.learn('Report language is Chinese');
    const task = await f.create();
    f.stopConfirmed(false);
    await f.runtime.api.forget('preference.report-language');
    await f.tick();
    expect(f.runtime.services.tasks.decisions(task.id)).toEqual([]);
    expect(f.runtime.services.tasks.get(task.id).status).toBe('recoverable');
    expect(f.specs).toHaveLength(1);
    expect(f.runtime.services.execution.listExecutions(task.id)[0].contextInvalidated).toBeTruthy();
    f.stopConfirmed(true);
    await f.runtime.flows.execution.stop(task.id, task.currentAssignmentId!);
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('running');
    expect(f.specs).toHaveLength(2);
    expect(f.specs[1].memory).toEqual([]);
  });

  it('does not retire current memory or a Router delivery belonging to another Task', async () => {
    const f = await fixture();
    await f.learn('Report language is Chinese');
    const task = await f.create();
    const q = f.runtime.services.memory.coordinator;
    const binding = q
      .deliveries()
      .find((delivery) => delivery.role === 'router' && delivery.taskId === task.id)!;
    expect(() => q.retireInvalidatedRouterContext(task.id, [binding.id])).toThrow(/current|invalidated/i);
    expect(() => q.retireInvalidatedRouterContext('another-task', [binding.id])).toThrow(/belong/i);
    expect(q.deliveries().find((delivery) => delivery.id === binding.id)?.contextRetiredAt).toBeUndefined();
    expect(
      f.runtime.services.coordinator
        .snapshot()
        .events.some((event) => event.kind === 'memory_context_changed'),
    ).toBe(false);
  });

  it('keeps current memory policy restrictions when automatically rebuilding changed context', async () => {
    const f = await fixture();
    await f.learn('Report language is Chinese');
    const task = await f.create();
    f.runtime.api.setPolicy({
      id: 'deny-memory-after-initial-context',
      principalId: 'owner',
      action: 'read_context',
      effect: 'deny',
      resourcePrefix: 'memory',
    });
    await f.learn('Report language is English');
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('running');
    expect(f.specs).toHaveLength(2);
    // AssignmentExecutionSpec describes the Task grant; Q still enforces the current central policy.
    expect(f.runtime.services.tasks.memoryRequestAuthorization(task.id, '*', 'Current memory')).toBe(false);
    expect(f.specs[1].memory).toEqual([]);
    expect(f.runtime.services.tasks.decisions(task.id)).toEqual([]);
  });

  it('keeps a historical context-review decision pending until its existing owner response arrives', async () => {
    const f = await fixture();
    await f.learn('Report language is Chinese');
    const task = await f.create();
    const legacy = f.runtime.services.tasks.requestContextReview(
      task.id,
      'Historical owner context review preserved for explicit resolution',
    )!;
    await f.learn('Report language is English');
    await f.tick();
    expect(f.runtime.services.tasks.decisions(task.id)).toHaveLength(1);
    expect(f.runtime.services.tasks.decisions(task.id)[0]).toMatchObject({
      id: legacy.id,
      status: 'pending',
    });
    expect(f.runtime.services.tasks.get(task.id).status).toBe('waiting_decision');
    expect(f.specs).toHaveLength(1);
    await f.runtime.api.decide(legacy.id, { approved: true });
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('running');
    expect(f.specs).toHaveLength(2);
    expect(f.specs[1].memory.map((fragment) => fragment.text)).toContain('Report language is English');
  });

  it('updates owner requirements over HTTP and retires rejected Router context in the same transaction', async () => {
    const f = await fixture();
    await f.learn('Report language is Chinese');
    const original = await f.create();
    const { api, config, services } = f.runtime;
    const { tasks, memory } = services;
    const originalContext = memory.coordinator
      .deliveries()
      .find((delivery) => delivery.taskId === original.id && delivery.role === 'router')!;
    expect(originalContext.refs).toHaveLength(1);
    const context = () =>
      memory.coordinator.deliveries().find((delivery) => delivery.id === originalContext.id);
    const taskState = () => ({
      task: tasks.get(original.id),
      inputs: tasks.inputs(original.id),
      assignments: tasks.assignments(original.id),
      decisions: tasks.decisions(original.id),
      operations: services.operations.list(),
      context: context(),
    });
    const server = createRuntimeHttp(api, config.token);
    try {
      const address = await server.listen({ host: '127.0.0.1', port: 0 });
      const post = (path: string, body: unknown) =>
        fetch(address + path, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const update = (goal: string) => post(`/v1/tasks/${original.id}/requirements`, { goal });
      const firstGoal = 'Prepare a short report';
      expect((await update(firstGoal)).status).toBe(200);
      expect(tasks.get(original.id)).toMatchObject({
        goal: firstGoal,
        criteriaRevision: original.criteriaRevision,
      });
      expect(context()).toEqual(originalContext);

      const review = tasks.requestContextReview(original.id, 'Review the old Router context')!;
      const pending = taskState();
      const replacement = 'Prepare the report using the replacement requirements';
      const blocked = await update(replacement);
      expect(blocked.status).toBe(400);
      expect(await blocked.json()).toMatchObject({
        error: expect.stringContaining('Resolve the context review first'),
      });
      expect(taskState()).toEqual(pending);

      expect((await post(`/v1/decisions/${review.id}`, { approved: false })).status).toBe(200);
      expect(tasks.decisions(original.id)).toContainEqual(
        expect.objectContaining({ id: review.id, status: 'rejected' }),
      );
      expect(context()).toEqual(originalContext);
      const rejected = taskState();
      const retire = memory.coordinator.retireRouterContext.bind(memory.coordinator);
      const fault = vi.spyOn(memory.coordinator, 'retireRouterContext').mockImplementationOnce((...args) => {
        retire(...args);
        throw new Error('Injected retirement failure');
      });
      try {
        expect((await update(replacement)).status).toBe(500);
        expect(taskState()).toEqual(rejected);
      } finally {
        fault.mockRestore();
      }

      expect((await update(replacement)).status).toBe(200);
      const changed = tasks.get(original.id);
      const changeId = `requirements:${original.id}:${changed.revision}`;
      expect(changed).toMatchObject({ goal: replacement, criteriaRevision: original.criteriaRevision });
      expect(tasks.inputs(original.id).some((input) => input.text.includes(replacement))).toBe(false);
      expect(context()).toMatchObject({
        refs: originalContext.refs,
        contextRetiredAt: expect.any(String),
        contextRetiredBy: api.owner.id,
        contextRetirementDecisionId: changeId,
      });
    } finally {
      await server.close();
    }
  });

  it('does not turn a real owner cancellation into automatic memory recovery', async () => {
    const f = await fixture();
    await f.learn('Report language is Chinese');
    const task = await f.create();
    f.stopConfirmed(false);
    await f.runtime.api.stop(task.id);
    await f.learn('Report language is English');
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('cancel_requested');
    expect(f.specs).toHaveLength(1);
    f.stopConfirmed(true);
    await f.runtime.flows.execution.stop(task.id, task.currentAssignmentId!);
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('cancelled');
    expect(f.specs).toHaveLength(1);
  });
});
