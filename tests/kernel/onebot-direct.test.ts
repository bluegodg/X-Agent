import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { OneBotDirectAdapter } from '../../src/runtime/adapters/communication/onebot.js';
import type { IncomingDirectMessage } from '../../src/runtime/adapters/communication/direct-im.js';

const selfId = '123450001';
const contactId = '123450002';
const token = 'isolated-onebot-private-test';
const destination = { contactId, conversationId: contactId, sourceMessageId: '101' };
const privateMessage = {
  self_id: Number(selfId),
  time: 1800000000,
  post_type: 'message',
  message_type: 'private',
  sub_type: 'friend',
  message_id: 101,
  user_id: Number(contactId),
  message: [{ type: 'text', data: { text: '请为读书会写欢迎词。' } }],
};

async function fixture(receive: (message: IncomingDirectMessage) => void = () => {}) {
  const onConnected = vi.fn();
  const onReceiveError = vi.fn();
  const adapter = new OneBotDirectAdapter(
    { selfId, token, timeoutMs: 750 },
    receive,
    onConnected,
    onReceiveError,
  );
  const server = createServer();
  server.on('upgrade', (request, stream, head) => adapter.handleUpgrade(request, stream, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/onebot`;
  const clients: WebSocket[] = [];
  async function connect(id = selfId, secret = token, role = 'Universal') {
    const socket = new WebSocket(url, {
      headers: { 'X-Self-ID': id, Authorization: 'Bearer ' + secret, 'X-Client-Role': role },
    });
    clients.push(socket);
    await once(socket, 'open');
    return socket;
  }
  async function close() {
    adapter.close();
    for (const client of clients) client.terminate();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  return { adapter, connect, close, onConnected, onReceiveError };
}

describe('OneBot v11 direct account transport', () => {
  it('uploads verified bytes to the original private account and requires a file receipt', async () => {
    const host = await fixture();
    try {
      const client = await host.connect();
      const bytes = Buffer.from([0, 255, 65]);
      for (const fileId of ['qq-file-uuid', null]) {
        const action = once(client, 'message');
        const upload = host.adapter.sendFile(destination, '样例.bin', bytes);
        const frame = JSON.parse((await action)[0].toString());
        expect(frame).toMatchObject({ action: 'upload_private_file',
          params: { user_id: contactId, name: '样例.bin', file: 'base64://AP9B' } });
        client.send(JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: { file_id: fileId } }));
        if (fileId) await expect(upload).resolves.toBe(fileId);
        else await expect(upload).rejects.toMatchObject({ code: 'ONEBOT_SEND_UNCONFIRMED' });
      }
      await expect(host.adapter.sendFile({ ...destination, kind: 'group' }, 'test', bytes))
        .rejects.toMatchObject({ code: 'ONEBOT_INVALID_PRIVATE_DESTINATION' });
      const action = once(client, 'message');
      const lostReceipt = expect(host.adapter.sendFile(destination, '断线.bin', bytes))
        .rejects.toMatchObject({ code: 'ONEBOT_SEND_UNCONFIRMED' });
      await action;
      client.terminate();
      await lostReceipt;
    } finally { await host.close(); }
  });
  it('authenticates both the connector and account and ingests only incoming friend text', async () => {
    const received: IncomingDirectMessage[] = [];
    const host = await fixture((message) => {
      received.push(message);
    });
    try {
      await expect(host.connect(selfId, 'wrong')).rejects.toThrow('401');
      await expect(host.connect(contactId)).rejects.toThrow('401');
      await expect(host.connect(selfId, token, 'Event')).rejects.toThrow('400');
      const client = await host.connect();
      for (const extra of [
        { post_type: 'message_sent' },
        { user_id: Number(selfId) },
        { message_type: 'group' },
        { sub_type: 'group' },
        { post_type: 'notice' },
        { post_type: 'meta_event' },
        { message: [{ type: 'image', data: { file: 'local.jpg' } }] },
      ])
        client.send(JSON.stringify({ ...privateMessage, ...extra }));
      client.send(JSON.stringify(privateMessage));
      client.send(
        JSON.stringify({
          ...privateMessage,
          message_id: 102,
          message: '[CQ:reply,id=-40]A &#91;x&#93; &amp; B',
        }),
      );
      client.send(
        JSON.stringify({
          ...privateMessage,
          message_id: 103,
          message: [
            { type: 'reply', data: { id: '-41' } },
            { type: 'text', data: { text: '后天' } },
          ],
        }),
      );
      await expect.poll(() => received.length).toBe(3);
      expect(received[0]).toEqual({
        contactId,
        conversationId: contactId,
        messageId: '101',
        text: '请为读书会写欢迎词。',
        occurredAt: new Date(privateMessage.time * 1000).toISOString(),
      });
      expect(received[1]).toMatchObject({ messageId: '102', text: 'A [x] & B', replyTo: '-40' });
      expect(received[2]).toMatchObject({ messageId: '103', text: '后天', replyTo: '-41' });
      const disconnected = once(client, 'close');
      client.send(JSON.stringify({ ...privateMessage, self_id: Number(contactId) }));
      expect((await disconnected)[0]).toBe(1008);
      expect(received).toHaveLength(3);
    } finally {
      await host.close();
    }
  });

  it('sends literal result text and correlates concurrent responses to distinct deliveries', async () => {
    const host = await fixture();
    try {
      const client = await host.connect();
      const actions: Array<{ action: string; params: { user_id: number; message: unknown }; echo: string }> =
        [];
      client.on('message', (data) => actions.push(JSON.parse(data.toString())));
      await expect(
        host.adapter.send({ ...destination, conversationId: selfId }, 'x', 'bad'),
      ).rejects.toMatchObject({ code: 'ONEBOT_INVALID_PRIVATE_DESTINATION' });
      const first = host.adapter.send(destination, '欢迎 [CQ:at,qq=all]', 'delivery:first');
      const second = host.adapter.send(destination, 'Welcome!', 'delivery:second');
      await expect.poll(() => actions.length).toBe(2);
      expect(actions[0]).toMatchObject({
        action: 'send_private_msg',
        params: {
          user_id: Number(contactId),
          message: [{ type: 'text', data: { text: '欢迎 [CQ:at,qq=all]' } }],
        },
      });
      expect(actions[0].echo).not.toBe(actions[1].echo);
      for (const [index, id] of [
        [1, 402],
        [0, -401],
      ]) {
        client.send(
          JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: id }, echo: actions[index].echo }),
        );
      }
      await expect(Promise.all([first, second])).resolves.toEqual(['-401', '402']);
    } finally {
      await host.close();
    }
  });

  it('distinguishes unsent offline work from an unconfirmed in-flight action and does not replay on reconnection', async () => {
    const host = await fixture();
    try {
      await expect(host.adapter.send(destination, 'draft', 'offline')).rejects.toMatchObject({
        kind: 'retryable',
        code: 'ONEBOT_OFFLINE',
      });
      const client = await host.connect();
      const sent = once(client, 'message');
      const pending = expect(host.adapter.send(destination, 'draft', 'lost-response')).rejects.toMatchObject({
        kind: 'blocked',
        code: 'ONEBOT_SEND_UNCONFIRMED',
      });
      await sent;
      const replacement = await host.connect();
      const received: string[] = [];
      replacement.on('message', (data) => received.push(data.toString()));
      await pending;
      replacement.send(
        JSON.stringify({
          self_id: Number(selfId),
          post_type: 'meta_event',
          meta_event_type: 'heartbeat',
          status: { online: false },
        }),
      );
      // A ping after this frame observes that the peer has processed the preceding heartbeat.
      const pong = once(replacement, 'pong');
      replacement.ping();
      await pong;
      await expect(host.adapter.send(destination, 'still waiting', 'offline-again')).rejects.toMatchObject({
        code: 'ONEBOT_OFFLINE',
      });
      replacement.send(
        JSON.stringify({
          self_id: Number(selfId),
          post_type: 'meta_event',
          meta_event_type: 'heartbeat',
          status: { online: true },
        }),
      );
      await expect.poll(() => host.onConnected.mock.calls.length).toBe(3);
      expect(received).toEqual([]);
      const invalidReceipt = expect(
        host.adapter.send(destination, 'ready', 'malformed'),
      ).rejects.toMatchObject({ code: 'ONEBOT_SEND_UNCONFIRMED' });
      await expect.poll(() => received.length).toBe(1);
      replacement.send(
        JSON.stringify({ echo: JSON.parse(received[0]).echo, status: 'ok', retcode: 0, data: {} }),
      );
      await invalidReceipt;
      for (const [retcode, code] of [
        [1200, 'ONEBOT_SEND_UNCONFIRMED'],
        [1400, 'ONEBOT_ACTION_REJECTED'],
      ] as const) {
        const sent = once(replacement, 'message');
        const rejected = expect(host.adapter.send(destination, 'result', 'failed-' + retcode))
          .rejects.toMatchObject({ code });
        const [action] = await sent;
        replacement.send(JSON.stringify({ echo: JSON.parse(action.toString()).echo, status: 'failed', retcode }));
        await rejected;
      }
      const timedOut = expect(host.adapter.send(destination, 'reply', 'timeout')).rejects.toMatchObject({
        code: 'ONEBOT_SEND_UNCONFIRMED',
      });
      await timedOut;
      expect(received).toHaveLength(4);
    } finally {
      await host.close();
    }
  });

  it('surfaces durable receive errors on the transport and closes the failed connection', async () => {
    const host = await fixture(() => {
      throw new Error('test storage unavailable');
    });
    try {
      const client = await host.connect();
      const disconnected = once(client, 'close');
      client.send(JSON.stringify(privateMessage));
      expect((await disconnected)[0]).toBe(1011);
      expect(host.onReceiveError).toHaveBeenCalledOnce();
    } finally {
      await host.close();
    }
  });
});

const readingGroup = '620001';
const photoGroup = '620002';
function groupFrame(groupId: string, userId: string, id: number, message: unknown) {
  return {
    self_id: Number(selfId), time: 1800000200, post_type: 'message', message_type: 'group', sub_type: 'normal',
    group_id: Number(groupId), user_id: Number(userId), message_id: id,
    sender: { nickname: '昵称', card: '群内称呼' }, message,
  };
}

describe('OneBot v11 group account transport', () => {
  it('uses the account roster, treats only real at segments as mentions and refreshes after a friend change', async () => {
    const received: IncomingDirectMessage[] = [];
    const host = await fixture(message => { received.push(message); });
    try {
      const client = await host.connect();
      let roster = [Number(contactId)];
      let lookups = 0;
      client.on('message', data => {
        const request = JSON.parse(data.toString());
        if (request.action !== 'get_friend_list') return;
        lookups++;
        client.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo,
          data: roster.map(user_id => ({ user_id, nickname: '联系人' })) }));
      });
      const stranger = '123450012';
      const encodedAt = '&#91;CQ:at,qq=' + selfId + '&#93;';
      client.send(JSON.stringify(groupFrame(readingGroup, selfId, 499, '自己发的消息')));
      client.send(JSON.stringify({ ...groupFrame(readingGroup, stranger, 500, '匿名'), sub_type: 'anonymous' }));
      client.send(JSON.stringify(groupFrame(readingGroup, contactId, 501, '约在七点见。')));
      client.send(JSON.stringify(groupFrame(readingGroup, stranger, 502, encodedAt)));
      client.send(JSON.stringify(groupFrame(readingGroup, stranger, 503, '[CQ:at,qq=all] 集合')));
      client.send(JSON.stringify(groupFrame(readingGroup, stranger, 504, '[CQ:at,qq=' + selfId + ',name=测试助手] 天气怎样？')));
      client.send(JSON.stringify(groupFrame(photoGroup, stranger, 505, [
        { type: 'text', data: { text: '照片：' } }, { type: 'image', data: { file: 'private-address' } },
      ])));
      await expect.poll(() => received.length).toBe(5);
      expect(lookups).toBe(1);
      expect(received.find(x => x.messageId === '501')).toMatchObject({
        conversationId: readingGroup, contactId,
        occurredAt: new Date(1800000200 * 1000).toISOString(),
        group: { isFriend: true, mentionedIds: [], senderName: '群内称呼' },
      });
      const posts = received.filter(x => x.contactId === stranger);
      expect(posts.map(x => x.messageId)).toEqual(['502', '503', '504', '505']);
      expect(posts[0]).toMatchObject({ text: '[CQ:at,qq=' + selfId + ']', group: { isFriend: false, mentionedIds: [] } });
      expect(posts[1].group?.mentionedIds).toEqual([]);
      expect(posts[2].group?.mentionedIds).toEqual([selfId]);
      expect(posts[3]).toMatchObject({ conversationId: photoGroup, text: '照片：[图片]' });
      roster = [];
      client.send(JSON.stringify({ self_id: selfId, post_type: 'notice', notice_type: 'friend_decrease', user_id: contactId }));
      client.send(JSON.stringify(groupFrame(photoGroup, contactId, 506, '再次发言')));
      await expect.poll(() => received.length).toBe(6);
      expect(received[5].group?.isFriend).toBe(false);
      expect(lookups).toBe(2);
    } finally { await host.close(); }
  });

  it('authenticates quoted author and group, preserving order when the next post arrives before get_msg returns', async () => {
    const received: IncomingDirectMessage[] = [];
    const host = await fixture(message => { received.push(message); });
    try {
      const client = await host.connect();
      const quotes: Array<{ echo: string; params: { message_id: number } }> = [];
      client.on('message', data => {
        const request = JSON.parse(data.toString());
        if (request.action === 'get_msg') quotes.push(request);
        if (request.action === 'get_friend_list')
          client.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo, data: [] }));
      });
      const quote = (id: string) => [
        { type: 'reply', data: { id, qq: selfId } }, { type: 'text', data: { text: '是真的吗？' } },
      ];
      client.send(JSON.stringify(groupFrame(readingGroup, contactId, 701, quote('161'))));
      client.send(JSON.stringify(groupFrame(photoGroup, contactId, 702, '另一个群发言')));
      await expect.poll(() => quotes.length).toBe(1);
      expect(received).toHaveLength(0);
      function answer(index: number, groupId: string, senderId: string) {
        const request = quotes[index];
        client.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo, data: {
          message_type: 'group', message_id: request.params.message_id, group_id: Number(groupId),
          sender: { user_id: Number(senderId) },
        } }));
      }
      answer(0, readingGroup, selfId);
      await expect.poll(() => received.length).toBe(2);
      expect(received.map(x => x.messageId)).toEqual(['701', '702']);
      expect(received[0]).toMatchObject({ replyTo: '161', group: { repliedToSelf: true } });
      for (const [index, group, sender] of [[1, photoGroup, selfId], [2, readingGroup, contactId]] as const) {
        client.send(JSON.stringify(groupFrame(readingGroup, contactId, 702 + index, quote(String(161 + index)))));
        await expect.poll(() => quotes.length).toBe(index + 1);
        answer(index, group, sender);
        await expect.poll(() => received.length).toBe(index + 2);
        expect(received.at(-1)?.group?.repliedToSelf).toBe(false);
      }
    } finally { await host.close(); }
  });

  it('shares one retry and admits the original ordinary friend posts after a transient roster failure', async () => {
    const received: IncomingDirectMessage[] = [];
    const host = await fixture(message => { received.push(message); });
    try {
      const client = await host.connect();
      const second = '123450022';
      let attempts = 0;
      client.on('message', data => {
        const request = JSON.parse(data.toString());
        expect(request.action).toBe('get_friend_list');
        attempts++;
        if (attempts === 1) client.send(JSON.stringify({ status: 'failed', retcode: 1200, echo: request.echo }));
        else client.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo, data: [{ user_id: contactId }, { user_id: second }] }));
      });
      client.send(JSON.stringify(groupFrame(readingGroup, contactId, 711, '普通发言')));
      client.send(JSON.stringify(groupFrame(photoGroup, second, 712, '另一位好友')));
      await expect.poll(() => received.length).toBe(2);
      expect(attempts).toBe(2);
      expect(received.every(post => post.group?.isFriend === true)).toBe(true);
    } finally { await host.close(); }
  });

  it('accepts mentions and known senders while the roster is unavailable, and preserves unknown as unknown', async () => {
    const received: IncomingDirectMessage[] = [];
    const known = '123450022';
    const mentioned = '123450032';
    const host = await fixture(message => { received.push(message); });
    try {
      const client = await host.connect();
      const lookups: string[] = [];
      client.on('message', data => { lookups.push(JSON.parse(data.toString()).echo); });
      client.send(JSON.stringify(groupFrame(readingGroup, contactId, 721, '普通发言')));
      await expect.poll(() => lookups.length).toBe(1);
      client.send(JSON.stringify(groupFrame(photoGroup, known, 722, '已交互过的群友')));
      client.send(JSON.stringify(groupFrame(readingGroup, mentioned, 723, '[CQ:at,qq=' + selfId + ']')));
      expect(lookups.length).toBe(1);
      client.send(JSON.stringify({ status: 'failed', retcode: 1200, echo: lookups[0] }));
      await expect.poll(() => lookups.length).toBe(2);
      client.send(JSON.stringify({ status: 'failed', retcode: 1200, echo: lookups[1] }));
      await expect.poll(() => received.length).toBe(3);
      expect(received.map(post => post.messageId).sort()).toEqual(['721', '722', '723']);
      expect(received.find(post => post.messageId === '723')?.group?.mentionedIds).toEqual([selfId]);
      expect(received.every(post => post.group?.isFriend === undefined)).toBe(true);
    } finally { await host.close(); }
  });

  it('uses send_group_msg with the original group and original quoted message, even for concurrent replies', async () => {
    const host = await fixture();
    try {
      const client = await host.connect();
      const actions: Array<{ action: string; echo: string; params: unknown }> = [];
      client.on('message', data => {
        const request = JSON.parse(data.toString());
        actions.push(request);
        client.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo,
          data: { message_id: request.params.group_id === Number(photoGroup) ? 910 : 911 } }));
      });
      const send = (groupId: string, origin: string) => host.adapter.send(
        { kind: 'group', contactId, conversationId: groupId, sourceMessageId: origin }, '收到 [CQ:at,qq=all]', 'delivery:' + origin);
      await expect(Promise.all([send(readingGroup, '600'), send(photoGroup, '-700')])).resolves.toEqual(['911', '910']);
      expect(actions.map(x => [x.action, x.params])).toEqual([
        ['send_group_msg', { group_id: Number(readingGroup), message: [
          { type: 'reply', data: { id: '600' } }, { type: 'text', data: { text: '收到 [CQ:at,qq=all]' } },
        ] }],
        ['send_group_msg', { group_id: Number(photoGroup), message: [
          { type: 'reply', data: { id: '-700' } }, { type: 'text', data: { text: '收到 [CQ:at,qq=all]' } },
        ] }],
      ]);
      await expect(send('0', '800')).rejects.toMatchObject({ code: 'ONEBOT_INVALID_GROUP_DESTINATION' });
    } finally { await host.close(); }
  });
});
