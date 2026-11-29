import { afterEach, describe, expect, it } from 'vitest';
import { CommunicationService, type CommunicationMessage } from '../../src/communication/index.js';
import { Store } from '../../src/storage/store.js';
import { CommunicationFlow, type CommunicationFlowOptions } from '../../src/runtime/flows/communication.js';
import type { FeedbackSignal, FeedbackSink } from '../../src/kernel/shared/feedback.js';
import type { Information } from '../../src/kernel/information/index.js';
import { FeedbackService } from '../../src/kernel/feedback/index.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';

const stores: Store[] = [];
const databases: KernelDatabase[] = [];
afterEach(() => {
  stores.splice(0).forEach((store) => store.close());
  databases.splice(0).forEach((database) => database.close());
});
function recorder() {
  const signals: FeedbackSignal[] = [],
    resolved: string[] = [];
  const sink: FeedbackSink = {
    report: (signal) => {
      signals.push(signal);
    },
    resolve: (key) => {
      resolved.push(key);
    },
  };
  return { signals, resolved, sink };
}
function store() {
  const value = new Store(':memory:');
  stores.push(value);
  return value;
}
function inbound(values: Partial<CommunicationMessage> = {}): CommunicationMessage {
  return {
    id: 'inbound',
    senderPeerId: 'owner',
    recipientPeerId: 'agent',
    text: 'Please help',
    threadId: 'thread',
    location: { kind: 'direct', id: 'owner-agent' },
    targetPeerIds: ['agent'],
    audiencePeerIds: ['owner', 'agent'],
    createdAt: new Date().toISOString(),
    ...values,
  };
}

