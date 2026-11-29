import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { CommunicationTransportError } from '../../../communication/index.js';
import type { DirectDestination, DirectTransport, IncomingDirectMessage, ReceiveDirectMessage } from './direct-im.js';

type Fields = Record<string, unknown>;
const fields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function messageId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string' && /^-?\d{1,20}$/.test(value)) return value;
}

function qqNumber(value: unknown): string | undefined {
  const id = messageId(value);
  if (id && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id))) return id;
}

function decodeCq(text: string): string {
  return text.replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&amp;', '&');
}

// Tokenize before unescaping. Text like &#91;CQ:at,qq=...&#93; must stay literal.
function cqSegments(message: string): unknown[] {
  const segments: unknown[] = [];
  let start = 0;
  for (const match of message.matchAll(/\[CQ:([a-zA-Z0-9_-]+)((?:,[^\[\]]*)?)\]/g)) {
    if (match.index > start)
      segments.push({ type: 'text', data: { text: decodeCq(message.slice(start, match.index)) } });
    const params: Fields = Object.create(null);
    for (const field of match[2].split(',').slice(1)) {
      const index = field.indexOf('=');
      if (index <= 0) continue;
      params[field.slice(0, index)] = decodeCq(field.slice(index + 1).replaceAll('&#44;', ','));
    }
    segments.push({ type: match[1], data: params });
    start = match.index + match[0].length;
  }
  if (start < message.length)
    segments.push({ type: 'text', data: { text: decodeCq(message.slice(start)) } });
  return segments;
}

const mediaLabels: Record<string, string> = {
  image: '图片', record: '语音', video: '视频', file: '文件', face: '表情',
  mface: '表情', forward: '合并转发', json: '卡片', xml: '卡片', share: '分享', location: '位置',
};

function messageContent(message: unknown, group: boolean) {
  const segments = typeof message === 'string' ? cqSegments(message) : message;
  if (!Array.isArray(segments)) return;
  let text = '';
  let replyTo: string | undefined;
  const mentionedIds = new Set<string>();
  for (const segment of segments) {
    if (!fields(segment) || typeof segment.type !== 'string' || !fields(segment.data)) return;
    if (segment.type === 'text' && typeof segment.data.text === 'string') text += segment.data.text;
    else if (segment.type === 'reply') {
      if (replyTo !== undefined) return;
      replyTo = messageId(segment.data.id);
      if (replyTo === undefined) return;
    } else if (group && segment.type === 'at') {
      const id = qqNumber(segment.data.qq);
      if (id) {
        mentionedIds.add(id);
        text += '@' + id;
      } else if (segment.data.qq === 'all') text += '@全体成员';
      else return;
    } else if (group && segment.type !== 'text') {
      text += '[' + (Object.hasOwn(mediaLabels, segment.type) ? mediaLabels[segment.type] : '消息附件') + ']';
    } else return;
  }
  if (group && !text.trim() && replyTo !== undefined) text = '[引用回复]';
  if (text.trim()) return { text, mentionedIds: [...mentionedIds], ...(replyTo === undefined ? {} : { replyTo }) };
}

const unconfirmed = () =>
  new CommunicationTransportError({ kind: 'blocked', code: 'ONEBOT_SEND_UNCONFIRMED' });
const digest = (value: string) => createHash('sha256').update(value).digest();

interface PendingAction {
  resolve(data: unknown): void;
  reject(error: CommunicationTransportError): void;
  lost(): void;
  timer: NodeJS.Timeout;
}

