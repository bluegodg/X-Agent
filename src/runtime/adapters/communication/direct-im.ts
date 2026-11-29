import { createHash, randomUUID } from 'node:crypto';
import {
  CommunicationTransportError, type CommunicationMessage, type CommunicationService,
  type DeliveryReceipt, type MessageTransport,
} from '../../../communication/index.js';
import type { Entity, Identity, Repository, UnitOfWork } from '../../../kernel/shared/ports.js';
import type { WorkRelationship } from '../../../kernel/policy/index.js';
import { qqGroupLocationId, type QqGroupContext } from '../../shared/qq-group.js';

export type DirectProvider = 'feishu' | 'onebot';
export interface ImContactAccount {
  provider: DirectProvider;
  accountId: string;
  contactId: string;
}
type OwnerAccountBinding = ImContactAccount & { boundAt: string; bindingId: string };
export interface DirectDestination {
  kind?: 'direct' | 'group';
  contactId: string;
  conversationId: string;
  sourceMessageId: string;
  /** Recurring deliveries post a new message in the verified original private chat. */
  postToChat?: true;
}
export interface IncomingDirectMessage {
  contactId: string;
  messageId: string;
  conversationId: string;
  text: string;
  occurredAt: string;
  replyTo?: string;
  group?: {
    isFriend?: boolean;
    mentionedIds: string[];
    repliedToSelf: boolean;
    senderName?: string;
  };
}
export type ReceiveDirectMessage = (message: IncomingDirectMessage) => void;
export interface DirectTransport {
  send(destination: DirectDestination, text: string, deliveryId: string): Promise<string>;
  sendFile?(destination: DirectDestination, name: string, bytes: Uint8Array): Promise<string>;
}
export interface DirectReplyFile {
  id: string;
  name: string;
  read(): Promise<Uint8Array>;
}
type Address = DirectDestination & { provider: DirectProvider; accountId: string };
export type DirectRecord = Entity & (
  | { kind: 'source'; peerId: string; locationId: string; address: Address; replyTo?: string; group?: QqGroupContext; ownerBindingId?: string; contactBindingId?: string }
  | { kind: 'interaction'; peerId: string; firstSourceId: string; occurredAt: string }
  | ({ kind: 'owner-account' } & OwnerAccountBinding)
  | ({ kind: 'trusted-contact' } & ImContactAccount & { boundAt: string; bindingId: string })
  | { kind: 'attempt'; remoteId?: string }
  | { kind: 'sent'; localId: string }
);
const key = (prefix: string, ...fields: string[]) =>
  'im-' + prefix + ':' + createHash('sha256').update(JSON.stringify(fields)).digest('hex');
export function directPeerId(provider: DirectProvider, account: string, contact: string) {
  return ['im', provider, encodeURIComponent(account), encodeURIComponent(contact)].join(':');
}
export const isDirectPeer = (id: string) => /^im:(feishu|onebot):/.test(id);
const blocked = (code: string) => new CommunicationTransportError({ kind: 'blocked', code });

/** 将已核验的平台消息绑定到实际账号和原会话，供业务收件和原路回复。 */
export class DirectImRoutes {
  private readonly transports = new Map<string, DirectTransport>();
  constructor(
    private readonly records: Repository<DirectRecord>,
    private readonly transactions: UnitOfWork,
    private readonly identity: Identity,
    private readonly communication: CommunicationService,
    private readonly accept: (peerId: string, message: CommunicationMessage) => DeliveryReceipt,
    private readonly replyFiles?: (message: CommunicationMessage) => DirectReplyFile[],
    private readonly isCalendarPost?: (message: CommunicationMessage) => boolean,
  ) {}

  bind(provider: DirectProvider, accountId: string, transport: DirectTransport) {
    this.transports.set(key('account', provider, accountId), transport);
  }

  ownerAccount(provider: DirectProvider, accountId: string, contactId: string): OwnerAccountBinding | undefined {
    const row = this.records.get(key('owner-account', provider, accountId, contactId));
    return row?.kind === 'owner-account' ? row : undefined;
  }

