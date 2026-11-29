import { createHash, randomUUID } from 'node:crypto';
import type { FeedbackSink } from '../kernel/shared/feedback.js';
import {
  CommunicationTransportError,
  httpTransportFailure,
  transportFailure,
  type CommunicationDeliveryFailure,
  type CommunicationFailure,
} from './failures.js';
export { CommunicationTransportError } from './failures.js';
const unconfirmedImSend = (code: string) => code === 'IM_SEND_UNCONFIRMED' || code === 'IM_PRIVATE_FILE_UNCONFIRMED';
export type {
  CommunicationFailureKind,
  CommunicationFailure,
  CommunicationDeliveryFailure,
} from './failures.js';

/** Business persistence is supplied by the Host; communication never owns Tasks. */
export interface DurableStore {
  get<T>(collection: string, id: string): T | undefined;
  /** Durable insertion order; updates retain their original position. */
  list<T>(collection: string): T[];
  put<T>(collection: string, id: string, value: T): void;
  delete(collection: string, id: string): void;
  transaction<T>(operation: () => T): T;
}

export interface Peer {
  id: string;
  kind: 'human' | 'agent';
  displayName?: string;
  /** Root URL of the authenticated peer Host, not a claimed identity in a message. */
  endpoint?: string;
  /** Registered by an inbound adapter; this address can only receive replies to a verified source. */
  replyOnly?: true;
}

export interface Channel {
  id: string;
  peerId: string;
  state: 'open' | 'closed';
  createdAt: string;
  closedAt?: string;
}

export interface MessageLocation {
  kind: 'direct' | 'group';
  id: string;
  topicId?: string;
}

export interface CommunicationMessage {
  id: string;
  senderPeerId: string;
  recipientPeerId: string;
  text: string;
  threadId: string;
  location: MessageLocation;
  targetPeerIds: string[];
  audiencePeerIds: string[];
  createdAt: string;
  replyTo?: string;
  correlationId?: string;
  /** Opaque upper-layer business data: delivery does not mean accepting this work. */
  collaboration?: Record<string, unknown>;
}

export interface InboxRecord {
  id: string;
  channelId: string;
  message: CommunicationMessage;
  state: 'received' | 'processed' | 'failed';
  receivedAt: string;
  processedAt?: string;
  /** Receipt remains valid; only application of this immutable payload has definitively failed. */
  failedAt?: string;
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
}

/** Only a trusted upper-layer validator may declare immutable payload failure. */
export class InvalidInboxPayloadError extends Error {
  constructor() {
    super('Invalid upper-layer message payload');
    this.name = 'InvalidInboxPayloadError';
  }
}

export interface OutboxRecord {
  id: string;
  channelId: string;
  message: CommunicationMessage;
  state: 'pending' | 'delivered' | 'cancelled' | 'failed';
  createdAt: string;
  deliveredAt?: string;
  transportReceipt?: DeliveryReceipt['transportReceipt'];
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
  /** Last failed attempt remains historical even if a later attempt succeeds. */
  lastFailure?: CommunicationDeliveryFailure;
  /** Consecutive actual retryable transport failures, excluding preflight and queue waits. */
  retryableFailures?: number;
  /** Retry public feedback independently after the source delivery fact has already committed. */
  feedbackPending?: 'failure' | 'resolved';
  /** Bounded ordering may let later work proceed; this is permission to try, not proof of delivery. */
  orderingBypasses?: Array<{ messageId: string; reason: 'blocked' | 'retry_limit'; at: string }>;
}

export interface DeliveryReceipt {
  messageId: string;
  status: 'received';
  duplicate: boolean;
  transportReceipt?: {
    provider: string; accountId: string; messageId: string;
    attachments?: Array<{ artifactId: string; fileId: string }>;
  };
}

