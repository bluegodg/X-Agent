import { describe, it, expect } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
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

describe('actual two Hosts collaboration questions over authenticated HTTP', () => {
  it('continues original external assignments for questions and ordinary live inputs across two Hosts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-agent-question-loop-'));
    const instances = [] as Awaited<ReturnType<typeof createRuntime>>[];
    const servers = [] as ReturnType<typeof createRuntimeHttp>[];
    const make = async (id: string) => {
      const token = `owner-${id}-isolated-token`;
      const observations = new Map<string, WorkerObservation>();
      const specs = new Map<string, AssignmentExecutionSpec>();
      const runtime = await createRuntime(
        runtimeConfig({
          X_AGENT_NEXT_DATA_DIR: join(root, id),
          X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
          X_AGENT_READ_ROOT: join(root, 'input-' + id),
          X_AGENT_ID: id,
          X_AGENT_OWNER_ID: 'owner-' + id,
          X_AGENT_TOKEN: token,
        }),
        {
          decision: {
            decide: async () => ({ action: 'new', reason: 'Business envelopes are routed explicitly' }),
          },
          worker: (bridge) => {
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
              start: async (spec: AssignmentExecutionSpec) => {
                specs.set(spec.assignmentId, spec);
                if (spec.inputs.some((input) => input.text.includes('Wait for later reporting material'))) {
                  observations.set(spec.assignmentId, {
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
                }
                const hasAnswer = spec.inputs.some((i) => i.text === 'November');
                observations.set(spec.assignmentId, {
                  assignmentId: spec.assignmentId,
                  state: hasAnswer ? 'result' : 'paused',
                  events: [],
                  observedAt: new Date().toISOString(),
                  report: {
                    assignmentId: spec.assignmentId,
                    epoch: spec.epoch,
                    outcome: hasAnswer ? 'result' : 'paused',
                    ...(hasAnswer
                      ? {
                          handledInputIds: spec.inputs
                            .filter((input) => input.role !== 'reference')
                            .map((input) => input.id),
                        }
                      : {}),
                    text: hasAnswer ? 'Summary period: November' : 'Missing period',
                    artifacts: [],
                    ...(!hasAnswer
                      ? {
                          issue: {
                            id: 'worker-question',
                            kind: 'needs_input' as const,
                            origin: 'worker_material' as const,
                            question: 'Which reporting period?',
                            sourceRefs: [],
                          },
                        }
                      : {}),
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
              requestStop: async (id) => ({
                commandId: 'stop',
                assignmentId: id,
                stage: 'confirmed',
                scope: 'local_assignment',
              }),
              deliverInput: async (id, _placement, input) => {
                const spec = specs.get(id)!;
                if (spec.inputs.some((input) => input.text.includes('Wait for later reporting material'))) {
                  const consumed = {
                    id: `fixture:${id}:${input.id}`,
                    taskId: spec.taskId,
                    assignmentId: spec.assignmentId,
                    epoch: spec.epoch,
                    inputId: input.id,
                    nativeMessageId: `message:${input.id}`,
                    nativeEntryId: `entry:${input.id}`,
                    coveredByEntryId: `answer:${id}`,
                    stage: 'covered' as const,
                    evidence: 'turn_end' as const,
                    at: new Date().toISOString(),
                  };
                  observations.set(id, {
                    assignmentId: id,
                    state: 'result',
                    events: [],
                    inputs: [consumed],
                    observedAt: new Date().toISOString(),
                    report: {
                      assignmentId: spec.assignmentId,
                      epoch: spec.epoch,
                      outcome: 'result',
                      handledInputIds: [
                        ...spec.inputs.filter((input) => input.role !== 'reference').map((input) => input.id),
                        input.id,
                      ],
                      text: `Summary using ${input.text}`,
                      artifacts: [],
                      inputs: [consumed],
                    },
                  });
                }
                return {
                  commandId: 'input',
                  assignmentId: id,
                  stage: 'delivered',
                  scope: 'local_assignment',
                };
              },
              detach: async (id) => ({
                commandId: 'detach',
                assignmentId: id,
                stage: 'confirmed',
                scope: 'local_tracking',
              }),
            };
            return gateway;
          },
        },
      );
      instances.push(runtime);
      const server = createRuntimeHttp(runtime.api, token);
      servers.push(server);
      await server.listen({ host: '127.0.0.1', port: 0 });
      return { runtime, url: server.listeningOrigin };
    };
    try {
      const a = await make('question-a');
      const b = await make('question-b');
      a.runtime.api.registerPeer({
        id: 'question-b',
        kind: 'agent',
        endpoint: b.url,
        token: 'question-pair-token',
      });
      b.runtime.api.registerPeer({
        id: 'question-a',
        kind: 'agent',
        endpoint: a.url,
        token: 'question-pair-token',
      });
      b.runtime.api.setPolicy({ principalId: 'question-a', action: 'request_task', effect: 'allow' });
      const task = a.runtime.api.createTask({
        text: 'Prepare a summary for the reporting period I will supply.',
        sourceId: 'original',
        harness: 'external',
        nodeId: 'peer:question-b',
      }) as { id: string };
      const advance = async () => {
        for (let i = 0; i < 16; i++) {
          await a.runtime.api.tick();
          await b.runtime.api.tick();
          await Promise.all([a.runtime.services.operations.drain(), b.runtime.services.operations.drain()]);
        }
      };
      await advance();
      const question = a.runtime.services.tasks
        .decisions(task.id)
        .find((d) => d.status === 'pending' && d.collaboration)!;
      expect(
        question,
        JSON.stringify({
          a: {
            tasks: a.runtime.services.tasks
              .list()
              .map((value) => ({ status: value.status, error: value.error })),
            operations: a.runtime.services.operations
              .list()
              .map((value) => ({ kind: value.kind, state: value.state, error: value.lastError })),
            outbox: a.runtime.services.communication
              .listOutbox()
              .map((value) => ({ state: value.state, type: value.message.collaboration?.type })),
          },
          b: {
            tasks: b.runtime.services.tasks
              .list()
              .map((value) => ({ status: value.status, error: value.error })),
            decisions: b.runtime.services.tasks.decisions(),
            operations: b.runtime.services.operations
              .list()
              .map((value) => ({ kind: value.kind, state: value.state, error: value.lastError })),
            outbox: b.runtime.services.communication
              .listOutbox()
              .map((value) => ({ state: value.state, type: value.message.collaboration?.type })),
          },
        }),
      ).toBeDefined();
      expect(question.question).toBe('Which reporting period?');
      expect(a.runtime.services.tasks.get(task.id).status).toBe('waiting_input');
      expect(a.runtime.services.tasks.assignments(task.id)).toHaveLength(1);
      await a.runtime.api.decide(question.id, { approved: true, response: 'November' });
      await advance();
      expect(a.runtime.services.tasks.get(task.id).status).toBe('completed');
      expect(a.runtime.services.tasks.assignments(task.id)).toHaveLength(1);
      const answerInput = a.runtime.services.tasks
        .inputs(task.id)
        .find((input) => input.text === 'November')!;
      expect(a.runtime.services.tasks.get(task.id).result?.handledInputIds).toContain(answerInput.id);
      expect(a.runtime.services.execution.inputReceipts(task.id)).toEqual([]);
      expect((a.runtime.api.task(task.id) as { assessments: unknown[] }).assessments).toEqual([]);
      expect(b.runtime.services.tasks.list()).toHaveLength(1);
      expect(b.runtime.services.tasks.list()[0]!.status).toBe('completed');
      const answer = a.runtime.services.communication
        .listOutbox()
        .find((o) => o.message.collaboration?.type === 'input')!;
      expect(answer.message.collaboration?.questionId).toBe(question.collaboration!.questionId);
      expect(answer.message.text).toBe('November');
      expect(
        a.runtime.services.memory.coordinator.disclosures().find((d) => d.id === answer.id)?.recipientIds,
      ).toContain('question-b');

      // A user can submit literal JSON resembling a dispatch; the remote Worker gets that text verbatim.
      const originalRequest = JSON.stringify({
        inputs: [{ id: 'user-id', text: 'Wait for later reporting material' }],
      });
      const live = a.runtime.api.createTask({
        text: originalRequest,
        sourceId: 'live-external',
        harness: 'external',
        nodeId: 'peer:question-b',
      }) as { id: string };
      await advance();
      expect(a.runtime.services.tasks.get(live.id).status).toBe('running');
      const sent = a.runtime.services.communication
        .listOutbox()
        .find(
          (entry) =>
            entry.message.correlationId === live.id && entry.message.collaboration?.type === 'request',
        )!;
      expect(sent.message.collaboration).not.toHaveProperty('goal');
      const receivingTask = b.runtime.services.tasks
        .list()
        .find((task) => task.origin?.collaborationId === sent.message.collaboration!.id)!;
      const receivedInputs = b.runtime.services.tasks.inputs(receivingTask.id);
      expect(receivedInputs).toHaveLength(1);
      const [request] = receivedInputs;
      expect(request!.text).toBe(sent.message.text);
      expect(request!.text).toBe(originalRequest);
      expect(request!.id).not.toBe(a.runtime.services.tasks.inputs(live.id)[0]!.id);
      const [dispatch] = b.runtime.services.execution.listExecutions(receivingTask.id);
      expect(dispatch!.spec.inputs.map((input) => input.id)).toEqual([request!.id]);
      await a.runtime.api.receive({
        sourceId: 'live-reporting-material',
        taskId: live.id,
        followup: true,
        text: 'December',
      });
      await advance();
      const completed = a.runtime.services.tasks.get(live.id);
      expect(completed.status).toBe('completed');
      expect(completed.result?.text).toBe('Summary using December');
      expect(a.runtime.services.tasks.assignments(live.id)).toHaveLength(1);
      const material = a.runtime.services.tasks.inputs(live.id).find((item) => item.text === 'December')!;
      expect(completed.result?.handledInputIds).toContain(material.id);
      expect(a.runtime.services.execution.inputReceipts(live.id)).toEqual([]);
      expect(b.runtime.services.tasks.list()).toHaveLength(2);
    } finally {
      for (const server of servers) await server.close();
      for (const runtime of instances) await runtime.api.close();
    }
  });
});