  ownerAccounts() {
    const bindings: (ImContactAccount & { boundAt: string })[] = [];
    const sources = new Map<string, Extract<DirectRecord, { kind: 'source' }>>();
    for (const record of this.records.list()) {
      if (record.kind === 'owner-account') {
        const { provider, accountId, contactId, boundAt } = record;
        bindings.push({ provider, accountId, contactId, boundAt });
      } else if (record.kind === 'source' && !record.group) {
        sources.set(record.id, record);
      }
    }
    const contacts = new Map<string, ImContactAccount & { lastReceivedAt: string; lastText: string }>();
    for (const item of this.communication.listInbox()) {
      const source = sources.get(item.message.id);
      if (!source || item.message.location.id !== source.locationId ||
          item.message.senderPeerId !== (source.ownerBindingId ? this.identity.ownerId : source.peerId)) continue;
      const { provider, accountId, contactId } = source.address;
      const peerId = directPeerId(provider, accountId, contactId);
      const latest = contacts.get(peerId);
      if (!latest || item.receivedAt >= latest.lastReceivedAt) contacts.set(peerId, {
        provider, accountId, contactId, lastReceivedAt: item.receivedAt, lastText: item.message.text.slice(0, 64),
      });
    }
    return { bindings, contacts: [...contacts.values()].sort((a, b) => b.lastReceivedAt.localeCompare(a.lastReceivedAt)) };
  }

  bindOwnerAccount({ provider, accountId, contactId }: ImContactAccount) {
    if (provider === 'onebot' && accountId === contactId) throw new Error('Cannot bind the assistant QQ account as owner');
    return this.transactions.run(() => {
      const existing = this.ownerAccount(provider, accountId, contactId);
      const boundAt = existing?.boundAt ?? new Date().toISOString();
      if (!existing) this.records.save({
        kind: 'owner-account', id: key('owner-account', provider, accountId, contactId),
        provider, accountId, contactId, boundAt, bindingId: randomUUID(),
      });
      return { provider, accountId, contactId, boundAt };
    });
  }

  unbindOwnerAccount({ provider, accountId, contactId }: ImContactAccount) {
    this.records.delete(key('owner-account', provider, accountId, contactId));
    return { ok: true };
  }

  taskContacts(): Array<ImContactAccount & { lastReceivedAt?: string; trusted: boolean }> {
    const { contacts } = this.ownerAccounts();
    const result = new Map<string, ImContactAccount & { lastReceivedAt?: string; trusted: boolean }>();
    for (const { provider, accountId, contactId, lastReceivedAt } of contacts) {
      if (provider !== 'feishu' || this.ownerAccount(provider, accountId, contactId)) continue;
      result.set(directPeerId(provider, accountId, contactId), { provider, accountId, contactId, lastReceivedAt, trusted: false });
    }
    for (const record of this.records.list()) {
      if (record.kind !== 'trusted-contact') continue;
      const { provider, accountId, contactId } = record;
      if (this.ownerAccount(provider, accountId, contactId)) continue;
      const peer = directPeerId(provider, accountId, contactId);
      result.set(peer, { ...result.get(peer), provider, accountId, contactId, trusted: true });
    }
    return [...result.values()];
  }

  setTrustedContact({ provider, accountId, contactId }: ImContactAccount, trusted: boolean): { ok: true } {
    if (provider !== 'feishu') throw new Error('QQ 联系人以账号的好友关系为准。');
    const id = key('trusted-contact', provider, accountId, contactId);
    return this.transactions.run(() => {
      if (!trusted) this.records.delete(id);
      else {
        if (this.ownerAccount(provider, accountId, contactId)) throw new Error('主人的权限由已绑定账号决定。');
        if (!this.records.get(id)) {
          if (!this.taskContacts().some(contact => contact.accountId === accountId && contact.contactId === contactId))
            throw new Error('请选择该飞书应用已收到来信的联系人。');
          this.records.save({ kind: 'trusted-contact', id, provider, accountId, contactId,
            bindingId: randomUUID(), boundAt: new Date().toISOString() });
        }
      }
      return { ok: true };
    });
  }