export interface SendMessageInput {
  peerId: string;
  text: string;
  threadId?: string;
  location?: MessageLocation;
  targetPeerIds?: string[];
  audiencePeerIds?: string[];
  messageId?: string;
  replyTo?: string;
  correlationId?: string;
  collaboration?: Record<string, unknown>;
}

export type MessageTransport = (peer: Peer, message: CommunicationMessage) => Promise<DeliveryReceipt>;

export interface CommunicationOptions {
  store: DurableStore;
  selfPeerId: string;
  resolveToken?: (peerId: string) => string | undefined;
  onMessage?: (message: CommunicationMessage, record: InboxRecord) => Promise<void>;
  transport?: MessageTransport;
  transportFor?: (peer: Peer, message: CommunicationMessage) => MessageTransport | undefined;
  /** Upper-layer disclosure authorization is checked again at each actual transport attempt. */
  /** Returning false leaves this message queued until its business delivery is allowed. */
  beforeSend?: (message: CommunicationMessage) => void | false;
  now?: () => number;
  timeoutMs?: number;
  feedback?: FeedbackSink;
}

const PEERS = 'communication.peers';
const CHANNELS = 'communication.channels';
const INBOX = 'communication.inbox';
const OUTBOX = 'communication.outbox';
export const isFeedbackMessage = (message: CommunicationMessage): boolean =>
  message.id.startsWith('feedback:') && message.collaboration?.type === 'feedback';
export type OutboxLane = 'all' | 'normal' | 'feedback';
const feedbackKey = (direction: 'inbox' | 'outbox', message: CommunicationMessage): string =>
  `com:${direction}:${createHash('sha256')
    .update(message.senderPeerId + '\0' + message.id)
    .digest('hex')
    .slice(0, 32)}`;

const requiredString = (value: unknown, name: string, maximum = 2_000): string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum) {
    throw new Error(`Invalid ${name}`);
  }
  return value;
};

const strings = (value: unknown, name: string): string[] => {
  if (
    !Array.isArray(value) ||
    value.length > 100 ||
    value.some((entry) => typeof entry !== 'string' || !entry || entry.length > 500)
  ) {
    throw new Error(`Invalid ${name}`);
  }
  return [...new Set(value as string[])];
};

export function parseMessage(raw: unknown): CommunicationMessage {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid message');
  const value = raw as Record<string, unknown>;
  const location = value.location as Record<string, unknown> | undefined;
  if (!location || (location.kind !== 'direct' && location.kind !== 'group'))
    throw new Error('Invalid location');
  const result: CommunicationMessage = {
    id: requiredString(value.id, 'message id', 500),
    senderPeerId: requiredString(value.senderPeerId, 'sender', 500),
    recipientPeerId: requiredString(value.recipientPeerId, 'recipient', 500),
    text: requiredString(value.text, 'message text', 200_000),
    threadId: requiredString(value.threadId, 'thread', 500),
    location: { kind: location.kind, id: requiredString(location.id, 'location id', 500) },
    targetPeerIds: strings(value.targetPeerIds, 'target peers'),
    audiencePeerIds: strings(value.audiencePeerIds, 'audience peers'),
    createdAt: requiredString(value.createdAt, 'created time', 100),
  };
  if (Number.isNaN(Date.parse(result.createdAt))) throw new Error('Invalid created time');
  if (location.topicId !== undefined)
    result.location.topicId = requiredString(location.topicId, 'topic', 500);
  for (const key of ['replyTo', 'correlationId'] as const) {
    if (value[key] !== undefined) result[key] = requiredString(value[key], key, 500);
  }
  if (value.collaboration !== undefined) {
    if (!value.collaboration || typeof value.collaboration !== 'object' || Array.isArray(value.collaboration))
      throw new Error('Invalid collaboration data');
    result.collaboration = value.collaboration as Record<string, unknown>;
  }
  return result;
}

