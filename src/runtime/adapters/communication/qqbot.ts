import {
  gatewayPath, GatewayError, signValidationResponse, verifyWebhookSignature, type SessionPersistencePort,
} from '@tencent-connect/qqbot-nodejs/protocol';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CommunicationTransportError } from '../../../communication/index.js';
import type { DirectDestination, DirectTransport, IncomingDirectMessage, ReceiveDirectMessage } from './direct-im.js';
import { runQqBotGateway } from './qqbot-gateway.js';

const apiOrigin = 'https://api.bot.qq.com';
const openId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const callbackEnvelope = z.object({ op: z.number().int(), t: z.string().optional(), d: z.unknown() });
const validationChallenge = z.object({ event_ts: z.string().regex(/^\d{1,16}$/),
  plain_token: z.string().regex(/^[A-Za-z0-9_+=/.-]{1,256}$/) });
const QQMessage = z.object({
  id: z.string().min(1), timestamp: z.string().datetime({ offset: true }), content: z.string().optional(),
  author: z.object({
    user_openid: openId.optional(), member_openid: openId.optional(), bot: z.boolean().optional(),
    member_nickname: z.string().optional(), username: z.string().optional(),
  }),
  group_openid: openId.optional(),
  mentions: z.array(z.object({ is_you: z.boolean().optional(), member_openid: openId.optional(), scope: z.string().optional() })).optional(),
  message_scene: z.object({ ext: z.array(z.string()).optional() }).optional(),
  attachments: z.array(z.object({ filename: z.string().optional() })).optional(),
});
const eventTypes = new Set(['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE']);
const friendEvent = z.object({ openid: openId, timestamp: z.number().int().nonnegative().max(253402300799) });
const fail = (kind: 'retryable' | 'permanent' | 'blocked', code: string) => new CommunicationTransportError({ kind, code });

function incoming(eventType: string, data: unknown, appId: string): IncomingDirectMessage | undefined {
  const message = QQMessage.parse(data);
  if (message.author.bot) return;
  const group = eventType !== 'C2C_MESSAGE_CREATE';
  const contactId = openId.parse(group ? message.author.member_openid : message.author.user_openid);
  const conversationId = group ? openId.parse(message.group_openid) : contactId;
  const mentionedIds = new Set<string>();
  if (eventType === 'GROUP_AT_MESSAGE_CREATE') mentionedIds.add(appId);
  for (const mention of message.mentions ?? []) {
    if (mention.is_you) mentionedIds.add(appId);
    else if (mention.scope !== 'all' && mention.member_openid) mentionedIds.add(mention.member_openid);
  }
  let content = message.content?.trim() ?? '';
  const selfMention = message.mentions?.find(mention => mention.is_you)?.member_openid;
  if (selfMention && content.startsWith('<@' + selfMention + '>'))
    content = content.slice(selfMention.length + 3).trimStart();
  const sceneValue = (name: string) => message.message_scene?.ext?.find(field => field.startsWith(name + '='))?.slice(name.length + 1);
  const replyTo = sceneValue('ref_msg_idx');
  const text = [content, ...(message.attachments ?? []).map(file =>
    file.filename ? '[附件 ' + file.filename + ']' : '[附件]')].filter(Boolean).join('\n');
  if (!text && !replyTo && !mentionedIds.has(appId)) return;
  return {
    messageId: message.id, messageIndex: sceneValue('msg_idx'), replyTo,
    contactId, conversationId, text: text || (replyTo ? '[引用回复]' : '[提及助手]'), occurredAt: new Date(message.timestamp).toISOString(),
    ...(group && { group: { mentionedIds: [...mentionedIds], repliedToSelf: false,
      senderName: message.author.member_nickname || message.author.username } }),
  };
}

export class QqBotAdapter implements DirectTransport {
  private gateway?: { stop: AbortController; done: Promise<void> };
  private cachedToken?: { value: string; refreshAt: number };
  private refreshing?: Promise<string>;

  constructor(private readonly config: { appId: string; appSecret: string; transport?: 'webhook' | 'websocket' }, private readonly receive: ReceiveDirectMessage,
    private readonly friendship: (contactId: string, friend: boolean, at: string) => void) {
    if (!config.appSecret) throw new Error('QQ bot AppSecret is required');
  }