describe('COM failure explanations without recursive notices', () => {
  it('delivers another Task while a slow send retains ordering in its own Task', async () => {
    let enterA!: () => void, releaseA!: () => void, enterB!: () => void;
    const aStarted = new Promise<void>((done) => {
      enterA = done;
    });
    const holdA = new Promise<void>((done) => {
      releaseA = done;
    });
    const bStarted = new Promise<void>((done) => {
      enterB = done;
    });
    const sent: string[] = [];
    const service = new CommunicationService({
      store: store(),
      selfPeerId: 'agent',
      transport: async (_peer, message) => {
        sent.push(message.id);
        if (message.id === 'a1') {
          enterA();
          await holdA;
        }
        if (message.id === 'b1') enterB();
        return { messageId: message.id, status: 'received', duplicate: false };
      },
    });
    service.registerPeer({ id: 'owner', kind: 'human' });
    for (const [id, task] of [
      ['a1', 'task-a'],
      ['a2', 'task-a'],
      ['b1', 'task-b'],
    ])
      service.send({ peerId: 'owner', messageId: id!, text: id!, threadId: 'shared', correlationId: task });
    const flushing = service.flushOutbox('normal');
    try {
      await aStarted;
      await Promise.race([
        bStarted,
        new Promise<void>((_, reject) =>
          setTimeout(() => reject(Error('Task B was blocked by Task A transport')), 150),
        ),
      ]);
      expect(sent).not.toContain('a2');
    } finally {
      releaseA();
      await flushing;
    }
    expect(sent.indexOf('a2')).toBeGreaterThan(sent.indexOf('a1'));
    expect(service.listOutbox().every((entry) => entry.state === 'delivered')).toBe(true);
  });
  it('keeps a received message durable, explains business processing failure and resolves after recovery', async () => {
    const f = recorder();
    let now = Date.now(),
      failing = true;
    const service = new CommunicationService({
      store: store(),
      selfPeerId: 'agent',
      now: () => now,
      feedback: f.sink,
      onMessage: async () => {
        if (failing) throw Error('private-provider-token');
      },
    });
    service.registerPeer({ id: 'owner', kind: 'human' });
    expect(service.receive(inbound(), 'owner').status).toBe('received');
    await service.processInbox();
    expect(service.listInbox()[0]).toMatchObject({ state: 'received', attempts: 1 });
    expect(f.signals[0]).toMatchObject({
      code: 'COM_INBOX_PROCESSING_RETRY',
      peerId: 'owner',
      audience: 'both',
      informationId: 'inbound',
    });
    expect(JSON.stringify(f.signals)).not.toContain('private-provider-token');
    failing = false;
    now += 1000;
    await service.processInbox();
    expect(service.listInbox()[0].state).toBe('processed');
    expect(f.resolved).toContain(f.signals[0].key);
  });
  it('reports transport failure while retaining the same message and only resolves after a real receipt', async () => {
    const f = recorder();
    let now = Date.now(),
      failing = true;
    const service = new CommunicationService({
      store: store(),
      selfPeerId: 'agent',
      now: () => now,
      feedback: f.sink,
      transport: async (_peer, message) => {
        if (failing) throw Error('private-provider-token');
        return { messageId: message.id, status: 'received', duplicate: false };
      },
    });
    service.registerPeer({ id: 'peer', kind: 'agent' });
    service.send({ peerId: 'peer', messageId: 'result', text: 'Deliverable' });
    await service.flushOutbox();
    expect(service.listOutbox()[0]).toMatchObject({ state: 'pending', attempts: 1 });
    expect(f.signals[0]).toMatchObject({
      code: 'COM_OUTBOX_DELIVERY_RETRY',
      audience: 'owner',
      operationId: 'result',
    });
    expect(f.resolved).not.toContain(f.signals[0].key);
    failing = false;
    now += 1000;
    await service.flushOutbox();
    expect(service.listOutbox()[0].state).toBe('delivered');
    expect(f.resolved).toContain(f.signals[0].key);
  });
  it('explains a closed channel or missing recipient instead of silently skipping pending messages', async () => {
    const f = recorder(),
      database = store();
    let now = Date.now();
    const service = new CommunicationService({
      store: database,
      selfPeerId: 'agent',
      now: () => now,
      feedback: f.sink,
    });
    service.registerPeer({ id: 'peer', kind: 'agent' });
    service.send({ peerId: 'peer', messageId: 'blocked', text: 'Not sent' });
    service.closeChannel('peer');
    await service.flushOutbox();
    expect(f.signals.at(-1)).toMatchObject({
      code: 'COM_CHANNEL_UNAVAILABLE',
      state: 'waiting',
      requiresAction: true,
    });
    expect(service.listOutbox()[0]).toMatchObject({ state: 'pending', attempts: 1 });
    now += 1000;
    service.openChannel('peer');
    database.delete('communication.peers', 'peer');
    await service.flushOutbox();
    expect(f.signals.at(-1)?.code).toBe('COM_RECIPIENT_UNAVAILABLE');
    expect(new Set(f.signals.map((signal) => signal.key)).size).toBe(1);
  });
  it('retains failed feedback delivery facts and reports received feedback processing failure only to the local owner', async () => {
    const f = recorder();
    const service = new CommunicationService({
      store: store(),
      selfPeerId: 'agent',
      feedback: f.sink,
      transport: async () => {
        throw Error('offline');
      },
      onMessage: async () => {
        throw Error('processing failed');
      },
    });
    service.registerPeer({ id: 'owner', kind: 'human' });
    service.send({
      peerId: 'owner',
      messageId: 'feedback:incident:1',
      text: 'Status update',
      collaboration: { type: 'feedback' },
    });
    service.receive(inbound({ id: 'feedback:remote:1', collaboration: { type: 'feedback' } }), 'owner');
    await service.flushOutbox();
    await service.processInbox();
    expect(service.listOutbox()[0]).toMatchObject({ state: 'pending', attempts: 1 });
    expect(service.listInbox()[0]).toMatchObject({ state: 'received', attempts: 1 });
    expect(f.signals).toEqual([
      expect.objectContaining({
        source: 'COM',
        code: 'COM_INBOX_PROCESSING_RETRY',
        audience: 'owner',
        informationId: 'feedback:remote:1',
      }),
    ]);
  });
  it('does not let an ordinary authenticated message suppress processing-failure feedback by borrowing the prefix', async () => {
    const f = recorder();
    const service = new CommunicationService({
      store: store(),
      selfPeerId: 'agent',
      feedback: f.sink,
      onMessage: async () => {
        throw Error('Controlled handler failure');
      },
    });
    service.registerPeer({ id: 'owner', kind: 'human' });
    service.receive(inbound({ id: 'feedback:ordinary-message' }), 'owner');
    await service.processInbox();
    expect(f.signals[0]).toMatchObject({
      code: 'COM_INBOX_PROCESSING_RETRY',
      informationId: 'feedback:ordinary-message',
    });
  });
  it('allows an all-lane flush to send feedback beside a held normal group without resending either record', async () => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((done) => {
      enter = done;
    });
    const held = new Promise<void>((done) => {
      release = done;
    });
    const sent: string[] = [];
    const service = new CommunicationService({
      store: store(),
      selfPeerId: 'agent',
      transport: async (_peer, message) => {
        sent.push(message.id);
        if (message.id === 'normal') {
          enter();
          await held;
        }
        return { messageId: message.id, status: 'received', duplicate: false };
      },
    });
    service.registerPeer({ id: 'owner', kind: 'human' });
    service.send({ peerId: 'owner', messageId: 'normal', text: 'Ordinary result' });
    service.send({
      peerId: 'owner',
      messageId: 'feedback:notice',
      text: 'Public operational notice',
      collaboration: { type: 'feedback' },
    });
    const normal = service.flushOutbox('normal');
    try {
      await entered;
      expect(await service.flushOutbox()).toBe(1);
      expect(await service.flushOutbox('normal')).toBe(0);
      expect(await service.flushOutbox('feedback')).toBe(0);
      expect(service.listOutbox().find((record) => record.id === 'normal')!.state).toBe('pending');
      expect(service.listOutbox().find((record) => record.id === 'feedback:notice')!.state).toBe('delivered');
      expect(await service.flushOutbox('feedback')).toBe(0);
    } finally {
      release();
    }
    expect(await normal).toBe(1);
    expect(sent).toEqual(['normal', 'feedback:notice']);
  });
});