/** Durable bidirectional messages. Task acceptance is deliberately an upper-layer decision. */
export class CommunicationService {
  private readonly now: () => number;
  private readonly store: DurableStore;
  private readonly transport: MessageTransport;
  private processingInbox = false;
  private readonly sendingOutboxGroups = new Map<string, Promise<number>>();
  private handler: CommunicationOptions['onMessage'];

  constructor(private readonly options: CommunicationOptions) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.handler = options.onMessage;
    this.transport = options.transport ?? ((peer, message) => this.httpSend(peer, message));
    requiredString(options.selfPeerId, 'self peer id', 500);
  }

  setHandler(handler: NonNullable<CommunicationOptions['onMessage']>): void {
    this.handler = handler;
  }

  registerPeer(peer: Peer): Peer {
    requiredString(peer.id, 'peer id', 500);
    if (peer.id === this.options.selfPeerId) throw new Error('Cannot register self as a remote peer');
    if (peer.kind !== 'human' && peer.kind !== 'agent') throw new Error('Invalid peer kind');
    if (peer.endpoint) {
      const url = new URL(peer.endpoint);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new Error('Invalid peer endpoint');
    }
    this.store.put(PEERS, peer.id, peer);
    this.retryBlockedPeer(peer.id);
    return peer;
  }

  listPeers(): Peer[] {
    return this.store.list<Peer>(PEERS);
  }
  getPeer(id: string): Peer | undefined {
    return this.store.get<Peer>(PEERS, id);
  }
  listChannels(): Channel[] {
    return this.store.list<Channel>(CHANNELS);
  }
  listInbox(): InboxRecord[] {
    return this.store.list<InboxRecord>(INBOX);
  }
  getIncomingMessage(senderPeerId: string, messageId: string): CommunicationMessage | undefined {
    return this.store.get<InboxRecord>(INBOX, JSON.stringify([senderPeerId, messageId]))?.message;
  }
  listOutbox(): OutboxRecord[] {
    return this.store.list<OutboxRecord>(OUTBOX);
  }
  cancelPending(messageId: string): void {
    const record = this.store.get<OutboxRecord>(OUTBOX, messageId);
    if (record?.state === 'pending')
      this.store.put<OutboxRecord>(OUTBOX, messageId, {
        ...record,
        state: 'cancelled',
        lastError: 'Cancelled by the upper layer before delivery',
        feedbackPending:
          this.options.feedback &&
          !isFeedbackMessage(record.message) &&
          (record.lastFailure || record.feedbackPending)
            ? 'resolved'
            : undefined,
      });
    this.syncOutboundFeedbackRecord(messageId);
  }
  /** Re-attempt a still-pending message after configuration/permission repair; never revives a terminal send. */
  retryPending(messageId: string): boolean {
    const record = this.store.get<OutboxRecord>(OUTBOX, messageId);
    if (!record || record.state !== 'pending') return false;
    this.store.put<OutboxRecord>(OUTBOX, messageId, { ...record, nextAttemptAt: this.now() });
    return true;
  }
  private retryBlockedPeer(peerId: string): void {
    this.store.transaction(() => {
      for (const record of this.listOutbox())
        if (
          record.message.recipientPeerId === peerId &&
          record.state === 'pending' &&
          record.lastFailure?.kind === 'blocked'
        )
          this.retryPending(record.id);
    });
  }
  getMessage(id: string): CommunicationMessage | undefined {
    return (
      this.listInbox().find((entry) => entry.message.id === id)?.message ??
      this.getOutgoingMessage(id)
    );
  }
  getOutgoingMessage(id: string): CommunicationMessage | undefined {
    return this.store.get<OutboxRecord>(OUTBOX, id)?.message;
  }

  openChannel(peerId: string): Channel {
    if (!this.store.get<Peer>(PEERS, peerId)) throw new Error('Unknown peer');
    return this.store.transaction(() => {
      const existing = this.listChannels().find((channel) => channel.peerId === peerId);
      if (existing) {
        if (existing.state === 'closed') {
          const reopened: Channel = { id: existing.id, peerId, state: 'open', createdAt: existing.createdAt };
          this.store.put(CHANNELS, reopened.id, reopened);
          this.retryBlockedPeer(peerId);
          return reopened;
        }
        return existing;
      }
      const channel: Channel = { id: randomUUID(), peerId, state: 'open', createdAt: this.timestamp() };
      this.store.put(CHANNELS, channel.id, channel);
      return channel;
    });
  }

  closeChannel(peerId: string): void {
    const channel = this.listChannels().find((entry) => entry.peerId === peerId);
    if (channel)
      this.store.put(CHANNELS, channel.id, { ...channel, state: 'closed', closedAt: this.timestamp() });
  }

  receive(raw: unknown, authenticatedPeerId: string): DeliveryReceipt {
    const message = parseMessage(raw);
    if (message.senderPeerId !== authenticatedPeerId)
      throw new Error('Sender identity does not match authenticated peer');
    if (message.recipientPeerId !== this.options.selfPeerId)
      throw new Error('Message is addressed to another Agent');
    const peer = this.store.get<Peer>(PEERS, authenticatedPeerId);
    if (!peer) throw new Error('Unknown authenticated peer');
    // Composite inbox key: unrelated senders may choose the same remote message id.
    const key = JSON.stringify([authenticatedPeerId, message.id]);
    return this.store.transaction(() => {
      const existing = this.store.get<InboxRecord>(INBOX, key);
      if (existing) {
        if (JSON.stringify(existing.message) !== JSON.stringify(message))
          throw new Error('Message id reused with different content');
        return { messageId: message.id, status: 'received', duplicate: true };
      }
      const channel = this.openChannel(authenticatedPeerId);
      const record: InboxRecord = {
        id: key,
        channelId: channel.id,
        message,
        state: 'received',
        receivedAt: this.timestamp(),
        attempts: 0,
        nextAttemptAt: this.now(),
      };
      this.store.put(INBOX, key, record);
      return { messageId: message.id, status: 'received', duplicate: false };
    });
  }

  send(input: SendMessageInput): CommunicationMessage {
    const channel = this.openChannel(input.peerId);
    const prior = input.messageId
      ? this.store.get<OutboxRecord>(OUTBOX, input.messageId)?.message
      : undefined;
    const message = parseMessage({
      id: input.messageId ?? randomUUID(),
      senderPeerId: this.options.selfPeerId,
      recipientPeerId: input.peerId,
      text: input.text,
      threadId: input.threadId ?? prior?.threadId ?? randomUUID(),
      location: input.location ??
        prior?.location ?? { kind: 'direct', id: [this.options.selfPeerId, input.peerId].sort().join(':') },
      targetPeerIds: input.targetPeerIds ?? prior?.targetPeerIds ?? [input.peerId],
      audiencePeerIds: input.audiencePeerIds ??
        prior?.audiencePeerIds ?? [this.options.selfPeerId, input.peerId],
      createdAt: prior?.createdAt ?? this.timestamp(),
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      ...(input.collaboration ? { collaboration: input.collaboration } : {}),
    });
    return this.store.transaction(() => {
      const existing = this.store.get<OutboxRecord>(OUTBOX, message.id);
      if (existing) {
        const { createdAt: _newTime, ...newContent } = message;
        const { createdAt: _oldTime, ...oldContent } = existing.message;
        if (JSON.stringify(newContent) !== JSON.stringify(oldContent))
          throw new Error('Message id reused with different content');
        return existing.message;
      }
      this.store.put<OutboxRecord>(OUTBOX, message.id, {
        id: message.id,
        channelId: channel.id,
        message,
        state: 'pending',
        createdAt: message.createdAt,
        attempts: 0,
        nextAttemptAt: this.now(),
      });
      return message;
    });
  }

  async processInbox(): Promise<number> {
    if (this.processingInbox || !this.handler) return 0;
    this.processingInbox = true;
    let processed = 0;
    try {
      for (const entry of this.listInbox().filter(
        (record) => record.state === 'received' && record.nextAttemptAt <= this.now(),
      )) {
        try {
          await this.handler(entry.message, entry);
          this.store.transaction(() => {
            this.store.put<InboxRecord>(INBOX, entry.id, {
              ...entry,
              state: 'processed',
              processedAt: this.timestamp(),
              attempts: entry.attempts + 1,
              lastError: undefined,
            });
            this.options.feedback?.resolve(feedbackKey('inbox', entry.message), '已收到的信息已恢复处理。');
          });
          processed++;
        } catch (error) {
          // Do not persist arbitrary thrown messages: HTTP/auth errors can contain secrets.
          const invalid = error instanceof InvalidInboxPayloadError;
          // Malformed legacy feedback can lack its prefix. It still must not trigger a network echo.
          const feedbackInput = entry.message.collaboration?.type === 'feedback';
          this.store.transaction(() => {
            this.store.put<InboxRecord>(INBOX, entry.id, {
              ...entry,
              state: invalid ? 'failed' : 'received',
              ...(invalid ? { failedAt: this.timestamp() } : {}),
              attempts: entry.attempts + 1,
              nextAttemptAt: invalid ? entry.nextAttemptAt : this.now() + this.delay(entry.attempts),
              lastError: invalid
                ? 'Upper-layer message payload is invalid; automatic retry stopped'
                : 'Upper-layer processing failed; retry pending',
            });
            this.options.feedback?.report({
              key: feedbackKey('inbox', entry.message),
              source: 'COM',
              code: invalid ? 'COM_INBOX_PROCESSING_FAILED' : 'COM_INBOX_PROCESSING_RETRY',
              state: invalid ? 'failed' : 'retrying',
              severity: invalid ? 'error' : 'warning',
              operationId: entry.id,
              informationId: entry.message.id,
              peerId: entry.message.senderPeerId,
              audience: feedbackInput ? 'owner' : 'both',
              requiresAction: invalid,
              message: invalid
                ? '已收到的消息格式无法处理，已停止自动重试。'
                : '消息已可靠收到，但上层处理暂未完成。',
              impact: invalid
                ? '原消息和收信事实已保留；这条消息没有成功应用，也没有因此生成工作。'
                : '传输回执只表示已收信，尚不能确认请求已安排执行。',
              next: invalid
                ? '请检查发送方协议或版本，由发送方使用新的消息标识提交修正内容。'
                : '系统正在重试，无需重复发送相同消息。',
            });
          });
        }
      }
    } finally {
      this.processingInbox = false;
    }
    return processed;
  }

  async flushOutbox(lane: OutboxLane = 'all'): Promise<number> {
    // A terminal send can still owe a public failure/recovery notice. Never resend its business payload for that notice.
    for (const record of this.listOutbox())
      if (
        record.feedbackPending &&
        (lane === 'all' || isFeedbackMessage(record.message) === (lane === 'feedback'))
      )
        this.syncOutboundFeedbackRecord(record.id);
    const groups = [
      ...new Set(
        this.listOutbox()
          .filter(
            (record) =>
              record.state === 'pending' &&
              record.nextAttemptAt <= this.now() &&
              (lane === 'all' || isFeedbackMessage(record.message) === (lane === 'feedback')),
          )
          .map((record) => this.outboxGroupKey(record)),
      ),
    ];
    let next = 0;
    let delivered = 0;
    await Promise.all(
      Array.from({ length: Math.min(4 - this.sendingOutboxGroups.size, groups.length) }, async () => {
        while (next < groups.length) {
          const key = groups[next++]!;
          if (this.sendingOutboxGroups.has(key)) continue;
          if (this.sendingOutboxGroups.size >= 4) return;
          // Claim before entering transport: another flush may start independent work, but never this group twice.
          const sending = Promise.resolve()
            .then(() => this.flushOutboxGroup(key))
            .finally(() => {
              this.sendingOutboxGroups.delete(key);
            });
          this.sendingOutboxGroups.set(key, sending);
          const count = await sending;
          delivered += count;
        }
      }),
    );
    return delivered;
  }

  /** Stop producers first; await the real transport outcomes and durable receipts before closing persistence. */
  async drainOutbox(): Promise<void> {
    let failure: unknown;
    while (this.sendingOutboxGroups.size) {
      const outcomes = await Promise.allSettled([...this.sendingOutboxGroups.values()]);
      for (const outcome of outcomes) if (outcome.status === 'rejected') failure ??= outcome.reason;
    }
    if (failure !== undefined) throw failure;
  }

  private outboxGroupKey(record: OutboxRecord): string {
    const ordering = this.orderingKey(record.message);
    return ordering ? `ordered:${ordering}` : `message:${record.id}`;
  }

  private async flushOutboxGroup(key: string): Promise<number> {
    const attempted = new Set<string>();
    let delivered = 0;
    while (true) {
      // Re-read after every send so a successor queued during transport stays behind this group's in-flight message.
      const entry = this.listOutbox().find(
        (record) =>
          record.state === 'pending' &&
          record.nextAttemptAt <= this.now() &&
          !attempted.has(record.id) &&
          this.outboxGroupKey(record) === key,
      );
      if (!entry) return delivered;
      attempted.add(entry.id);
      const ordering = this.outboundOrder(entry);
      if (ordering.wait) continue;
      const channel = this.store.get<Channel>(CHANNELS, entry.channelId);
      const peer = this.store.get<Peer>(PEERS, entry.message.recipientPeerId);
      if (!channel || channel.state === 'closed' || !peer) {
        this.outboundFailed(
          entry.id,
          {
            kind: 'blocked',
            code: !peer ? 'COM_RECIPIENT_UNAVAILABLE' : 'COM_CHANNEL_UNAVAILABLE',
          },
          'configuration',
        );
        continue;
      }
      try {
        if (this.options.beforeSend?.(entry.message) === false) continue;
      } catch (error) {
        // Authorization/data freshness is not proof of permanent transport failure.
        this.outboundFailed(
          entry.id,
          {
            kind: 'blocked',
            code: error instanceof CommunicationTransportError ? error.code : 'OUTBOUND_PREFLIGHT_BLOCKED',
          },
          'preflight',
        );
        continue;
      }
      if (this.store.get<OutboxRecord>(OUTBOX, entry.id)?.state !== 'pending') continue;
      this.recordOrderingBypasses(entry.id, ordering.bypasses);
      try {
        const send = this.options.transportFor?.(peer, entry.message) ?? this.transport;
        const receipt = await send(peer, entry.message);
        if (receipt.messageId !== entry.message.id || receipt.status !== 'received')
          throw new CommunicationTransportError({
            kind: 'retryable',
            code: 'INVALID_DELIVERY_RECEIPT',
          });
        const current = this.store.get<OutboxRecord>(OUTBOX, entry.id) ?? entry;
        // Cancellation can withdraw intent, but it cannot erase a receipt from an already in-flight send.
        this.store.put<OutboxRecord>(OUTBOX, entry.id, {
          ...current,
          state: 'delivered',
          deliveredAt: this.timestamp(),
          ...(receipt.transportReceipt && { transportReceipt: receipt.transportReceipt }),
          attempts: current.attempts + 1,
          lastError: undefined,
          feedbackPending:
            this.options.feedback && !isFeedbackMessage(entry.message) ? 'resolved' : undefined,
        });
        delivered++;
        this.syncOutboundFeedbackRecord(entry.id);
      } catch (error) {
        this.outboundFailed(entry.id, transportFailure(error), 'transport');
      }
    }
  }

  private orderingKey(message: CommunicationMessage): string | undefined {
    if (isFeedbackMessage(message) || !message.correlationId) return undefined;
    return JSON.stringify([
      message.correlationId,
      message.recipientPeerId,
      message.location.kind,
      message.location.id,
      message.location.topicId ?? '',
      message.threadId,
    ]);
  }
  private outboundOrder(entry: OutboxRecord): {
    wait: boolean;
    bypasses: Array<{ messageId: string; reason: 'blocked' | 'retry_limit' }>;
  } {
    const key = this.orderingKey(entry.message);
    const bypasses: Array<{ messageId: string; reason: 'blocked' | 'retry_limit' }> = [];
    if (!key) return { wait: false, bypasses };
    // Both durable Host repositories preserve insertion order, including after restart.
    for (const prior of this.listOutbox()) {
      if (prior.id === entry.id) break;
      if (prior.state !== 'pending' || this.orderingKey(prior.message) !== key) continue;
      if (prior.lastFailure?.kind === 'blocked') bypasses.push({ messageId: prior.id, reason: 'blocked' });
      else if ((prior.retryableFailures ?? 0) >= 3)
        bypasses.push({ messageId: prior.id, reason: 'retry_limit' });
      else return { wait: true, bypasses: [] };
    }
    return { wait: false, bypasses };
  }
  private recordOrderingBypasses(
    messageId: string,
    bypasses: Array<{ messageId: string; reason: 'blocked' | 'retry_limit' }>,
  ): void {
    if (!bypasses.length) return;
    const record = this.store.get<OutboxRecord>(OUTBOX, messageId);
    if (!record || record.state !== 'pending') return;
    const previous = record.orderingBypasses ?? [];
    const added = bypasses.filter(
      (next) => !previous.some((old) => old.messageId === next.messageId && old.reason === next.reason),
    );
    if (added.length)
      this.store.put<OutboxRecord>(OUTBOX, messageId, {
        ...record,
        orderingBypasses: [...previous, ...added.map((item) => ({ ...item, at: this.timestamp() }))],
      });
  }
  private outboundFailed(
    messageId: string,
    failure: CommunicationFailure,
    stage: CommunicationDeliveryFailure['stage'],
  ): void {
    const record = this.store.get<OutboxRecord>(OUTBOX, messageId);
    if (!record || record.state !== 'pending') return;
    const retryable = failure.kind === 'retryable',
      permanent = failure.kind === 'permanent';
    this.store.put<OutboxRecord>(OUTBOX, messageId, {
      ...record,
      state: permanent ? 'failed' : 'pending',
      attempts: record.attempts + 1,
      retryableFailures: retryable && stage === 'transport' ? (record.retryableFailures ?? 0) + 1 : 0,
      lastFailure: { ...failure, stage, at: this.timestamp() },
      nextAttemptAt: unconfirmedImSend(failure.code)
        ? Number.MAX_SAFE_INTEGER
        : this.now() + (retryable ? this.delay(record.retryableFailures ?? 0) : 60_000),
      lastError: `Delivery ${failure.kind}: ${failure.code}`,
      feedbackPending: this.options.feedback && !isFeedbackMessage(record.message) ? 'failure' : undefined,
    });
    this.syncOutboundFeedbackRecord(messageId);
  }
  private syncOutboundFeedbackRecord(messageId: string): void {
    const sink = this.options.feedback;
    const record = this.store.get<OutboxRecord>(OUTBOX, messageId);
    if (!sink || !record?.feedbackPending || isFeedbackMessage(record.message)) return;
    try {
      const key = feedbackKey('outbox', record.message);
      if (record.feedbackPending === 'failure' && !['delivered', 'cancelled'].includes(record.state))
        this.reportOutboundFailure(record);
      else {
        // If every failure callback failed before persistence, retain that history in the same incident before resolving it.
        // An already-resolved incident must not be reopened when only clearing this marker was interrupted.
        if (record.lastFailure && sink.current && sink.current(key) === undefined)
          this.reportOutboundFailure(record);
        sink.resolve(
          key,
          record.state === 'cancelled'
            ? '这条消息的发送已撤销；撤销不表示对方收到，也不能撤回已发生的在途发送。'
            : record.transportReceipt
              ? '通信渠道已返回发送成功，收件人是否已读或接单仍以实际证据为准。'
              : '对方已确认收到这条消息；业务接单和完成仍以实际回复为准。',
        );
      }
      const latest = this.store.get<OutboxRecord>(OUTBOX, messageId);
      if (
        latest?.feedbackPending === record.feedbackPending &&
        latest.state === record.state &&
        latest.lastFailure?.at === record.lastFailure?.at
      )
        this.store.put<OutboxRecord>(OUTBOX, messageId, { ...latest, feedbackPending: undefined });
    } catch {
      // The source fact and marker remain durable. Callback recovery must not replay the actual transport.
    }
  }
  private reportOutboundFailure(record: OutboxRecord): void {
    const failure = record.lastFailure;
    if (!failure) return;
    const retryable = failure.kind === 'retryable',
      permanent = failure.kind === 'permanent';
    this.options.feedback!.report({
      key: feedbackKey('outbox', record.message),
      source: 'COM',
      code:
        failure.stage === 'configuration'
          ? failure.code
          : permanent
            ? 'COM_OUTBOX_DELIVERY_FAILED'
            : retryable
              ? 'COM_OUTBOX_DELIVERY_RETRY'
              : 'COM_OUTBOX_DELIVERY_BLOCKED',
      state: permanent ? 'failed' : retryable ? 'retrying' : 'waiting',
      severity: permanent ? 'error' : 'warning',
      requiresAction: !retryable,
      audience: 'owner',
      operationId: record.id,
      informationId: record.message.id,
      peerId: record.message.recipientPeerId,
      message: failure.code === 'IM_PRIVATE_FILE_UNCONFIRMED'
        ? 'QQ 已确认接收正文，附件发送结果不明，已停止自动重发。'
        : failure.code.startsWith('IM_PRIVATE_FILE_')
        ? 'QQ 已确认接收正文，附件尚未全部发送成功。'
        : failure.code === 'IM_SEND_UNCONFIRMED'
        ? '私聊发送已尝试，未取得可核对的渠道回执，已停止自动重发。'
        : permanent
        ? '一条对外消息已被确认无法送达，已停止自动重试。'
        : retryable
          ? '一条对外消息暂未取得收信回执，已保留并安排重试。'
          : '一条对外消息因当前连接、配置或发送许可受阻，尚未送达。',
      impact: '消息递送与任务执行分开记录，不能视为对方已收到或接单。',
      next: unconfirmedImSend(failure.code)
        ? '请在助手账号的原私聊核对发送记录，再决定是否补发。'
        : permanent
        ? '请核对接收目标并明确后续安排；原消息和失败原因会保留。'
        : retryable
          ? '系统会按原消息标识核对和重试，恢复后更新递送状态。'
          : '请修复当前配置或许可；系统会低频核对恢复，也可明确重试原消息。',
    });
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }
  private delay(attempt: number): number {
    return Math.min(60_000, 500 * 2 ** Math.min(attempt, 7));
  }

  private async httpSend(peer: Peer, message: CommunicationMessage): Promise<DeliveryReceipt> {
    if (!peer.endpoint)
      throw new CommunicationTransportError({ kind: 'blocked', code: 'PEER_ENDPOINT_MISSING' });
    const token = this.options.resolveToken?.(peer.id);
    if (!token) throw new CommunicationTransportError({ kind: 'blocked', code: 'PEER_CREDENTIAL_MISSING' });
    const response = await fetch(`${peer.endpoint.replace(/\/$/, '')}/v1/peer/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      redirect: 'error',
    });
    if (!response.ok) throw httpTransportFailure(response.status);
    const { messageId, status, duplicate } = (await response.json()) as DeliveryReceipt;
    return { messageId, status, duplicate };
  }
}