  /** 核实原消息作者与当前授权。群内发令者的身份不更改公开受众。 */
  workRequester(messageId: string, locationId: string, actorId: string): WorkRelationship | undefined {
    const source = this.records.get(messageId);
    if (source?.kind !== 'source' || source.locationId !== locationId) return;
    const expectedActor = source.ownerBindingId && !source.group ? this.identity.ownerId : source.peerId;
    if (actorId !== expectedActor) return;
    const { provider, accountId, contactId } = source.address;
    if (source.ownerBindingId && this.ownerAccount(provider, accountId, contactId)?.bindingId === source.ownerBindingId) return 'owner';
    // OneBot 的私聊入口只接受 friend 事件。群里的首次提及、曾经互动均不能证明好友关系。
    if (provider === 'onebot') return (!source.group || source.group.isFriend === true) ? 'contact' : 'noncontact';
    const binding = this.records.get(key('trusted-contact', provider, accountId, contactId));
    return binding?.kind === 'trusted-contact' && source.contactBindingId === binding.bindingId ? 'contact' : 'noncontact';
  }

  groupContext(messageId: string, locationId: string, peerId: string): QqGroupContext | undefined {
    const source = this.records.get(messageId);
    if (source?.kind !== 'source' || !source.group || source.locationId !== locationId || source.peerId !== peerId) return;
    if (source.group.senderIsOwner && this.workRequester(messageId, locationId, peerId) !== 'owner') {
      const { senderIsOwner: _previousBinding, ...group } = source.group;
      return group;
    }
    return source.group;
  }

  isGroupSource(messageId: string, locationId: string, peerId: string): boolean {
    return !!this.groupContext(messageId, locationId, peerId);
  }

  /** 从原始平台地址核对私聊的主人身份。重新绑定不能恢复旧接单的投递权限。 */
  platformOwnerSource(messageId: string, locationId: string) {
    const source = this.records.get(messageId);
    if (source?.kind !== 'source' || !source.ownerBindingId || source.group || source.locationId !== locationId) return;
    const { provider, accountId, contactId } = source.address;
    return { peerId: source.peerId, current: this.ownerAccount(provider, accountId, contactId)?.bindingId === source.ownerBindingId };
  }

  transportFor(peerId: string, message: CommunicationMessage) {
    if (isDirectPeer(peerId) || (peerId === this.identity.ownerId && message.replyTo &&
        this.records.get(message.replyTo)?.kind === 'source')) return this.send;
  }

  private quotedGroupMessage(messageId: string, locationId: string, mapping?: DirectRecord): QqGroupContext['quote'] {
    const original = mapping?.kind === 'sent' && this.communication.getOutgoingMessage(mapping.localId);
    if (original && original.senderPeerId === this.identity.agentId && original.location.kind === 'group' &&
        original.location.id === locationId && original.audiencePeerIds.includes(locationId)) {
      const assistantText = original.text.length <= 512 ? original.text : original.text.slice(0, 512) + '…';
      return { messageId, assistantText };
    }
    return { messageId };
  }

