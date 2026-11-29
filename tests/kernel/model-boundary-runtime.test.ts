import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { runExecutionNode } from '../../src/runtime/node/runner.js';
import type { WorkerGateway, WorkerObservation } from '../../src/kernel/execution/contracts.js';
import type { Task } from '../../src/kernel/tasks/index.js';

const latch = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
async function until<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw Error('Runtime model boundary did not settle');
}

describe('production Root + remote Pi authority race', () => {
  it('fences withdrawn local and remote context before late Worker results can be delivered', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-agent-provider-race-'));
    const hostInput = join(root, 'host-input');
    const nodeInput = join(root, 'node-input');
    await mkdir(hostInput);
    await mkdir(nodeInput);
    await writeFile(join(nodeInput, 'source.txt'), 'Actual private source');
    const providerEntered = latch();
    const releaseProvider = latch();
    let providerRequests = 0;
    const provider = createServer(async (request, response) => {
      for await (const _chunk of request) {
      }
      providerRequests++;
      providerEntered.resolve();
      await releaseProvider.promise;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        `data: ${JSON.stringify({ id: 'native-provider-response', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'read-source', type: 'function', function: { name: 'mcp__x_agent__get_resource', arguments: JSON.stringify({ resource: 'files:inbox/source.txt' }) } }] }, finish_reason: null }] })}\n\n`,
      );
      response.end(
        `data: ${JSON.stringify({ id: 'native-provider-response', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    const providerAddress = provider.address();
    if (!providerAddress || typeof providerAddress === 'string') throw Error('No provider address');
    const observations = new Map<string, WorkerObservation>();
    const local: WorkerGateway = {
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
        const session = {
          kind: 'native' as const,
          harness: 'pi',
          nodeId: 'host',
          opaqueRef: `test-assessment:${spec.taskId}`,
          contextGeneration: 1,
        };
        observations.set(spec.assignmentId, {
          assignmentId: spec.assignmentId,
          state: 'result',
          events: [],
          session,
          observedAt: new Date().toISOString(),
          report: {
            assignmentId: spec.assignmentId,
            epoch: spec.epoch,
            outcome: 'result',
            text: 'Old accepted-looking result using the initial context',
            artifacts: [],
            session,
          },
        });
        return {
          assignmentId: spec.assignmentId,
          commandId: spec.assignmentId,
          stage: 'confirmed',
          scope: 'local_assignment',
          session,
        };
      },
      observe: async (id) => observations.get(id)!,
      deliverInput: async (id) => ({
        commandId: 'input',
        assignmentId: id,
        stage: 'delivered',
        scope: 'local_assignment',
      }),
      requestStop: async (id) => ({
        commandId: 'stop',
        assignmentId: id,
        stage: 'confirmed',
        scope: 'local_assignment',
      }),
      detach: async (id) => ({
        commandId: 'detach',
        assignmentId: id,
        stage: 'confirmed',
        scope: 'local_tracking',
      }),
    };
    const runtime = await createRuntime(
      runtimeConfig({
        X_AGENT_ID: 'boundary-authority',
        X_AGENT_OWNER_ID: 'owner',
        X_AGENT_TOKEN: 'owner-boundary-test-token',
        X_AGENT_NEXT_DATA_DIR: join(root, 'host'),
        X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
        X_AGENT_READ_ROOT: hostInput,
      }),
      {
        worker: () => local,
        decision: { decide: async () => ({ action: 'new', reason: 'Bound test tasks' }) },
      },
    );
    const app = createRuntimeHttp(runtime.api, 'owner-boundary-test-token');
    await app.listen({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    let runner: Promise<void> | undefined;
    try {
      await runtime.api.learn({ key: 'preference.mode', text: 'Initial mode is cobalt' });
      runtime.api.registerNode({
        id: 'edge',
        token: 'node-boundary-test-token',
        roles: ['tools', 'harness'],
        resources: ['input', 'artifacts'],
        harnesses: ['pi'],
      });
      runner = runExecutionNode({
        nodeId: 'edge',
        token: 'node-boundary-test-token',
        hostUrl: app.listeningOrigin,
        dataDir: join(root, 'edge'),
        resources: { input: nodeInput, artifacts: join(root, 'node-artifacts') },
        artifactRoot: join(root, 'node-artifacts'),
        modelProfiles: {
          default: {
            provider: 'deepseek',
            model: 'deepseek-flash',
            apiKey: 'local-authority-key',
            baseURL: `http://127.0.0.1:${providerAddress.port}/v1`,
          },
        },
        roles: ['tools', 'harness'],
        signal: controller.signal,
        pollIntervalMs: 20,
      });
      await until(() => (runtime.services.execution.online('edge') ? true : undefined));
      const assessed = runtime.api.createTask({
        sourceId: 'old-assessment',
        text: 'Prepare a preference.mode result',
        harness: 'pi',
        nodeId: 'host',
      }) as Task;
      const remote = runtime.api.createTask({
        sourceId: 'remote-native',
        text: 'Read source.txt and prepare a preference.mode result',
        harness: 'pi',
        nodeId: 'edge',
      }) as Task;
      for (const task of [assessed, remote]) {
        const prepared = await runtime.flows.memory.routerRecall({
          requesterId: runtime.config.agentId,
          contextId: `prepared:${task.id}`,
          authorization: task.authorization,
          query: '*',
          purpose: 'Prepare requested mode context',
        });
        runtime.flows.memory.linkDecisionContext(task.id, [prepared.deliveryId]);
      }
      await runtime.flows.execution.start(assessed.id, assessed.currentAssignmentId!);
      await runtime.flows.execution.start(remote.id, remote.currentAssignmentId!);
      await providerEntered.promise;
      const originalRemoteRun = runtime.services.execution.listExecutions(remote.id)[0]!;
      expect(originalRemoteRun.spec.memory.length).toBeGreaterThan(0);

      const revision = runtime.services.tasks.get(assessed.id).criteriaRevision;
      await runtime.api.forget('preference.mode');
      // The authoritative withdrawal fences both contexts before the provider finishes or Host ticks.
      expect(runtime.services.execution.getExecution(originalRemoteRun.id).contextInvalidated).toBe(true);
      expect(runtime.services.tasks.get(assessed.id).criteriaRevision).toBeGreaterThan(revision);
      expect(runtime.services.tasks.get(remote.id).executionContextFence?.assignmentId).toBe(
        remote.currentAssignmentId,
      );
      releaseProvider.resolve();
      const snapshotPath = join(
        root,
        'edge',
        'execution-journal',
        createHash('sha256').update(originalRemoteRun.id).digest('hex') + '.json',
      );
      const interrupted = await until(async () => {
        try {
          const value = JSON.parse(await readFile(snapshotPath, 'utf8'));
          return value.report?.outcome === 'interrupted' ? value : undefined;
        } catch {
          return undefined;
        }
      });
      expect(interrupted.report.outcome).toBe('interrupted');
      expect(providerRequests).toBe(1);
      await runtime.api.tick();
      expect(runtime.services.tasks.get(assessed.id).status).not.toBe('completed');
      const heldView = runtime.api.task(assessed.id) as {
        assessments: Array<{ outcome: string }>;
        acceptedResults: unknown[];
      };
      expect(heldView.assessments).toEqual([]);
      expect(heldView.acceptedResults).toEqual([]);
      expect(runtime.services.tasks.get(remote.id).status).not.toBe('completed');
      expect(runtime.services.execution.getExecution(originalRemoteRun.id).contextInvalidated).toBe(true);
      expect(providerRequests).toBe(1);
    } finally {
      releaseProvider.resolve();
      controller.abort();
      await runner?.catch(() => {});
      await app.close();
      await runtime.api.close();
      provider.closeAllConnections();
      await new Promise<void>((resolve) => provider.close(() => resolve()));
    }
  }, 25000);
});
