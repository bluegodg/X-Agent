import { createPrivateKey, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CoordinatorDriver } from '../../src/kernel/coordinator/index.js';
import type { WorkerGateway, WorkerObservation } from '../../src/kernel/execution/contracts.js';
import { QqBotAdapter } from '../../src/runtime/adapters/communication/qqbot.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { qqTestGateway } from '../helpers/qqbot-gateway.js';

// QQ 开放平台公开的回调测试向量。
const config = { appId: '11111111', appSecret: 'DG5g3B4j9X2KOErG' };
const webhook = '/v1/im/qqbot/webhook';
const key = createPrivateKey({ format: 'der', type: 'pkcs8', key: Buffer.concat([
  Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(config.appSecret.repeat(2)),
]) });
function signedHeaders(body: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return { 'content-type': 'application/json', 'x-bot-appid': config.appId, 'x-signature-timestamp': timestamp,
    'x-signature-ed25519': sign(null, Buffer.from(timestamp + body), key).toString('hex') };
}
function event(type: string, sender: string, content: string, id: string, room?: string) {
  return { op: 0, t: type, d: { id, timestamp: new Date(Date.now() + 2000).toISOString(), content,
    author: room ? { member_openid: sender, member_role: 'owner' } : { user_openid: sender },
    ...(room && { group_openid: room }), message_scene: { ext: ['msg_idx=idx-' + id, 'auth_token=private-platform-data'] } } };
}
afterEach(() => vi.restoreAllMocks());

