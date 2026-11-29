import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { PiHarness } from '../../src/adapters/harness/pi.js';
import { NativeWorkerGateway } from '../../src/runtime/adapters/execution/native-worker-gateway.js';
import { ObservationFlow } from '../../src/runtime/flows/observations.js';
import type { WorkerHandle, WorkerReport } from '../../src/adapters/harness/types.js';
import type { Task } from '../../src/kernel/tasks/index.js';
import type { MemoryCorePort } from '../../src/kernel/memory/ports.js';
import type { CommunicationMessage, OutboxRecord } from '../../src/communication/index.js';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const core: MemoryCorePort = {
  health: async () => ({ available: false, keywordIndex: false }),
  add: async () => [],
  query: async () => [],
  search: async () => [],
  deleteSession: async () => {},
};
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'x-agent-close-isolation-'));
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: `close-${randomUUID()}`,
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: 'close-isolation-owner-token',
      X_AGENT_NEXT_DATA_DIR: join(directory, 'state'),
      X_AGENT_ACTIVATION_DIR: join(directory, 'activation'),
      X_AGENT_READ_ROOT: join(directory, 'input'),
      X_AGENT_CONCURRENCY: '8',
    }),
    {
      decision: { decide: async () => ({ action: 'new', reason: 'Independent fixture work' }) },
      memoryCore: core,
    },
  );
  return { runtime, directory };
}
async function cleanup(directory: string) {
  const actual = await realpath(directory),
    scope = relative(await realpath(tmpdir()), actual);
  if (!scope || isAbsolute(scope) || scope.startsWith('..') || !scope.startsWith('x-agent-close-isolation-'))
    throw new Error('Unsafe close fixture cleanup');
  await rm(actual, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
const eventLoop = () => new Promise<void>((done) => setImmediate(done));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Host close drains in-flight effects before closing storage', () => {
  it('waits for already-starting native Workers, stops their actual handles, and does not start the next Task', async () => {
    const startGate = deferred<void>();
    const started: string[] = [],
      stopped: string[] = [],
      lateStarts: string[] = [];
    let nativeCloseBegan = false;
    const originalClose = NativeWorkerGateway.prototype.close;
    vi.spyOn(NativeWorkerGateway.prototype, 'close').mockImplementation(async function (
      this: NativeWorkerGateway,
    ) {
      nativeCloseBegan = true;
      await originalClose.call(this);
    });
    vi.spyOn(PiHarness.prototype, 'start').mockImplementation(async (input): Promise<WorkerHandle> => {
      started.push(input.assignmentId!);
      await startGate.promise;
      if (nativeCloseBegan) lateStarts.push(input.assignmentId!);
      const completion = deferred<WorkerReport>();
      const sessionRef = `fixture-session:${input.assignmentId}`;
      return {
        sessionRef,
        completion: completion.promise,
        addInput: async () => ({ delivery: 'queued' }),
        stop: async () => {
          stopped.push(input.assignmentId!);
          completion.resolve({ status: 'stopped', text: 'Stopped during Host shutdown', sessionRef });
        },
        dispose: () => {},
      };
    });
    const { runtime, directory } = await fixture();
    let closing: Promise<void> | undefined;
    try {
      const tasks = Array.from(
        { length: 5 },
        (_, n) =>
          runtime.api.createTask({
            sourceId: `source-${n}`,
            text: `Independent work ${n}`,
          }) as Task,
      );
      await runtime.api.tick();
      await vi.waitFor(() => expect(started).toHaveLength(4));
      let closed = false;
      closing = runtime.api.close().then(() => {
        closed = true;
      });
      await eventLoop();
      expect(closed).toBe(false);
      expect(nativeCloseBegan).toBe(false);
      expect(() => runtime.services.tasks.get(tasks[0]!.id)).not.toThrow();
      startGate.resolve();
      await closing;
      expect(lateStarts).toEqual([]);
      expect(stopped.sort()).toEqual([...started].sort());
      expect(started).toHaveLength(4);
      const database = new KernelDatabase(join(runtime.config.dataDir, 'kernel.sqlite'));
      try {
        expect(database.repository('operations').list()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: 'execution.start',
              state: 'pending',
              payload: expect.objectContaining({ taskId: tasks[4]!.id }),
            }),
          ]),
        );
      } finally {
        database.close();
      }
    } finally {
      startGate.resolve();
      await closing?.catch(() => {});
      await runtime.api.close();
      await cleanup(directory);
    }
  });

  it('waits for a reentrant ordinary-message send and persists its real receipt before closing the database', async () => {
    const observationGate = deferred<void>(),
      transportGate = deferred<void>();
    const observationEntered = deferred<void>(),
      transportEntered = deferred<void>();
    vi.spyOn(ObservationFlow.prototype, 'poll').mockImplementation(async () => {
      observationEntered.resolve();
      await observationGate.promise;
    });
    const fetched: CommunicationMessage[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const message = JSON.parse(String(init?.body)) as CommunicationMessage;
        fetched.push(message);
        transportEntered.resolve();
        await transportGate.promise;
        return Response.json({ messageId: message.id, status: 'received', duplicate: false });
      }),
    );
    const { runtime, directory } = await fixture();
    let closing: Promise<void> | undefined,
      firstTick: Promise<void> | undefined,
      secondTick: Promise<void> | undefined;
    try {
      const task = runtime.api.createTask({
        sourceId: 'delivery-source',
        text: 'Preserve delivery fact',
      }) as Task;
      // The test exercises communication shutdown, without starting a real model or bypassing disclosure checks.
      runtime.services.operations.stopScheduling();
      runtime.api.registerPeer({
        id: 'owner',
        kind: 'human',
        endpoint: 'http://127.0.0.1:43199',
        token: 'close-isolation-peer-token',
      });
      const plan = runtime.services.memory.coordinator.prepareDisclosure({
        taskId: task.id,
        requesterId: runtime.config.agentId,
        recipientIds: ['owner'],
        purpose: 'Send a fixture receipt to its owner',
        text: 'This message must retain its real delivery receipt',
        sourceRefs: [],
        authorization: task.authorization,
      });
      expect(plan.state).toBe('prepared');
      runtime.services.communication.send({ peerId: 'owner', messageId: plan.id, text: plan.text });
      firstTick = runtime.api.tick();
      await observationEntered.promise;
      secondTick = runtime.api.tick();
      await transportEntered.promise;
      observationGate.resolve();
      await eventLoop();
      let closed = false;
      closing = runtime.api.close().then(() => {
        closed = true;
      });
      await eventLoop();
      expect(closed).toBe(false);
      expect(() => runtime.services.tasks.get(task.id)).not.toThrow();
      expect(fetched.map((message) => message.id)).toEqual([plan.id]);
      transportGate.resolve();
      await Promise.all([firstTick, secondTick, closing]);
      const database = new KernelDatabase(join(runtime.config.dataDir, 'kernel.sqlite'));
      try {
        expect(database.repository<OutboxRecord>('comm_outbox').get(plan.id)).toMatchObject({
          state: 'delivered',
          attempts: 1,
        });
      } finally {
        database.close();
      }
    } finally {
      observationGate.resolve();
      transportGate.resolve();
      await Promise.allSettled(
        [firstTick, secondTick, closing].filter((value): value is Promise<void> => !!value),
      );
      await runtime.api.close();
      await cleanup(directory);
    }
  });
});