  receive(provider: DirectProvider, accountId: string, input: IncomingDirectMessage): void {
    const peerId = directPeerId(provider, accountId, input.contactId);
    if (peerId === this.identity.ownerId || peerId === this.identity.agentId)
      throw new Error('Direct IM contact conflicts with the configured Host identity');
    if (input.group && provider !== 'onebot') throw new Error('Unsupported IM group provider');
    const locationId = input.group
      ? qqGroupLocationId(accountId, input.conversationId)
      : key('chat', provider, accountId, input.conversationId, peerId);
    const id = key('source', locationId, input.messageId);
    const service = this.communication;
    this.transactions.run(() => {
      const quoted = input.replyTo ? this.records.get(key('sent', locationId, input.replyTo)) : undefined;
      const source = this.records.get(id);
      if (source && (source.kind !== 'source' || source.peerId !== peerId))
        throw new Error('Platform message identity conflict');
      const binding = !source ? this.ownerAccount(provider, accountId, input.contactId) : undefined;
      // 采用平台消息的产生时间。QQ 的时间戳精确到秒，绑定当秒不能确认先后时沿用普通联系人身份。
      const senderWasOwner = !!binding && Date.parse(input.occurredAt) > Date.parse(binding.boundAt);
      const ownerBindingId = source?.ownerBindingId ?? (senderWasOwner ? binding.bindingId : undefined);
      const privateOwner = !!ownerBindingId && !input.group;
      const senderId = privateOwner ? this.identity.ownerId : peerId;
      const contactBinding = !source && provider === 'feishu' && !ownerBindingId
        ? this.records.get(key('trusted-contact', provider, accountId, input.contactId)) : undefined;
      const contactBindingId = contactBinding?.kind === 'trusted-contact' && Date.parse(input.occurredAt) > Date.parse(contactBinding.boundAt)
        ? contactBinding.bindingId : undefined;
      // 同一物理私聊中的外部任务、主人指令和解绑前的审批各按原身份归属。
      const threadId = privateOwner ? key('owner-thread', locationId, ownerBindingId!) : locationId;
      let group = source?.group;
      if (input.group && !source) {
        const relationId = key('interaction', provider, accountId, input.contactId);
        const interaction = this.records.get(relationId);
        const mentionedSelf = input.group.mentionedIds.includes(accountId);
        const repliedToSelf = input.group.repliedToSelf || !!(quoted && quoted.kind === 'sent');
        const previouslyInteracted = interaction?.kind === 'interaction' && input.occurredAt >= interaction.occurredAt;
        if (!senderWasOwner && !input.group.isFriend && !previouslyInteracted && !mentionedSelf && !repliedToSelf) return;
        group = {
          accountId, groupId: input.conversationId, senderId: input.contactId,
          senderName: input.group.senderName, isFriend: input.group.isFriend,
          ...(senderWasOwner && { senderIsOwner: true }),
          previouslyInteracted, mentionedSelf, repliedToSelf, mentionedIds: input.group.mentionedIds,
          ...(input.replyTo && { quote: this.quotedGroupMessage(input.replyTo, locationId, quoted) }),
        };
        if (!previouslyInteracted && (mentionedSelf || repliedToSelf))
          this.records.save({ id: relationId, kind: 'interaction', peerId, firstSourceId: id, occurredAt: input.occurredAt });
      }
      const peer = service.getPeer(senderId);
      if (!peer) service.registerPeer({ id: senderId, kind: 'human', ...(privateOwner && { replyOnly: true }) });
      else if (peer.kind !== 'human' || (!privateOwner && peer.endpoint)) throw new Error('Direct IM contact identity conflict');
      // Replay the original binding even if the quoted send is acknowledged later.
      const sent = quoted?.kind === 'sent' ? service.getOutgoingMessage(quoted.localId) : undefined;
      const matchingQuote = group || (sent?.recipientPeerId === senderId && sent.threadId === threadId) ? sent?.id : undefined;
      const replyTo = source ? source.replyTo : matchingQuote;
      const targets = new Set(group
        ? group.mentionedIds.map(contact => contact === accountId ? this.identity.agentId : directPeerId(provider, accountId, contact))
        : [this.identity.agentId]);
      if (group?.repliedToSelf) targets.add(this.identity.agentId);
      const message: CommunicationMessage = {
        id, senderPeerId: senderId, recipientPeerId: this.identity.agentId, text: input.text,
        location: { id: locationId, kind: group ? 'group' : 'direct' }, threadId,
        audiencePeerIds: group ? [peerId, this.identity.agentId, locationId] : [senderId, this.identity.agentId],
        targetPeerIds: [...targets],
        createdAt: input.occurredAt, ...(replyTo ? { replyTo } : {}),
      };
      // 平台群的公开受众由认证的 OneBot 事件提供。普通对端仍通过既有群成员核验。
      if (group) service.receive(message, peerId);
      else this.accept(senderId, message);
      if (!source) this.records.save({
        id, kind: 'source', locationId, peerId, ...(ownerBindingId && { ownerBindingId }),
        ...(contactBindingId && { contactBindingId }),
        ...(replyTo ? { replyTo } : {}), ...(group && { group }),
        address: { provider, accountId, ...(group && { kind: 'group' as const }), conversationId: input.conversationId,
          contactId: input.contactId, sourceMessageId: input.messageId },
      });
    });
  }

