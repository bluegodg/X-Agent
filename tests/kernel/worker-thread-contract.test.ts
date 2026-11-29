import { afterEach, expect, it } from 'vitest';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import type {
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it('keeps an explicit Harness conversation Thread through HTTP, F, T and later Worker input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-worker-thread-'));
  cleanups.push(async () => {
    const path = relative(await realpath(tmpdir()), await realpath(root));
    if (!path || path.startsWith('..') || isAbsolute(path) || !path.startsWith('x-agent-worker-thread-'))
      throw new Error('Unsafe test cleanup');
    await rm(root, { recursive: true, force: true });
  });
  const runs = new Map<string, WorkerObservation>();
  const starts: AssignmentExecutionSpec[] = [];
  const inputs: string[] = [];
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
      starts.push(spec);
      runs.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'running',
        events: [],
        observedAt: new Date().toISOString(),
      });
      return {
        commandId: spec.assignmentId,
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
      };
    },
    observe: async (id) => runs.get(id)!,
    deliverInput: async (id, _placement, input) => {
      inputs.push(input.text);
      return { commandId: input.id, assignmentId: id, stage: 'delivered', scope: 'local_assignment' };
    },
    requestStop: async (id) => {
      runs.set(id, { ...runs.get(id)!, state: 'stopped' });
      return { commandId: id, assignmentId: id, stage: 'confirmed', scope: 'local_assignment' };
    },
    detach: async (id) => ({ commandId: id, assignmentId: id, stage: 'confirmed', scope: 'local_tracking' }),
  };
  const token = 'worker-thread-contract-owner-token';
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: 'thread-fixture',
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: token,
      X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'input'),
      X_AGENT_DSH_ENABLED: 'true',
    }),
    {
      worker: () => gateway,
      decision: {
        decide: async () => ({ action: 'new', reason: 'Old model cannot discard accepted information' }),
      },
    },
  );
  cleanups.push(() => runtime.api.close());
  const http = createRuntimeHttp(runtime.api, token);
  cleanups.push(() => http.close());
  const post = async (url: string, payload: Record<string, unknown>) => {
    const response = await http.inject({
      method: 'POST',
      url,
      payload,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const initial = await post('/v1/tasks', {
    sourceId: 'first',
    text: '你好',
    threadId: 'owner-conversation',
    harness: 'dsh',
    agentProfileId: 'default',
    nodeId: 'host',
  });
  for (let turn = 0; turn < 3; turn++) await runtime.api.tick();
  const followup = { sourceId: 'second', text: '接着聊一下', threadId: 'owner-conversation', followup: true };
  await post('/v1/messages', followup);
  for (let turn = 0; turn < 3; turn++) await runtime.api.tick();
  expect(runtime.services.tasks.list()).toHaveLength(1);
  expect(runtime.services.tasks.inputs(initial.id).map((input) => input.text)).toEqual([
    '你好',
    '接着聊一下',
  ]);
  const information = runtime.services.information.list();
  expect(new Set(information.map((info) => info.threadId)).size).toBe(1);
  expect(
    information.every(
      (info) => info.originalThreadRef === 'owner-conversation' && info.taskId === initial.id,
    ),
  ).toBe(true);
  expect(starts).toHaveLength(1);
  expect(starts[0].placement.harness).toBe('dsh');
  expect(inputs).toEqual(['接着聊一下']);
  expect((await post('/v1/messages', followup)).duplicate).toBe(true);
  expect(runtime.services.tasks.inputs(initial.id)).toHaveLength(2);
  const independent = await post('/v1/tasks', {
    sourceId: 'third',
    text: '独立的另一件事',
    threadId: 'new-conversation',
  });
  expect(independent.threadId).not.toBe(initial.threadId);
});