  start(session: SessionPersistencePort) {
    if (this.config.transport !== 'websocket' || this.gateway) return;
    const stop = new AbortController();
    const { appId, appSecret } = this.config;
    const done = runQqBotGateway({
      account: { accountId: appId, appId, clientSecret: appSecret },
      getAccessToken: () => this.token(),
      clearTokenCache: () => { this.cachedToken = undefined; },
      getGatewayUrl: async () => {
        const { url } = await this.request(gatewayPath(), undefined, false);
        if (typeof url !== 'string' || new URL(url).protocol !== 'wss:') throw fail('blocked', 'QQBOT_INVALID_GATEWAY');
        return url;
      },
    }, session, (type, data) => this.dispatch(type, data), stop.signal).catch(error => {
      console.error('QQ 官方机器人 WebSocket 已停止。', error instanceof GatewayError ? error.closeCode ?? error.code : '');
    }).finally(() => { this.gateway = undefined; });
    this.gateway = { stop, done };
  }

  async close() {
    this.gateway?.stop.abort();
    await this.gateway?.done;
  }

  private dispatch(type: string | undefined, data: unknown) {
    if (type === 'FRIEND_ADD' || type === 'FRIEND_DEL') {
      const event = friendEvent.safeParse(data);
      if (!event.success) return false;
      this.friendship(event.data.openid, type === 'FRIEND_ADD', new Date(event.data.timestamp * 1000).toISOString());
    } else if (type && eventTypes.has(type)) {
      let message;
      try { message = incoming(type, data, this.config.appId); }
      catch (error) { if (error instanceof z.ZodError) return false; throw error; }
      if (message) this.receive(message);
    }
    return true;
  }

  registerWebhook(server: FastifyInstance) {
    if (this.config.transport === 'websocket') return;
    server.register(async scope => {
      scope.removeContentTypeParser('application/json');
      scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
      scope.post<{ Body: Buffer }>('/v1/im/qqbot/webhook', async (request, reply) => {
        if (request.headers['x-bot-appid'] !== this.config.appId) return reply.code(401).send();
        if (!Buffer.isBuffer(request.body)) return reply.code(415).send();
        const signature = request.headers['x-signature-ed25519'];
        const timestamp = request.headers['x-signature-timestamp'];
        const signed = typeof signature === 'string' && /^[0-9a-f]{128}$/i.test(signature) &&
          typeof timestamp === 'string' && /^\d{1,16}$/.test(timestamp) &&
          verifyWebhookSignature({ body: request.body, timestamp, signature, botSecret: this.config.appSecret });
        if ((signature !== undefined || timestamp !== undefined) && !signed) return reply.code(401).send();
        let payload;
        try {
          payload = callbackEnvelope.parse(JSON.parse(request.body.toString('utf8')));
        } catch { return reply.code(400).send(); }
        if (payload.op === 13) {
          // 开放平台验证回调地址时也可能只带 AppID。只签发独立挑战串，避免签出可作为事件投递的 JSON。
          const challenge = validationChallenge.safeParse(payload.d);
          if (!challenge.success) return reply.code(400).send();
          const { event_ts, plain_token } = challenge.data;
          return signValidationResponse({ plainToken: plain_token, eventTs: event_ts, botSecret: this.config.appSecret });
        }
        if (!signed) return reply.code(401).send();
        if (payload.op === 1 && typeof payload.d === 'number') return { op: 11, d: payload.d };
        if (payload.op !== 0) return reply.code(400).send();
        try { if (!this.dispatch(payload.t, payload.d)) return reply.code(400).send(); }
        catch { return { op: 12, d: 1 }; }
        return { op: 12, d: 0 };
      });
    });
  }

  private token(): Promise<string> {
    if (this.cachedToken && this.cachedToken.refreshAt > Date.now()) return Promise.resolve(this.cachedToken.value);
    return this.refreshing ??= this.fetchToken().finally(() => { this.refreshing = undefined; });
  }

