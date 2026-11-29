import { createHash } from 'node:crypto';
import {
  Client,
  defaultHttpInstance,
  EventDispatcher,
  LoggerLevel,
  withTenantToken,
  WSClient,
  type HttpInstance,
  type HttpRequestOptions,
  type Logger,
} from '@larksuiteoapi/node-sdk';
import { CommunicationTransportError } from '../../../communication/failures.js';
import type { DirectDestination, DirectTransport, ReceiveDirectMessage } from './direct-im.js';

// SDK 错误对象可能携带应用密钥、访问令牌及私聊正文。
const logger: Logger = {
  error: (...details: unknown[]) => {
    const invalidAppId = details.flat().some(item =>
      typeof item === 'string' && item.startsWith('invalid appId:'));
    console.error(invalidAppId
      ? '飞书 SDK 拒绝了应用 ID，长连接未启动。请核对 X_AGENT_FEISHU_APP_ID。'
      : '飞书通信发生错误，请检查渠道连接状态与交付记录。');
  },
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
};

// SDK 内置的 Axios 实例通过响应拦截器直接返回业务正文。
const sdkHttp = defaultHttpInstance as unknown as HttpInstance;
const http: HttpInstance = {
  ...sdkHttp,
  request<Body, Result, Data>(options: HttpRequestOptions<Data>) {
    return sdkHttp.request<Body, Result, Data>({ ...options, timeout: 10_000 });
  },
  post<Body, Result, Data>(url: string, data?: Data, options?: HttpRequestOptions<Data>) {
    return sdkHttp.post<Body, Result, Data>(url, data, { ...options, timeout: 10_000 });
  },
};

function rejected(code?: number, status?: number) {
  if (status === 429 || code === 99991400 || code === 230020)
    return new CommunicationTransportError({ kind: 'retryable', code: 'FEISHU_RATE_LIMITED' });
  if (status === 401 || status === 403 || code === 99991672 || code === 99991663)
    return new CommunicationTransportError({ kind: 'blocked', code: 'FEISHU_PERMISSION_DENIED' });
  if (code && Number.isSafeInteger(code) && code > 0)
    return new CommunicationTransportError({ kind: 'blocked', code: 'FEISHU_API_' + code });
  return new CommunicationTransportError({ kind: 'blocked', code: 'FEISHU_SEND_UNCONFIRMED' });
}

export class FeishuDirectAdapter implements DirectTransport {
  private readonly client: Client;
  private readonly socket: WSClient;
  private readonly dispatcher: EventDispatcher;

  constructor(config: { appId: string; appSecret: string }, receive: ReceiveDirectMessage) {
    const options = { ...config, httpInstance: http, logger, loggerLevel: LoggerLevel.error };
    this.client = new Client(options);
    this.socket = new WSClient({ ...options, handshakeTimeoutMs: 10_000 });
    this.dispatcher = new EventDispatcher({ logger, loggerLevel: LoggerLevel.error }).register({
      'im.message.receive_v1': event => {
        if (event.app_id !== config.appId) throw new Error('FEISHU_APP_MISMATCH');
        const { message, sender } = event;
        if (message.chat_type !== 'p2p' || message.message_type !== 'text' || sender.sender_type !== 'user')
          return;
        const contactId = sender.sender_id?.open_id;
        const created = new Date(Number(message.create_time));
        if (!contactId || !message.chat_id || !/^om_[a-zA-Z0-9_-]+$/.test(message.message_id) ||
            !/^\d+$/.test(message.create_time) || !Number.isFinite(created.getTime()))
          throw new Error('FEISHU_INVALID_MESSAGE');
        let content;
        try {
          content = JSON.parse(message.content);
        } catch {
          throw new Error('FEISHU_INVALID_TEXT');
        }
        if (typeof content?.text !== 'string') throw new Error('FEISHU_INVALID_TEXT');
        if (!content.text.trim()) return;
        // 官方长连接等待处理函数返回后确认事件，存储异常必须传回 SDK。
        return receive({
          contactId, conversationId: message.chat_id, messageId: message.message_id,
          text: content.text, occurredAt: created.toISOString(),
          ...(message.parent_id && { replyTo: message.parent_id }),
        });
      },
    });
  }

  start() {
    return this.socket.start({ eventDispatcher: this.dispatcher });
  }

  status() {
    return this.socket.getConnectionStatus().state;
  }

  close() {
    this.socket.close({ force: true });
  }

  async send(destination: DirectDestination, text: string, deliveryId: string): Promise<string> {
    if (destination.postToChat
      ? destination.kind === 'group' || !/^oc_[a-zA-Z0-9_-]+$/.test(destination.conversationId)
      : !/^om_[a-zA-Z0-9_-]+$/.test(destination.sourceMessageId))
      throw new CommunicationTransportError({ kind: 'permanent', code: 'FEISHU_INVALID_REPLY_ROUTE' });
    // 按原消息回复，宿主恢复发送时复用同一 uuid（飞书对该值的去重有期限）。
    const uuid = createHash('sha256').update(deliveryId).digest('hex').slice(0, 32);
    let token: string;
    try {
      token = await this.client.tokenManager.getTenantAccessToken();
    } catch (cause) {
      const status = (cause as { response?: { status?: number } })?.response?.status;
      // 取令牌时尚未提交回复，可以重新尝试。
      const credentialsRejected = status === 401 || status === 403 ||
        (cause instanceof Error && cause.message.startsWith('failed to get tenant_access_token'));
      throw new CommunicationTransportError({
        kind: credentialsRejected ? 'blocked' : 'retryable',
        code: 'FEISHU_TOKEN_UNAVAILABLE',
      });
    }
    let response;
    try {
      const data = { msg_type: 'text', content: JSON.stringify({ text }), uuid };
      response = destination.postToChat
        ? await this.client.im.message.create({
            params: { receive_id_type: 'chat_id' },
            data: { ...data, receive_id: destination.conversationId },
          }, withTenantToken(token))
        : await this.client.im.message.reply({ path: { message_id: destination.sourceMessageId }, data }, withTenantToken(token));
    } catch (cause) {
      const error = cause as { response?: { status?: number; data?: { code?: number } } };
      throw rejected(error?.response?.data?.code, error?.response?.status);
    }
    if (response?.code !== 0) throw rejected(response?.code);
    if (!response.data?.message_id ||
        (response.data.chat_id !== undefined && response.data.chat_id !== destination.conversationId)) {
      throw rejected();
    }
    return response.data.message_id;
  }
}