  readonly send: MessageTransport = async (peer, message) => {
    const source = message.replyTo && this.records.get(message.replyTo);
    if (!source || source.kind !== 'source' || (source.ownerBindingId && !source.group ? this.identity.ownerId : source.peerId) !== peer.id ||
        message.location.kind !== (source.address.kind ?? 'direct') || message.location.id !== source.locationId)
      throw blocked('IM_ORIGINAL_CONVERSATION_UNAVAILABLE');
    const assertOwnerBinding = () => {
      if (source.ownerBindingId && (this.workRequester(source.id, source.locationId, peer.id) !== 'owner' ||
          message.threadId !== (source.group ? source.locationId : key('owner-thread', source.locationId, source.ownerBindingId))))
        throw blocked('IM_OWNER_BINDING_REVOKED');
    };
    const originalAudience = new Set([peer.id, this.identity.agentId, ...(source.group ? [source.locationId] : [])]);
    if (message.audiencePeerIds.some(id => !originalAudience.has(id)) ||
        (source.group && [...originalAudience].some(id => !message.audiencePeerIds.includes(id))))
      throw blocked('IM_ORIGINAL_CONVERSATION_UNAVAILABLE');
    const { address } = source;
    const transport = this.transports.get(key('account', address.provider, address.accountId));
    const textAttempt = key('attempt', message.id);
    const files = address.provider === 'onebot' && !source.group ? this.replyFiles?.(message) ?? [] : [];
    const duplicate = !!this.records.get(textAttempt) && files.every(file => {
      const prior = this.records.get(key('file-attempt', message.id, file.id));
      return prior?.kind === 'attempt' && !!prior.remoteId;
    });
    const messageId = await this.sendOnce(textAttempt, () => {
      assertOwnerBinding();
      if (!transport) throw blocked('IM_ORIGINAL_ACCOUNT_UNAVAILABLE');
      const destination = source.ownerBindingId && !source.group && this.isCalendarPost?.(message)
        ? { ...address, postToChat: true as const } : address;
      return transport.send(destination, message.text, message.id);
    }, remoteId => this.records.save({ id: key('sent', source.locationId, remoteId), kind: 'sent', localId: message.id }));
    const attachments: Array<{ artifactId: string; fileId: string }> = [];
    for (const file of files) {
      const fileAttempt = key('file-attempt', message.id, file.id);
      try {
        let bytes: Uint8Array | undefined;
        if (!this.records.get(fileAttempt)) {
          if (!transport?.sendFile) throw blocked('IM_FILE_TRANSPORT_UNAVAILABLE');
          try { bytes = await file.read(); }
          catch { throw blocked('RESOURCE_UNAVAILABLE'); }
        }
        const fileId = await this.sendOnce(fileAttempt, () => {
          if (!transport?.sendFile || !bytes) throw blocked('IM_FILE_TRANSPORT_UNAVAILABLE');
          assertOwnerBinding();
          return transport.sendFile(address, file.name, bytes);
        });
        attachments.push({ artifactId: file.id, fileId });
      } catch (error) {
        if (!(error instanceof CommunicationTransportError)) throw error;
        throw new CommunicationTransportError({ kind: error.kind,
          code: error.code === 'IM_SEND_UNCONFIRMED' ? 'IM_PRIVATE_FILE_UNCONFIRMED' : 'IM_PRIVATE_FILE_' + error.code });
      }
    }
    return {
      messageId: message.id, status: 'received', duplicate,
      transportReceipt: { provider: address.provider, accountId: address.accountId, messageId,
        ...(attachments.length && { attachments }) },
    };
  };

  private async sendOnce(attemptId: string, send: () => Promise<string>, onSent?: (remoteId: string) => void) {
    const prior = this.records.get(attemptId);
    if (prior?.kind === 'attempt' && prior.remoteId) return prior.remoteId;
    if (prior) throw blocked('IM_SEND_UNCONFIRMED');
    // A crash after the action was accepted, but before its receipt was saved, has an unknown outcome.
    this.records.save({ id: attemptId, kind: 'attempt' });
    let remoteId: string;
    try {
      remoteId = await send();
    } catch (error) {
      if (!(error instanceof CommunicationTransportError) || error.code.endsWith('_UNCONFIRMED'))
        throw blocked('IM_SEND_UNCONFIRMED');
      this.records.delete(attemptId); // The adapter has positive evidence that this attempt did not send.
      throw error;
    }
    if (!remoteId) throw blocked('IM_SEND_UNCONFIRMED');
    this.transactions.run(() => {
      this.records.save({ id: attemptId, kind: 'attempt', remoteId });
      onSent?.(remoteId);
    });
    return remoteId;
  }
}