function flowFixture(authenticated = true, group = false, feedback?: FeedbackSink) {
  const f = recorder();
  const communication = new CommunicationService({ store: store(), selfPeerId: 'agent' });
  communication.registerPeer({ id: 'owner', kind: 'human' });
  const message = inbound(
    group
      ? {
          location: { kind: 'group', id: 'existing-group' },
          audiencePeerIds: ['owner', 'agent', 'colleague'],
        }
      : {},
  );
  if (authenticated) communication.receive(message, 'owner');
  const information = {
    id: 'information',
    sourceId: message.id,
    principal: { id: 'owner', kind: 'owner', verified: true },
    taskId: 'task',
    threadId: 'thread',
    sourceRef: { kind: authenticated ? 'authenticated-communication' : 'owner-ui' },
    location: { ...message.location, audienceIds: message.audiencePeerIds, targetIds: message.targetPeerIds },
  } as Information;
  const saved = new Map<string, unknown>(),
    commands: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  const options = {
    identity: { ownerId: 'owner', agentId: 'agent' },
    uow: { run: <T>(work: () => T) => work() },
    communication,
    feedback: feedback ?? f.sink,
    tasks: {
      get: () => ({ id: 'task', threadId: 'thread', requesterId: 'owner', status: 'running' }),
      decisions: () => [
        {
          id: 'decision',
          taskId: 'task',
          recipientId: 'owner',
          status: 'pending',
          kind: 'memory_authorization',
          question: 'Private memory authorization question',
        },
      ],
      inputs: () => [
        {
          id: 'input',
          informationId: information.id,
          actorId: 'owner',
          role: 'work',
          disposition: 'pending',
        },
      ],
      submittedResult: () => undefined,
    },
    information: { get: () => information, list: () => [information], routingHistory: () => [] },
    informationFlow: {
      receive: () => {
        throw Error('Feedback must not become work');
      },
    },
    metadata: {
      save: (value: { id: string }) => saved.set(value.id, value),
      get: (id: string) => saved.get(id),
      list: () => [...saved.values()],
    },
    operations: {
      enqueue: (kind: string, payload: Record<string, unknown>) => {
        commands.push({ kind, payload });
        return {};
      },
    },
  } as unknown as CommunicationFlowOptions;
  return { ...f, flow: new CommunicationFlow(options), saved, commands, message, communication, options };
}

