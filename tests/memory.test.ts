import { afterEach, describe, expect, it } from 'vitest';
import { MemoryCoordinator, TencentMemoryCoreAdapter } from '../src/memory/index.js';
import type { MemoryProjection, MemoryRequest } from '../src/memory/index.js';
import { Store } from '../src/storage/store.js';

const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
function setup(core?: TencentMemoryCoreAdapter) {
  const store = new Store(':memory:');
  stores.push(store);
  return {
    store,
    memory: new MemoryCoordinator({
      store,
      ownerId: 'owner',
      logicalAgentId: 'x1',
      ...(core ? { core } : {}),
    }),
  };
}
const request = (overrides: Partial<MemoryRequest> = {}): MemoryRequest => ({
  requesterId: 'worker-1',
  recipientId: 'worker-1',
  taskId: 'task-1',
  runId: 'run-1',
  purpose: 'prepare report',
  query: '*',
  authorization: { allowMemory: true, allowedRecipients: ['worker-1'] },
  ...overrides,
});
const learn = {
  actorId: 'owner',
  key: 'preference.language',
  text: 'Technical reports should use Chinese.',
  sourceRef: 'message:1',
};
function coreWith(http: typeof fetch) {
  const withHealth: typeof fetch = (input, init) =>
    String(input).endsWith('/health')
      ? Promise.resolve(Response.json({ stores: { ftsAvailable: true } }))
      : http(input, init);
  return new TencentMemoryCoreAdapter({
    baseUrl: 'http://127.0.0.1:8420',
    ownerId: 'owner',
    logicalAgentId: 'x1',
    fetch: withHealth,
    apiKey: 'test-private-token',
  });
}
function response(data: unknown) {
  return Response.json({ code: 0, message: 'ok', data, request_id: 'fixture' });
}

describe('Router-owned task memory', () => {
  it('requires verified owner confirmation and durable preparation before delivery', async () => {
    const { memory, store } = setup();
    expect(() => memory.learn({ ...learn, actorId: 'peer' })).toThrow('verified owner');
    memory.learn(learn);
    const result = await memory.request(request());
    expect(result.items.map((entry) => entry.text)).toEqual([learn.text]);
    expect(store.get('memory_usage', result.deliveryId)).toMatchObject({
      status: 'prepared',
      recipientId: 'worker-1',
      runId: 'run-1',
      refs: [{ version: 1, sourceRef: 'message:1' }],
    });
    memory.recordDelivery(result.deliveryId, 'unconfirmed');
    expect(memory.listUsage()[0]?.status).toBe('unconfirmed');
    memory.recordDelivery(result.deliveryId, 'reused');
    expect(memory.listUsage()[0]?.evidence).toHaveLength(2);
  });

  it('records denied requests and does not implicitly disclose private facts to a Peer', async () => {
    const { memory } = setup();
    memory.learn(learn);
    const denied = await memory.request(
      request({ authorization: { allowMemory: false, allowedRecipients: [] } }),
    );
    expect(denied.status).toBe('denied');
    expect(denied.items).toEqual([]);
    expect(() => memory.recordDelivery(denied.deliveryId, 'delivered')).toThrow('denied');
    const external = await memory.request(
      request({
        recipientId: 'peer-3',
        recipientKind: 'external',
        authorization: { allowMemory: true, allowedRecipients: ['peer-3'] },
      }),
    );
    expect(external.items).toEqual([]);
    memory.learn({ ...learn, allowedRecipients: ['internal', 'peer-3'] });
    const shared = await memory.request(
      request({
        recipientId: 'peer-3',
        recipientKind: 'external',
        authorization: { allowMemory: true, allowedRecipients: ['peer-3'] },
      }),
    );
    expect(shared.items).toHaveLength(1);
  });

  it('correction and withdrawal block old references and identify affected Runs', async () => {
    const { memory } = setup();
    memory.learn(learn);
    const old = await memory.request(request());
    memory.recordDelivery(old.deliveryId, 'delivered');
    memory.learn({ ...learn, text: 'Use English.', sourceRef: 'message:2' });
    expect((await memory.request(request())).items).toMatchObject([{ text: 'Use English.', version: 2 }]);
    expect(memory.listInvalidations()[0]?.affectedRunIds).toEqual(['run-1']);
    memory.forget('owner', learn.key);
    expect((await memory.request(request())).items).toEqual([]);
    expect(memory.listFacts()).toEqual([]);
    expect(memory.listFacts(true)[0]?.active).toBe(false);
  });

  it('keeps current host facts usable during Core failure and ignores unsourced derived hits', async () => {
    const { memory } = setup(
      coreWith(async () => {
        throw new Error('offline');
      }),
    );
    memory.learn(learn);
    const result = await memory.request(request({ query: 'language' }));
    expect(result.degraded).toBe(true);
    expect(result.items).toHaveLength(1);
    const unsupported = setup(
      coreWith(async () =>
        response({ messages: [{ id: 'raw-l1', content: 'Someone claims secret information.' }] }),
      ),
    );
    expect((await unsupported.memory.request(request())).items).toEqual([]);
  });

  it('does not return memory if its durable usage record cannot be written', async () => {
    const { memory, store } = setup();
    memory.learn(learn);
    const original = store.set.bind(store);
    store.set = (collection, id, value) => {
      if (collection === 'memory_usage') throw new Error('disk unavailable');
      original(collection, id, value);
    };
    await expect(memory.request(request())).rejects.toThrow('disk unavailable');
  });

  it('atomically saves valid evidence and its projection operation', () => {
    const { memory, store } = setup();
    expect(() => memory.learn({ ...learn, text: '"'.repeat(6_000) })).toThrow('Encoded memory');
    expect(store.list('memory_facts')).toEqual([]);
    expect(store.list('memory_versions')).toEqual([]);
    expect(store.list('memory_projections')).toEqual([]);
  });
});

