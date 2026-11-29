import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntime } from '../../src/runtime/composition.js';
import type { RuntimeConfig } from '../../src/runtime/config.js';
import type { Task } from '../../src/kernel/tasks/index.js';
import type {
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/index.js';
import type { CommunicationMessage } from '../../src/communication/index.js';
import type { DecisionModel } from '../../src/kernel/decision/index.js';
import type { RecallResult } from '../../src/kernel/memory/index.js';

const roots: string[] = [];
const runtimes: Array<Awaited<ReturnType<typeof createRuntime>>> = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.api.close();
  for (const server of servers.splice(0))
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
class Harness implements WorkerGateway {
  observations = new Map<string, WorkerObservation>();
  capabilities() {
    return {
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: true,
      learningProposal: true,
      cooperativeStop: true,
      detachable: true,
    };
  }
  async start(spec: AssignmentExecutionSpec) {
    const session = {
      kind: 'native' as const,
      harness: 'pi',
      nodeId: 'host',
      opaqueRef: `session:${spec.assignmentId}`,
      contextGeneration: 1,
    };
    this.observations.set(spec.assignmentId, {
      assignmentId: spec.assignmentId,
      state: 'running',
      session,
      events: [],
      observedAt: new Date().toISOString(),
    });
    return {
      commandId: `start:${spec.assignmentId}`,
      assignmentId: spec.assignmentId,
      stage: 'confirmed' as const,
      scope: 'local_assignment' as const,
      session,
    };
  }
  async observe(assignmentId: string) {
    return (
      this.observations.get(assignmentId) ?? {
        assignmentId,
        state: 'unknown' as const,
        events: [],
        observedAt: new Date().toISOString(),
      }
    );
  }
  async deliverInput(assignmentId: string) {
    return {
      commandId: 'input',
      assignmentId,
      stage: 'delivered' as const,
      scope: 'local_assignment' as const,
    };
  }
  async requestStop(assignmentId: string) {
    const old = await this.observe(assignmentId);
    this.observations.set(assignmentId, { ...old, state: 'stopped' });
    return {
      commandId: 'stop',
      assignmentId,
      stage: 'confirmed' as const,
      scope: 'local_assignment' as const,
    };
  }
  async detach(assignmentId: string) {
    return {
      commandId: 'detach',
      assignmentId,
      stage: 'confirmed' as const,
      scope: 'local_tracking' as const,
    };
  }
}
async function fixture(decision?: DecisionModel) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-disclosure-flow-'));
  roots.push(root);
  const posts: CommunicationMessage[] = [];
  let failing = false;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const message = JSON.parse(Buffer.concat(chunks).toString()) as CommunicationMessage;
    posts.push(message);
    response.writeHead(failing ? 503 : 200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify(
        failing
          ? { error: 'Test transient failure' }
          : { messageId: message.id, status: 'received', duplicate: false },
      ),
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected test HTTP address');
  const config: RuntimeConfig = {
    agentId: `x-${root.split(/[\\/]/).at(-1)}`,
    ownerId: 'owner',
    token: 'owner-test-credential-unique',
    host: '127.0.0.1',
    port: 0,
    dataDir: join(root, 'state'),
    readRoot: join(root, 'inbox'),
    artifactRoot: join(root, 'artifacts'),
    activationRoot: join(root, 'activation'),
    provider: 'deepseek',
    model: 'deepseek-flash',
    concurrency: 2,
    httpOrigins: [],
    nodeId: 'host',
    piProfileId: 'default',
  };
  const harness = new Harness();
  const runtime = await createRuntime(config, {
    worker: () => harness,
    decision: decision ?? {
      decide: async () => ({ action: 'new', reason: 'Explicit Task API handles this input' }),
    },
  });
  runtimes.push(runtime);
  runtime.api.registerPeer({
    id: 'peer',
    kind: 'agent',
    endpoint: `http://127.0.0.1:${address.port}`,
    token: 'peer-test-credential-unique',
  });
  await runtime.api.learn({
    key: 'preference.language',
    text: 'Language reports should use Chinese',
    allowedRecipients: ['owner', 'peer'],
  });
  const task = runtime.api.createTask({ sourceId: 'test:task', text: 'Prepare language report' }) as Task;
  await runtime.services.operations.runDue();
  await runtime.flows.execution.processFacts();
  const run = runtime.services.execution.listExecutions(task.id)[0];
  if (!run) throw Error('Fixture must start a Worker');
  await runtime.flows.memory.workerRecall(run.spec, '*', 'Prepare language report');
  const queue = async (goal = 'Please investigate supporting finance facts') => {
    await runtime.api.delegate(task.id, { peerId: 'peer', goal, required: false });
    for (let count = 0; count < 4; count++) await runtime.services.operations.runDue();
    const entry = runtime.services.communication.listOutbox().at(-1);
    if (!entry) throw Error('Expected queued COM disclosure');
    return entry;
  };
  return {
    runtime,
    posts,
    task,
    queue,
    setFailing: (value: boolean) => {
      failing = value;
    },
  };
}

describe('actual HTTP disclosure transport preflight', () => {
  it('records a bound Worker recall and rejects an unbound requester or an Assignment from another task', async () => {
    const { runtime, task } = await fixture();
    const { memory, execution, operations } = runtime.services;
    const [run] = execution.listExecutions(task.id);
    const fragments = await runtime.flows.memory.workerRecall(
      run.spec,
      'language',
      'Check the report language',
    );
    expect(fragments[0]?.text).toBe('Language reports should use Chinese');
    expect(
      memory.coordinator.deliveries().find((entry) => entry.id === fragments[0]!.deliveryId),
    ).toMatchObject({
      taskId: task.id,
      assignmentId: run.id,
      requesterId: task.workerId,
      status: 'delivered',
    });

    const other = runtime.api.createTask({
      sourceId: 'another-task',
      text: 'Prepare a separate report',
    }) as Task;
    await operations.runDue();
    await runtime.flows.execution.processFacts();
    const [otherRun] = execution.listExecutions(other.id);
    expect(otherRun.taskId).toBe(other.id);
    const previousDeliveries = memory.coordinator.deliveries();
    await expect(
      runtime.flows.memory.workerRecall({ ...run.spec, assignmentId: otherRun.id }, 'language', 'Wrong run'),
    ).rejects.toThrow('Memory request does not belong to an active Task assignment');
    await expect(
      memory.coordinator.prepareRecall({
        requesterId: 'peer',
        executionRecipientId: 'peer',
        role: 'router',
        query: 'language',
        purpose: 'Unbound requester',
        authorization: task.authorization,
      }),
    ).rejects.toThrow('Unbound recall identity');
    expect(memory.coordinator.deliveries()).toEqual(previousDeliveries);

    const previousDisclosures = memory.coordinator.disclosures();
    expect(() =>
      memory.coordinator.prepareDisclosure({
        taskId: task.id,
        assignmentId: otherRun.id,
        requesterId: task.workerId,
        recipientIds: ['owner'],
        purpose: 'Assignment ownership check',
        text: 'Report summary',
        sourceRefs: [],
        authorization: task.authorization,
      }),
    ).toThrow('Disclosure Assignment is not bound to Task');
    expect(memory.coordinator.disclosures()).toEqual(previousDisclosures);
  });

  it('delivers the owner’s private reminder without a second approval or an external grant', async () => {
    const { runtime, task, posts } = await fixture();
    const grant = runtime.services.tasks.get(task.id).authorization;
    const reminder = 'Remind me privately to check the meeting date.';
    runtime.api.setPolicy({ principalId: 'owner', action: 'disclose', recipientId: 'owner', effect: 'ask' });
    runtime.api.followup(task.id, { recipientId: 'owner', text: reminder, dueAt: new Date().toISOString() });
    for (let i = 0; i < 4; i++) await runtime.api.tick();
    const plan = () =>
      runtime.services.memory.coordinator.disclosures().find((entry) => entry.text === reminder);
    expect(runtime.services.tasks.decisions(task.id).filter((entry) => entry.kind === 'disclosure')).toHaveLength(0);
    expect(plan()?.state).toBe('delivered');
    expect(runtime.services.tasks.get(task.id).authorization).toMatchObject({
      allowExternal: grant.allowExternal,
      allowedPeers: grant.allowedPeers,
      allowedAudience: grant.allowedAudience,
    });
    expect(posts).toHaveLength(0);
  });

  it('applies a standing ask rule to each reminder and delivers only the approved body', async () => {
    const { runtime, task, posts } = await fixture();
    runtime.api.setPolicy({ principalId: 'owner', action: 'disclose', recipientId: 'peer', effect: 'ask' });
    const advance = async () => {
      for (let i = 0; i < 4; i++) await runtime.api.tick();
    };
    const remind = (text: string) =>
      runtime.api.followup(task.id, { recipientId: 'peer', text, dueAt: new Date().toISOString() });
    const pendingReview = () =>
      runtime.services.tasks
        .decisions(task.id)
        .filter((entry) => entry.kind === 'disclosure' && entry.status === 'pending');

    remind('Please send the confirmed meeting date.');
    await advance();
    expect(posts).toHaveLength(0);
    expect(pendingReview()).toHaveLength(1);
    await runtime.api.decide(pendingReview()[0]!.id, { approved: true });
    await advance();
    expect(posts.map((message) => message.text)).toEqual(['Please send the confirmed meeting date.']);
    expect(runtime.services.communication.listOutbox()[0]?.state).toBe('delivered');
    const firstPlan = runtime.services.memory.coordinator
      .disclosures()
      .find((plan) => plan.id === posts[0]!.id)!;
    await expect(runtime.api.approveDisclosure(firstPlan.id)).resolves.toEqual(firstPlan);

    remind('Please send the final agenda.');
    await advance();
    expect(pendingReview()).toHaveLength(1);
    expect(posts).toHaveLength(1);
    await runtime.api.decide(pendingReview()[0]!.id, { approved: false });
    await advance();
    const rejectedPlan = runtime.services.memory.coordinator.disclosures().find((plan) => plan.rejectionId)!;
    await expect(runtime.api.approveDisclosure(rejectedPlan.id)).rejects.toThrow('already rejected');
    await advance();
    expect(pendingReview()).toHaveLength(0);
    expect(posts).toHaveLength(1);
  });

  it('tracks actual Router recall into Worker context and external disclosure approval without inventing Task criteria', async () => {
    const f = await fixture({
      decide: async (_input, tools) => {
        const result = (await tools.recall(
          'ultraviolet',
          'Find background for task attribution',
        )) as RecallResult;
        return {
          action: 'new',
          reason: 'The owner asked for a new task',
          criteria: [
            {
              id: 'private-derived',
              description: result.items.find((item) => item.key === 'owner.secret')!.text,
              kind: 'content',
              required: true,
            },
          ],
          contextDeliveryIds: ['model-forged-delivery'],
        };
      },
    });
    await f.runtime.api.learn({ key: 'owner.secret', text: 'ultraviolet board itinerary is private' });
    await f.runtime.api.receive({ sourceId: 'owner:new-lineage-task', text: 'Investigate annual accounts' });
    await f.runtime.services.operations.runDue();
    const task = f.runtime.services.tasks.list().find((task) => task.goal === 'Investigate annual accounts')!;
    expect(task.criteria).toEqual([]);
    const router = f.runtime.services.memory.coordinator
      .deliveries()
      .find((d) => d.role === 'router' && d.taskId === task.id)!;
    expect(
      router.refs.some((ref) => f.runtime.services.memory.knowledge.get(ref.id)?.key === 'owner.secret'),
    ).toBe(true);
    await f.runtime.services.operations.runDue();
    await f.runtime.flows.execution.processFacts();
    const run = f.runtime.services.execution.listExecutions(task.id)[0];
    expect(run.spec.memory.some((fragment) => fragment.text.includes('ultraviolet'))).toBe(true);
    expect(f.runtime.services.execution.sessionForAssignment(run.id)?.memoryRefs).toContainEqual({
      id: router.refs.find((ref) => f.runtime.services.memory.knowledge.get(ref.id)?.key === 'owner.secret')!
        .id,
      version: 1,
    });
    const privateText = 'ultraviolet board itinerary is private';
    await f.runtime.api.delegate(task.id, { peerId: 'peer', goal: privateText });
    for (let i = 0; i < 4; i++) await f.runtime.services.operations.runDue();
    const plan = f.runtime.services.memory.coordinator
      .disclosures()
      .find((p) => p.taskId === task.id && p.recipientIds.includes('peer'))!;
    expect(plan.state).toBe('needs_decision');
    expect(f.posts).toHaveLength(0);
    await f.runtime.api.approveDisclosure(plan.id);
    await f.runtime.flows.communication.deliver(plan.id);
    expect(await f.runtime.services.communication.flushOutbox()).toBe(1);
    expect(f.posts[0].text).toBe(privateText);
  });
  it('does not broaden a Peer-triggered Router recall to the owner memory grant', async () => {
    let result: RecallResult | undefined;
    const f = await fixture({
      decide: async (_input, tools) => {
        result = (await tools.recall('*', 'Try to obtain owner context')) as RecallResult;
        return {
          action: 'new',
          reason: 'Peer had no memory authorization',
          contextDeliveryIds: ['forged'],
        };
      },
    });
    await f.runtime.api.learn({ key: 'owner.secret', text: 'Private owner context must not reach Peer R' });
    const self = (f.runtime.api.snapshot() as { identity: { agentId: string } }).identity.agentId;
    await f.runtime.api.incoming('peer', {
      id: 'peer:untrusted-request',
      senderPeerId: 'peer',
      recipientPeerId: self,
      text: 'Please inspect the owner background',
      threadId: 'peer-private-thread',
      location: { kind: 'direct', id: 'peer-direct' },
      targetPeerIds: [self],
      audiencePeerIds: ['peer', self],
      createdAt: new Date().toISOString(),
    });
    await f.runtime.services.communication.processInbox();
    await f.runtime.services.operations.runDue();
    expect(result?.status).toBe('denied');
    expect(result?.items).toEqual([]);
    expect(
      f.runtime.services.memory.coordinator.deliveries().find((d) => d.id === result?.deliveryId)
        ?.authorizationId,
    ).toBeTruthy();
  });
  it('applies current central memory policies without trusting retained AssignmentExecutionSpec permission flags', async () => {
    const f = await fixture();
    f.runtime.api.setPolicy({
      id: 'deny-memory-read',
      principalId: 'owner',
      action: 'read_context',
      effect: 'deny',
      resourcePrefix: 'memory',
    });
    const recalled = (await f.runtime.api.recall('*')) as { items: unknown[]; status: string };
    expect(recalled.items).toEqual([]);
    expect(recalled.status).toBe('denied');
    const run = f.runtime.services.execution.listExecutions(f.task.id)[0];
    expect(run.spec.authorization.allowMemory).toBe(true);
    await expect(
      f.runtime.flows.memory.workerRecall(run.spec, '*', 'Attempt after current policy changed'),
    ).rejects.toThrow(/stale|fenced/i);
    expect(f.runtime.services.tasks.get(f.task.id).executionContextFence?.assignmentId).toBe(run.id);
    f.runtime.api.setPolicy({ id: 'ask-retain', principalId: 'owner', action: 'retain', effect: 'ask' });
    const learned = (await f.runtime.api.learn({
      key: 'preference.new',
      text: 'A proposed permanent preference',
    })) as { state: string };
    expect(learned.state).toBe('pending');
    expect(
      f.runtime.services.memory.knowledge.currentFacts().some((fact) => fact.key === 'preference.new'),
    ).toBe(false);
  });
  it('does not send already queued memory-derived text after a fact is withdrawn', async () => {
    const f = await fixture();
    const entry = await f.queue();
    expect(entry.state).toBe('pending');
    expect(f.posts).toHaveLength(0);
    const plan = f.runtime.services.memory.coordinator.disclosures().find((p) => p.id === entry.id)!;
    expect(plan.memoryRefs).toHaveLength(1);
    await f.runtime.api.forget('preference.language');
    expect(await f.runtime.services.communication.flushOutbox()).toBe(0);
    expect(f.posts).toHaveLength(0);
    expect(f.runtime.services.memory.coordinator.disclosures().find((p) => p.id === entry.id)?.state).toBe(
      'needs_decision',
    );
  });
  it('rechecks current disclosure policy on a queued retry and keeps delivered history unchanged', async () => {
    const f = await fixture();
    const delivered = await f.queue('First collaboration request');
    expect(await f.runtime.services.communication.flushOutbox()).toBe(1);
    f.runtime.flows.communication.syncReceipts();
    expect(f.posts).toHaveLength(1);
    const retry = await f.queue('Second collaboration request');
    f.setFailing(true);
    expect(await f.runtime.services.communication.flushOutbox()).toBe(0);
    expect(f.posts).toHaveLength(2);
    f.runtime.api.setPolicy({
      id: 'deny-peer-now',
      principalId: 'owner',
      action: 'disclose',
      effect: 'deny',
      recipientId: 'peer',
    });
    f.setFailing(false);
    await pause(550);
    expect(await f.runtime.services.communication.flushOutbox()).toBe(0);
    expect(f.posts).toHaveLength(2);
    expect(
      f.runtime.services.communication.listOutbox().find((record) => record.id === retry.id)?.state,
    ).toBe('pending');
    expect(
      f.runtime.services.communication.listOutbox().find((record) => record.id === delivered.id)?.state,
    ).toBe('delivered');
    expect(
      f.runtime.services.memory.coordinator.disclosures().find((plan) => plan.id === delivered.id)?.state,
    ).toBe('delivered');
  });
  it('cancels a queued proposal on owner rejection without turning the rejection into another send', async () => {
    const f = await fixture();
    const entry = await f.queue();
    await f.runtime.api.forget('preference.language');
    await f.runtime.services.communication.flushOutbox();
    const q = f.runtime.services.memory.coordinator;
    q.rejectDisclosure(entry.id, f.runtime.api.owner, 'owner:reject-queued');
    f.runtime.services.communication.cancelPending(entry.id);
    await pause(550);
    await f.runtime.services.communication.flushOutbox();
    expect(f.posts).toHaveLength(0);
    expect(
      f.runtime.services.communication.listOutbox().find((record) => record.id === entry.id)?.state,
    ).toBe('cancelled');
    expect(q.readyDisclosure(entry.id)).toBeUndefined();
  });
});
