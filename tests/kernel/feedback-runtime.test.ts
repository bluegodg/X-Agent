import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { createServer } from 'node:http';
import { createRuntime, type RuntimeOverrides } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import type { FeedbackIncident, FeedbackNotice } from '../../src/kernel/feedback/index.js';
import type { DecisionModel } from '../../src/kernel/decision/index.js';
import type { AssignmentExecutionSpec, WorkerGateway } from '../../src/kernel/execution/contracts.js';
import type { Task } from '../../src/kernel/tasks/index.js';
import type { CommunicationMessage } from '../../src/communication/index.js';

type Runtime = Awaited<ReturnType<typeof createRuntime>>;
type Feedback = { incidents: FeedbackIncident[]; notices: FeedbackNotice[] };
type Server = ReturnType<typeof createRuntimeHttp>;
const runtimes: Runtime[] = [],
  servers: Server[] = [],
  roots: string[] = [];
const receiverClosers: Array<() => Promise<void>> = [];
const token = 'isolated-feedback-owner-token';
const auth = { authorization: `Bearer ${token}` };
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const runtime of runtimes.splice(0)) await runtime.api.close();
  for (const close of receiverClosers.splice(0)) await close();
  for (const root of roots.splice(0)) {
    const absolute = resolve(root);
    if (!absolute.startsWith(resolve(tmpdir()) + sep) || !basename(absolute).startsWith('xagent-feedback-'))
      throw Error('Unexpected fixture cleanup target');
    await rm(absolute, { recursive: true, force: true });
  }
});

async function fixture(
  decide: DecisionModel['decide'] = async () => ({ action: 'new', reason: 'Fixture owns this work' }),
  extra: RuntimeOverrides = {},
  startGate?: () => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'xagent-feedback-'));
  roots.push(root);
  const config = runtimeConfig({
    X_AGENT_ID: basename(root),
    X_AGENT_OWNER_ID: 'owner',
    X_AGENT_TOKEN: token,
    X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'inbox'),
  });
  const specs = new Map<string, AssignmentExecutionSpec>();
  const stopped = new Set<string>();
  const worker: WorkerGateway = {
    capabilities: () => ({
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: false,
      learningProposal: false,
      cooperativeStop: true,
      detachable: true,
    }),
    start: async (spec) => {
      await startGate?.();
      specs.set(spec.assignmentId, spec);
      return {
        commandId: `start:${spec.assignmentId}`,
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
      };
    },
    observe: async (assignmentId) => ({
      assignmentId,
      state: stopped.has(assignmentId) ? 'stopped' : 'running',
      events: [],
      observedAt: new Date().toISOString(),
    }),
    deliverInput: async (assignmentId, _placement, input) => ({
      commandId: input.id,
      assignmentId,
      stage: 'delivered',
      scope: 'local_assignment',
    }),
    requestStop: async (assignmentId) => {
      stopped.add(assignmentId);
      return {
        commandId: `stop:${assignmentId}`,
        assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
      };
    },
    detach: async (assignmentId) => ({
      commandId: `detach:${assignmentId}`,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_tracking',
    }),
  };
  const decision = vi.fn(decide);
  const overrides: RuntimeOverrides = { decision: { decide: decision }, worker: () => worker, ...extra };
  let runtime = await createRuntime(config, overrides);
  runtimes.push(runtime);
  return {
    get runtime() {
      return runtime;
    },
    config,
    decision,
    specs,
    feedback: () => runtime.api.feedback() as Feedback,
    tick: async (count = 4) => {
      for (let i = 0; i < count; i++) await runtime.api.tick();
    },
    restart: async () => {
      await runtime.api.close();
      runtimes.splice(runtimes.indexOf(runtime), 1);
      runtime = await createRuntime(config, overrides);
      runtimes.push(runtime);
    },
    http: () => {
      const server = createRuntimeHttp(runtime.api, token);
      servers.push(server);
      return server;
    },
  };
}

