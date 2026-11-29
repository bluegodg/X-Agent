import { randomUUID } from 'node:crypto';
import { defaultHttpInstance, type EventDispatcher, WSClient } from '@larksuiteoapi/node-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FeishuDirectAdapter } from '../../src/runtime/adapters/communication/feishu.js';

afterEach(() => vi.restoreAllMocks());

describe('飞书自建应用私聊', () => {
  const destination = { contactId: 'ou_colleague', conversationId: 'oc_direct', sourceMessageId: 'om_in' };
  const appSecret = 'isolated-test-credential';

  it('SDK 拒绝应用 ID 时提示配置项，Host 继续运行且日志不泄露原值', async () => {
    const appId = 'deliberately-invalid-test-value';
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const adapter = new FeishuDirectAdapter({ appId, appSecret }, vi.fn());
    try {
      await adapter.start();
      expect(adapter.status()).toBe('idle');
      expect(log).toHaveBeenCalledWith(expect.stringContaining('X_AGENT_FEISHU_APP_ID'));
      expect(JSON.stringify(log.mock.calls)).not.toContain(appId);
      expect(JSON.stringify(log.mock.calls)).not.toContain(appSecret);
    } finally {
      adapter.close();
    }
  });

  it('官方长连接分派器只接本应用的真人文本私聊，存储失败会传回事件处理器', async () => {
    let dispatcher!: EventDispatcher;
    vi.spyOn(WSClient.prototype, 'start').mockImplementation(async options => {
      dispatcher = options.eventDispatcher;
    });
    const receive = vi.fn();
    const adapter = new FeishuDirectAdapter({ appId: 'cli_test', appSecret }, receive);
    try {
      await adapter.start();
      const header = { event_type: 'im.message.receive_v1', app_id: 'cli_test', event_id: 'event_1' };
      const sender = { sender_id: { open_id: destination.contactId }, sender_type: 'user' };
      const message = { message_type: 'text', chat_type: 'p2p', chat_id: destination.conversationId,
        message_id: destination.sourceMessageId, parent_id: 'om_prompt', create_time: '1795824000000',
        content: JSON.stringify({ text: '帮我写一句读书会欢迎词。' }) };
      const event = { schema: '2.0', header, event: { sender, message } };
      // WSClient 完成上游认证后使用 needCheck:false；此处沿用真实官方解包和分派。
      const options = { needCheck: false };
      await dispatcher.invoke(event, options);
      expect(receive).toHaveBeenCalledWith({ contactId: destination.contactId, conversationId: destination.conversationId,
        messageId: destination.sourceMessageId, text: '帮我写一句读书会欢迎词。',
        occurredAt: new Date(Number(message.create_time)).toISOString(), replyTo: 'om_prompt' });
      await dispatcher.invoke({ ...event, header: { ...header, event_id: 'event_retry' } }, options);
      expect(receive.mock.calls[1]).toEqual(receive.mock.calls[0]);
      await dispatcher.invoke({ ...event, event: { sender, message: { ...message, chat_type: 'group' } } }, options);
      await dispatcher.invoke({ ...event, event: { sender: { ...sender, sender_type: 'app' }, message } }, options);
      await dispatcher.invoke({ ...event, event: { sender, message: { ...message, message_type: 'image' } } }, options);
      await expect(dispatcher.invoke({ ...event, header: { ...header, app_id: 'cli_other' } }, options))
        .rejects.toThrow('FEISHU_APP_MISMATCH');
      expect(receive).toHaveBeenCalledTimes(2);
      receive.mockImplementationOnce(() => { throw new Error('storage unavailable'); });
      await expect(dispatcher.invoke(event, options)).rejects.toThrow('storage unavailable');
    } finally {
      adapter.close();
    }
  });

  it('官方客户端取当前应用令牌，回复原消息，并按交付编号复用去重键', async () => {
    const appId = 'cli_' + randomUUID();
    const token = vi.spyOn(defaultHttpInstance, 'post')
      .mockResolvedValue({ tenant_access_token: 'test-tenant-token', expire: 7200 });
    const reply = vi.spyOn(defaultHttpInstance, 'request')
      .mockResolvedValue({ code: 0, data: { message_id: 'om_reply', chat_id: destination.conversationId } });
    const adapter = new FeishuDirectAdapter({ appId, appSecret }, vi.fn());
    try {
      await expect(adapter.send(destination, '欢迎来读书会。', 'reply-1')).resolves.toBe('om_reply');
      await adapter.send(destination, '欢迎来读书会。', 'reply-1');
      await adapter.send(destination, '第二份答复', 'reply-2');
      expect(token).toHaveBeenCalledTimes(1);
      expect(token.mock.calls[0]?.[1]).toEqual({ app_id: appId, app_secret: appSecret });
      const requests = reply.mock.calls.map(([request]) => request);
      expect(requests[0]).toMatchObject({
        method: 'POST', url: 'https://open.feishu.cn/open-apis/im/v1/messages/om_in/reply',
        headers: { Authorization: 'Bearer test-tenant-token' }, timeout: 10_000,
        data: { msg_type: 'text', content: JSON.stringify({ text: '欢迎来读书会。' }) },
      });
      const keys = requests.map(request => (request.data as { uuid: string }).uuid);
      expect(keys[0]).toMatch(/^[a-f0-9]{32}$/);
      expect(keys[1]).toBe(keys[0]);
      expect(keys[2]).not.toBe(keys[0]);
    } finally {
      adapter.close();
    }
  });

  it('按日历触发的新私聊消息独立于原消息是否还能被引用，同次发送复用去重键', async () => {
    vi.spyOn(defaultHttpInstance, 'post').mockResolvedValue({ tenant_access_token: 'test-token', expire: 7200 });
    const sender = vi.spyOn(defaultHttpInstance, 'request')
      .mockResolvedValue({ code: 0, data: { message_id: 'om_digest', chat_id: destination.conversationId } });
    const adapter = new FeishuDirectAdapter({ appId: 'cli_' + randomUUID(), appSecret }, vi.fn());
    try {
      const chat = { ...destination, postToChat: true as const };
      await expect(adapter.send(chat, '本周待办', 'occurrence-1')).resolves.toBe('om_digest');
      await adapter.send(chat, '本周待办', 'occurrence-1');
      await adapter.send(chat, '下周待办', 'occurrence-2');
      const requests = sender.mock.calls.map(([request]) => request);
      expect(requests[0]).toMatchObject({
        url: 'https://open.feishu.cn/open-apis/im/v1/messages',
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: destination.conversationId, content: JSON.stringify({ text: '本周待办' }) },
      });
      const keys = requests.map(request => (request.data as { uuid: string }).uuid);
      expect(keys[0]).toBe(keys[1]);
      expect(keys[0]).not.toBe(keys[2]);
    } finally { adapter.close(); }
  });

  it('区分令牌失败、限流、权限拒绝和无法确认的发送结果', async () => {
    const token = vi.spyOn(defaultHttpInstance, 'post')
      .mockResolvedValueOnce({ code: 10014 })
      .mockResolvedValue({ tenant_access_token: 'test-tenant-token', expire: 7200 });
    const reply = vi.spyOn(defaultHttpInstance, 'request')
      .mockResolvedValueOnce({ code: 230020 })
      .mockRejectedValueOnce({ response: { status: 403, data: {} } })
      .mockRejectedValueOnce(new Error('connection closed'))
      .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_unknown', chat_id: 'oc_elsewhere' } })
      .mockResolvedValueOnce({ code: 0, data: {} });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const adapter = new FeishuDirectAdapter({ appId: 'cli_' + randomUUID(), appSecret }, vi.fn());
    const send = () => adapter.send(destination, '欢迎词', 'reply-id');
    try {
      await expect(send()).rejects.toMatchObject({ kind: 'blocked', code: 'FEISHU_TOKEN_UNAVAILABLE' });
      expect(reply).not.toHaveBeenCalled();
      await expect(send()).rejects.toMatchObject({ kind: 'retryable', code: 'FEISHU_RATE_LIMITED' });
      await expect(send()).rejects.toMatchObject({ kind: 'blocked', code: 'FEISHU_PERMISSION_DENIED' });
      for (let count = 0; count < 3; count++) {
        await expect(send()).rejects.toMatchObject({ kind: 'blocked', code: 'FEISHU_SEND_UNCONFIRMED' });
      }
      expect(token).toHaveBeenCalledTimes(2);
    } finally {
      adapter.close();
    }
  });
});