/** One authenticated reverse Universal connection owns the configured assistant QQ account. */
export class OneBotDirectAdapter implements DirectTransport {
  private readonly server = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
    perMessageDeflate: false,
  });
  private socket?: WebSocket;
  private online = false;
  private closed = false;
  private readonly pending = new Map<string, PendingAction>();
  private friendList?: { expires: number; result: Promise<Set<string> | undefined> };
  private readonly groupReceives = new Map<string, Promise<void>>();

  constructor(
    private readonly config: { selfId: string; token: string; timeoutMs?: number },
    private readonly receive: ReceiveDirectMessage,
    private readonly onConnected?: () => void,
    private readonly onReceiveError = () => console.error('QQ 收件未能保存，请检查 Host 的通信记录。'),
  ) {
    if (!qqNumber(config.selfId) || !config.token.trim())
      throw new Error('Invalid OneBot account configuration');
  }

  handleUpgrade(request: IncomingMessage, stream: Duplex, head: Buffer): void {
    const token = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization ?? '')?.[1];
    if (
      !token ||
      !timingSafeEqual(digest(token), digest(this.config.token)) ||
      request.headers['x-self-id'] !== this.config.selfId
    ) {
      stream.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    const role = request.headers['x-client-role'];
    if (this.closed || (role !== undefined && String(role).toLowerCase() !== 'universal')) {
      stream.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    this.server.handleUpgrade(request, stream, head, (socket) => this.connect(socket));
  }

  private connect(socket: WebSocket): void {
    this.disconnect();
    this.socket = socket;
    this.online = true;
    socket.on('message', (data, binary) => {
      if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
      let frame: unknown;
      try {
        if (!binary) frame = JSON.parse(data.toString());
      } catch {
        /* Reject invalid frames below. */
      }
      if (!fields(frame)) {
        socket.close(1008, 'Invalid OneBot frame');
        return;
      }
      if (!('post_type' in frame)) {
        this.actionResponse(frame);
        return;
      }
      if (String(frame.self_id) !== this.config.selfId) {
        socket.close(1008, 'Account mismatch');
        return;
      }
      if (frame.post_type === 'meta_event' && frame.meta_event_type === 'heartbeat' && fields(frame.status)) {
        if (typeof frame.status.online === 'boolean') {
          const wasOffline = !this.online;
          this.online = frame.status.online;
          if (!this.online) this.friendList = undefined;
          if (wasOffline && this.online) this.onConnected?.();
        }
        return;
      }
      if (frame.post_type === 'notice' && (frame.notice_type === 'friend_add' || frame.notice_type === 'friend_decrease')) {
        this.friendList = undefined;
        return;
      }
      if (frame.post_type !== 'message') return;
      const group = frame.message_type === 'group';
      // Anonymous posts may share a synthetic QQ number across different people.
      if (group ? frame.sub_type !== 'normal' || frame.anonymous :
          frame.message_type !== 'private' || frame.sub_type !== 'friend')
        return;
      const contactId = qqNumber(frame.user_id);
      const conversationId = group ? qqNumber(frame.group_id) : contactId;
      const id = messageId(frame.message_id);
      const content = messageContent(frame.message, group);
      if (!contactId || !conversationId || contactId === this.config.selfId || id === undefined || !content) return;
      if (
        typeof frame.time !== 'number' ||
        !Number.isSafeInteger(frame.time) ||
        frame.time < 0 ||
        frame.time > 8640000000000
      )
        return;
      const { mentionedIds, ...body } = content;
      const input: IncomingDirectMessage = {
        contactId, conversationId, messageId: id, occurredAt: new Date(frame.time * 1000).toISOString(), ...body,
      };
      const storageFailure = () => {
        this.onReceiveError();
        socket.close(1011, 'Message not stored');
      };
      if (group) {
        const sender = fields(frame.sender) ? frame.sender : undefined;
        const senderName = [sender?.card, sender?.nickname].find((name): name is string => typeof name === 'string' && !!name.trim());
        // A first mention in one group must be persisted before this sender's next ordinary post,
        // including posts in other groups. Unrelated senders and action responses stay independent.
        const previous = this.groupReceives.get(contactId) ?? Promise.resolve();
        const next = previous.then(async () => {
          const mentionedSelf = mentionedIds.includes(this.config.selfId);
          const repliedToSelf = !mentionedSelf && input.replyTo !== undefined && await this.quotedSelf(conversationId, input.replyTo);
          const isFriend = (await this.friends())?.has(contactId);
          this.receive({ ...input, group: {
            ...(isFriend !== undefined && { isFriend }), mentionedIds, repliedToSelf,
            ...(senderName ? { senderName } : {}),
          } });
        }).catch(storageFailure);
        this.groupReceives.set(contactId, next);
        void next.then(() => {
          if (this.groupReceives.get(contactId) === next) this.groupReceives.delete(contactId);
        });
      } else {
        try { this.receive(input); } catch { storageFailure(); }
      }
    });
    socket.on('error', () => socket.terminate());
    socket.once('close', () => {
      if (this.socket === socket) this.disconnect();
    });
    this.onConnected?.();
  }

  private actionResponse(frame: Fields): void {
    if (typeof frame.echo !== 'string') return;
    const action = this.takeAction(frame.echo);
    if (!action) return;
    if (frame.status === 'ok' && frame.retcode === 0) action.resolve(frame.data);
    // Bad parameters and unknown actions are rejected before execution. A generic action failure
    // can also mean that the QQ client timed out after sending.
    else if (frame.status === 'failed' && (frame.retcode === 1400 || frame.retcode === 1404))
      action.reject(new CommunicationTransportError({ kind: 'blocked', code: 'ONEBOT_ACTION_REJECTED' }));
    else action.lost();
  }

  private takeAction(echo: string): PendingAction | undefined {
    const action = this.pending.get(echo);
    if (action) {
      this.pending.delete(echo);
      clearTimeout(action.timer);
    }
    return action;
  }

  private async readFriends(): Promise<Set<string>> {
    const data = await this.action('get_friend_list', {}, 2_500);
    if (!Array.isArray(data)) throw new Error('Invalid friend list');
    const ids = new Set<string>();
    for (const entry of data) {
      const id = fields(entry) && qqNumber(entry.user_id);
      if (!id) throw new Error('Invalid QQ friend');
      ids.add(id);
    }
    return ids;
  }

  private friends(): Promise<Set<string> | undefined> {
    if (this.friendList && this.friendList.expires > Date.now()) return this.friendList.result;
    const result: Promise<Set<string> | undefined> = this.readFriends().catch(error => {
      // All senders waiting on this roster share the same retry. A replaced connection gets its own roster.
      if (this.friendList?.result !== result || !this.online) throw error;
      return this.readFriends();
    }).then(ids => this.friendList?.result === result ? ids : undefined).catch(() => {
      if (this.friendList?.result === result) this.friendList.expires = Date.now() + 5_000;
      console.warn('QQ 好友列表暂不可用；群消息仅按已建立的关系、明确提及或引用处理。');
      return undefined;
    });
    this.friendList = { expires: Date.now() + 60_000, result };
    return result;
  }

  private async quotedSelf(groupId: string, quotedId: string): Promise<boolean> {
    const data = await this.action('get_msg', { message_id: Number(quotedId) }, 2_500).catch(() => undefined);
    return fields(data) && data.message_type === 'group' && qqNumber(data.group_id) === groupId &&
      messageId(data.message_id) === quotedId && fields(data.sender) && qqNumber(data.sender.user_id) === this.config.selfId;
  }

  private async action(action: string, params: Fields, maxTimeoutMs = 15_000): Promise<unknown> {
    const socket = this.socket;
    if (!this.online || !socket || socket.readyState !== WebSocket.OPEN)
      throw new CommunicationTransportError({ kind: 'retryable', code: 'ONEBOT_OFFLINE' });
    const echo = randomUUID();
    const payload = JSON.stringify({ action, params, echo });
    return new Promise((resolve, reject) => {
      const lost = () => reject(action.startsWith('send_') || action === 'upload_private_file' ? unconfirmed() :
        new CommunicationTransportError({ kind: 'retryable', code: 'ONEBOT_QUERY_UNAVAILABLE' }));
      const failed = () => this.takeAction(echo)?.lost();
      const timer = setTimeout(failed, Math.min(this.config.timeoutMs ?? maxTimeoutMs, maxTimeoutMs)).unref();
      this.pending.set(echo, { resolve, reject, lost, timer });
      try {
        socket.send(payload, (error) => {
          if (error) failed();
        });
      } catch {
        failed();
      }
    });
  }

  async send(destination: DirectDestination, text: string, _deliveryId: string): Promise<string> {
    const group = destination.kind === 'group';
    const target = qqNumber(destination.conversationId);
    const original = messageId(destination.sourceMessageId);
    if (!target || (group ? original === undefined : target !== destination.contactId || target === this.config.selfId))
      throw new CommunicationTransportError({
        kind: 'permanent', code: group ? 'ONEBOT_INVALID_GROUP_DESTINATION' : 'ONEBOT_INVALID_PRIVATE_DESTINATION',
      });
    const body = { type: 'text', data: { text } };
    const data = group ? await this.action('send_group_msg', {
      group_id: Number(target), message: [{ type: 'reply', data: { id: original } }, body],
    }) : await this.action('send_private_msg', { user_id: Number(target), message: [body] });
    const remoteId = fields(data) ? messageId(data.message_id) : undefined;
    if (remoteId === undefined) throw unconfirmed();
    return remoteId;
  }

  async sendFile(destination: DirectDestination, name: string, bytes: Uint8Array): Promise<string> {
    const target = qqNumber(destination.conversationId);
    if (destination.kind === 'group' || !target || target !== destination.contactId || target === this.config.selfId)
      throw new CommunicationTransportError({ kind: 'permanent', code: 'ONEBOT_INVALID_PRIVATE_DESTINATION' });
    const data = await this.action('upload_private_file', {
      user_id: target, name, file: 'base64://' + Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
    }, 120_000);
    if (!fields(data) || typeof data.file_id !== 'string' || !data.file_id.trim()) throw unconfirmed();
    return data.file_id;
  }

  private disconnect(): void {
    this.online = false;
    this.friendList = undefined;
    const socket = this.socket;
    this.socket = undefined;
    for (const echo of this.pending.keys()) this.takeAction(echo)?.lost();
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.disconnect();
    this.server.close();
  }
}
