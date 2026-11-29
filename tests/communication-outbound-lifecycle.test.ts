import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  CommunicationService,
  CommunicationTransportError,
  type CommunicationMessage,
  type MessageTransport,
} from '../src/communication/index.js';
import type { FeedbackSignal } from '../src/kernel/shared/feedback.js';
import { Store } from '../src/storage/store.js';
import { FeedbackService } from '../src/kernel/feedback/index.js';
import type { FeedbackSink } from '../src/kernel/shared/feedback.js';
import { KernelDatabase } from '../src/runtime/storage/database.js';

const stores = new Set<Store>();
const directories: string[] = [];
const servers: Server[] = [];
const feedbackDatabases = new Set<KernelDatabase>();
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((done) => {
          server.closeAllConnections();
          server.close(() => done());
        }),
    ),
  );
  for (const database of stores) database.close();
  stores.clear();
  for (const database of feedbackDatabases) database.close();
  feedbackDatabases.clear();
  for (const directory of directories.splice(0)) {
    const target = resolve(directory);
    const withinTemporary = relative(resolve(tmpdir()), target);
    if (
      !withinTemporary ||
      isAbsolute(withinTemporary) ||
      withinTemporary === '..' ||
      withinTemporary.startsWith(`..${sep}`) ||
      !/^(x-agent-outbound-|x-agent-permanent-outbound-|x-agent-feedback-outbound-)/.test(basename(target))
    )
      throw Error('Refusing recursive cleanup outside this test temporary directory');
    rmSync(target, { recursive: true, force: true });
  }
});
function database(file = ':memory:') {
  const value = new Store(file);
  stores.add(value);
  return value;
}
function close(database: Store) {
  stores.delete(database);
  database.close();
}
async function loopback(
  handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void,
) {
  const server = createServer((request, response) => {
    void handler(request, response);
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No loopback address');
  return `http://127.0.0.1:${address.port}`;
}
async function body(request: IncomingMessage): Promise<CommunicationMessage> {
  let value = '';
  for await (const chunk of request) value += String(chunk);
  return JSON.parse(value) as CommunicationMessage;
}
const receipt = (message: CommunicationMessage) => ({
  messageId: message.id,
  status: 'received' as const,
  duplicate: false,
});
function fixture(transport: MessageTransport, beforeSend?: (message: CommunicationMessage) => void) {
  let now = 1_800_000_000_000;
  const signals: FeedbackSignal[] = [];
  const service = new CommunicationService({
    store: database(),
    selfPeerId: 'agent',
    transport,
    beforeSend,
    now: () => now,
    feedback: {
      report: (signal) => {
        signals.push(signal);
      },
      resolve: () => {},
    },
  });
  service.registerPeer({ id: 'peer', kind: 'agent' });
  const send = (id: string, fields: Partial<Parameters<CommunicationService['send']>[0]> = {}) =>
    service.send({
      peerId: 'peer',
      messageId: id,
      text: id,
      correlationId: 'task',
      threadId: 'thread',
      ...fields,
    });
  return {
    service,
    signals,
    send,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function persistentFeedbackFixture(transport: MessageTransport) {
  const directory = mkdtempSync(join(tmpdir(), 'x-agent-feedback-outbound-'));
  directories.push(directory);
  let raw: Store, kernel: KernelDatabase, feedback: FeedbackService, service: CommunicationService;
  const faults: { report?: 'before' | 'after'; resolve?: 'before' | 'after' } = {};
  let now = 1_800_000_000_000;
  function open() {
    raw = database(join(directory, 'messages.sqlite'));
    kernel = new KernelDatabase(join(directory, 'feedback.sqlite'));
    feedbackDatabases.add(kernel);
    feedback = new FeedbackService({
      incidents: kernel.repository('feedback_incidents'),
      notices: kernel.repository('feedback_notices'),
      uow: kernel,
      clock: { now: () => new Date(now).toISOString() },
      ids: { next: randomUUID },
    });
    const sink: FeedbackSink = {
      current: (key) => feedback.current(key),
      report: (signal) => {
        if (faults.report === 'before') throw Error('controlled feedback persistence unavailable');
        feedback.report(signal);
        if (faults.report === 'after') throw Error('controlled feedback acknowledgement lost');
      },
      resolve: (key, message) => {
        if (faults.resolve === 'before') throw Error('controlled recovery persistence unavailable');
        feedback.resolve(key, message);
        if (faults.resolve === 'after') throw Error('controlled recovery acknowledgement lost');
      },
    };
    service = new CommunicationService({
      store: raw,
      selfPeerId: 'agent',
      transport,
      feedback: sink,
      now: () => now,
    });
  }
  open();
  service!.registerPeer({ id: 'peer', kind: 'agent' });
  return {
    get service() {
      return service;
    },
    get feedback() {
      return feedback;
    },
    faults,
    advance(ms: number) {
      now += ms;
    },
    restart() {
      close(raw);
      feedbackDatabases.delete(kernel);
      kernel.close();
      open();
    },
  };
}

describe('minimal durable outbound lifecycle', () => {
  it('retains an explicit permanent failure without retrying, and does not leak exception data', async () => {
    let calls = 0;
    const f = fixture(async () => {
      calls++;
      throw new CommunicationTransportError({ kind: 'permanent', code: 'TARGET_CONFIRMED_GONE' });
    });
    const original = f.send('gone');
    await f.service.flushOutbox();
    expect(f.service.listOutbox()[0]).toMatchObject({
      state: 'failed',
      attempts: 1,
      retryableFailures: 0,
      lastFailure: { kind: 'permanent', code: 'TARGET_CONFIRMED_GONE', stage: 'transport' },
      message: original,
    });
    expect(f.signals.at(-1)).toMatchObject({
      code: 'COM_OUTBOX_DELIVERY_FAILED',
      state: 'failed',
      requiresAction: true,
    });
    f.advance(86_400_000);
    expect(f.service.retryPending(original.id)).toBe(false);
    expect(await f.service.flushOutbox()).toBe(0);
    expect(calls).toBe(1);
    expect(
      f.service.send({
        peerId: 'peer',
        messageId: original.id,
        text: original.text,
        correlationId: 'task',
        threadId: 'thread',
      }),
    ).toEqual(original);
    expect(() =>
      f.service.send({
        peerId: 'peer',
        messageId: original.id,
        text: 'different',
        correlationId: 'task',
        threadId: 'thread',
      }),
    ).toThrow(/reused/);
  });

  it('accepts permanent conclusions only from the typed transport error', async () => {
    const f = fixture(async () => {
      throw Object.assign(Error('private-token-and-url'), { kind: 'permanent', code: 'GONE' });
    });
    f.send('ordinary-error');
    await f.service.flushOutbox();
    expect(f.service.listOutbox()[0]).toMatchObject({
      state: 'pending',
      retryableFailures: 1,
      lastFailure: { kind: 'retryable', code: 'TRANSPORT_UNAVAILABLE' },
    });
    expect(JSON.stringify({ outbox: f.service.listOutbox(), feedback: f.signals })).not.toContain(
      'private-token-and-url',
    );
    expect(
      new CommunicationTransportError({ kind: 'permanent', code: 'secret=https://private/token' }).code,
    ).toBe('TRANSPORT_FAILURE');
  });

  it('keeps a permanent conclusion and original message terminal after a database restart or configuration update', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'x-agent-permanent-outbound-'));
    directories.push(directory);
    const file = join(directory, 'messages.sqlite');
    let raw = database(file),
      calls = 0;
    const create = () =>
      new CommunicationService({
        store: raw,
        selfPeerId: 'agent',
        transport: async () => {
          calls++;
          throw new CommunicationTransportError({ kind: 'permanent', code: 'TARGET_CONFIRMED_GONE' });
        },
      });
    let service = create();
    service.registerPeer({ id: 'peer', kind: 'agent' });
    const original = service.send({ peerId: 'peer', messageId: 'permanent', text: 'Original deliverable' });
    await service.flushOutbox();
    const failure = service.listOutbox()[0].lastFailure;
    close(raw);
    raw = database(file);
    service = create();
    service.registerPeer({ id: 'peer', kind: 'agent', endpoint: 'http://127.0.0.1:1' });
    expect(service.retryPending(original.id)).toBe(false);
    expect(await service.flushOutbox()).toBe(0);
    expect(service.listOutbox()[0]).toMatchObject({
      state: 'failed',
      attempts: 1,
      message: original,
      lastFailure: failure,
    });
    expect(calls).toBe(1);
  });

  it('treats plain preflight errors as blocked, excludes them from retryable failures, and releases later messages', async () => {
    const sent: string[] = [];
    let allowed = false;
    const f = fixture(
      async (_peer, message) => {
        sent.push(message.id);
        return receipt(message);
      },
      (message) => {
        if (message.id === 'first' && !allowed) throw Error('private memory policy detail');
      },
    );
    f.send('first');
    f.send('second');
    expect(await f.service.flushOutbox()).toBe(1);
    expect(sent).toEqual(['second']);
    expect(f.service.listOutbox()[0]).toMatchObject({
      state: 'pending',
      retryableFailures: 0,
      lastFailure: { kind: 'blocked', code: 'OUTBOUND_PREFLIGHT_BLOCKED', stage: 'preflight' },
    });
    expect(f.service.listOutbox()[1].orderingBypasses).toEqual([
      expect.objectContaining({ messageId: 'first', reason: 'blocked' }),
    ]);
    expect(JSON.stringify(f.service.listOutbox())).not.toContain('private memory');
    allowed = true;
    expect(await f.service.flushOutbox()).toBe(0);
    expect(f.service.retryPending('first')).toBe(true);
    expect(await f.service.flushOutbox()).toBe(1);
    expect(sent).toEqual(['second', 'first']);
  });

  it('waits without counting attempts, then permits overtaking after three real retryable failures', async () => {
    let failing = true;
    const sent: string[] = [];
    const f = fixture(async (_peer, message) => {
      sent.push(message.id);
      if (message.id === 'first' && failing) throw Error('temporary');
      return receipt(message);
    });
    f.send('first');
    f.send('second');
    await f.service.flushOutbox();
    await f.service.flushOutbox();
    expect(sent).toEqual(['first']);
    expect(f.service.listOutbox()[1]).toMatchObject({ state: 'pending', attempts: 0 });
    f.advance(500);
    await f.service.flushOutbox();
    expect(sent).toEqual(['first', 'first']);
    expect(f.service.listOutbox()[1].attempts).toBe(0);
    f.advance(1000);
    await f.service.flushOutbox();
    expect(sent).toEqual(['first', 'first', 'first', 'second']);
    expect(f.service.listOutbox()[0]).toMatchObject({ state: 'pending', retryableFailures: 3 });
    expect(f.service.listOutbox()[1]).toMatchObject({
      state: 'delivered',
      attempts: 1,
      orderingBypasses: [expect.objectContaining({ messageId: 'first', reason: 'retry_limit' })],
    });
    failing = false;
    f.advance(2000);
    await f.service.flushOutbox();
    expect(f.service.listOutbox()[0].state).toBe('delivered');
    expect(sent.filter((id) => id === 'second')).toHaveLength(1);
  });

  it('does not block a different Task, recipient, thread or uncorrelated message', async () => {
    const sent: string[] = [];
    const f = fixture(async (_peer, message) => {
      sent.push(message.id);
      if (message.id === 'first') throw Error('temporary');
      return receipt(message);
    });
    f.service.registerPeer({ id: 'other', kind: 'agent' });
    f.send('first');
    f.send('same');
    f.send('task-b', { correlationId: 'task-b' });
    f.send('thread-b', { threadId: 'thread-b' });
    f.send('peer-b', { peerId: 'other' });
    f.send('location-b', { location: { kind: 'direct', id: 'another-conversation' } });
    f.send('topic-b', {
      location: { kind: 'direct', id: ['agent', 'peer'].sort().join(':'), topicId: 'topic-b' },
    });
    f.send('uncorrelated', { correlationId: undefined });
    await f.service.flushOutbox();
    expect(sent).toEqual(['first', 'task-b', 'thread-b', 'peer-b', 'location-b', 'topic-b', 'uncorrelated']);
    expect(f.service.listOutbox().find((entry) => entry.id === 'same')!.attempts).toBe(0);
  });

  it('restores legacy pending rows without treating prior configuration attempts as transport failures', async () => {
    const raw = database();
    const sent: string[] = [];
    const service = new CommunicationService({
      store: raw,
      selfPeerId: 'agent',
      transport: async (_peer, message) => {
        sent.push(message.id);
        if (message.id === 'legacy-first') throw Error('temporary');
        return receipt(message);
      },
    });
    service.registerPeer({ id: 'peer', kind: 'agent' });
    service.send({
      peerId: 'peer',
      messageId: 'legacy-first',
      text: 'first',
      correlationId: 'task',
      threadId: 'thread',
    });
    service.send({
      peerId: 'peer',
      messageId: 'legacy-second',
      text: 'second',
      correlationId: 'task',
      threadId: 'thread',
    });
    const old = service.listOutbox()[0];
    raw.put('communication.outbox', old.id, { ...old, attempts: 20 });
    await service.flushOutbox();
    expect(sent).toEqual(['legacy-first']);
    expect(service.listOutbox()[0].retryableFailures).toBe(1);
    expect(service.listOutbox()[1].attempts).toBe(0);
  });

  it.each([true, false])(
    'preserves in-flight cancellation and does not duplicate transport (receipt=%s)',
    async (succeeds) => {
      let enter!: () => void, finish!: () => void;
      const entered = new Promise<void>((done) => {
        enter = done;
      });
      const held = new Promise<void>((done) => {
        finish = done;
      });
      let calls = 0;
      const f = fixture(async (_peer, message) => {
        calls++;
        enter();
        await held;
        if (!succeeds) throw Error('cancelled while offline');
        return receipt(message);
      });
      f.send('inflight');
      const running = f.service.flushOutbox('normal');
      await entered;
      f.service.cancelPending('inflight');
      expect(f.service.retryPending('inflight')).toBe(false);
      expect(await f.service.flushOutbox()).toBe(0);
      finish();
      await running;
      expect(f.service.listOutbox()[0].state).toBe(succeeds ? 'delivered' : 'cancelled');
      expect(f.service.retryPending('inflight')).toBe(false);
      expect(await f.service.flushOutbox()).toBe(0);
      expect(calls).toBe(1);
    },
  );

  it('keeps the feedback lane independent while normal transport and its ordered successor wait', async () => {
    let entered!: () => void, finish!: () => void;
    const active = new Promise<void>((done) => {
      entered = done;
    });
    const held = new Promise<void>((done) => {
      finish = done;
    });
    const sent: string[] = [];
    const f = fixture(async (_peer, message) => {
      sent.push(message.id);
      if (message.id === 'first') {
        entered();
        await held;
      }
      return receipt(message);
    });
    f.send('first');
    f.send('second');
    f.send('feedback:notice', { collaboration: { type: 'feedback' } });
    const normal = f.service.flushOutbox('normal');
    await active;
    expect(await f.service.flushOutbox('feedback')).toBe(1);
    expect(sent).toEqual(['first', 'feedback:notice']);
    finish();
    await normal;
    expect(sent).toEqual(['first', 'feedback:notice', 'second']);
  });

  it('sends a newly queued independent group while an earlier flush is still in flight', async () => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((done) => {
      enter = done;
    });
    const held = new Promise<void>((done) => {
      release = done;
    });
    const sent: string[] = [];
    const f = fixture(async (_peer, message) => {
      sent.push(message.id);
      if (message.id === 'slow-a') {
        enter();
        await held;
      }
      return receipt(message);
    });
    f.send('slow-a', { correlationId: 'task-a' });
    const firstFlush = f.service.flushOutbox('normal');
    await entered;
    try {
      f.send('same-group-c', { correlationId: 'task-a' });
      f.send('independent-b', { correlationId: 'task-b' });
      expect(
        (await Promise.all([f.service.flushOutbox('normal'), f.service.flushOutbox()])).reduce(
          (total, count) => total + count,
          0,
        ),
      ).toBe(1);
      expect(sent).toEqual(['slow-a', 'independent-b']);
      expect(f.service.listOutbox().find((record) => record.id === 'same-group-c')).toMatchObject({
        state: 'pending',
        attempts: 0,
      });
    } finally {
      release();
      await firstFlush;
    }
    expect(sent).toEqual(['slow-a', 'independent-b', 'same-group-c']);
    expect(f.service.listOutbox().every((record) => record.state === 'delivered')).toBe(true);
  });

  it('drains in-flight sends only after their actual receipts have been saved', async () => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((done) => {
      enter = done;
    });
    const held = new Promise<void>((done) => {
      release = done;
    });
    let calls = 0;
    const f = fixture(async (_peer, message) => {
      calls++;
      enter();
      await held;
      return receipt(message);
    });
    f.send('shutdown-inflight');
    const running = f.service.flushOutbox();
    await entered;
    try {
      f.service.cancelPending('shutdown-inflight');
      let drained = false;
      const draining = f.service.drainOutbox().then(() => {
        drained = true;
      });
      await Promise.resolve();
      expect(drained).toBe(false);
      release();
      await draining;
      expect(f.service.listOutbox()[0]).toMatchObject({
        state: 'delivered',
        attempts: 1,
      });
      expect(calls).toBe(1);
    } finally {
      release();
      await running;
    }
  });

  it('limits overlapping flush calls to four globally claimed message groups', async () => {
    let firstEntered!: () => void, fourEntered!: () => void, release!: () => void;
    const first = new Promise<void>((done) => {
      firstEntered = done;
    });
    const four = new Promise<void>((done) => {
      fourEntered = done;
    });
    const held = new Promise<void>((done) => {
      release = done;
    });
    let active = 0,
      maximum = 0;
    const sent: string[] = [];
    const f = fixture(async (_peer, message) => {
      sent.push(message.id);
      active++;
      maximum = Math.max(maximum, active);
      if (sent.length === 1) firstEntered();
      if (active === 4) fourEntered();
      await held;
      active--;
      return receipt(message);
    });
    f.send('group-a', { correlationId: 'a' });
    const firstFlush = f.service.flushOutbox('normal');
    await first;
    for (const id of ['b', 'c', 'd', 'e']) f.send(`group-${id}`, { correlationId: id });
    const secondFlush = f.service.flushOutbox();
    let delivered: number[] = [];
    try {
      await four;
      expect(sent).toEqual(['group-a', 'group-b', 'group-c', 'group-d']);
      expect(await f.service.flushOutbox('normal')).toBe(0);
      expect(maximum).toBe(4);
    } finally {
      release();
      delivered = await Promise.all([firstFlush, secondFlush]);
    }
    await f.service.flushOutbox();
    expect(delivered.reduce((total, count) => total + count, 0)).toBe(5);
    expect(maximum).toBe(4);
    expect(sent).toEqual(['group-a', 'group-b', 'group-c', 'group-d', 'group-e']);
    expect(f.service.listOutbox().every((record) => record.state === 'delivered')).toBe(true);
  });

  it('uses real HTTP 401, retains the same message, and recovers when credentials are repaired', async () => {
    let credential = 'wrong',
      now = 1_800_000_000_000,
      calls = 0,
      processed = 0;
    const receiver = new CommunicationService({
      store: database(),
      selfPeerId: 'peer',
      onMessage: async () => {
        processed++;
      },
    });
    receiver.registerPeer({ id: 'agent', kind: 'agent' });
    const endpoint = await loopback(async (request, response) => {
      calls++;
      if (request.headers.authorization !== 'Bearer repaired') {
        response.writeHead(401).end('private authentication detail');
        return;
      }
      const actual = receiver.receive(await body(request), 'agent');
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(actual));
    });
    const service = new CommunicationService({
      store: database(),
      selfPeerId: 'agent',
      now: () => now,
      resolveToken: () => credential,
    });
    service.registerPeer({ id: 'peer', kind: 'agent', endpoint });
    service.send({ peerId: 'peer', messageId: 'stable-http', text: 'deliver' });
    await service.flushOutbox();
    expect(service.listOutbox()[0]).toMatchObject({
      state: 'pending',
      retryableFailures: 0,
      lastFailure: { kind: 'blocked', code: 'HTTP_401' },
    });
    now += 1000;
    await service.flushOutbox();
    expect(calls).toBe(1);
    credential = 'repaired';
    now += 59_000;
    expect(await service.flushOutbox()).toBe(1);
    await receiver.processInbox();
    expect(processed).toBe(1);
    expect(service.listOutbox()[0]).toMatchObject({
      state: 'delivered',
      message: { id: 'stable-http' },
      lastFailure: { kind: 'blocked', code: 'HTTP_401' },
    });
    expect(JSON.stringify(service.listOutbox())).not.toContain('private authentication');
  });

  it('uses real HTTP 503 ordering and keeps retryable/permanent facts durable across restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'x-agent-outbound-'));
    directories.push(directory);
    const file = join(directory, 'messages.sqlite');
    let raw = database(file),
      now = 1_800_000_000_000,
      firstAttempts = 0;
    const delivered: string[] = [];
    const endpoint = await loopback(async (request, response) => {
      const message = await body(request);
      if (message.id === 'first' && ++firstAttempts <= 3) {
        response.writeHead(503).end();
        return;
      }
      delivered.push(message.id);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(receipt(message)));
    });
    const create = () =>
      new CommunicationService({
        store: raw,
        selfPeerId: 'agent',
        now: () => now,
        resolveToken: () => 'isolated',
      });
    let service = create();
    service.registerPeer({ id: 'peer', kind: 'agent', endpoint });
    for (const id of ['first', 'second'])
      service.send({ peerId: 'peer', messageId: id, text: id, correlationId: 'task', threadId: 'thread' });
    await service.flushOutbox();
    now += 500;
    await service.flushOutbox();
    expect(delivered).toEqual([]);
    expect(service.listOutbox()[1].attempts).toBe(0);
    close(raw);
    raw = database(file);
    service = create();
    expect(service.listOutbox()[0].retryableFailures).toBe(2);
    now += 1000;
    await service.flushOutbox();
    expect(delivered).toEqual(['second']);
    expect(service.listOutbox()[0]).toMatchObject({
      state: 'pending',
      retryableFailures: 3,
      lastFailure: { kind: 'retryable', code: 'HTTP_503' },
    });
    expect(service.listOutbox()[1].orderingBypasses?.[0]).toMatchObject({
      messageId: 'first',
      reason: 'retry_limit',
    });
    close(raw);
    raw = database(file);
    service = create();
    now += 2000;
    await service.flushOutbox();
    expect(delivered).toEqual(['second', 'first']);
    expect(service.listOutbox().every((entry) => entry.state === 'delivered')).toBe(true);
  });

  it('does not infer permanent deletion from ordinary HTTP 404 or 410', async () => {
    let status = 404;
    const endpoint = await loopback((_request, response) => {
      response.writeHead(status).end();
    });
    const service = new CommunicationService({
      store: database(),
      selfPeerId: 'agent',
      resolveToken: () => 'isolated',
    });
    service.registerPeer({ id: 'peer', kind: 'agent', endpoint });
    for (const [code, kind] of [
      [404, 'retryable'],
      [410, 'blocked'],
      [400, 'blocked'],
      [403, 'blocked'],
      [429, 'retryable'],
      [500, 'retryable'],
    ] as const) {
      status = code;
      service.send({ peerId: 'peer', messageId: `http-${code}`, text: String(code) });
      await service.flushOutbox();
      expect(service.listOutbox().find((entry) => entry.id === `http-${code}`)).toMatchObject({
        state: 'pending',
        lastFailure: { kind, code: `HTTP_${code}` },
      });
    }
    expect(service.listOutbox().some((entry) => entry.state === 'failed')).toBe(false);
  });

  it.each(['before', 'after'] as const)(
    'retries a permanent-failure feedback callback after restart without resending failed work (%s)',
    async (point) => {
      const calls: string[] = [];
      const f = persistentFeedbackFixture(async (_peer, message) => {
        calls.push(message.id);
        if (message.id === 'permanent')
          throw new CommunicationTransportError({ kind: 'permanent', code: 'TARGET_CONFIRMED_GONE' });
        return receipt(message);
      });
      f.faults.report = point;
      f.service.send({ peerId: 'peer', messageId: 'permanent', text: 'Not deliverable' });
      f.service.send({ peerId: 'peer', messageId: 'independent', text: 'Still deliver this' });
      expect(await f.service.flushOutbox()).toBe(1);
      expect(f.service.listOutbox()[0]).toMatchObject({
        state: 'failed',
        attempts: 1,
        feedbackPending: 'failure',
      });
      const prior = f.feedback.snapshot();
      expect(prior.incidents).toHaveLength(point === 'before' ? 0 : 1);
      f.faults.report = undefined;
      f.restart();
      expect(await f.service.flushOutbox()).toBe(0);
      expect(calls).toEqual(['permanent', 'independent']);
      expect(f.service.listOutbox()[0]).toMatchObject({ state: 'failed', attempts: 1 });
      expect(f.service.listOutbox()[0].feedbackPending).toBeUndefined();
      const actual = f.feedback.snapshot();
      expect(actual.incidents).toHaveLength(1);
      expect(actual.incidents[0]).toMatchObject({ state: 'failed', episode: 1 });
      expect(actual.notices).toHaveLength(1);
      if (point === 'after') expect(actual.incidents[0].id).toBe(prior.incidents[0].id);
    },
  );

  it.each(['before', 'after'] as const)(
    'retains delivered fact, correct count and a retryable recovery callback across restart (%s)',
    async (point) => {
      let calls = 0;
      const f = persistentFeedbackFixture(async (_peer, message) => {
        if (++calls === 1) throw Error('controlled transient transport');
        return receipt(message);
      });
      f.service.send({ peerId: 'peer', messageId: 'recovering', text: 'Stable payload' });
      expect(await f.service.flushOutbox()).toBe(0);
      const incident = f.feedback.snapshot().incidents[0];
      expect(incident.state).toBe('retrying');
      f.advance(500);
      f.faults.resolve = point;
      expect(await f.service.flushOutbox()).toBe(1);
      expect(f.service.listOutbox()[0]).toMatchObject({
        state: 'delivered',
        attempts: 2,
        feedbackPending: 'resolved',
      });
      expect(f.feedback.snapshot().incidents[0].state).toBe(point === 'before' ? 'retrying' : 'resolved');
      f.faults.resolve = undefined;
      f.restart();
      expect(await f.service.flushOutbox()).toBe(0);
      expect(calls).toBe(2);
      expect(f.service.listOutbox()[0].feedbackPending).toBeUndefined();
      expect(f.feedback.snapshot().incidents[0]).toMatchObject({
        id: incident.id,
        state: 'resolved',
        episode: 1,
      });
      expect(f.feedback.snapshot().notices).toHaveLength(2);
      expect(await f.service.flushOutbox()).toBe(0);
      expect(f.feedback.snapshot().notices).toHaveLength(2);
    },
  );

  it('recovers the same incident even if every failure callback was unavailable before transport recovered', async () => {
    let calls = 0;
    const f = persistentFeedbackFixture(async (_peer, message) => {
      if (++calls === 1) throw Error('controlled temporary transport');
      return receipt(message);
    });
    f.faults.report = 'before';
    f.service.send({ peerId: 'peer', messageId: 'lost-feedback', text: 'Keep delivery independent' });
    await f.service.flushOutbox();
    expect(f.feedback.snapshot().incidents).toHaveLength(0);
    f.advance(500);
    expect(await f.service.flushOutbox()).toBe(1);
    expect(f.service.listOutbox()[0]).toMatchObject({ state: 'delivered', feedbackPending: 'resolved' });
    f.faults.report = undefined;
    f.restart();
    expect(await f.service.flushOutbox()).toBe(0);
    expect(calls).toBe(2);
    const actual = f.feedback.snapshot();
    expect(actual.incidents).toHaveLength(1);
    expect(actual.incidents[0]).toMatchObject({ state: 'resolved', episode: 1 });
    expect(actual.notices.map((notice) => notice.state)).toEqual(['retrying', 'resolved']);
    expect(new Set(actual.notices.map((notice) => notice.incidentId)).size).toBe(1);
  });

  it('resolves cancelled pending delivery feedback without claiming it was received', async () => {
    let calls = 0;
    const f = persistentFeedbackFixture(async () => {
      calls++;
      throw new CommunicationTransportError({ kind: 'blocked', code: 'PEER_CREDENTIAL_MISSING' });
    });
    f.service.send({ peerId: 'peer', messageId: 'withdrawn', text: 'Pending intent' });
    await f.service.flushOutbox();
    const incident = f.feedback.snapshot().incidents[0];
    f.faults.resolve = 'before';
    f.service.cancelPending('withdrawn');
    expect(f.service.listOutbox()[0]).toMatchObject({ state: 'cancelled', feedbackPending: 'resolved' });
    f.faults.resolve = undefined;
    f.restart();
    expect(await f.service.flushOutbox()).toBe(0);
    expect(calls).toBe(1);
    expect(f.feedback.snapshot().incidents[0]).toMatchObject({ id: incident.id, state: 'resolved' });
    expect(f.feedback.snapshot().notices.at(-1)?.message).toContain('发送已撤销');
    expect(f.service.listOutbox()[0].state).toBe('cancelled');
    expect(f.service.listOutbox()[0].deliveredAt).toBeUndefined();
  });
});
