import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import { CommunicationService, type CommunicationMessage } from '../src/communication/index.js';
import { Store } from '../src/storage/store.js';

const stores: Store[] = [];
const directories: string[] = [];
const servers: Server[] = [];
const store = (): Store => {
  const result = new Store(':memory:');
  stores.push(result);
  return result;
};
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  for (const item of stores.splice(0)) item.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('subject communication', () => {
  it('authenticates actual sender, preserves group targets, and binds each channel to a Peer', async () => {
    const received: CommunicationMessage[] = [];
    const service = new CommunicationService({
      store: store(),
      selfPeerId: 'QA1',
      onMessage: async (message) => {
        received.push(message);
      },
    });
    service.registerPeer({ id: 'Q2', kind: 'human' });
    service.registerPeer({ id: 'QA3', kind: 'agent' });
    const raw: CommunicationMessage = {
      id: 'platform-message-1',
      senderPeerId: 'Q2',
      recipientPeerId: 'QA1',
      text: '@QA1 请整理资料',
      threadId: 'topic-a',
      location: { kind: 'group', id: 'group-1', topicId: 'topic-a' },
      targetPeerIds: ['QA1'],
      audiencePeerIds: ['Q1', 'Q2', 'QA1', 'QA3'],
      createdAt: new Date().toISOString(),
    };
    expect(() => service.receive(raw, 'QA3')).toThrow(/identity/);
    expect(service.receive(raw, 'Q2').duplicate).toBe(false);
    expect(service.receive(raw, 'Q2').duplicate).toBe(true);
    service.receive({ ...raw, id: 'message-2', threadId: 'topic-b' }, 'Q2');
    service.receive({ ...raw, senderPeerId: 'QA3' }, 'QA3');
    expect(service.listChannels()).toHaveLength(2);
    await service.processInbox();
    await service.processInbox();
    expect(received).toHaveLength(3);
    expect(received[0]?.location).toEqual(raw.location);
    expect(received[0]?.senderPeerId).toBe('Q2');
    expect(received[0]?.targetPeerIds).toEqual(['QA1']);
    expect(() => service.receive({ ...raw, text: 'changed content' }, 'Q2')).toThrow(/reused/);
  });

  it('persists inbox before processing and retries the handler after a restart', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'x-agent-comm-'));
    directories.push(directory);
    const database = path.join(directory, 'state.sqlite');
    let first = new Store(database);
    const source = new CommunicationService({ store: store(), selfPeerId: 'QA2' });
    source.registerPeer({ id: 'QA1', kind: 'agent' });
    const message = source.send({ peerId: 'QA1', text: 'request', messageId: 'stable-id' });
    const receiver = new CommunicationService({ store: first, selfPeerId: 'QA1' });
    receiver.registerPeer({ id: 'QA2', kind: 'agent' });
    expect(receiver.receive(message, 'QA2').status).toBe('received');
    first.close();
    first = new Store(database);
    stores.push(first);
    let calls = 0;
    const restarted = new CommunicationService({
      store: first,
      selfPeerId: 'QA1',
      onMessage: async () => {
        calls++;
      },
    });
    expect(restarted.receive(message, 'QA2').duplicate).toBe(true);
    expect(await restarted.processInbox()).toBe(1);
    expect(await restarted.processInbox()).toBe(0);
    expect(calls).toBe(1);
    expect(source.send({ peerId: 'QA1', text: 'request', messageId: 'stable-id' })).toEqual(message);
  });

  it('uses real authenticated HTTP delivery and handles an acknowledged message whose response was lost', async () => {
    let now = 1_800_000_000_000;
    let processed = 0;
    let requests = 0;
    const receiver = new CommunicationService({
      store: store(),
      selfPeerId: 'QA3',
      onMessage: async () => {
        processed++;
      },
    });
    receiver.registerPeer({ id: 'QA1', kind: 'agent' });
    const server = createServer(async (request, response) => {
      expect(request.url).toBe('/v1/peer/messages');
      if (request.headers.authorization !== 'Bearer test-peer-secret') {
        response.writeHead(401).end();
        return;
      }
      let body = '';
      for await (const chunk of request) body += String(chunk);
      const receipt = receiver.receive(JSON.parse(body), 'QA1');
      requests++;
      if (requests === 1) {
        response.destroy();
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(receipt));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No server address');
    const sender = new CommunicationService({
      store: store(),
      selfPeerId: 'QA1',
      resolveToken: () => 'test-peer-secret',
      now: () => now,
    });
    sender.registerPeer({ id: 'QA3', kind: 'agent', endpoint: `http://127.0.0.1:${address.port}` });
    sender.send({ peerId: 'QA3', text: '核对财务', collaboration: { type: 'request', id: 'delegation-1' } });
    expect(await sender.flushOutbox()).toBe(0);
    await receiver.processInbox();
    expect(processed).toBe(1);
    now += 1_000;
    expect(await sender.flushOutbox()).toBe(1);
    await receiver.processInbox();
    expect(processed).toBe(1);
    expect(receiver.listInbox()).toHaveLength(1);
    expect(sender.listOutbox()[0]?.state).toBe('delivered');
    expect(sender.listOutbox()[0]?.attempts).toBe(2);
    // No automatic accepted/result state is manufactured by the communication layer.
    expect(sender.listOutbox()[0]).not.toHaveProperty('accepted');
  });
});
