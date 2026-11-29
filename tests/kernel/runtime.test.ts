import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import type {
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
  WorkerBridge,
} from '../../src/kernel/execution/contracts.js';

const runtimes: Awaited<ReturnType<typeof createRuntime>>[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.api.close();
});
async function fixture(explicitReady = false) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-kernel-public-'));
  await mkdir(join(root, 'inbox'));
  await writeFile(join(root, 'inbox', 'source.txt'), 'Revenue: 18; cost: 7; profit: 11.');
  const observations = new Map<string, WorkerObservation>();
  const specs: AssignmentExecutionSpec[] = [];
  let bridge: WorkerBridge;
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'inbox'),
      X_AGENT_TOKEN: 'owner-isolated-test-token',
      X_AGENT_ID: 'test-agent',
      X_AGENT_OWNER_ID: 'owner',
    }),
    {
      reviewReply: async input => input.text,
      decision: {
        decide: async (input, tools) => {
          if (input.information.kind === 'observation') {
            await tools.queryContext('profit');
            return {
              action: 'new',
              goal: 'Summarize revenue and profit from source.txt',
              reason: 'Standing instruction plus observed change',
            };
          }
          return { action: 'new', reason: 'Explicit independent request' };
        },
      },
      worker: (b) => {
        bridge = b;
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
            specs.push(spec);
            observations.set(spec.assignmentId, {
              assignmentId: spec.assignmentId,
              state: 'result',
              observedAt: new Date().toISOString(),
              events: [],
              report: {
                assignmentId: spec.assignmentId,
                epoch: spec.epoch,
                outcome: 'result',
                ...(explicitReady ? { readyReported: true as const, replyId: 'summary-reply' } : {}),
                handledInputIds: spec.inputs
                  .filter((input) => input.role !== 'reference')
                  .map((input) => input.id),
                text: 'Revenue: 18; cost: 7; profit: 11.',
                artifacts: [
                  {
                    id: 'transfer-' + spec.assignmentId,
                    taskId: spec.taskId,
                    assignmentId: spec.assignmentId,
                    name: 'summary.md',
                    mediaType: 'text/markdown',
                    text: 'Revenue: 18; cost: 7; profit: 11.',
                  },
                ],
              },
            });
            return {
              commandId: 'start-' + spec.assignmentId,
              assignmentId: spec.assignmentId,
              stage: 'confirmed',
              scope: 'local_assignment',
            };
          },
          observe: async (id) => observations.get(id)!,
          deliverInput: async (id) => ({
            commandId: 'i',
            assignmentId: id,
            stage: 'delivered',
            scope: 'local_assignment',
          }),
          requestStop: async (id) => ({
            commandId: 's',
            assignmentId: id,
            stage: 'confirmed',
            scope: 'local_assignment',
          }),
          detach: async (id) => ({
            commandId: 'd',
            assignmentId: id,
            stage: 'confirmed',
            scope: 'local_tracking',
          }),
        };
        return gateway;
      },
    },
  );
  runtimes.push(runtime);
  return { runtime, root, specs, bridge: () => bridge! };
}
async function settle(runtime: Awaited<ReturnType<typeof createRuntime>>) {
  for (let i = 0; i < 8; i++) {
    await runtime.api.tick();
    await runtime.services.operations.drain();
  }
}