describe('private Core projection and reconciliation', () => {
  it('keeps a known-offline operation pending and sends it when the private backend recovers', async () => {
    let online = false;
    let content = '';
    let addCount = 0;
    const core = new TencentMemoryCoreAdapter({
      baseUrl: 'http://127.0.0.1:8420',
      ownerId: 'owner',
      logicalAgentId: 'x1',
      fetch: async (url, init) => {
        if (!online) throw new Error('connection refused before send');
        if (String(url).endsWith('/health')) return Response.json({ stores: { ftsAvailable: true } });
        if (String(url).endsWith('/add')) {
          addCount++;
          content = JSON.parse(String(init?.body)).messages[0].content;
          return response({ accepted_ids: ['m1'] });
        }
        return response({ messages: [{ id: 'm1', content }] });
      },
    });
    const { memory } = setup(core);
    memory.learn(learn);
    await memory.flushProjections();
    expect(memory.listProjections()[0]?.status).toBe('pending');
    expect(addCount).toBe(0);
    online = true;
    await memory.flushProjections();
    expect(memory.listProjections()[0]?.status).toBe('l0_confirmed');
    expect(addCount).toBe(1);
  });

  it('distinguishes accepted receipt from persisted L0 and uses fixed owner/Agent scope', async () => {
    let content = '';
    let persisted = false;
    let addCount = 0;
    const calls: Array<{ path: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
    const core = coreWith(async (url, init) => {
      const path = new URL(String(url)).pathname;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ path, body, headers: init?.headers as Record<string, string> });
      if (path.endsWith('/add')) {
        addCount++;
        content = (body.messages as Array<{ content: string }>)[0]!.content;
        return response({ accepted_ids: ['m1'] });
      }
      if (path.endsWith('/query')) return response({ messages: persisted ? [{ id: 'm1', content }] : [] });
      return response({ messages: [] });
    });
    const { memory } = setup(core);
    memory.learn(learn);
    await memory.flushProjections();
    expect(memory.listProjections()[0]?.status).toBe('accepted');
    persisted = true;
    await memory.flushProjections();
    expect(memory.listProjections()[0]?.status).toBe('l0_confirmed');
    expect(addCount).toBe(1);
    expect(calls[0]?.body).toMatchObject({ user_id: 'owner', agent_id: 'x1', team_id: 'private-owner' });
    expect(calls[0]?.headers.authorization).toBe('Bearer test-private-token');
    expect(String(calls[0]?.body.session_id)).not.toBe('run-1');
  });

  it('reconciles a lost write receipt without posting the operation again', async () => {
    let content = '';
    let addCount = 0;
    const { memory } = setup(
      coreWith(async (url, init) => {
        if (String(url).endsWith('/add')) {
          addCount++;
          content = (JSON.parse(String(init?.body)).messages as Array<{ content: string }>)[0]!.content;
          throw new Error('lost response after write');
        }
        return response({ messages: [{ id: 'stored-but-receipt-lost', content }] });
      }),
    );
    memory.learn(learn);
    await memory.flushProjections();
    expect(memory.listProjections()[0]?.status).toBe('uncertain');
    await memory.flushProjections();
    expect(memory.listProjections()[0]?.status).toBe('l0_confirmed');
    expect(addCount).toBe(1);
  });

  it('does not resend an ambiguous write when readback still has no evidence', async () => {
    let addCount = 0;
    const { memory } = setup(
      coreWith(async (url) => {
        if (String(url).endsWith('/add')) {
          addCount++;
          throw new Error('unknown outcome');
        }
        return response({ messages: [] });
      }),
    );
    memory.learn(learn);
    await memory.flushProjections();
    await memory.flushProjections();
    expect(addCount).toBe(1);
    expect(memory.listProjections()[0]?.status).toBe('uncertain');
  });

  it('filters stale Core hits after correction and cleans known projected L0 separately', async () => {
    let oldContent = '';
    const deletes: string[] = [];
    const { memory } = setup(
      coreWith(async (url, init) => {
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith('/add')) {
          oldContent = body.messages[0].content;
          return response({ accepted_ids: ['m1'] });
        }
        if (String(url).endsWith('/delete')) {
          deletes.push(body.session_ids[0]);
          return response({ deleted_count: 1 });
        }
        return response({ messages: [{ id: 'm1', content: oldContent }] });
      }),
    );
    memory.learn(learn);
    await memory.flushProjections();
    memory.learn({ ...learn, text: 'English now', sourceRef: 'message:2' });
    expect((await memory.request(request())).items).toMatchObject([{ version: 2, text: 'English now' }]);
    await memory.flushProjections();
    expect(deletes).toHaveLength(1);
    expect(
      memory
        .listProjections()
        .some((entry: MemoryProjection) => entry.action === 'cleanup' && entry.status === 'cleaned'),
    ).toBe(true);
  });
});
