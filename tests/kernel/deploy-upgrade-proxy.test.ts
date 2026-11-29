import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { RuntimeApi } from '../../src/runtime/api-contract.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { OneBotDirectAdapter } from '../../src/runtime/adapters/communication/onebot.js';

it('proxies only the OneBot reverse socket and node control routes with their account credentials intact', async () => {
  const { proxyNodeControlUpgrade } = await import(new URL('../../deploy/node-control-upgrade.mjs', import.meta.url).href);
  const receive = vi.fn();
  const account = '10001';
  const connectorSecret = 'private-test-connector';
  const onebot = new OneBotDirectAdapter({ selfId: account, token: connectorSecret }, receive);
  const nodeHeartbeat = vi.fn();
  const node = {
    authenticateNode: (id: string, token: string) => id === 'edge' && token === 'private-test-node',
    nodeHeartbeat,
    watchNodeCommands: () => () => {},
    takeNodeCommands: () => [],
  };
  const host = createRuntimeHttp(node as unknown as RuntimeApi, 'private-test-host-key', undefined, onebot);
  const gateway = createServer();
  const clients: WebSocket[] = [];
  try {
    await host.listen({ port: 0, host: '127.0.0.1' });
    proxyNodeControlUpgrade(gateway, (host.server.address() as AddressInfo).port);
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    const origin = 'ws://127.0.0.1:' + (gateway.address() as AddressInfo).port;
    async function connect(path: string, headers: Record<string, string>) {
      const client = new WebSocket(origin + path, { headers });
      clients.push(client);
      await once(client, 'open');
      return client;
    }
    const accountHeaders = { Authorization: 'Bearer ' + connectorSecret, 'X-Self-ID': account, 'X-Client-Role': 'Universal' };
    const pathsSeenAtHost: (string | undefined)[] = [];
    host.server.prependListener('upgrade', request => pathsSeenAtHost.push(request.url));
    for (const path of ['/v1/im/onebot/ws/', '/v1/im/onebot/ws?account=10001', '/v1/im/other/ws']) {
      await expect(connect(path, accountHeaders)).rejects.toThrow('404');
    }
    expect(pathsSeenAtHost).toEqual([]);
    await expect(connect('/v1/im/onebot/ws', { ...accountHeaders, 'X-Self-ID': '20002' })).rejects.toThrow('401');
    const qq = await connect('/v1/im/onebot/ws', accountHeaders);
    qq.send(JSON.stringify({
      self_id: 10001, post_type: 'message', message_type: 'private', sub_type: 'friend',
      time: 1800000000, user_id: 20002, message_id: 110, message: '帮我写一句欢迎词',
    }));
    await vi.waitFor(() => expect(receive).toHaveBeenCalledWith(expect.objectContaining({
      messageId: '110', contactId: '20002', text: '帮我写一句欢迎词',
    })));
    const actionFrame = once(qq, 'message');
    const receipt = onebot.send({ contactId: '20002', conversationId: '20002', sourceMessageId: '110' }, '欢迎来到读书会！', 'outgoing-1');
    const action = JSON.parse((await actionFrame)[0].toString());
    expect(action).toMatchObject({ action: 'send_private_msg', params: { user_id: 20002, message: [{ type: 'text', data: { text: '欢迎来到读书会！' } }] } });
    qq.send(JSON.stringify({ status: 'ok', retcode: 0, echo: action.echo, data: { message_id: 210 } }));
    expect(await receipt).toBe('210');

    const edge = await connect('/v1/nodes/edge/control', { Authorization: 'Bearer private-test-node' });
    const heartbeatReply = once(edge, 'message');
    edge.send(JSON.stringify({ type: 'heartbeat', id: 'hello', workspace: false, body: { bootId: 'boot' } }));
    expect(JSON.parse((await heartbeatReply)[0].toString())).toMatchObject({ type: 'ack', id: 'hello' });
    expect(nodeHeartbeat).toHaveBeenCalledWith('edge', expect.objectContaining({ bootId: 'boot' }));
  } finally {
    for (const client of clients) client.terminate();
    await host.close();
    if (gateway.listening) await new Promise<void>(resolve => gateway.close(() => resolve()));
  }
});