describe('QQ 官方机器人', () => {
  it('默认用官方通道；旧凭据不能打开 OneBot，显式选用才接入个人号', () => {
    const env = { X_AGENT_TOKEN: 'test-owner-credential', X_AGENT_ONEBOT_SELF_ID: '501',
      X_AGENT_ONEBOT_TOKEN: 'old-onebot-credential' };
    expect(runtimeConfig(env).onebot).toBeUndefined();
    expect(runtimeConfig({ ...env, X_AGENT_QQ_BOT_APP_ID: config.appId, X_AGENT_QQ_BOT_APP_SECRET: config.appSecret }))
      .toMatchObject({ qqbot: { ...config, transport: 'webhook' }, onebot: undefined });
    expect(() => runtimeConfig({ ...env, X_AGENT_QQ_BOT_APP_ID: config.appId, X_AGENT_QQ_BOT_APP_SECRET: config.appSecret,
      X_AGENT_QQ_BOT_TRANSPORT: 'unknown' })).toThrow();
    expect(runtimeConfig({ ...env, X_AGENT_QQ_TRANSPORT: 'onebot', X_AGENT_QQ_BOT_APP_ID: config.appId }))
      .toMatchObject({ onebot: { selfId: '501' }, qqbot: undefined });
    expect(() => runtimeConfig({ ...env, X_AGENT_QQ_BOT_APP_ID: config.appId })).toThrow();
  });

  it('匹配官方挑战签名，按原始字节验证业务回调，保存失败时要求平台重试', async () => {
    const receive = vi.fn();
    const http = Fastify();
    new QqBotAdapter(config, receive, vi.fn()).registerWebhook(http);
    const headers = { 'content-type': 'application/json', 'x-bot-appid': config.appId };
    try {
      const challenge = { op: 13, d: { event_ts: '1725442341', plain_token: 'Arq0D5A61EgUu4OxUvOp' } };
      const proof = await http.inject({ method: 'POST', url: webhook, headers, payload: challenge });
      expect(proof.json()).toEqual({ plain_token: challenge.d.plain_token,
        signature: '87befc99c42c651b3aac0278e71ada338433ae26fcb24307bdc5ad38c1adc2d01bcfcadc0842edac85e85205028a1132afe09280305f13aa6909ffc2d652c706' });
      const raw = JSON.stringify(event('GROUP_AT_MESSAGE_CREATE', 'alice', '请整理议程', 'platform-msg', 'group-a'), null, 2);
      const wire = { method: 'POST' as const, url: webhook, payload: raw, headers: signedHeaders(raw) };
      expect((await http.inject({ ...wire, headers })).statusCode).toBe(401);
      expect((await http.inject({ ...wire, payload: raw + ' ' })).statusCode).toBe(401);
      expect((await http.inject({ ...wire, headers: { ...wire.headers, 'x-bot-appid': '22222' } })).statusCode).toBe(401);
      expect((await http.inject({ ...wire, headers, payload: { ...challenge, d: { ...challenge.d, plain_token: raw } } })).statusCode).toBe(400);
      expect(receive).not.toHaveBeenCalled();
      receive.mockImplementationOnce(() => { throw new Error('storage unavailable'); });
      expect((await http.inject(wire)).json()).toEqual({ op: 12, d: 1 });
      expect((await http.inject(wire)).json()).toEqual({ op: 12, d: 0 });
      expect(receive.mock.lastCall?.[0]).toMatchObject({ messageId: 'platform-msg', messageIndex: 'idx-platform-msg',
        contactId: 'alice', text: '请整理议程', conversationId: 'group-a', group: { mentionedIds: [config.appId] } });
      expect(JSON.stringify(receive.mock.calls)).not.toContain('private-platform-data');
      const botEvent = event('GROUP_MESSAGE_CREATE', 'other-bot', '我也在线', 'bot', 'group-a');
      const botBody = JSON.stringify({ ...botEvent, d: { ...botEvent.d, author: { ...botEvent.d.author, bot: true } } });
      await http.inject({ ...wire, headers: signedHeaders(botBody), payload: botBody });
      expect(receive).toHaveBeenCalledTimes(2);
    } finally { await http.close(); }
  });

  it('私聊文件以平台发消息的回执交付；令牌并发复用，失效刷新，结果不明不重发', async () => {
    const adapter = new QqBotAdapter(config, () => {}, vi.fn());
    let issued = 0;
    const messages: Array<Record<string, unknown>> = [];
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      const body = JSON.parse(String(options?.body));
      if (String(url).endsWith('/app/getAppAccessToken')) {
        expect(body).toEqual({ appId: config.appId, clientSecret: config.appSecret });
        return Response.json({ access_token: 'access' + ++issued, expires_in: '7200' });
      }
      if (String(url).endsWith('/v2/users/alice/files')) {
        expect(body).toEqual({ file_type: 4, file_name: 'hello.py', file_data: Buffer.from('print(1)').toString('base64'), srv_send_msg: false });
        return Response.json({ file_info: 'private-file-info' });
      }
      expect(String(url)).toBe('https://api.bot.qq.com/v2/users/alice/messages');
      expect(options?.headers).toMatchObject({ authorization: 'QQBot access' + issued });
      messages.push(body);
      return Response.json({ id: 'receipt-' + messages.length });
    });
    const dest = { conversationId: 'alice', contactId: 'alice', sourceMessageId: 'incoming', replySequence: 1 };
    await Promise.all([adapter.send(dest, '正文'), adapter.send({ ...dest, postToChat: true }, '定时消息')]);
    expect(issued).toBe(1);
    expect(messages).toContainEqual({ msg_type: 0, content: '定时消息' });
    expect(messages).toContainEqual({ msg_type: 0, content: '正文', msg_id: 'incoming', msg_seq: 1 });
    fetch.mockResolvedValueOnce(new Response(null, {status: 401}));
    await expect(adapter.sendFile({ ...dest, replySequence: 2 }, 'hello.py', Buffer.from('print(1)'))).resolves.toBe('receipt-3');
    expect(issued).toBe(2);
    expect(messages[2]).toEqual({ msg_type: 7, media: { file_info: 'private-file-info' }, msg_id: 'incoming', msg_seq: 2 });
    fetch.mockRejectedValueOnce(new Error('no response from platform'));
    await expect(adapter.send(dest, '不能盲重发')).rejects.toMatchObject({ code: 'QQBOT_SEND_UNCONFIRMED' });
    await expect(adapter.send({ ...dest, conversationId: 'someone-else' }, '不能转送')).rejects.toMatchObject({ code: 'QQBOT_INVALID_DESTINATION' });
  });

  it('网关从最后一次成功入库处续接，网络断线和 Host 重启也沿用这个位置', async () => {
    const gateway = await qqTestGateway();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      if (String(url).endsWith('/app/getAppAccessToken')) return Response.json({ access_token: 'test-access', expires_in: 7200 });
      expect(String(url)).toBe('https://api.bot.qq.com/gateway');
      return Response.json({ url: gateway.url });
    });
    let saved: { sessionId: string; lastSeq: number | null } | null = null;
    const session = {
      load: () => saved,
      save: (next: NonNullable<typeof saved>) => { saved = { ...next }; },
      clear: () => { saved = null; },
    };
    let failOnce = true;
    const received: string[] = [];
    const make = () => new QqBotAdapter({ ...config, transport: 'websocket' }, message => {
      if (message.messageId === 'retry' && failOnce) { failOnce = false; throw new Error('storage unavailable'); }
      received.push(message.messageId);
    }, vi.fn());
    let adapter = make();
    const checkHandshake = (index: number, op: number, seq?: number) => expect.poll(() => gateway.handshakes[index], { timeout: 7_000 })
      .toMatchObject({ op, d: seq === undefined ? { intents: 1 << 25 } : { session_id: 'qq-test-session', seq } });
    try {
      adapter.start(session);
      await checkHandshake(0, 2);
      gateway.send(event('C2C_MESSAGE_CREATE', 'alice', '一', 'first'));
      await gateway.flush();
      const retry = event('C2C_MESSAGE_CREATE', 'alice', '二', 'retry');
      gateway.send(retry);
      await checkHandshake(1, 6, 2);
      gateway.send({ ...retry, s: 3 });
      await gateway.flush();
      expect(received).toEqual(['first', 'retry']);
      gateway.disconnect();
      await checkHandshake(2, 6, 3);
      await adapter.close();
      adapter = make();
      adapter.start(session);
      await checkHandshake(3, 6, 3);
      gateway.send({ op: 9, d: false });
      await checkHandshake(4, 2);
      gateway.send(event('GROUP_AT_MESSAGE_CREATE', 'bob', '三', 'last', 'group-c'));
      await gateway.flush();
      expect(received).toEqual(['first', 'retry', 'last']);
    } finally { await adapter.close(); await gateway.close(); }
  }, 20_000);

  it.each(['webhook', 'websocket'] as const)('经 Host %s 收件和 Router 派工，按身份办事，回复各归其会话', async transport => {
    const root = await mkdtemp(join(tmpdir(), 'xagent-official-qq-'));
    const settings = runtimeConfig({ X_AGENT_QQ_BOT_APP_ID: config.appId, X_AGENT_QQ_BOT_APP_SECRET: config.appSecret,
      X_AGENT_TOKEN: 'qqbot-isolated-owner-token', X_AGENT_QQ_BOT_TRANSPORT: transport, X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
      X_AGENT_READ_ROOT: join(root, 'input'), X_AGENT_ACTIVATION_DIR: join(root, 'activation') });
    const observed: Array<{ text: string; principal: { kind: string }; location: { kind: string } }> = [];
    const router: CoordinatorDriver = {
      async run(request) {
        const sessionRef = request.sessionRef ?? request.sessionId;
        await request.onSession(sessionRef);
        const prompt = request.prompt as { information: typeof observed[number]; audience?: string; workerReport?: string };
        let result;
        if (request.operation === 'reply_review') result = { action: 'keep' };
        else if (request.operation === 'review') result = { summary: '已核对', actions: [] };
        else {
          observed.push(prompt.information);
          const text = prompt.information.text;
          result = text.includes('整理') ? { action: 'new', complexity: 'ordinary', reason: '需要整理材料' }
            : text === '群内闲聊' ? { action: 'silent', reason: '群友在聊天' }
            : { action: 'reply', reason: '向助手问好', text: '收到' + text };
        }
        return { sessionRef, text: JSON.stringify(result) };
      }, async close() {},
    };
    const reports = new Map<string, WorkerObservation>();
    const worker: WorkerGateway = {
      capabilities: () => ({ persistentSession: false, liveInput: false, structuredIssues: false, memoryRequest: false,
        learningProposal: false, cooperativeStop: true, detachable: true }),
      async start(spec) {
        reports.set(spec.assignmentId, { assignmentId: spec.assignmentId, state: 'result', observedAt: new Date().toISOString(),
          events: [], report: { assignmentId: spec.assignmentId, epoch: spec.epoch, outcome: 'result',
            text: '议程已准备好。', handledInputIds: spec.inputs.map(input => input.id), artifacts: [] } });
        return { assignmentId: spec.assignmentId, commandId: spec.assignmentId, stage: 'confirmed', scope: 'local_assignment' };
      },
      async observe(id) { return reports.get(id)!; },
      async deliverInput() { throw new Error('unexpected followup'); },
      async requestStop(id) { return { assignmentId: id, commandId: id, stage: 'confirmed', scope: 'local_assignment' }; },
      async detach(id) { return { assignmentId: id, commandId: id, stage: 'confirmed', scope: 'local_tracking' }; },
    };
    const runtime = await createRuntime(settings, { coordinatorDriver: router, worker: () => worker });
    const http = createRuntimeHttp(runtime.api, settings.token, undefined, runtime.directIm.onebot, runtime.directIm.qqbot);
    const origin = await http.listen({ host: '127.0.0.1', port: 0 });
    const gateway = transport === 'websocket' ? await qqTestGateway() : undefined;
    const nativeFetch = globalThis.fetch;
    const sent: Array<{ path: string; content: string; msg_id: string; msg_seq: number }> = [];
    let userInfo = Response.json({ username: '测试者', allow_proactive_msg: false });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      if (!String(url).startsWith('https://api.bot.qq.com/')) return nativeFetch(url, options);
      if (String(url).endsWith('/app/getAppAccessToken')) return Response.json({ access_token: 'mock-platform-token', expires_in: 7200 });
      if (String(url).endsWith('/gateway') && gateway) return Response.json({ url: gateway.url });
      if (String(url).endsWith('/v2/users/alice/info')) {
        expect(options?.method).toBe('GET');
        return userInfo.clone();
      }
      sent.push({ path: new URL(String(url)).pathname, ...JSON.parse(String(options?.body)) });
      return Response.json({ id: 'confirmed-' + sent.length, ext_info: { ref_idx: 'quoted-' + sent.length } });
    });
    const submit = async (input: {op: number; t: string; d: unknown}) => {
      if (gateway) {
        gateway.send(input);
        await gateway.flush();
        return;
      }
      const body = JSON.stringify(input);
      const response = await nativeFetch(origin + webhook, { method: 'POST', headers: signedHeaders(body), body });
      expect(await response.json()).toEqual({ op: 12, d: 0 });
    };
    const tick = async () => { await runtime.api.tick(); await runtime.services.operations.drain(); };
    const untilSent = async (id: string) => expect.poll(async () => { await tick(); return sent.some(row => row.msg_id === id); }).toBe(true);
    try {
      await runtime.directIm.start();
      if (gateway) {
        await expect.poll(() => gateway.handshakes[0]).toMatchObject({ op: 2, d: { token: 'QQBot mock-platform-token', intents: 1 << 25 } });
        expect((await http.inject({ method: 'POST', url: webhook, payload: {} })).statusCode).toBe(404);
      }
      const work = event('GROUP_MESSAGE_CREATE', 'alice', '整理议程', 'work', 'books');
      await submit(work);
      await submit(work);
      await untilSent('work');
      expect(reports.size).toBe(1);
      expect(runtime.services.tasks.list()[0]).toMatchObject({ status: 'completed' });
      expect(sent).toMatchObject([{ path: '/v2/groups/books/messages', content: '议程已准备好。', msg_id: 'work', msg_seq: 1 }]);
      await submit(event('GROUP_AT_MESSAGE_CREATE', 'alice', '隔壁群好', 'hello', 'hikers'));
      await untilSent('hello');
      await submit(event('GROUP_MESSAGE_CREATE', 'bob', '群内闲聊', 'quiet', 'books'));
      await submit(event('C2C_MESSAGE_CREATE', 'alice', '私聊好', 'direct'));
      await untilSent('direct');
      const info = (text: string) => runtime.services.information.list().find(item => item.text === text)!;
      const relation = (text: string) => {
        const item = info(text);
        return runtime.flows.communication.workRelationship(item.principal, item.id);
      };
      expect(relation('整理议程')).toBe('contact');
      expect(relation('隔壁群好')).toBe('contact');
      expect(relation('群内闲聊')).toBe('contact');
      expect(relation('私聊好')).toBe('noncontact');
      expect(sent.filter(row => row.path === '/v2/groups/hikers/messages')).toHaveLength(1);
      expect(sent.filter(row => row.path === '/v2/users/alice/messages')).toHaveLength(1);
      expect(sent.some(row => row.msg_id === 'quiet')).toBe(false);
      const account = { provider: 'qqbot', accountId: config.appId, contactId: 'alice' };
      const auth = { authorization: 'Bearer ' + settings.token, 'content-type': 'application/json' };
      const refresh = () => nativeFetch(origin + '/v1/owner/qqbot/friendship/' + config.appId + '/alice/refresh',
        { method: 'POST', headers: { authorization: 'Bearer ' + settings.token } });
      expect((await refresh()).ok).toBe(true);
      expect(relation('私聊好')).toBe('noncontact');
      await submit(event('C2C_MESSAGE_CREATE', 'alice', '又见面了', 'known'));
      await untilSent('known');
      expect(relation('又见面了')).toBe('contact');
      userInfo = Response.json({ code: 40184001 }, { status: 403 });
      expect((await refresh()).ok).toBe(true);
      expect(relation('又见面了')).toBe('noncontact');
      const time = Math.floor(Date.now() / 1000) + 1;
      const friendNotice = (t: string, timestamp: number) => ({ op: 0, t, d: { openid: 'alice', timestamp } });
      await submit(friendNotice('FRIEND_ADD', time));
      await submit(event('C2C_MESSAGE_CREATE', 'alice', '好友你好', 'friend'));
      await untilSent('friend');
      expect(relation('好友你好')).toBe('contact');
      await submit(friendNotice('FRIEND_ADD', time));
      await submit(friendNotice('FRIEND_DEL', time - 1));
      expect(relation('好友你好')).toBe('contact');
      await submit(friendNotice('FRIEND_DEL', time));
      await submit(friendNotice('FRIEND_ADD', time));
      expect(relation('好友你好')).toBe('noncontact');
      expect(relation('整理议程')).toBe('contact');
      expect((await nativeFetch(origin + '/v1/owner/im-accounts', { method: 'POST', headers: auth, body: JSON.stringify(account) })).ok).toBe(true);
      await submit(event('C2C_MESSAGE_CREATE', 'alice', '主人你好', 'owner'));
      await untilSent('owner');
      expect(relation('主人你好')).toBe('owner');
      await submit(event('GROUP_AT_MESSAGE_CREATE', 'alice', '大家好', 'public-owner', 'books'));
      await untilSent('public-owner');
      expect(relation('大家好')).toBe('owner');
      expect(info('大家好').location.kind).toBe('group');
      expect(sent.at(-1)?.path).toBe('/v2/groups/books/messages');
      expect(runtime.services.communication.listInbox()).toHaveLength(8);
      expect(sent).toHaveLength(7);
      expect(runtime.services.communication.listOutbox().every(record => record.state === 'delivered' &&
        record.transportReceipt?.provider === 'qqbot')).toBe(true);
    } finally { await http.close(); await runtime.api.close(); await gateway?.close(); await rm(root, { recursive: true, force: true }); }
  }, 25_000);
});
