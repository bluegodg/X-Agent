import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PiHarness } from '../../src/adapters/harness/pi.js';
import type { NativeInputReceipt, WorkerReport, WorkerStart } from '../../src/adapters/harness/types.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import type { MemoryCorePort } from '../../src/kernel/memory/ports.js';
import type { Task } from '../../src/kernel/tasks/index.js';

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

describe('observing an in-flight native start', () => {
  it.each([false, true])(
    'keeps startup observable; cancelled=%s still fences late work',
    async (cancelled) => {
      const directory = await mkdtemp(join(tmpdir(), 'x-agent-start-observation-'));
      const entered = deferred<void>(),
        release = deferred<void>(),
        finished = deferred<WorkerReport>();
      let native!: WorkerStart;
      let nativeCalls = 0;
      const sessionRef = join(directory, 'retained-session.jsonl');
      const receipts: NativeInputReceipt[] = [];
      const startSpy = vi.spyOn(PiHarness.prototype, 'start').mockImplementation(async (input) => {
        nativeCalls++;
        native = input;
        entered.resolve();
        await release.promise;
        // A real native first transport may run before the outer gateway.start receipt.
        await input.beforeModelRequest?.();
        return {
          sessionRef,
          completion: finished.promise,
          inputReceipts: () => receipts,
          addInput: async () => ({ delivery: 'queued' as const }),
          stop: async () => finished.resolve({ status: 'stopped', text: '', sessionRef }),
          dispose: () => {},
        };
      });
      const runtime = await createRuntime(
        runtimeConfig({
          X_AGENT_ID: `start-${randomUUID()}`,
          X_AGENT_OWNER_ID: 'owner',
          X_AGENT_TOKEN: 'native-start-owner-token',
          X_AGENT_NEXT_DATA_DIR: join(directory, 'state'),
          X_AGENT_ACTIVATION_DIR: join(directory, 'activation'),
          X_AGENT_READ_ROOT: join(directory, 'input'),
        }),
        {
          decision: { decide: async () => ({ action: 'new', reason: 'Fixture request' }) },
          memoryCore: core,
        },
      );
      try {
        const task = runtime.api.createTask({ sourceId: 'initial', text: 'Write one short welcome' }) as Task;
        await runtime.api.tick();
        await entered.promise;
        await runtime.services.execution.poll();
        const run = runtime.services.execution.listExecutions(task.id)[0]!;
        expect(run.state).toBe('starting');
        expect(run.report).toBeUndefined();
        if (cancelled) {
          await runtime.api.stop(task.id);
          await expect(native.beforeModelRequest?.()).rejects.toMatchObject({ code: 'MODEL_CONTEXT_STALE' });
        } else {
          await expect(native.beforeModelRequest?.()).resolves.toBeUndefined();
        }
        release.resolve();
        await runtime.services.operations.drain();
        if (!cancelled) {
          const input = native.initialInputs![0]!;
          const receipt: NativeInputReceipt = {
            id: 'native-covered',
            inputId: input.id,
            taskId: native.taskId,
            assignmentId: native.assignmentId!,
            sessionRef,
            nativeMessageId: 'native-user',
            nativeEntryId: 'native-user-entry',
            coveredByEntryId: 'welcome-reply',
            stage: 'covered',
            at: new Date().toISOString(),
            evidence: 'turn_end',
          };
          receipts.push(receipt);
          await native.onInputReceipt?.(receipt);
          await mkdir(join(native.cwd!, 'outputs'), { recursive: true });
          await writeFile(join(native.cwd!, 'outputs', 'welcome.md'), 'Welcome aboard!');
          await native.onEvent?.({
            type: 'reply',
            nativeMessageId: 'welcome-reply',
            text: 'Welcome aboard!',
          });
          await native
            .tools!.find((tool) => tool.name === 'report')!
            .execute({ state: 'ready', text: 'Welcome aboard!' }, undefined, { toolCallId: 'welcome-ready' });
          finished.resolve({ status: 'completed', text: '', sessionRef });
          await vi.waitFor(async () => {
            await runtime.api.tick();
            await runtime.services.operations.drain();
            expect(runtime.services.tasks.get(task.id).status).toBe('completed');
          });
          const final = runtime.services.tasks.get(task.id);
          expect(final.result?.replyId).toBe('welcome-ready');
          expect(final.result?.artifacts).toEqual(
            expect.arrayContaining([expect.objectContaining({ name: 'outputs/welcome.md' })]),
          );
          await expect(runtime.api.artifact(final.result!.artifacts[0]!.id)).resolves.toMatchObject({
            text: 'Welcome aboard!',
          });
          expect(runtime.services.execution.listExecutions(task.id)).toHaveLength(1);
          expect(runtime.services.execution.listExecutions(task.id)[0]).toMatchObject({
            state: 'result',
            report: { outcome: 'result', readyReported: true, replyId: 'welcome-ready' },
          });
          expect(
            runtime.services.operations
              .list()
              .filter(
                (operation) =>
                  operation.kind === 'notification.publish' && operation.payload.taskId === task.id,
              ),
          ).toHaveLength(1);
        } else {
          await runtime.api.tick();
          expect(runtime.services.tasks.get(task.id).status).not.toBe('completed');
          expect(
            runtime.services.operations
              .list()
              .filter(
                (operation) =>
                  operation.kind === 'notification.publish' && operation.payload.taskId === task.id,
              ),
          ).toHaveLength(0);
        }
        expect(nativeCalls).toBe(1);
      } finally {
        release.resolve();
        finished.resolve({ status: 'stopped', text: '', sessionRef });
        await runtime.api.close();
        startSpy.mockRestore();
        const actual = await realpath(directory),
          scope = relative(await realpath(tmpdir()), actual);
        if (
          !scope ||
          isAbsolute(scope) ||
          scope.startsWith('..') ||
          !scope.startsWith('x-agent-start-observation-')
        )
          throw new Error('Unsafe start fixture cleanup');
        await rm(actual, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    },
  );
});