  private async fetchToken() {
    let response: Response;
    try {
      response = await fetch(apiOrigin + '/app/getAppAccessToken', {
        method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ appId: this.config.appId, clientSecret: this.config.appSecret }),
      });
    } catch { throw fail('retryable', 'QQBOT_TOKEN_UNAVAILABLE'); }
    if (!response.ok) throw fail(response.status === 429 || response.status >= 500 ? 'retryable' : 'blocked', 'QQBOT_TOKEN_HTTP_' + response.status);
    const body = await response.json().catch(() => undefined);
    if (typeof body?.code === 'number' && body.code) throw fail('blocked', 'QQBOT_TOKEN_API_' + body.code);
    const token = z.object({ access_token: z.string().min(1), expires_in: z.coerce.number().positive() }).safeParse(body);
    if (!token.success) throw fail('retryable', 'QQBOT_TOKEN_UNAVAILABLE');
    const lifetime = token.data.expires_in * 1_000;
    this.cachedToken = { value: token.data.access_token, refreshAt: Date.now() + lifetime - Math.min(lifetime / 2, 60_000) };
    return this.cachedToken.value;
  }

  private async request(path: string, payload: Record<string, unknown> | undefined, publishes: boolean) {
    for (let attempt = 0; ; attempt++) {
      const token = await this.token();
      let response: Response;
      try {
        response = await fetch(apiOrigin + path, {
          method: payload ? 'POST' : 'GET', headers: { 'content-type': 'application/json', authorization: 'QQBot ' + token },
          redirect: 'error', signal: AbortSignal.timeout(30_000), body: JSON.stringify(payload),
        });
      } catch { throw publishes ? fail('blocked', 'QQBOT_SEND_UNCONFIRMED') : fail('retryable', 'QQBOT_API_UNAVAILABLE'); }
      const body = await response.json().catch(() => undefined) as {
        code?: number; id?: string; url?: string; file_info?: string; ext_info?: {ref_idx?: string}; username?: string; allow_proactive_msg?: boolean;
      } | undefined;
      if (response.status === 401 && body?.code !== 40184001 && attempt === 0) {
        if (this.cachedToken?.value === token) this.cachedToken = undefined;
        continue;
      }
      if (response.status >= 500 || response.status === 408 || (response.ok && !body))
        throw publishes ? fail('blocked', 'QQBOT_SEND_UNCONFIRMED') : fail('retryable', 'QQBOT_API_UNAVAILABLE');
      if (!response.ok || body?.code) {
        const code = typeof body?.code === 'number' ? body.code : response.status;
        if (code === 304103 || code === 40034005) throw fail('permanent', 'QQBOT_REPLY_EXPIRED');
        throw fail(response.status === 429 ? 'retryable' : 'blocked', 'QQBOT_API_' + code);
      }
      return body!;
    }
  }

  async isPlatformFriend(contactId: string) {
    openId.parse(contactId);
    try {
      const info = await this.request('/v2/users/' + encodeURIComponent(contactId) + '/info', undefined, false);
      if (typeof info.username !== 'string' && typeof info.allow_proactive_msg !== 'boolean') throw fail('blocked', 'QQBOT_INVALID_USER_INFO');
      return true;
    } catch (error) {
      if (error instanceof CommunicationTransportError && error.code === 'QQBOT_API_40184001') return false;
      throw error;
    }
  }

  private conversation(destination: DirectDestination) {
    const group = destination.kind === 'group';
    if (!openId.safeParse(destination.conversationId).success || (!group && destination.contactId !== destination.conversationId))
      throw fail('permanent', 'QQBOT_INVALID_DESTINATION');
    return '/v2/' + (group ? 'groups/' : 'users/') + encodeURIComponent(destination.conversationId);
  }

  private async sendMessage(destination: DirectDestination, payload: Record<string, unknown>) {
    const receipt = await this.request(this.conversation(destination) + '/messages', {
      ...payload, ...(!destination.postToChat && { msg_id: destination.sourceMessageId, msg_seq: destination.replySequence ?? 1 }),
    }, true);
    if (typeof receipt.id !== 'string' || !receipt.id) throw fail('blocked', 'QQBOT_SEND_UNCONFIRMED');
    return { messageId: receipt.id, quoteId: receipt.ext_info?.ref_idx };
  }

  send(destination: DirectDestination, text: string) {
    return this.sendMessage(destination, { msg_type: 0, content: text });
  }

  async sendFile(destination: DirectDestination, name: string, bytes: Uint8Array) {
    if (bytes.byteLength > 5 * 1024 * 1024) throw fail('permanent', 'QQBOT_FILE_TOO_LARGE');
    const upload = await this.request(this.conversation(destination) + '/files', {
      file_type: 4, file_name: name, file_data: Buffer.from(bytes).toString('base64'), srv_send_msg: false,
    }, false);
    if (typeof upload.file_info !== 'string' || !upload.file_info) throw fail('retryable', 'QQBOT_UPLOAD_UNAVAILABLE');
    const receipt = await this.sendMessage(destination, { msg_type: 7, media: { file_info: upload.file_info } });
    return receipt.messageId;
  }
}