describe('owner reply routes and peer status intake', () => {
  for (const scenario of [
    {
      name: 'an unavailable material question',
      code: 'COLLABORATION_QUESTION_UNAVAILABLE',
      status: 'running',
      payload: { type: 'input', id: 'bound', questionId: 'missing-question' },
    },
    {
      name: 'late material for finished collaboration',
      code: 'COLLABORATION_INPUT_ALREADY_CLOSED',
      status: 'completed',
      payload: { type: 'input', id: 'bound' },
    },
    {
      name: 'an unrecognized collaboration reference',
      code: 'COLLABORATION_REFERENCE_UNAVAILABLE',
      status: undefined,
      payload: { type: 'input', id: 'unknown' },
    },
    {
      name: 'a reused request reference for stopped collaboration',
      code: 'COLLABORATION_REQUEST_ALREADY_CLOSED',
      status: 'cancelled',
      payload: { type: 'request', id: 'bound', goal: 'Explicitly requested work' },
    },
  ])
    it(`explains ${scenario.name} without changing task state`, async () => {
      const f = flowFixture();
      const task = {
        id: 'task',
        status: scenario.status,
        origin: { peerId: 'owner', collaborationId: 'bound' },
      };
      const dispositions: string[] = [];
      f.options.tasks = {
        list: () => (scenario.status ? [task] : []),
        inputs: () => [],
        decisions: () => [],
        dependencies: () => [],
        addInput: () => {
          throw Error('Deferred collaboration must not add work');
        },
      } as unknown as CommunicationFlowOptions['tasks'];
      f.options.informationFlow = {
        receive: () => ({ information: { id: 'normalized-information' } }),
      } as unknown as CommunicationFlowOptions['informationFlow'];
      f.options.information = {
        route: () => ({ kind: 'decide' }),
        recordDisposition: (_id: string, disposition: string) => dispositions.push(disposition),
      } as unknown as CommunicationFlowOptions['information'];
      f.options.externalTask = () => undefined;
      f.options.uow = { run: (work) => work() };
      await f.flow.process({ ...f.message, collaboration: scenario.payload });
      expect(dispositions).toEqual(['defer']);
      expect(task.status).toBe(scenario.status);
      expect(f.signals[0]).toMatchObject({
        source: 'COM',
        code: scenario.code,
        informationId: f.message.id,
        peerId: 'owner',
        audience: 'both',
        requiresAction: true,
      });
      expect(f.signals[0].message).not.toContain('bound');
      expect(f.commands).toEqual([]);
    });
  it('keeps a workbench notice and replies only through the actual authenticated owner entry', async () => {
    const f = flowFixture();
    await f.flow.notification('task', 'owner', 'The work is ready');
    expect(f.saved.size).toBe(1);
    expect(f.commands).toEqual([
      {
        kind: 'communication.prepare',
        payload: expect.objectContaining({ recipientId: 'owner', sourceInformationId: 'information' }),
      },
    ]);
  });
  it('does not infer an IM route from a registered owner account or broadcast an approval question to a group', async () => {
    const local = flowFixture(false);
    await local.flow.notification('task', 'owner', 'Workbench-only result');
    expect(local.saved.size).toBe(1);
    expect(local.commands).toEqual([]);
    const group = flowFixture(true, true);
    await group.flow.notification('task', 'owner', 'Private memory authorization question', 'decision');
    expect(group.saved.size).toBe(1);
    expect(group.commands).toEqual([]);
  });
  it('records authenticated peer feedback for the owner without new work, forwarding or remote task control', async () => {
    const f = flowFixture();
    const message = {
      ...f.message,
      id: 'feedback:remote:1',
      text: 'Execution is temporarily blocked',
      collaboration: {
        type: 'feedback',
        incidentId: 'remote-incident',
        code: 'REMOTE_WAITING',
        state: 'waiting',
        severity: 'warning',
        impact: 'No result is ready',
        next: 'Await an update',
      },
    };
    await f.flow.process(message);
    expect(f.signals[0]).toMatchObject({
      source: 'peer_feedback',
      code: 'PEER_RUNTIME_FEEDBACK',
      audience: 'owner',
      peerId: 'owner',
      state: 'waiting',
    });
    expect(f.signals[0].taskId).toBeUndefined();
    expect(f.commands).toEqual([]);
    await f.flow.process({
      ...message,
      id: 'feedback:someone-else',
      location: { kind: 'group', id: 'group' },
      targetPeerIds: ['other-agent'],
    });
    expect(f.signals).toHaveLength(1);
    await expect(
      f.flow.process({
        ...message,
        id: 'feedback:bad',
        collaboration: { ...message.collaboration, state: 'run-arbitrary-command' },
      }),
    ).rejects.toThrow();
    expect(f.signals).toHaveLength(1);
  });
  it('correlates different remote notice IDs through one peer-scoped incident and preserves recovery then recurrence', async () => {
    const db = new KernelDatabase(':memory:');
    databases.push(db);
    let id = 0;
    const feedback = new FeedbackService({
      incidents: db.repository('feedback_incidents'),
      notices: db.repository('feedback_notices'),
      uow: db,
      clock: { now: () => new Date().toISOString() },
      ids: { next: () => `local-${++id}` },
    });
    const f = flowFixture(true, false, feedback);
    const notice = (number: number, state: string): CommunicationMessage => ({
      ...f.message,
      id: `feedback:remote-notice-${number}`,
      text: state === 'resolved' ? 'The service recovered' : 'The service is unavailable',
      collaboration: {
        type: 'feedback',
        incidentId: 'stable-remote-incident',
        code: 'REMOTE_SERVICE',
        state,
        severity: state === 'resolved' ? 'info' : 'warning',
        impact: 'Current service availability changed',
        next: 'Check current work',
      },
    });
    await f.flow.process(notice(1, 'failed'));
    await f.flow.process(notice(2, 'resolved'));
    let snapshot = feedback.snapshot();
    expect(snapshot.incidents).toHaveLength(1);
    expect(snapshot.incidents[0]).toMatchObject({ state: 'resolved', episode: 1 });
    expect(snapshot.notices.map((entry) => entry.state)).toEqual(['failed', 'resolved']);
    await f.flow.process(notice(3, 'failed'));
    snapshot = feedback.snapshot();
    expect(snapshot.incidents).toHaveLength(1);
    expect(snapshot.incidents[0]).toMatchObject({ state: 'failed', episode: 2 });
    f.communication.registerPeer({ id: 'other-peer', kind: 'agent' });
    await f.flow.process({ ...notice(4, 'failed'), senderPeerId: 'other-peer' });
    expect(feedback.snapshot().incidents).toHaveLength(2);
    expect(f.commands).toEqual([]);
  });
  it('preserves recovery-first information instead of dropping an unknown resolved incident', async () => {
    const db = new KernelDatabase(':memory:');
    databases.push(db);
    let id = 0;
    const feedback = new FeedbackService({
      incidents: db.repository('feedback_incidents'),
      notices: db.repository('feedback_notices'),
      uow: db,
      clock: { now: () => new Date().toISOString() },
      ids: { next: () => `recovery-${++id}` },
    });
    const f = flowFixture(true, false, feedback);
    await f.flow.process({
      ...f.message,
      id: 'feedback:recovery-arrived-first',
      text: 'The remote service is available again',
      collaboration: {
        type: 'feedback',
        incidentId: 'previously-unseen',
        code: 'REMOTE_SERVICE',
        state: 'resolved',
        severity: 'info',
        impact: 'Remote availability recovered',
        next: 'Check current work',
      },
    });
    const snapshot = feedback.snapshot();
    expect(snapshot.incidents).toHaveLength(1);
    expect(snapshot.incidents[0]).toMatchObject({ state: 'info', source: 'peer_feedback' });
    expect(snapshot.notices).toHaveLength(1);
    expect(snapshot.notices[0].message).toContain('本地没有此前异常记录');
    expect(snapshot.incidents[0].resolvedAt).toBeUndefined();
    expect(f.commands).toEqual([]);
  });
});
