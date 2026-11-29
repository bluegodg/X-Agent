import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import type { CoordinatorDriver } from '../../src/kernel/coordinator/index.js';
import type { WorkerEvent, WorkerGateway } from '../../src/kernel/execution/contracts.js';

const instances: Awaited<ReturnType<typeof createRuntime>>[] = [];
afterEach(async () => {
  for (const runtime of instances.splice(0)) await runtime.api.close();
});
describe('persistent coordinator memory lineage', () => {
  it('reuses memory across routing and Worker report review, then starts a clean generation after withdrawal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-coordinator-memory-'));
    let turns = 0;
    const nativeRefs: string[] = [];
    const driver: CoordinatorDriver = {
      run: async (input) => {
        const ref = input.sessionRef ?? `simulated-session:${input.sessionId}`;
        nativeRefs.push(ref);
        await input.onSession(ref);
        await input.beforeModelRequest?.();
        turns++;
        if (turns === 1) {
          const memory = (await input.tools
            .find((tool) => tool.name === 'recall_context')!
            .execute({ query: 'favorite-color' })) as { items: unknown[] };
          expect(memory.items.length).toBeGreaterThan(0);
        }
        const output = Array.isArray((input.prompt as { reports?: unknown[] }).reports)
          ? { summary: 'Worker question noted', actions: [] }
          : { action: 'new', complexity: 'ordinary', reason: 'Independent owner work' };
        return { sessionRef: ref, text: JSON.stringify(output) };
      },
      close: async () => {},
    };
    let workerQuestion: WorkerEvent | undefined;
    const gateway: WorkerGateway = {
      capabilities: () => ({
        persistentSession: true,
        liveInput: true,
        structuredIssues: true,
        memoryRequest: false,
        learningProposal: false,
        cooperativeStop: true,
        detachable: true,
      }),
      start: async (spec) => ({
        commandId: spec.assignmentId,
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
      }),
      observe: async (assignmentId) => ({
        assignmentId,
        state: 'running',
        events: workerQuestion?.assignmentId === assignmentId ? [workerQuestion] : [],
        observedAt: new Date().toISOString(),
      }),
      deliverInput: async (assignmentId) => ({
        commandId: assignmentId,
        assignmentId,
        stage: 'delivered',
        scope: 'local_assignment',
      }),
      requestStop: async (assignmentId) => ({
        commandId: assignmentId,
        assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
      }),
      detach: async (assignmentId) => ({
        commandId: assignmentId,
        assignmentId,
        stage: 'confirmed',
        scope: 'local_tracking',
      }),
    };
    const runtime = await createRuntime(
      runtimeConfig({
        X_AGENT_ID: root.split(/[\\/]/).at(-1)!,
        X_AGENT_OWNER_ID: 'owner',
        X_AGENT_TOKEN: 'coordinator-memory-owner-token',
        X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
        X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
        X_AGENT_READ_ROOT: join(root, 'inbox'),
      }),
      { coordinatorDriver: driver, worker: () => gateway },
    );
    instances.push(runtime);
    const tick = async () => {
      for (let i = 0; i < 15; i++) {
        await runtime.api.tick();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    await runtime.api.learn({ key: 'favorite-color', text: 'favorite-color is blue' });
    await runtime.api.receive({ sourceId: 'one', threadId: 'one', text: 'First owner request' });
    await tick();
    expect(turns).toBe(1);
    const before = runtime.services.coordinator
      .snapshot()
      .sessions.find((session) => session.scopeKey === 'owner-main')!;
    await runtime.api.receive({ sourceId: 'two', threadId: 'two', text: 'Unrelated second request' });
    await tick();
    expect(turns).toBe(2);
    expect(nativeRefs[1]).toBe(nativeRefs[0]);
    const routerDeliveries = runtime.services.memory.coordinator
      .deliveries()
      .filter((delivery) => delivery.role === 'router');
    expect(routerDeliveries.some((delivery) => !!delivery.reusedFrom)).toBe(true);
    const second = runtime.services.coordinator
      .snapshot()
      .turns.filter((turn) => turn.kind === 'routing')
      .at(-1)!;
    expect(
      routerDeliveries.some(
        (delivery) => delivery.reusedFrom && delivery.sessionId === second.access?.contextId,
      ),
    ).toBe(true);
    const task = runtime.services.tasks.list().find((entry) => entry.currentAssignmentId)!;
    const run = runtime.services.execution.getExecution(task.currentAssignmentId!);
    workerQuestion = {
      id: 'worker-question',
      assignmentId: run.spec.assignmentId,
      epoch: run.spec.epoch,
      at: new Date().toISOString(),
      type: 'needs_input',
      issue: { id: 'ask-color', kind: 'needs_input', question: 'Which shade?', sourceRefs: [] },
    };
    await tick();
    await runtime.flows.coordinator!.drain();
    const snapshot = runtime.services.coordinator.snapshot();
    const event = snapshot.events.find((entry) => entry.kind === 'needs_input' && entry.taskId === task.id)!;
    expect(event).toMatchObject({ state: 'completed', summary: 'Worker question noted' });
    const review = snapshot.turns.find((turn) => turn.id === event.turnId)!;
    expect(review).toMatchObject({
      kind: 'review',
      state: 'completed',
      sessionId: before.id,
      generation: before.generation,
      nativeRef: before.nativeRef,
    });
    expect(
      runtime.services.memory.coordinator
        .deliveries()
        .some((delivery) => delivery.reusedFrom && delivery.sessionId === review.access?.contextId),
    ).toBe(true);
    await runtime.api.forget('favorite-color');
    await runtime.api.receive({
      sourceId: 'three',
      threadId: 'three',
      text: 'Third request after correction',
    });
    await tick();
    const afterWithdrawal = runtime.services.coordinator.snapshot();
    const after = afterWithdrawal.sessions.find((session) => session.scopeKey === 'owner-main')!;
    expect(after.id).toBe(before.id);
    expect(after.generation).toBeGreaterThan(before.generation);
    expect(after.nativeRef).not.toBe(before.nativeRef);
    expect(after.history.some((entry) => entry.nativeRef === nativeRefs[0])).toBe(true);
    const lastRouting = afterWithdrawal.turns.filter((turn) => turn.kind === 'routing').at(-1)!;
    expect(lastRouting).toMatchObject({
      state: 'completed',
      sessionId: after.id,
      generation: after.generation,
    });
    expect(
      runtime.services.memory.coordinator
        .deliveries()
        .filter((delivery) => delivery.sessionId === lastRouting.access?.contextId),
    ).toEqual([]);
  });
});
