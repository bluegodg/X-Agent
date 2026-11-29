import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import type { WorkerGateway, WorkerObservation } from '../../src/kernel/execution/contracts.js';
import type { MemoryCorePort } from '../../src/kernel/memory/ports.js';
import type { Task } from '../../src/kernel/tasks/index.js';

describe('Host business pumps remain independent', () => {
  it('starts another Task and confirms its stop while Core health and an unrelated Worker start are pending', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-agent-pump-isolation-'));
    let releaseCore!: () => void, releaseStart!: () => void;
    const health = vi.fn(async () => {
      await new Promise<void>((done) => {
        releaseCore = done;
      });
      return { available: false, keywordIndex: false };
    });
    const core: MemoryCorePort = {
      health,
      add: async () => [],
      query: async () => [],
      search: async () => [],
      deleteSession: async () => {},
    };
    const observations = new Map<string, WorkerObservation>();
    const started: string[] = [];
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
      }),
      start: async (spec) => {
        started.push(spec.taskId);
        observations.set(spec.assignmentId, {
          assignmentId: spec.assignmentId,
          state: 'running',
          events: [],
          observedAt: new Date().toISOString(),
        });
        if (spec.inputs.some((input) => input.text === 'slow start'))
          await new Promise<void>((done) => {
            releaseStart = done;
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
        commandId: 'input',
        assignmentId: id,
        stage: 'delivered',
        scope: 'local_assignment',
      }),
      requestStop: async (id) => {
        stops.push(id);
        observations.set(id, { ...observations.get(id)!, state: 'stopped' });
        return { commandId: 'stop', assignmentId: id, stage: 'confirmed', scope: 'local_assignment' };
      },
      detach: async (id) => ({
        commandId: 'detach',
        assignmentId: id,
        stage: 'confirmed',
        scope: 'local_tracking',
      }),
    };
    const runtime = await createRuntime(
      runtimeConfig({
        X_AGENT_ID: 'pump-test',
        X_AGENT_OWNER_ID: 'owner',
        X_AGENT_TOKEN: 'isolated-pump-test-token',
        X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
        X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
        X_AGENT_READ_ROOT: join(root, 'input'),
      }),
      {
        decision: { decide: async () => ({ action: 'new', reason: 'test owner work' }) },
        worker: () => gateway,
        memoryCore: core,
      },
    );
    try {
      const a = runtime.api.createTask({ sourceId: 'a', text: 'slow start' }) as Task;
      const b = runtime.api.createTask({ sourceId: 'b', text: 'ordinary work' }) as Task;
      await runtime.api.tick();
      await vi.waitFor(() => expect(started).toEqual(expect.arrayContaining([a.id, b.id])));
      expect(health).toHaveBeenCalledOnce();
      await runtime.api.stop(b.id);
      await runtime.api.tick();
      await vi.waitFor(() => expect(stops).toHaveLength(1));
      expect(runtime.services.tasks.get(b.id).status).toBe('cancelled');
      expect(runtime.services.tasks.get(a.id).status).not.toBe('completed');
      expect(
        runtime.services.operations
          .list()
          .filter((op) => op.kind === 'execution.start' && op.payload.taskId === a.id),
      ).toHaveLength(1);
    } finally {
      releaseStart?.();
      releaseCore?.();
      await runtime.services.operations.drain();
      await runtime.api.close();
      const actual = await realpath(root),
        scope = relative(await realpath(tmpdir()), actual);
      if (isAbsolute(scope) || scope.startsWith('..') || !scope.startsWith('x-agent-pump-isolation-'))
        throw Error('Unsafe fixture cleanup');
      await rm(actual, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});