describe('new runtime public application boundary', () => {
  it('shows the same assignment before dispatch and after the Worker returns, with compatible delivery history', async () => {
    const { runtime } = await fixture(true);
    const app = createRuntimeHttp(runtime.api, 'owner-isolated-test-token');
    const headers = { authorization: 'Bearer owner-isolated-test-token' };
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/v1/tasks',
        headers,
        payload: { text: 'Summarize source.txt', sourceId: 'assignment-projection' },
      });
      expect(created.statusCode).toBe(200);
      const path = '/v1/tasks/' + created.json().id;
      const read = async (url: string) => {
        const response = await app.inject({ url, headers });
        expect(response.statusCode).toBe(200);
        return response.json();
      };
      const queued = await read(path);
      expect(queued).not.toHaveProperty('runs');
      expect(queued.assignments).toHaveLength(1);
      const assignment = queued.assignments[0];
      expect(assignment).toMatchObject({ state: 'active', epoch: 1 });
      expect(assignment).not.toHaveProperty('execution');
      await settle(runtime);
      const completed = await read(path);
      expect(completed.assignments).toHaveLength(1);
      expect(completed.assignments[0]).toMatchObject({
        id: assignment.id,
        state: 'closed',
        execution: { id: assignment.id },
      });
      expect(completed.deliveredResults).toEqual([
        expect.objectContaining({ assignmentId: assignment.id, deliveryState: 'acknowledged' }),
      ]);
      const snapshot = await read('/v1/snapshot');
      expect(snapshot).not.toHaveProperty('runs');
      expect(snapshot.assignments).toEqual(completed.assignments);
      expect(completed.assignments[0].execution.spec).not.toHaveProperty('runId');
    } finally {
      await app.close();
    }
  });
  it('keeps fresh state, imports actual artifacts and durably delivers the Worker result without independent assessment', async () => {
    const { runtime } = await fixture();
    const received = await runtime.api.receive({ sourceId: 'source-1', text: 'Summarize source.txt' });
    await settle(runtime);
    const tasks = runtime.services.tasks.list();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.status).toBe('completed');
    expect(tasks[0]!.completionSource).toBe('worker');
    const detail = runtime.api.task(tasks[0]!.id) as {
      artifacts: { id: string }[];
      deliveredResults: Array<{ assignmentId: string; text: string; deliveryState: string }>;
      assessments: unknown[];
      acceptedResults: Array<{ assignmentId: string; text: string; deliveryState: string }>;
    };
    expect(detail.artifacts).toHaveLength(1);
    expect(detail.assessments).toEqual([]);
    expect(detail.deliveredResults).toEqual(detail.acceptedResults);
    expect(detail.acceptedResults).toEqual([
      expect.objectContaining({ assignmentId: tasks[0]!.result!.assignmentId, text: tasks[0]!.result!.text }),
    ]);
    expect((await runtime.api.artifact(detail.artifacts[0]!.id)).text).toContain('profit: 11');
    await runtime.api.receive({ sourceId: 'source-1', text: 'Summarize source.txt' });
    await settle(runtime);
    expect(runtime.services.tasks.list()).toHaveLength(1);
    expect((runtime.api.snapshot() as { notifications: unknown[] }).notifications.length).toBeGreaterThan(0);
    expect(received).toBeTruthy();
  });
  it('discovers authorized work from observation and queries K without another user message', async () => {
    const { runtime } = await fixture();
    runtime.api.observe({
      kind: 'files',
      resource: 'profit',
      instruction: 'When financial material changes, prepare a summary',
      intervalMs: 1000,
    });
    await settle(runtime);
    expect(runtime.services.tasks.list()[0]?.status).toBe('completed');
    expect(runtime.services.information.list().some((i) => i.kind === 'observation')).toBe(true);
  });
  it('binds credentials to individuals, refuses invented group audiences and keeps channel history', async () => {
    const { runtime } = await fixture();
    runtime.api.registerPeer({
      id: 'colleague',
      kind: 'human',
      token: 'colleague-only-secret',
      groups: [{ id: 'team', audienceIds: ['colleague', 'test-agent'] }],
    });
    runtime.api.setPolicy({ principalId: 'colleague', action: 'request_task', effect: 'ask' });
    expect(runtime.api.authenticatePeer('colleague-only-secret')).toBe('colleague');
    expect(runtime.api.authenticatePeer('owner-isolated-test-token')).toBeUndefined();
    const msg = {
      id: 'm',
      senderPeerId: 'colleague',
      recipientPeerId: 'test-agent',
      text: 'Please summarize',
      threadId: 'team-thread',
      location: { kind: 'group', id: 'team' },
      targetPeerIds: ['test-agent'],
      audiencePeerIds: ['colleague', 'test-agent', 'outsider'],
      createdAt: new Date().toISOString(),
    };
    await expect(runtime.api.incoming('colleague', msg)).rejects.toThrow('Group audience');
    await runtime.api.incoming('colleague', { ...msg, audiencePeerIds: ['colleague', 'test-agent'] });
    await settle(runtime);
    const task = runtime.services.tasks.list()[0]!;
    expect(task.status).toBe('waiting_decision');
    expect(task.requesterId).toBe('colleague');
    runtime.api.channel('colleague', true);
    expect(runtime.services.communication.listChannels()[0]?.state).toBe('closed');
    runtime.api.channel('colleague');
    expect(runtime.services.communication.listChannels()).toHaveLength(1);
  });
  it('records the exact recipient and text before subsidiary collaboration enters transport', async () => {
    const { runtime } = await fixture();
    runtime.api.registerPeer({ id: 'peer-agent', kind: 'agent', token: 'peer-only-isolated-token' });
    const task = runtime.api.createTask({ sourceId: 'delegating', text: 'Summarize finances' }) as {
      id: string;
    };
    await runtime.api.delegate(task.id, { peerId: 'peer-agent', goal: 'Tell me the profit', required: true });
    await settle(runtime);
    const plans = runtime.services.memory.coordinator.disclosures();
    expect(plans.some((p) => p.recipientIds.includes('peer-agent') && p.text === 'Tell me the profit')).toBe(
      true,
    );
    const dependency = runtime.services.tasks.dependencies(task.id)[0]!;
    expect(dependency.state).toBe('requested');
    expect(runtime.services.tasks.get(task.id).status).not.toBe('completed');
    expect(runtime.services.communication.listOutbox()[0]?.message.text).toBe('Tell me the profit');
  });
});
