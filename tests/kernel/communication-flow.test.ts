import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRuntime } from '../../src/runtime/composition.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import type { CommunicationMessage } from '../../src/communication/index.js';
import type {
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';

const runtimes: Awaited<ReturnType<typeof createRuntime>>[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.api.close();
});

async function fixture(previous?: { root: string; agentId: string }) {
  const root = previous?.root ?? await mkdtemp(join(tmpdir(), 'x-agent-communication-flow-'));
  await mkdir(join(root, 'inbox'), { recursive: true });
  const agentId = previous?.agentId ?? 'flow-' + randomUUID();
  const specs: AssignmentExecutionSpec[] = [];
  const observations = new Map<string, WorkerObservation>();
  const deliveredInputs = new Map<string, Array<{ id: string; text: string }>>();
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
      deliveredInputs.set(spec.assignmentId, [...spec.inputs]);
      observations.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'running',
        events: [],
        observedAt: new Date().toISOString(),
      });
      return {
        commandId: 'start-' + spec.assignmentId,
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
        session: { kind: 'native', harness: spec.placement.harness, nodeId: spec.placement.nodeId,
          opaqueRef: 'session:' + spec.taskId, contextGeneration: 1 },
      };
    },
    observe: async (id) =>
      observations.get(id) ?? {
        assignmentId: id,
        state: 'unknown',
        events: [],
        observedAt: new Date().toISOString(),
      },
    deliverInput: async (id, _placement, input) => {
      const delivered = deliveredInputs.get(id)!;
      if (!delivered.some((value) => value.id === input.id)) delivered.push(input);
      const previous = observations.get(id);
      if (previous?.state === 'result' || previous?.state === 'paused') {
        const at = new Date().toISOString();
        observations.set(id, { ...previous, state: 'running', report: undefined, observedAt: at,
          events: [...previous.events, { id: 'resume:' + input.id, assignmentId: id,
            epoch: specs.find((spec) => spec.assignmentId === id)!.epoch, at, type: 'started', inputId: input.id }] });
      }
      return { commandId: 'input-' + id, assignmentId: id, stage: 'delivered', scope: 'local_assignment' };
    },
    requestStop: async (id) => {
      observations.set(id, {
        assignmentId: id,
        state: 'stopped',
        events: [],
        observedAt: new Date().toISOString(),
      });
      return { commandId: 'stop-' + id, assignmentId: id, stage: 'confirmed', scope: 'local_assignment' };
    },
    detach: async (id) => ({
      commandId: 'detach-' + id,
      assignmentId: id,
      stage: 'confirmed',
      scope: 'local_tracking',
    }),
  };
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'inbox'),
      X_AGENT_TOKEN: 'owner-flow-private-token',
      X_AGENT_ID: agentId,
      X_AGENT_OWNER_ID: 'owner',
    }),
    {
      worker: () => gateway,
      reviewReply: async input => input.text,
      decision: { decide: async () => ({ action: 'new', reason: 'Explicit distinct request' }) },
    },
  );
  runtimes.push(runtime);
  const message = (
    senderPeerId: string,
    values: Partial<CommunicationMessage> = {},
  ): CommunicationMessage => ({
    id: randomUUID(),
    senderPeerId,
    recipientPeerId: agentId,
    text: 'Please help with this request',
    threadId: 'conversation',
    location: { kind: 'direct', id: [senderPeerId, agentId].join(':') },
    targetPeerIds: [agentId],
    audiencePeerIds: [senderPeerId, agentId],
    createdAt: new Date().toISOString(),
    ...values,
  });
  const settle = async () => {
    for (let i = 0; i < 6; i++) await runtime.api.tick();
  };
  const finish = (taskId: string, text = 'Verified requested result', replyId?: string) => {
    const spec = specs.filter((s) => s.taskId === taskId).at(-1)!;
    if (!spec) throw Error('Test worker is not running');
    const consumed = (deliveredInputs.get(spec.assignmentId) ?? []).map((input) => ({
      id: 'fixture:' + spec.assignmentId + ':' + input.id,
      inputId: input.id,
      taskId,
      assignmentId: spec.assignmentId,
      epoch: spec.epoch,
      stage: 'covered' as const,
      nativeMessageId: 'message:' + input.id,
      nativeEntryId: 'entry:' + input.id,
      coveredByEntryId: 'reply:' + spec.assignmentId,
      at: new Date().toISOString(),
      evidence: 'turn_end' as const,
    }));
    observations.set(spec.assignmentId, {
      assignmentId: spec.assignmentId,
      state: 'result',
      inputs: consumed,
      events: observations.get(spec.assignmentId)?.events ?? [],
      observedAt: new Date().toISOString(),
      report: {
        assignmentId: spec.assignmentId,
        epoch: spec.epoch,
        outcome: 'result',
        readyReported: true,
        replyId: replyId ?? randomUUID(),
        handledInputIds: (deliveredInputs.get(spec.assignmentId) ?? []).map((input) => input.id),
        text,
        artifacts: [],
        inputs: consumed,
      },
    });
  };
  const ask = (taskId: string, question: string) => {
    const spec = specs.filter((item) => item.taskId === taskId).at(-1)!;
    observations.set(spec.assignmentId, {
      assignmentId: spec.assignmentId,
      state: 'paused',
      events: [],
      observedAt: new Date().toISOString(),
      report: {
        assignmentId: spec.assignmentId,
        epoch: spec.epoch,
        outcome: 'paused',
        text: question,
        artifacts: [],
        issue: { id: 'worker-question-' + randomUUID(), kind: 'needs_input', question, sourceRefs: [] },
      },
    });
  };
  const addPeer = (id: string, kind: 'human' | 'agent' = 'agent') => {
    runtime.api.registerPeer({ id, kind, token: id + '-isolated-private-token' });
    runtime.api.setPolicy({ principalId: id, action: 'request_task', effect: 'allow' });
  };
  return { runtime, root, agentId, specs, message, settle, finish, ask, addPeer };
}