describe('runtime feedback through public application and HTTP boundaries', () => {
  it('retains agent feedback and withdraws queued diagnostic copy before sending it to a human', async () => {
    const f = await fixture();
    const { communication, feedback } = f.runtime.services;
    const peerId = 'correspondent';
    communication.registerPeer({ id: peerId, kind: 'agent' });
    communication.receive({
      id: 'original', senderPeerId: peerId, recipientPeerId: f.config.agentId, text: 'Please help',
      threadId: 'private', location: { kind: 'direct', id: 'private' }, audiencePeerIds: [peerId, f.config.agentId],
      targetPeerIds: [f.config.agentId], createdAt: new Date().toISOString(),
    }, peerId);
    const incident = feedback.report({
      key: 'delivery-test', source: 'COM', code: 'COM_OUTBOX_DELIVERY_BLOCKED', state: 'waiting',
      severity: 'warning', requiresAction: true, peerId, informationId: 'original', audience: 'requester',
      message: 'Internal dispatch status', impact: 'Worker submission delayed', next: 'Check the Router diagnostics',
    })!;
    const flow = f.runtime.flows.feedback!;
    flow.publish(incident.latestNoticeId!);
    const message = communication.listOutbox()[0]!.message;
    expect(message.collaboration).toMatchObject({ impact: 'Worker submission delayed', next: 'Check the Router diagnostics' });
    expect(flow.preflight(message)).toBeUndefined();
    // This is the same durable route shape used by previously queued human notifications.
    communication.registerPeer({ id: peerId, kind: 'human' });
    expect(flow.preflight(message)).toBe(false);
    flow.publish(incident.latestNoticeId!);
    expect(communication.listOutbox()).toEqual([expect.objectContaining({ message, state: 'cancelled' })]);
    expect(feedback.notice(incident.latestNoticeId!).impact).toBe('Worker submission delayed');
  });
  it('shows a definitive feedback delivery failure without claiming a retry or creating another incident', async () => {
    const f = await fixture();
    f.runtime.api.registerPeer({ id: 'owner', kind: 'human' });
    await f.runtime.api.replyClarification('unmatched', {
      sourceId: 'failed-feedback-route',
      text: 'Unmatched answer',
    });
    await f.tick(1);
    const notice = f.feedback().notices[0];
    const original = f.runtime.services.communication.listOutbox.bind(f.runtime.services.communication);
    const read = vi.spyOn(f.runtime.services.communication, 'listOutbox').mockImplementation(() =>
      original().map((record) => ({
        ...record,
        state: 'failed' as const,
        lastFailure: {
          kind: 'permanent' as const,
          code: 'VERIFIED_TARGET_GONE',
          stage: 'transport' as const,
          at: new Date().toISOString(),
        },
      })),
    );
    try {
      f.runtime.flows.feedback.syncDeliveries();
      const updated = f.feedback().notices.find((item) => item.id === notice.id)!;
      expect(updated.deliveries.at(-1)).toMatchObject({ state: 'blocked', code: 'TRANSPORT_FAILED' });
      expect(f.feedback().incidents).toHaveLength(1);
    } finally {
      read.mockRestore();
    }
  });
  it('persists a public routing failure after three real backoffs, then resolves after an explicit retry', async () => {
    let failing = true;
    const f = await fixture(async () => {
      if (failing) throw Error('private-model-secret-must-not-be-published');
      return { action: 'new', reason: 'Recovered fixture routing' };
    });
    const { information } = (await f.runtime.api.receive({
      sourceId: 'routing-failure',
      text: 'Please handle this message',
    })) as { information: { id: string } };
    for (let attempt = 1; attempt <= 3; attempt++) {
      const operation = f.runtime.services.operations.list().find((op) => op.kind === 'information.decide')!;
      const wait = Math.max(0, Date.parse(operation.notBefore) - Date.now());
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait + 10));
      await f.runtime.api.tick();
      expect(f.decision).toHaveBeenCalledTimes(attempt);
    }
    expect(f.runtime.services.tasks.list()).toEqual([]);
    expect(f.runtime.services.information.get(information.id).status).toBe('deferred');
    const failed = f.feedback().incidents.find((entry) => entry.informationId === information.id)!;
    expect(failed).toMatchObject({
      state: 'failed',
      code: 'ROUTING_FAILED',
      audience: 'both',
      requiresAction: true,
    });
    expect(failed.message).toBeTruthy();
    expect(failed.impact).toBeTruthy();
    expect(failed.next).toBeTruthy();
    expect(JSON.stringify(f.feedback())).not.toContain('private-model-secret');
    expect(f.runtime.services.operations.list().find((op) => op.kind === 'information.decide')).toMatchObject(
      { state: 'failed', attempts: 3 },
    );
    failing = false;
    const response = await f
      .http()
      .inject({ method: 'POST', url: `/v1/information/${information.id}/retry`, headers: auth });
    expect(response.statusCode).toBe(200);
    await f.tick();
    expect(f.runtime.services.tasks.list()).toHaveLength(1);
    expect(f.runtime.services.information.get(information.id).status).toBe('bound');
    expect(f.feedback().incidents.find((entry) => entry.id === failed.id)).toMatchObject({
      state: 'resolved',
      episode: 1,
    });
    expect(
      f
        .feedback()
        .notices.filter((entry) => entry.incidentId === failed.id)
        .map((entry) => entry.state),
    ).toEqual(['retrying', 'failed', 'resolved']);
  });

  it('explains an invalid Task reference and an unavailable clarification while retaining both original messages', async () => {
    const f = await fixture();
    const taskRef = (await f.runtime.api.receive({
      sourceId: 'bad-task',
      text: 'Continue this',
      taskId: 'missing-task',
    })) as { information: { id: string } };
    const clarification = (await f.runtime.api.replyClarification('missing-question', {
      sourceId: 'bad-clarification',
      text: 'This is my answer',
    })) as { information: { id: string } };
    await f.tick();
    expect(f.runtime.services.tasks.list()).toEqual([]);
    expect(f.decision).not.toHaveBeenCalled();
    for (const id of [taskRef.information.id, clarification.information.id]) {
      expect(f.runtime.services.information.get(id).status).toBe('deferred');
      expect(f.feedback().incidents.find((entry) => entry.informationId === id)).toMatchObject({
        state: 'waiting',
        audience: 'both',
        requiresAction: true,
      });
    }
    expect(
      f
        .feedback()
        .notices.map((entry) => entry.code)
        .sort(),
    ).toEqual(['CLARIFICATION_UNAVAILABLE', 'TASK_REFERENCE_UNAVAILABLE']);
  });

  it('requires owner authentication for feedback reading and acknowledgment and does not change Task state', async () => {
    const f = await fixture();
    const task = f.runtime.api.createTask({
      sourceId: 'unrelated-task',
      text: 'Keep this work active',
    }) as Task;
    await f.tick();
    await f.runtime.api.replyClarification('missing-question', {
      text: 'Unmatched reply',
      sourceId: 'read-notice',
    });
    const notice = f.feedback().notices[0]!;
    const before = f.runtime.services.tasks.get(task.id);
    const server = f.http();
    for (const headers of [{}, { authorization: 'Bearer unrelated-peer-token' }]) {
      expect((await server.inject({ method: 'GET', url: '/v1/feedback', headers })).statusCode).toBe(401);
      expect(
        (await server.inject({ method: 'POST', url: `/v1/feedback/${notice.id}/read`, headers })).statusCode,
      ).toBe(401);
    }
    const list = await server.inject({ method: 'GET', url: '/v1/feedback', headers: auth });
    expect(list.statusCode).toBe(200);
    expect(list.json().notices).toContainEqual(expect.objectContaining({ id: notice.id }));
    const read = await server.inject({
      method: 'POST',
      url: `/v1/feedback/${notice.id}/read`,
      headers: auth,
    });
    expect(read.statusCode).toBe(200);
    expect(read.json().readAt).toBeTruthy();
    expect(read.json().deliveries).toEqual([]);
    expect(f.runtime.services.tasks.get(task.id)).toEqual(before);
    expect(f.feedback().incidents.find((entry) => entry.id === notice.incidentId)?.state).toBe('waiting');
  });

  it('preserves old notices, pending publish intents and queued transport across a Host restart', async () => {
    const f = await fixture();
    f.runtime.api.registerPeer({ id: 'owner', kind: 'human' });
    await f.runtime.api.replyClarification('missing-first', {
      sourceId: 'before-restart-one',
      text: 'First unmatched reply',
    });
    await f.tick(1);
    await f.runtime.api.replyClarification('missing-second', {
      sourceId: 'before-restart-two',
      text: 'Second unmatched reply',
    });
    const before = f.feedback();
    const pendingPublish = f.runtime.services.operations
      .list()
      .find((op) => op.kind === 'feedback.publish' && op.state === 'pending')!;
    const oldOutbox = f.runtime.services.communication.listOutbox();
    expect(oldOutbox).toHaveLength(1);
    expect(oldOutbox[0].state).toBe('pending');
    expect(pendingPublish).toBeTruthy();
    await f.restart();
    expect(f.feedback()).toEqual(before);
    expect(f.runtime.services.operations.list().find((op) => op.id === pendingPublish.id)).toMatchObject({
      state: 'pending',
    });
    expect(f.runtime.services.communication.listOutbox()).toEqual(oldOutbox);
    await f.tick(1);
    expect(f.feedback().notices).toHaveLength(2);
    expect(f.runtime.services.operations.list().find((op) => op.id === pendingPublish.id)?.state).toBe(
      'acknowledged',
    );
    expect(f.runtime.services.communication.listOutbox()).toHaveLength(2);
    expect(
      f.feedback().notices.every((notice) => notice.deliveries.some((receipt) => receipt.state === 'queued')),
    ).toBe(true);
    expect(
      f
        .feedback()
        .notices.some((notice) => notice.deliveries.some((receipt) => receipt.state === 'delivered')),
    ).toBe(false);
  });

  it('publishes a new operational notice while routing is still waiting in the cognition lane', async () => {
    let release!: () => void;
    const f = await fixture(
      async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { action: 'new', reason: 'Slow isolated routing completed' };
      },
      {
        coordinatorDriver: {
          run: async () => {
            throw Error('No native model is used in this fixture');
          },
          close: async () => {},
        },
        coordination: async () => ({ summary: 'Fixture observes public feedback', actions: [] }),
      },
    );
    try {
      await f.runtime.api.receive({ sourceId: 'slow-routing', text: 'A normal request' });
      await f.runtime.api.tick();
      await vi.waitFor(() => expect(f.decision).toHaveBeenCalledOnce());
      expect(f.runtime.services.operations.list().find((op) => op.kind === 'information.decide')?.state).toBe(
        'running',
      );
      await f.runtime.api.replyClarification('unavailable-during-routing', {
        sourceId: 'while-thinking',
        text: 'Unmatched answer',
      });
      const notice = f.feedback().notices.find((entry) => entry.code === 'CLARIFICATION_UNAVAILABLE')!;
      await f.runtime.api.tick();
      expect(
        f.runtime.services.operations
          .list()
          .find((op) => op.kind === 'feedback.publish' && op.payload.noticeId === notice.id)?.state,
      ).toBe('acknowledged');
      expect(f.runtime.services.operations.list().find((op) => op.kind === 'information.decide')?.state).toBe(
        'running',
      );
      expect(f.runtime.services.tasks.list()).toEqual([]);
    } finally {
      release?.();
    }
    await vi.waitFor(() =>
      expect(f.runtime.services.operations.list().find((op) => op.kind === 'information.decide')?.state).toBe(
        'acknowledged',
      ),
    );
  });

  it('does not resolve a raw inbox message ID as another principal’s internal Information identity', async () => {
    const f = await fixture();
    f.runtime.api.registerPeer({ id: 'owner', kind: 'human' });
    f.runtime.api.registerPeer({ id: 'requester', kind: 'human' });
    const { information } = (await f.runtime.api.receive({
      sourceId: 'owner-only-source',
      text: 'Owner private work',
    })) as { information: { id: string } };
    await f.tick();
    await f.runtime.api.incoming('requester', {
      id: information.id,
      senderPeerId: 'requester',
      recipientPeerId: f.config.agentId,
      text: 'An invalid collaboration envelope',
      threadId: 'requester-original-thread',
      location: { kind: 'direct', id: 'requester-private-channel' },
      targetPeerIds: [f.config.agentId],
      audiencePeerIds: ['requester', f.config.agentId],
      createdAt: new Date().toISOString(),
      collaboration: { type: 'not-a-supported-command' },
    });
    await f.tick(1);
    const incident = f.feedback().incidents.find((entry) => entry.code === 'COM_INBOX_PROCESSING_RETRY')!;
    expect(incident).toMatchObject({ informationId: information.id, peerId: 'requester', audience: 'both' });
    const relevant = f.runtime.services.communication
      .listOutbox()
      .filter((entry) => entry.message.collaboration?.incidentId === incident.id);
    expect(relevant.map((entry) => entry.message.recipientPeerId).sort()).toEqual(['owner', 'requester']);
    const message = relevant.find((entry) => entry.message.recipientPeerId === 'requester')!.message;
    expect(message).toMatchObject({
      threadId: 'requester-original-thread',
      location: { kind: 'direct', id: 'requester-private-channel' },
      replyTo: information.id,
      audiencePeerIds: [f.config.agentId, 'requester'],
      targetPeerIds: ['requester'],
    });
    expect(() => f.runtime.flows.feedback!.preflight(message)).not.toThrow();
    for (const forged of [
      { ...message, collaboration: { ...message.collaboration, hiddenContext: 'must-not-leave' } },
      { ...message, correlationId: 'unregistered-context' },
      { ...message, location: { ...message.location, topicId: 'unregistered-topic' } },
      { ...message, audiencePeerIds: [...message.audiencePeerIds, 'unrelated-peer'] },
      { ...message, recipientPeerId: 'unrelated-peer' },
    ])
      expect(() => f.runtime.flows.feedback!.preflight(forged)).toThrow();
  });

  it('obtains an actual local HTTP feedback receipt while the original control operation is still awaiting Worker start', async () => {
    const received: CommunicationMessage[] = [];
    const credentials: Array<string | undefined> = [];
    const paths: Array<string | undefined> = [];
    const receiver = createServer(async (request, response) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as CommunicationMessage;
        received.push(message);
        credentials.push(request.headers.authorization);
        paths.push(request.url);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ messageId: message.id, status: 'received', duplicate: false }));
      } catch {
        response.writeHead(400).end();
      }
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    receiverClosers.push(
      () =>
        new Promise<void>((resolve, reject) => {
          receiver.closeAllConnections();
          receiver.close((error) => (error ? reject(error) : resolve()));
        }),
    );
    const address = receiver.address();
    if (!address || typeof address === 'string') throw Error('Fixture HTTP endpoint unavailable');
    let release!: () => void;
    const gate = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    const f = await fixture(
      undefined,
      {
        coordinatorDriver: {
          run: async () => {
            throw Error('No native model is used in this fixture');
          },
          close: async () => {},
        },
        coordination: async () => ({ summary: 'Fixture records the diagnostic', actions: [] }),
      },
      gate,
    );
    const peerToken = 'isolated-feedback-local-receiver-token';
    f.runtime.api.registerPeer({
      id: 'owner',
      kind: 'human',
      endpoint: `http://127.0.0.1:${address.port}`,
      token: peerToken,
    });
    const task = f.runtime.api.createTask({
      sourceId: 'awaiting-start-control',
      text: 'An already authorized operation',
    }) as Task;
    const originalTick = f.runtime.api.tick();
    let secondTick: Promise<void> | undefined,
      secondSettled = false;
    try {
      await vi.waitFor(() => expect(gate).toHaveBeenCalledOnce());
      const start = f.runtime.services.operations
        .list()
        .find((operation) => operation.kind === 'execution.start' && operation.payload.taskId === task.id)!;
      expect(start).toMatchObject({ state: 'running', attempts: 1 });
      await f.runtime.api.replyClarification('missing-while-control-awaits', {
        sourceId: 'notice-during-control-await',
        text: 'An unmatched answer needs a visible explanation',
      });
      const notice = f.feedback().notices.find((entry) => entry.code === 'CLARIFICATION_UNAVAILABLE')!;
      expect(notice).toBeTruthy();
      secondTick = f.runtime.api.tick();
      void secondTick.then(() => {
        secondSettled = true;
      });
      await vi.waitFor(() =>
        expect(
          f.runtime.services.feedback
            .notice(notice.id)
            .deliveries.some((receipt) => receipt.state === 'delivered'),
        ).toBe(true),
      );
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        recipientPeerId: 'owner',
        collaboration: { type: 'feedback', incidentId: notice.incidentId },
      });
      expect(paths).toEqual(['/v1/peer/messages']);
      expect(credentials).toEqual([`Bearer ${peerToken}`]);
      expect(
        f.runtime.services.communication.listOutbox().find((record) => record.message.id === received[0].id)
          ?.state,
      ).toBe('delivered');
      expect(
        f.runtime.services.operations.list().find((operation) => operation.id === start.id),
      ).toMatchObject({ state: 'running', attempts: 1 });
      expect(gate).toHaveBeenCalledOnce();
      expect(secondSettled).toBe(true);
      expect(f.runtime.services.tasks.get(task.id).status).not.toBe('completed');
    } finally {
      release?.();
      await originalTick;
      await secondTick;
    }
    expect(gate).toHaveBeenCalledOnce();
  });
});