describe('actual new runtime collaboration coordination', () => {
  it('withdraws a pending request and honours cancellation before an in-flight copy arrives', async () => {
    const requester = await fixture();
    let colleague = await fixture();
    requester.addPeer(colleague.agentId);
    colleague.addPeer(requester.agentId);
    const requesterHttp = createRuntimeHttp(requester.runtime.api, 'owner-flow-private-token');
    const colleagueHttp = createRuntimeHttp(colleague.runtime.api, 'owner-flow-private-token');
    onTestFinished(async () => {
      await requesterHttp.close();
      await colleagueHttp.close();
    });
    const requesterUrl = await requesterHttp.listen({ host: '127.0.0.1', port: 0 });
    const colleagueUrl = await colleagueHttp.listen({ host: '127.0.0.1', port: 0 });
    const peerToken = 'cancel-flow-peers-private-token';
    colleague.runtime.api.registerPeer({ id: requester.agentId, kind: 'agent', endpoint: requesterUrl, token: peerToken });
    const task = requester.runtime.api.createTask({ sourceId: 'cancel-main', text: 'Prepare the report' }) as { id: string };
    const dependency = await requester.runtime.api.delegate(task.id, {
      peerId: colleague.agentId, required: true, goal: 'Check the figures',
    }) as { id: string };
    await requester.settle();
    const outbound = () => requester.runtime.services.communication.listOutbox()
      .filter(record => record.message.collaboration?.id === dependency.id);
    const request = outbound().find(record => record.message.collaboration?.type === 'request')!;
    expect(request.state).toBe('pending');
    await requester.runtime.api.stop(task.id);
    await requester.settle();
    const cancel = outbound().find(record => record.message.collaboration?.type === 'cancel')!.message;
    expect(outbound().find(record => record.id === request.id)?.state).toBe('cancelled');
    expect(requester.runtime.services.tasks.get(task.id).status).toBe('cancel_requested');

    requester.runtime.api.registerPeer({ id: colleague.agentId, kind: 'agent', endpoint: colleagueUrl, token: peerToken });
    await requester.settle();
    expect(outbound().find(record => record.id === cancel.id)?.state).toBe('delivered');
    await colleague.settle();
    const cancelled = colleague.runtime.services.communication.listOutbox()
      .find(record => record.message.collaboration?.type === 'cancelled')!;
    expect(cancelled.state).toBe('delivered');
    expect(colleague.specs).toHaveLength(0);

    await colleagueHttp.close();
    await colleague.runtime.api.close();
    runtimes.splice(runtimes.indexOf(colleague.runtime), 1);
    colleague = await fixture(colleague);
    const restoredHttp = createRuntimeHttp(colleague.runtime.api, 'owner-flow-private-token');
    onTestFinished(() => restoredHttp.close());
    const restoredUrl = await restoredHttp.listen({ host: '127.0.0.1', port: 0 });
    for (const message of [{ ...cancel, id: randomUUID() }, request.message, { ...request.message, id: randomUUID() }]) {
      const response = await fetch(`${restoredUrl}/v1/peer/messages`, {
        method: 'POST', headers: { authorization: 'Bearer ' + peerToken, 'content-type': 'application/json' },
        body: JSON.stringify(message),
      });
      expect(await response.json()).toMatchObject({ messageId: message.id, status: 'received' });
    }
    await colleague.settle();
    expect(colleague.runtime.services.tasks.list()).toHaveLength(0);
    expect(colleague.specs).toHaveLength(0);
    const receipts = colleague.runtime.services.communication.listOutbox()
      .map(record => record.message).filter(message => message.collaboration?.id === dependency.id);
    expect(receipts).toMatchObject([{
      recipientPeerId: requester.agentId, replyTo: cancel.id, location: { kind: 'direct' },
      collaboration: { type: 'cancelled', id: dependency.id },
    }]);
    expect(() => colleague.runtime.flows.communication.preflight(receipts[0]!)).not.toThrow();
    expect(() => colleague.runtime.flows.communication.preflight({ ...receipts[0]!, text: 'different' })).toThrow();
    await requester.settle();
    expect(requester.runtime.services.tasks.dependencies(task.id)[0]?.state).toBe('cancelled');
    expect(requester.runtime.services.tasks.get(task.id).status).toBe('cancelled');

    colleague.addPeer('other-requester');
    await colleague.runtime.api.incoming('other-requester', colleague.message('other-requester', {
      collaboration: request.message.collaboration,
    }));
    await colleague.settle();
    expect(colleague.specs).toHaveLength(1);
    expect(colleague.runtime.services.tasks.list()[0]?.origin?.peerId).toBe('other-requester');
  });

  it('returns one policy rejection to the originating task after the request has been received', async () => {
    const requester = await fixture();
    const colleague = await fixture();
    requester.addPeer(colleague.agentId);
    colleague.runtime.api.registerPeer({
      id: requester.agentId,
      kind: 'agent',
      token: 'requester-private-token',
    });
    colleague.runtime.api.setPolicy({
      id: 'requester-task-policy',
      principalId: requester.agentId,
      action: 'request_task',
      effect: 'deny',
    });
    const task = requester.runtime.api.createTask({
      sourceId: 'policy-main',
      text: 'Prepare the quarterly report',
    }) as { id: string };
    const dependency = (await requester.runtime.api.delegate(task.id, {
      peerId: colleague.agentId,
      goal: 'Verify the quarterly totals',
      required: true,
    })) as { id: string };
    await requester.settle();
    const request = requester.runtime.services.communication
      .listOutbox()
      .find(
        (entry) =>
          entry.message.collaboration?.id === dependency.id && entry.message.collaboration.type === 'request',
      )!.message;
    expect(await colleague.runtime.api.incoming(requester.agentId, request)).toMatchObject({
      status: 'received',
      duplicate: false,
    });
    expect(requester.runtime.services.tasks.dependencies(task.id)[0]?.state).toBe('requested');
    await colleague.settle();
    expect(colleague.runtime.services.communication.listInbox()).toMatchObject([
      { state: 'processed', attempts: 1 },
    ]);
    expect(await colleague.runtime.api.incoming(requester.agentId, request)).toMatchObject({
      duplicate: true,
    });
    colleague.runtime.api.setPolicy({
      id: 'requester-task-policy',
      principalId: requester.agentId,
      action: 'request_task',
      effect: 'allow',
    });
    expect(
      await colleague.runtime.api.incoming(requester.agentId, { ...request, id: randomUUID() }),
    ).toMatchObject({
      status: 'received',
      duplicate: false,
    });
    await colleague.settle();
    expect(colleague.runtime.services.communication.listInbox().map((entry) => entry.state)).toEqual([
      'processed',
      'processed',
    ]);
    expect(colleague.runtime.services.tasks.list()).toHaveLength(0);
    expect(colleague.specs).toHaveLength(0);
    expect(
      colleague.runtime.services.feedback.snapshot().incidents.map((incident) => incident.code),
    ).not.toContain('COM_INBOX_PROCESSING_RETRY');
    const statements = colleague.runtime.services.communication
      .listOutbox()
      .map((entry) => entry.message)
      .filter((message) => message.collaboration?.id === dependency.id);
    expect(statements).toMatchObject([
      {
        recipientPeerId: requester.agentId,
        location: { kind: 'direct' },
        replyTo: request.id,
        targetPeerIds: [requester.agentId],
        collaboration: { id: dependency.id, type: 'rejected' },
      },
    ]);
    const rejection = statements[0]!;
    expect(new Set(rejection.audiencePeerIds)).toEqual(new Set([colleague.agentId, requester.agentId]));
    expect(rejection.text).toMatch(/policy|policies|策略|授权/i);
    expect(rejection.text).not.toContain(request.text);
    const communication = colleague.runtime.flows.communication;
    expect(() => communication.preflight(rejection)).not.toThrow();
    expect(() => communication.preflight({ ...rejection, text: request.text })).toThrow();
    expect(() =>
      communication.preflight({ ...rejection, audiencePeerIds: [...rejection.audiencePeerIds, 'bystander'] }),
    ).toThrow();
    await requester.runtime.api.incoming(colleague.agentId, rejection);
    await requester.settle();
    expect(await requester.runtime.api.incoming(colleague.agentId, rejection)).toMatchObject({
      duplicate: true,
    });
    await requester.settle();
    expect(requester.runtime.services.tasks.dependencies(task.id)).toMatchObject([
      {
        id: dependency.id,
        state: 'rejected',
        reports: [{ kind: 'rejected', text: rejection.text }],
      },
    ]);
    expect(requester.runtime.services.tasks.get(task.id).status).toBe('waiting_decision');
    expect(
      requester.runtime.services.tasks.decisions(task.id).filter((item) => item.status === 'pending'),
    ).toMatchObject([{ dependencyIssueId: dependency.id }]);
  });
  it('prepares separate disclosed messages and owner notifications when a later Assignment reuses a native reply ID', async () => {
    const f = await fixture();
    f.addPeer('owner', 'human');
    f.addPeer('colleague', 'human');
    const source = f.message('owner', { text: 'Write a Chinese meeting notice.' });
    const http = createRuntimeHttp(f.runtime.api, 'owner-flow-private-token');
    try {
      const send = (token: string) => http.inject({
        method: 'POST', url: '/v1/communication/inbox', headers: { authorization: 'Bearer ' + token }, payload: source,
      });
      expect((await send('colleague-isolated-private-token')).statusCode).toBe(403);
      expect((await send('owner-isolated-private-token')).statusCode).toBe(200);
    } finally {
      await http.close();
    }
    await f.settle();
    const task = f.runtime.services.tasks.list()[0]!;
    const replyId = 'native-tool-call-1';
    f.finish(task.id, '中文通知：明天下午三点，B会议室。', replyId);
    await f.settle();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('completed');
    const first = f.runtime.services.communication
      .listOutbox()
      .find((entry) => entry.message.text.startsWith('中文通知'))!;
    await f.runtime.api.incoming(
      'owner',
      f.message('owner', { text: 'Give me an English version.', replyTo: first.id }),
    );
    await f.settle();
    const second = f.specs[1]!;
    expect(second.taskId).toBe(task.id);
    expect(second.assignmentId).not.toBe(f.specs[0]!.assignmentId);
    f.finish(second.taskId, 'Meeting tomorrow at 3 PM in Room B.', replyId);
    await f.settle();
    const results = f.runtime.services.communication
      .listOutbox()
      .filter(
        (entry) =>
          entry.message.text === '中文通知：明天下午三点，B会议室。' ||
          entry.message.text === 'Meeting tomorrow at 3 PM in Room B.',
      );
    expect(results.map((entry) => entry.message.text)).toEqual([
      '中文通知：明天下午三点，B会议室。',
      'Meeting tomorrow at 3 PM in Room B.',
    ]);
    expect(new Set(results.map((entry) => entry.message.id)).size).toBe(2);
    expect(results.every((entry) => entry.message.recipientPeerId === 'owner')).toBe(true);
    const notifications = (f.runtime.api.snapshot() as { notifications: { taskId: string; text: string }[] })
      .notifications;
    expect(notifications.filter((item) => item.taskId === task.id).map((item) => item.text)).toEqual(
      results.map((item) => item.message.text),
    );
    expect(
      f.runtime.services.memory.coordinator
        .disclosures()
        .filter((plan) => results.some((entry) => entry.message.id === plan.id)),
    ).toHaveLength(2);
    expect(f.runtime.services.tasks.get(second.taskId).status).toBe('completed');
  });
  it('closes a subsidiary needs-input question across two actual runtimes and resumes the original remote Task', async () => {
    const main = await fixture();
    const remote = await fixture();
    main.addPeer(remote.agentId);
    remote.addPeer(main.agentId);
    const task = main.runtime.api.createTask({
      sourceId: 'cross-input-main',
      text: 'Produce a verified report',
    }) as { id: string };
    await main.settle();
    const dependency = (await main.runtime.api.delegate(task.id, {
      peerId: remote.agentId,
      goal: 'Verify the reporting period',
      required: true,
    })) as { id: string };
    await main.settle();
    async function transfer(from: typeof main, to: typeof remote, type: string) {
      const message = from.runtime.services.communication
        .listOutbox()
        .map((record) => record.message)
        .find((message) => message.recipientPeerId === to.agentId && message.collaboration?.type === type);
      expect(message, 'Expected ' + type + ' collaboration message').toBeDefined();
      await to.runtime.api.incoming(from.agentId, message);
      await to.settle();
      return message!;
    }
    await transfer(main, remote, 'request');
    const remoteTask = remote.runtime.services.tasks.list()[0]!;
    expect(remoteTask.origin?.collaborationId).toBe(dependency.id);
    remote.ask(remoteTask.id, 'Which month should I verify?');
    await remote.settle();
    expect(remote.runtime.services.tasks.get(remoteTask.id).status).toBe('waiting_input');
    expect(
      remote.runtime.services.communication
        .listOutbox()
        .filter((record) => record.message.collaboration?.type === 'progress'),
    ).toHaveLength(1);
    await transfer(remote, main, 'progress');
    const question = main.runtime.services.tasks
      .decisions(task.id)
      .find((decision) => decision.status === 'pending' && decision.collaboration)!;
    expect(question).toBeDefined();
    expect(main.runtime.services.tasks.get(task.id).status).toBe('running');
    main.finish(task.id);
    await main.settle();
    expect(main.runtime.services.tasks.get(task.id).status).toBe('waiting_external');
    await main.runtime.api.decide(question.id, { approved: true, response: 'October 2026' });
    await main.settle();
    await transfer(main, remote, 'input');
    expect(remote.runtime.services.tasks.list()).toHaveLength(1);
    expect(remote.runtime.services.tasks.get(remoteTask.id).status).toBe('running');
    expect(
      remote.runtime.services.tasks.inputs(remoteTask.id).some((input) => input.text === 'October 2026'),
    ).toBe(true);
    remote.finish(remoteTask.id, 'October totals verified');
    await remote.settle();
    await transfer(remote, main, 'result');
    await main.settle();
    expect(main.runtime.services.tasks.get(task.id).status).toBe('running');
    expect(main.specs.filter((spec) => spec.taskId === task.id)).toHaveLength(1);
    main.finish(task.id, 'The reporting period is October 2026; totals are integrated.');
    await main.settle();
    expect(main.runtime.services.tasks.inputs(task.id).find(input => input.text === 'October 2026')?.role).toBe('reference');
    expect(main.runtime.services.tasks.get(task.id).status).toBe('completed');
  });
  it('does not expose credentials in Peer registration responses or snapshots', async () => {
    const { runtime } = await fixture();
    const response = runtime.api.registerPeer({
      id: 'peer',
      kind: 'agent',
      token: 'inbound-private-credential',
      outgoingToken: 'outbound-private-credential',
    });
    for (const value of [response, runtime.api.snapshot()]) {
      expect(JSON.stringify(value)).not.toContain('inbound-private-credential');
      expect(JSON.stringify(value)).not.toContain('outbound-private-credential');
    }
  });
  it('keeps work parallel and resumes the main Worker to consume the required collaborator result before delivery', async () => {
    const { runtime, specs, message, settle, finish, addPeer } = await fixture();
    addPeer('finance');
    const task = runtime.api.createTask({ sourceId: 'main-request', text: 'Produce the summary' }) as {
      id: string;
    };
    await settle();
    const dependency = (await runtime.api.delegate(task.id, {
      peerId: 'finance',
      goal: 'Verify totals',
      required: true,
    })) as { id: string };
    await settle();
    expect(runtime.services.tasks.get(task.id).status).toBe('running');
    expect(specs.filter((s) => s.taskId === task.id)).toHaveLength(1);
    finish(task.id);
    await settle();
    expect(runtime.services.tasks.get(task.id).status).toBe('waiting_external');
    expect((runtime.api.task(task.id) as { deliveredResults: unknown[] }).deliveredResults).toEqual([]);
    expect(runtime.services.tasks.decisions(task.id)).toHaveLength(0);
    const answer = message('finance', {
      text: 'Totals checked against the source',
      collaboration: { type: 'result', id: dependency.id, result: 'Totals checked against the source' },
    });
    await runtime.api.incoming('finance', answer);
    await settle();
    expect(runtime.services.tasks.get(task.id).status).toBe('running');
    expect(specs.filter((s) => s.taskId === task.id)).toHaveLength(1);
    expect(runtime.services.tasks.dependencies(task.id)[0]?.state).toBe('result_received');
    expect((runtime.api.task(task.id) as { deliveredResults: unknown[] }).deliveredResults).toEqual([]);
    finish(task.id, 'Summary integrating the finance source totals');
    await settle();
    expect(runtime.services.tasks.get(task.id).status).toBe('completed');
    expect((runtime.api.task(task.id) as { deliveredResults: unknown[] }).deliveredResults).toEqual([
      expect.objectContaining({ text: 'Summary integrating the finance source totals' }),
    ]);
    expect(
      runtime.services.tasks
        .inputs(task.id)
        .some(
          (input) =>
            input.dependencyResult?.dependencyId === dependency.id &&
            input.consumptionHistory?.some((receipt) => receipt.stage === 'covered'),
        ),
    ).toBe(true);
    const receipt = (await runtime.api.incoming('finance', answer)) as { duplicate: boolean };
    expect(receipt.duplicate).toBe(true);
    await settle();
    expect(runtime.services.tasks.list()).toHaveLength(1);
  });
  it('delivers a group requester result to its original group and preserves the actual audience', async () => {
    const { runtime, agentId, message, settle, finish } = await fixture();
    runtime.api.registerPeer({
      id: 'colleague',
      kind: 'human',
      token: 'colleague-only-private-token',
      groups: [{ id: 'team', audienceIds: ['colleague', 'observer', agentId] }],
    });
    runtime.api.setPolicy({ principalId: 'colleague', action: 'request_task', effect: 'allow' });
    const background = message('colleague', {
      location: { kind: 'group', id: 'team' },
      audiencePeerIds: ['colleague', 'observer', agentId],
      targetPeerIds: ['someone-else'],
    });
    await runtime.api.incoming('colleague', background);
    await settle();
    expect(runtime.services.tasks.list()).toHaveLength(0);
    const request = message('colleague', {
      threadId: 'group-original-thread',
      location: { kind: 'group', id: 'team', topicId: 'topic-A' },
      audiencePeerIds: ['colleague', 'observer', agentId],
    });
    await runtime.api.incoming('colleague', request);
    await settle();
    const task = runtime.services.tasks.list()[0]!;
    expect(task.requesterId).toBe('colleague');
    finish(task.id, 'Group summary with evidence');
    await settle();
    const approval = runtime.services.tasks
      .decisions(task.id)
      .find((decision) => decision.kind === 'disclosure' && decision.status === 'pending');
    expect(approval).toBeDefined();
    await runtime.api.decide(approval!.id, { approved: true });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await settle();
    const result = runtime.services.communication
      .listOutbox()
      .find((entry) => entry.message.text === 'Group summary with evidence')!;
    expect(result).toBeDefined();
    expect(result.message.threadId).toBe('group-original-thread');
    expect(result.message.location).toEqual({ kind: 'group', id: 'team', topicId: 'topic-A' });
    expect(new Set(result.message.audiencePeerIds)).toEqual(new Set(['colleague', 'observer', agentId]));
    const disclosure = runtime.services.memory.coordinator
      .disclosures()
      .find((plan) => plan.id === result.id)!;
    expect(disclosure.recipientIds).toContain('observer');
    expect(disclosure.text).toBe(result.message.text);
  });
  it('holds a group result when disclosure policy denies one audience member even after owner review', async () => {
    const { runtime, agentId, message, settle, finish } = await fixture();
    const audience = ['colleague', 'observer', agentId];
    runtime.api.registerPeer({
      id: 'colleague',
      kind: 'agent',
      groups: [{ id: 'team', audienceIds: audience }],
    });
    runtime.api.setPolicy({ principalId: 'colleague', action: 'request_task', effect: 'allow' });
    await runtime.api.incoming(
      'colleague',
      message('colleague', {
        location: { kind: 'group', id: 'team' },
        audiencePeerIds: audience,
        collaboration: { type: 'request', id: 'group-work', goal: 'Summarize the monthly report' },
      }),
    );
    await settle();
    const [task] = runtime.services.tasks.list();
    expect(task.authorization.allowedAudience).toEqual(['colleague', 'observer']);
    runtime.api.setPolicy({
      principalId: 'colleague',
      action: 'disclose',
      recipientId: 'observer',
      effect: 'deny',
    });
    const text = 'Monthly report for the original group';
    finish(task.id, text);
    await settle();
    const plan = () =>
      runtime.services.memory.coordinator.disclosures().find((entry) => entry.text === text)!;
    const sent = () =>
      runtime.services.communication.listOutbox().filter((entry) => entry.message.text === text);
    expect(plan()).toMatchObject({ state: 'needs_decision', recipientIds: audience });
    expect(sent()).toEqual([]);
    const decision = runtime.services.tasks
      .decisions(task.id)
      .find(
        (entry) =>
          entry.kind === 'disclosure' && entry.status === 'pending' && entry.question.includes(plan().id),
      )!;
    await runtime.api.decide(decision.id, { approved: true });
    await settle();
    expect(plan().state).toBe('needs_decision');
    expect(sent()).toEqual([]);
  });

  it('only reports an inbound assignment cancelled after actual main and subsidiary stops; late replies do not reopen it', async () => {
    const { runtime, message, settle, addPeer } = await fixture();
    addPeer('requester');
    addPeer('specialist');
    const request = message('requester', {
      collaboration: { type: 'request', id: 'origin-assignment', goal: 'Complete the request' },
    });
    await runtime.api.incoming('requester', request);
    await settle();
    const task = runtime.services.tasks.list()[0]!;
    const dependency = (await runtime.api.delegate(task.id, {
      peerId: 'specialist',
      goal: 'Check details',
    })) as { id: string };
    await settle();
    await runtime.api.incoming(
      'requester',
      message('requester', {
        collaboration: { type: 'cancel', id: 'origin-assignment' },
        text: 'Please stop',
      }),
    );
    await settle();
    expect(runtime.services.tasks.get(task.id).status).toBe('cancel_requested');
    const cancelled = () =>
      runtime.services.communication
        .listOutbox()
        .filter((entry) => entry.message.collaboration?.type === 'cancelled');
    expect(cancelled()).toHaveLength(0);
    await runtime.api.incoming(
      'specialist',
      message('specialist', {
        collaboration: { type: 'accepted', id: dependency.id },
        text: 'Delayed acceptance',
      }),
    );
    await settle();
    expect(runtime.services.tasks.get(task.id).status).toBe('cancel_requested');
    await runtime.api.incoming(
      'specialist',
      message('specialist', {
        collaboration: { type: 'cancelled', id: dependency.id },
        text: 'Execution has actually stopped',
      }),
    );
    await settle();
    expect(runtime.services.tasks.get(task.id).status).toBe('cancelled');
    expect(cancelled()).toHaveLength(1);
    const inputsAtCancellation = runtime.services.tasks.inputs(task.id);
    const assignmentsAtCancellation = runtime.services.tasks.assignments(task.id);
    const subscriptionsAtCancellation = runtime.services.information.listSubscriptions();
    await runtime.api.incoming(
      'specialist',
      message('specialist', {
        collaboration: { type: 'result', id: dependency.id, result: 'Late result' },
        text: 'Late result',
      }),
    );
    await settle();
    expect(runtime.services.tasks.get(task.id).status).toBe('cancelled');
    expect(cancelled()).toHaveLength(1);
    expect(runtime.services.tasks.inputs(task.id)).toEqual(inputsAtCancellation);
    expect(runtime.services.tasks.assignments(task.id)).toEqual(assignmentsAtCancellation);
    expect(runtime.services.information.listSubscriptions()).toEqual(subscriptionsAtCancellation);
    const lateFact = runtime.services.information.list().find((info) => info.text === 'Late result')!;
    expect(lateFact.status).toBe('reference');
    expect(lateFact.taskId).toBeUndefined();
    expect(runtime.services.information.routingHistory(lateFact.id)).toMatchObject([
      { role: 'reference', taskId: task.id },
    ]);
  });
  it('delivers the main task while optional collaboration is pending and preserves a late result as history', async () => {
    const { runtime, message, settle, finish, addPeer } = await fixture();
    addPeer('helper');
    const task = runtime.api.createTask({ sourceId: 'optional-task', text: 'Draft the report' }) as {
      id: string;
    };
    await settle();
    const dependency = (await runtime.api.delegate(task.id, {
      peerId: 'helper',
      goal: 'Optional perspective',
      required: false,
    })) as { id: string };
    await settle();
    finish(task.id);
    await settle();
    expect(runtime.services.tasks.get(task.id).status).toBe('completed');
    await runtime.api.incoming(
      'helper',
      message('helper', {
        collaboration: { type: 'result', id: dependency.id, result: 'Additional perspective' },
        text: 'Additional perspective',
      }),
    );
    await settle();
    expect(runtime.services.tasks.get(task.id).status).toBe('completed');
    expect(runtime.services.tasks.dependencies(task.id)[0]?.state).toBe('result_received');
  });
});
