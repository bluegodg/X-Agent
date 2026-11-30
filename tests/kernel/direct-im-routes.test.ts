import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CommunicationService, CommunicationTransportError, type CommunicationMessage } from '../../src/communication/index.js';
import {
  DirectImRoutes, directPeerId, type DirectProvider, type DirectRecord, type DirectReplyFile, type IncomingDirectMessage,
} from '../../src/runtime/adapters/communication/direct-im.js';
import { communicationPersistence } from '../../src/runtime/adapters/communication/persistence.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';

const identity = { agentId: 'host-assistant', ownerId: 'host-owner' };
const input = {
  contactId: '501', conversationId: 'direct-501', messageId: '101',
  occurredAt: '2026-11-26T08:12:00.000Z', text: '请整理今天的待办事项。',
};

function fixture(db: KernelDatabase, records = db.repository<DirectRecord>('comm_direct_im'), files?: (message: CommunicationMessage) => DirectReplyFile[]) {
  const service: CommunicationService = new CommunicationService({
    store: communicationPersistence({
      peers: db.repository('comm_peers'), channels: db.repository('comm_channels'),
      inbox: db.repository('comm_inbox'), outbox: db.repository('comm_outbox'),
    }, db),
    selfPeerId: identity.agentId,
    transportFor: () => routes.send,
  });
  const routes: DirectImRoutes = new DirectImRoutes(records, db, identity, service,
    (peerId, message) => service.receive(message, peerId), files);
  return { routes, service };
}

function queueReply(service: CommunicationService, source: CommunicationMessage) {
  return service.send({
    peerId: source.senderPeerId, text: '今天需要完成读书会安排。', replyTo: source.id,
    location: source.location, threadId: source.threadId, audiencePeerIds: source.audiencePeerIds,
  });
}

describe('durable private IM routes', () => {
  it('QQ 官方机器人的原消息序号跨重启复用，独立正文和附件各有平台回执', async () => {
    const path = join(tmpdir(), 'qqbot-receipts-' + randomUUID() + '.sqlite');
    let db = new KernelDatabase(path);
    const files = () => [{ id: 'artifact', name: 'hello.py', read: async () => Buffer.from('print(1)') }];
    let platformCalls = 0;
    try {
      let host = fixture(db, undefined, files);
      const address = { ...input, conversationId: input.contactId };
      host.routes.receive('qqbot', '10001', address);
      const msg = host.service.listInbox()[0].message;
      const peer = host.service.getPeer(msg.senderPeerId)!;
      const reply = queueReply(host.service, msg);
      host.routes.bind('qqbot', '10001', {
        send: async destination => { expect(destination.replySequence).toBe(1); platformCalls++; return { messageId: 'accepted', quoteId: 'ref-index' }; },
        sendFile: async destination => {
          expect(destination.replySequence).toBe(2);
          throw new CommunicationTransportError({ kind: 'retryable', code: 'QQBOT_TOKEN_UNAVAILABLE' });
        },
      });
      await expect(host.routes.send(peer, reply)).rejects.toMatchObject({ kind: 'retryable' });
      db.close();
      db = new KernelDatabase(path);
      host = fixture(db, undefined, files);
      host.routes.bind('qqbot', '10001', {
        send: async destination => { platformCalls++; expect(destination.replySequence).toBe(3); return 'accepted-next'; },
        sendFile: async destination => { platformCalls++; return 'file-' + destination.replySequence; },
      });
      const retried = await host.routes.send(peer, reply);
      expect(retried.transportReceipt).toEqual({ accountId: '10001', provider: 'qqbot', messageId: 'accepted',
        attachments: [{ artifactId: 'artifact', fileId: 'file-2' }] });
      const second = queueReply(host.service, msg);
      expect((await host.routes.send(peer, second)).transportReceipt?.attachments?.[0].fileId).toBe('file-4');
      await host.routes.send(peer, second);
      expect(platformCalls).toBe(4);
      host.routes.receive('qqbot', '10001', { ...address, messageId: '102', replyTo: 'ref-index', text: '收到' });
      expect(host.service.listInbox().at(-1)?.message.replyTo).toBe(reply.id);
    } finally { db.close(); rmSync(path, { force: true }); }
  });

  it('QQ 好友关系与主人绑定分开；慢查询不能覆盖其间到达的删除事件，重启不恢复旧授权', async () => {
    const path = join(tmpdir(), 'qqbot-contacts-' + randomUUID() + '.sqlite');
    let db = new KernelDatabase(path);
    try {
      let host = fixture(db);
      const app = '10001';
      const { contactId } = input;
      const start = Date.now() - 5_000;
      const at = (offset: number) => new Date(start + offset).toISOString();
      host.routes.updateQqFriendship(app, contactId, true, at(0));
      host.routes.receive('qqbot', app, { ...input, occurredAt: at(1000) });
      const source = host.service.listInbox()[0].message;
      const relation = () => host.routes.workRequester(source.id, source.location.id, source.senderPeerId);
      expect(relation()).toBe('contact');
      let resolve!: (friend: boolean) => void;
      host.routes.bind('qqbot', app, { send: vi.fn(), isPlatformFriend: () => new Promise(done => { resolve = done; }) });
      const check = host.routes.refreshQqFriendship(app, contactId);
      host.routes.updateQqFriendship(app, contactId, false, at(2000));
      resolve(true);
      await check;
      expect(relation()).toBe('noncontact');
      db.close();
      db = new KernelDatabase(path);
      host = fixture(db);
      host.routes.updateQqFriendship(app, contactId, true, at(0));
      expect(host.routes.taskContacts()).toMatchObject([{ platformFriend: false, trusted: false }]);
      host.routes.updateQqFriendship(app, contactId, true, at(3000));
      expect(relation()).toBe('noncontact');
      expect(host.routes.ownerAccounts().bindings).toEqual([]);
    } finally { db.close(); rmSync(path, { force: true }); }
  });
  it('按原消息、发言者和账号核实接单关系，群内主人仍按原群交付', async () => {
    const db = new KernelDatabase(':memory:');
    try {
      const { routes, service } = fixture(db);
      const account = { provider: 'onebot' as const, accountId: '900', contactId: '501' };
      const binding = routes.bindOwnerAccount(account);
      const occurredAt = new Date(Date.parse(binding.boundAt) + 2_000).toISOString();
      const groupPost = { ...input, occurredAt, conversationId: '700', group: { mentionedIds: [], repliedToSelf: false } };
      routes.receive('onebot', '900', groupPost);
      routes.receive('onebot', '900', { ...input, occurredAt, messageId: '102' });
      const [group, direct] = service.listInbox().map(row => row.message);
      expect(group).toMatchObject({ senderPeerId: directPeerId('onebot', '900', '501'), location: { kind: 'group' } });
      expect(group.audiencePeerIds).toEqual([group.senderPeerId, identity.agentId, group.location.id]);
      expect(direct.senderPeerId).toBe(identity.ownerId);
      const relationship = (message: CommunicationMessage) =>
        routes.workRequester(message.id, message.location.id, message.senderPeerId);
      expect(relationship(group)).toBe('owner');
      expect(relationship(direct)).toBe('owner');
      expect(routes.workRequester(group.id, direct.location.id, group.senderPeerId)).toBeUndefined();
      expect(routes.workRequester(group.id, group.location.id, identity.ownerId)).toBeUndefined();
      const send = vi.fn().mockResolvedValue('group-receipt');
      routes.bind('onebot', '900', { send });
      const reply = queueReply(service, group);
      await routes.send(service.getPeer(group.senderPeerId)!, reply);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'group', conversationId: '700' }), reply.text, reply.id);
      const outstanding = queueReply(service, group);
      routes.unbindOwnerAccount(account);
      routes.bindOwnerAccount(account);
      expect(relationship(group)).toBe('noncontact');
      expect(routes.groupContext(group.id, group.location.id, group.senderPeerId)?.senderIsOwner).toBeUndefined();
      await expect(routes.send(service.getPeer(group.senderPeerId)!, outstanding)).rejects.toMatchObject({ code: 'IM_OWNER_BINDING_REVOKED' });

      for (const [contactId, isFriend] of [['502', true], ['503', false]] as const) {
        const group = { isFriend, mentionedIds: ['900'], repliedToSelf: false };
        routes.receive('onebot', '900', { ...groupPost, group, contactId, messageId: 'group-' + contactId });
        const msg = service.listInbox().at(-1)!.message;
        expect(relationship(msg)).toBe(isFriend ? 'contact' : 'noncontact');
      }
      routes.receive('onebot', '900', { ...groupPost, contactId: '503', conversationId: '701', messageId: 'known' });
      expect(relationship(service.listInbox().at(-1)!.message)).toBe('noncontact');
      routes.receive('onebot', '900', { ...input, contactId: '502', messageId: 'private-friend' });
      expect(relationship(service.listInbox().at(-1)!.message)).toBe('contact');
    } finally { db.close(); }
  });

  it('飞书认可只对该应用内已见的账号生效，重放已撤销授权的来信不恢复接单权', () => {
    const db = new KernelDatabase(':memory:');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { routes, service } = fixture(db);
      const account = { provider: 'feishu' as const, accountId: 'cli_app', contactId: 'ou_contact' };
      const receive = (messageId: string, accountId = account.accountId) => {
        routes.receive('feishu', accountId, { ...input, messageId, contactId: account.contactId, occurredAt: new Date().toISOString() });
        return service.listInbox().at(-1)!.message;
      };
      const relation = (msg: CommunicationMessage) => routes.workRequester(msg.id, msg.location.id, msg.senderPeerId);
      vi.setSystemTime(new Date('2026-11-28T08:00:00Z'));
      expect(() => routes.setTrustedContact(account, true)).toThrow('已收到来信');
      const first = receive('1');
      expect(relation(first)).toBe('noncontact');
      expect(routes.taskContacts()).toEqual([{ ...account, trusted: false, lastReceivedAt: expect.any(String) }]);
      expect(() => routes.setTrustedContact({ ...account, provider: 'onebot' }, true)).toThrow('好友关系');
      routes.setTrustedContact(account, true);
      routes.setTrustedContact(account, true);
      vi.setSystemTime(new Date('2026-11-28T08:00:01Z'));
      const accepted = receive('2');
      expect(relation(first)).toBe('noncontact');
      expect(relation(accepted)).toBe('contact');
      expect(relation(receive('2', 'other_app'))).toBe('noncontact');
      const resumed = fixture(db).routes;
      expect(resumed.taskContacts().find(row => row.accountId === account.accountId)?.trusted).toBe(true);
      resumed.setTrustedContact(account, false);
      expect(relation(accepted)).toBe('noncontact');
      resumed.setTrustedContact(account, true);
      expect(relation(accepted)).toBe('noncontact');
      resumed.bindOwnerAccount(account);
      expect(() => resumed.setTrustedContact(account, true)).toThrow('主人');
      vi.setSystemTime(new Date('2026-11-28T08:00:02Z'));
      expect(relation(receive('3'))).toBe('owner');
      expect(resumed.taskContacts().some(row => row.accountId === account.accountId)).toBe(false);
    } finally { vi.useRealTimers(); db.close(); }
  });
  it.each(['onebot', 'feishu'] as const)('never promotes a delayed pre-binding %s message on its first delivery', (provider) => {
    const db = new KernelDatabase(':memory:');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-28T08:00:00.450Z'));
      const { routes, service } = fixture(db);
      const accountId = provider === 'onebot' ? '900' : 'cli_app';
      const contactId = provider === 'onebot' ? '501' : 'ou_contact';
      routes.bindOwnerAccount({ provider, accountId, contactId });
      vi.setSystemTime(new Date('2026-11-28T08:00:05.000Z'));
      const delayed = {
        ...input, contactId,
        occurredAt: provider === 'onebot' ? '2026-11-28T08:00:00.000Z' : '2026-11-28T08:00:00.449Z',
      };
      routes.receive(provider, accountId, delayed);
      routes.receive(provider, accountId, { ...delayed, messageId: 'new',
        occurredAt: provider === 'onebot' ? '2026-11-28T08:00:01.000Z' : '2026-11-28T08:00:00.451Z' });
      routes.receive(provider, accountId, delayed);
      const senders = service.listInbox().map(row => row.message.senderPeerId).sort();
      expect(senders).toEqual([directPeerId(provider, accountId, contactId), identity.ownerId].sort());
    } finally { vi.useRealTimers(); db.close(); }
  });
  it.each(['onebot', 'feishu'] as const)('routes only verified private %s owner messages and rejects stale replies after rebinding', async provider => {
    const db = new KernelDatabase(':memory:');
    try {
      const { routes, service } = fixture(db);
      const account = { provider, accountId: '900', contactId: input.contactId };
      const send = vi.fn(async () => 'remote-answer');
      routes.bind(provider, account.accountId, { send });
      routes.receive(provider, account.accountId, input);
      const binding = routes.bindOwnerAccount(account);
      routes.receive(provider, account.accountId, input);
      const original = service.listInbox()[0]!.message;
      expect(original.senderPeerId).toBe(directPeerId(provider, '900', input.contactId));
      expect(service.listInbox()).toHaveLength(1);
      routes.receive(provider, '900', { ...input, messageId: 'delayed', occurredAt: binding.boundAt });
      expect(service.listInbox().at(-1)?.message.senderPeerId).toBe(original.senderPeerId);
      const after = new Date(Date.parse(binding.boundAt) + 2_000).toISOString();
      routes.receive(provider, '900', { ...input, messageId: 'owner-one', occurredAt: after });
      const privateMessage = service.listInbox().at(-1)!.message;
      expect(privateMessage).toMatchObject({ senderPeerId: identity.ownerId, audiencePeerIds: [identity.ownerId, identity.agentId] });
      expect(privateMessage.threadId).not.toBe(original.threadId);
      const reply = queueReply(service, privateMessage);
      const owner = service.getPeer(identity.ownerId)!;
      await expect(routes.transportFor(owner.id, reply)!(owner, reply)).resolves.toMatchObject({ transportReceipt: { provider, messageId: 'remote-answer' } });
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ contactId: input.contactId, sourceMessageId: 'owner-one' }), reply.text, reply.id);
      routes.receive(provider, '900', { ...input, messageId: 'owner-two', replyTo: 'remote-answer', occurredAt: after });
      const second = service.listInbox().at(-1)!.message;
      expect(second.replyTo).toBe(reply.id);
      const late = queueReply(service, second);
      routes.unbindOwnerAccount(account);
      routes.bindOwnerAccount(account);
      await expect(routes.transportFor(owner.id, late)!(owner, late)).rejects.toMatchObject({ code: 'IM_OWNER_BINDING_REVOKED' });
      expect(send).toHaveBeenCalledTimes(1);
      routes.receive(provider, '900', { ...input, messageId: 'new-generation', replyTo: 'remote-answer', occurredAt: after });
      const newest = service.listInbox().at(-1)!.message;
      expect(newest.threadId).not.toBe(second.threadId);
      expect(newest.replyTo).toBeUndefined();
      routes.receive(provider, 'other-bot', { ...input, messageId: 'same-user-other-receiver', occurredAt: after });
      expect(service.listInbox().at(-1)?.message.senderPeerId).toBe(directPeerId(provider, 'other-bot', input.contactId));
    } finally { db.close(); }
  });
  it('keeps owner identities scoped to their platform and receiving account across restarts and rebinding', () => {
    const file = join(tmpdir(), 'im-owners-' + randomUUID() + '.sqlite');
    let db = new KernelDatabase(file);
    const account = { provider: 'onebot' as const, accountId: '900', contactId: '501' };
    try {
      const { routes } = fixture(db);
      routes.receive('onebot', '900', input);
      routes.receive('onebot', '900', { ...input, contactId: '777', conversationId: 'room',
        group: { isFriend: true, mentionedIds: [], repliedToSelf: false } });
      const { contacts, bindings } = routes.ownerAccounts();
      expect(contacts).toEqual([{ ...account, lastText: input.text, lastReceivedAt: expect.any(String) }]);
      expect(bindings).toEqual([]);
      const bound = routes.bindOwnerAccount(account);
      const firstId = routes.ownerAccount('onebot', '900', '501')!.bindingId;
      expect(routes.bindOwnerAccount(account)).toEqual(bound);
      expect(routes.ownerAccount('feishu', '900', '501')).toBeUndefined();
      expect(routes.ownerAccount('onebot', '901', '501')).toBeUndefined();
      expect(routes.ownerAccount('onebot', '900', '777')).toBeUndefined();
      db.close();
      db = new KernelDatabase(file);
      const reopened = fixture(db).routes;
      expect(reopened.ownerAccounts().bindings).toEqual([bound]);
      expect(reopened.ownerAccount('onebot', '900', '501')?.bindingId).toBe(firstId);
      reopened.unbindOwnerAccount(account);
      reopened.unbindOwnerAccount(account);
      expect(reopened.ownerAccount('onebot', '900', '501')).toBeUndefined();
      reopened.bindOwnerAccount(account);
      expect(reopened.ownerAccount('onebot', '900', '501')?.bindingId).not.toBe(firstId);
    } finally { db.close(); rmSync(file, { force: true }); }
  });
  it.each([true, false])('keeps independent durable text and attachment receipts, ambiguous=%s', async ambiguous => {
    const path = join(tmpdir(), 'im-files-' + randomUUID() + '.sqlite');
    const files = ['first.py', 'second.py'].map(id => ({ id, name: id, read: vi.fn(async () => Buffer.from(id)) }));
    const send = vi.fn(async () => 'text-receipt');
    const sendFile = vi.fn().mockResolvedValueOnce('file-one').mockRejectedValueOnce(
      new CommunicationTransportError(ambiguous ? { kind: 'blocked', code: 'ONEBOT_SEND_UNCONFIRMED' } :
        { kind: 'retryable', code: 'ONEBOT_OFFLINE' })).mockResolvedValueOnce('file-two');
    let db = new KernelDatabase(path);
    try {
      const first = fixture(db, undefined, () => files);
      first.routes.bind('onebot', 'assistant', { send, sendFile });
      first.routes.receive('onebot', 'assistant', input);
      const reply = queueReply(first.service, first.service.listInbox()[0]!.message);
      expect(await first.service.flushOutbox()).toBe(0);
      const failed = first.service.listOutbox()[0]!;
      expect(failed.lastFailure?.code).toBe(ambiguous ? 'IM_PRIVATE_FILE_UNCONFIRMED' : 'IM_PRIVATE_FILE_ONEBOT_OFFLINE');
      if (ambiguous) expect(failed.nextAttemptAt).toBe(Number.MAX_SAFE_INTEGER);
      db.close();
      db = new KernelDatabase(path);
      const resumed = fixture(db, undefined, () => files);
      resumed.routes.bind('onebot', 'assistant', { send, sendFile });
      resumed.service.retryPending(reply.id);
      expect(await resumed.service.flushOutbox()).toBe(ambiguous ? 0 : 1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(sendFile.mock.calls.map(call => call[1])).toEqual(ambiguous
        ? ['first.py', 'second.py'] : ['first.py', 'second.py', 'second.py']);
      expect(files[0]!.read).toHaveBeenCalledTimes(1);
      if (!ambiguous) expect(resumed.service.listOutbox()[0]?.transportReceipt).toMatchObject({
        messageId: 'text-receipt', attachments: [
          { artifactId: 'first.py', fileId: 'file-one' }, { artifactId: 'second.py', fileId: 'file-two' },
        ],
      });
    } finally { db.close(); rmSync(path, { force: true }); }
  });
  it('atomically accepts the contact, inbox message and return address, including after an interrupted write', () => {
    const db = new KernelDatabase(':memory:');
    try {
      const records = db.repository<DirectRecord>('comm_direct_im');
      const write = vi.spyOn(records, 'save');
      const { routes, service } = fixture(db, records);
      write.mockImplementationOnce(() => { throw new Error('storage unavailable'); });
      expect(() => routes.receive('onebot', 'assistant', input)).toThrow('storage unavailable');
      expect(service.listInbox()).toEqual([]);
      expect(service.listChannels()).toEqual([]);
      expect(service.listPeers()).toEqual([]);
      expect(records.list()).toEqual([]);

      routes.receive('onebot', 'assistant', input);
      routes.receive('onebot', 'assistant', input);
      expect(() => routes.receive('onebot', 'assistant', { ...input, text: 'changed' }))
        .toThrow('Message id reused with different content');
      expect(service.listInbox().map(record => record.message.text)).toEqual([input.text]);
      expect(records.list()).toHaveLength(1);
    } finally { db.close(); }
  });

  it('keeps reused platform IDs and quoted answers scoped to the exact provider, account and conversation', async () => {
    const db = new KernelDatabase(':memory:');
    try {
      const { routes, service } = fixture(db);
      const accounts: { provider: DirectProvider; account: string }[] = [
        { provider: 'onebot', account: 'account-one' }, { provider: 'onebot', account: 'account-two' },
        { provider: 'feishu', account: 'account-one' },
      ];
      const cases = accounts.map(({ provider, account }) => {
        const send = vi.fn().mockResolvedValue('same-remote-reply');
        routes.bind(provider, account, { send });
        routes.receive(provider, account, input);
        const peerId = directPeerId(provider, account, input.contactId);
        const source = service.listInbox().find(record => record.message.senderPeerId === peerId)!.message;
        return { provider, account, peerId, send, source, reply: queueReply(service, source) };
      });
      expect(new Set(cases.map(entry => entry.source.location.id)).size).toBe(3);
      expect(await service.flushOutbox()).toBe(3);
      for (const { provider, account, peerId, send, reply } of cases) {
        expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          contactId: input.contactId, conversationId: input.conversationId, sourceMessageId: input.messageId,
        }), reply.text, reply.id);
        routes.receive(provider, account, { ...input, messageId: '102', text: '谢谢。', replyTo: 'same-remote-reply' });
        const followup = service.listInbox().find(record => record.message.senderPeerId === peerId && record.message.text === '谢谢。');
        expect(followup?.message.replyTo).toBe(reply.id);
      }
      routes.receive('onebot', 'account-one', {
        ...input, conversationId: 'separate-chat', messageId: '103', text: '另一个私聊', replyTo: 'same-remote-reply',
      });
      expect(service.listInbox().find(record => record.message.text === '另一个私聊')!.message.replyTo).toBeUndefined();
      const [first, second] = cases;
      const sender = service.getPeer(first!.peerId)!;
      for (const changed of [
        { ...first!.reply, location: second!.source.location },
        { ...first!.reply, replyTo: second!.source.id },
        { ...first!.reply, audiencePeerIds: [first!.peerId, second!.peerId] },
      ]) {
        await expect(routes.send(sender, changed)).rejects.toMatchObject({ code: 'IM_ORIGINAL_CONVERSATION_UNAVAILABLE' });
      }
      expect(cases.every(entry => entry.send.mock.calls.length === 1)).toBe(true);
    } finally { db.close(); }
  });

  it('recovers a recorded platform receipt before updating the outbox, and preserves early incoming quote bindings', async () => {
    const file = join(tmpdir(), 'direct-im-' + randomUUID() + '.sqlite');
    let db = new KernelDatabase(file);
    try {
      const first = fixture(db);
      const send = vi.fn().mockResolvedValue('remote-501');
      first.routes.bind('onebot', 'assistant', { send });
      first.routes.receive('onebot', 'assistant', input);
      const early = { ...input, messageId: '102', text: '确认事项', replyTo: 'remote-501' };
      first.routes.receive('onebot', 'assistant', early);
      const source = first.service.listInbox().find(record => record.message.text === input.text)!.message;
      const reply = queueReply(first.service, source);
      await first.routes.send(first.service.getPeer(source.senderPeerId)!, reply);
      expect(first.service.listOutbox()[0]?.state).toBe('pending');
      db.close();
      db = new KernelDatabase(file);
      const resumed = fixture(db);
      resumed.routes.bind('onebot', 'assistant', { send });
      expect(await resumed.service.flushOutbox()).toBe(1);
      expect(resumed.service.listOutbox()[0]).toMatchObject({
        state: 'delivered', transportReceipt: { provider: 'onebot', accountId: 'assistant', messageId: 'remote-501' },
      });
      expect(send).toHaveBeenCalledTimes(1);
      resumed.routes.receive('onebot', 'assistant', early);
      expect(resumed.service.listInbox().find(record => record.message.text === early.text)!.message.replyTo).toBeUndefined();
      resumed.routes.receive('onebot', 'assistant', { ...early, messageId: '103', text: '稍后答复' });
      expect(resumed.service.listInbox().find(record => record.message.text === '稍后答复')!.message.replyTo).toBe(reply.id);
    } finally { db.close(); rmSync(file, { force: true }); }
  });

  it('retries a definite offline send but keeps an ambiguous remote outcome blocked after restart', async () => {
    const file = join(tmpdir(), 'direct-im-' + randomUUID() + '.sqlite');
    let db = new KernelDatabase(file);
    try {
      const first = fixture(db);
      const send = vi.fn()
        .mockRejectedValueOnce(new CommunicationTransportError({ kind: 'blocked', code: 'ONEBOT_OFFLINE' }))
        .mockRejectedValueOnce(new CommunicationTransportError({ kind: 'blocked', code: 'ONEBOT_SEND_UNCONFIRMED' }));
      first.routes.receive('onebot', 'assistant', input);
      const reply = queueReply(first.service, first.service.listInbox()[0]!.message);
      expect(await first.service.flushOutbox()).toBe(0);
      expect(first.service.listOutbox()[0]?.lastFailure?.code).toBe('IM_ORIGINAL_ACCOUNT_UNAVAILABLE');
      first.routes.bind('onebot', 'assistant', { send });
      first.service.retryPending(reply.id);
      expect(await first.service.flushOutbox()).toBe(0);
      expect(first.service.listOutbox()[0]?.lastFailure?.code).toBe('ONEBOT_OFFLINE');
      first.service.retryPending(reply.id);
      expect(await first.service.flushOutbox()).toBe(0);
      expect(first.service.listOutbox()[0]?.lastFailure?.code).toBe('IM_SEND_UNCONFIRMED');
      expect(send).toHaveBeenCalledTimes(2);
      db.close();
      db = new KernelDatabase(file);
      const resumed = fixture(db);
      resumed.routes.bind('onebot', 'assistant', { send });
      resumed.service.retryPending(reply.id);
      expect(await resumed.service.flushOutbox()).toBe(0);
      expect(resumed.service.listOutbox()[0]).toMatchObject({ state: 'pending', lastFailure: { code: 'IM_SEND_UNCONFIRMED' } });
      expect(send).toHaveBeenCalledTimes(2);
    } finally { db.close(); rmSync(file, { force: true }); }
  });
});

describe('QQ 群原始地址和跨群交互关系', () => {
  const assistant = '10001';
  function speech(groupId: string, id: string, group: Partial<NonNullable<IncomingDirectMessage['group']>> = {}) {
    return {
      contactId: '20002', conversationId: groupId, messageId: id,
      occurredAt: '2026-11-27T13:01:02.000Z', text: '南京明天会下雨吗？',
      group: { isFriend: false, mentionedIds: [], repliedToSelf: false, ...group },
    };
  }

  it('首次指向助手才建关系，重启后在其他共同群收件；不同助手账号与较早消息不继承关系', () => {
    const file = join(tmpdir(), 'group-im-' + randomUUID() + '.sqlite');
    let db = new KernelDatabase(file);
    try {
      const { routes, service } = fixture(db);
      routes.receive('onebot', assistant, speech('501', '1'));
      routes.receive('onebot', assistant, speech('501', '2', { mentionedIds: ['999'] }));
      expect(service.listPeers()).toEqual([]);
      expect(service.listInbox()).toEqual([]);
      const first = speech('501', '3', { mentionedIds: [assistant], senderName: '阿禾' });
      routes.receive('onebot', assistant, first);
      routes.receive('onebot', assistant, first);
      const msg = service.listInbox()[0]!.message;
      expect(service.listInbox()).toHaveLength(1);
      expect(msg).toMatchObject({
        senderPeerId: directPeerId('onebot', assistant, first.contactId), text: first.text, createdAt: first.occurredAt,
        location: { kind: 'group', id: 'im-qq-group:10001:501' }, targetPeerIds: [identity.agentId],
      });
      expect(routes.groupContext(msg.id, msg.location.id, msg.senderPeerId)).toMatchObject({
        groupId: '501', mentionedSelf: true, previouslyInteracted: false, senderName: '阿禾',
      });
      db.close();
      db = new KernelDatabase(file);
      const resumed = fixture(db);
      resumed.routes.receive('onebot', assistant, speech('502', '4'));
      resumed.routes.receive('onebot', 'another-account', speech('502', '5'));
      resumed.routes.receive('onebot', assistant, { ...speech('502', '6'), occurredAt: '2026-11-26T13:01:02.000Z' });
      const all = resumed.service.listInbox();
      expect(all).toHaveLength(2);
      const second = all.find(row => row.message.id !== msg.id)!.message;
      expect(resumed.routes.groupContext(second.id, second.location.id, second.senderPeerId)).toMatchObject({
        groupId: '502', previouslyInteracted: true, mentionedSelf: false,
      });
      expect(second.targetPeerIds).toEqual([]);
      expect(resumed.routes.isGroupSource(second.id, msg.location.id, second.senderPeerId)).toBe(false);
      expect(resumed.routes.isGroupSource(second.id, second.location.id, 'someone-else')).toBe(false);
    } finally { db.close(); rmSync(file, { force: true }); }
  });

  it('好友可直接发言，回复只发往已认证的原群，同群其他人引用这份回信可建立独立关系', async () => {
    const db = new KernelDatabase(':memory:');
    try {
      const { routes, service } = fixture(db);
      const send = vi.fn().mockResolvedValue('99');
      routes.bind('onebot', assistant, { send });
      routes.receive('onebot', assistant, speech('501', '1', { isFriend: true }));
      const source = service.listInbox()[0]!.message;
      const reply = queueReply(service, source);
      const peer = service.getPeer(source.senderPeerId)!;
      for (const changed of [
        { ...reply, audiencePeerIds: [peer.id, identity.agentId] },
        { ...reply, location: { kind: 'group' as const, id: 'im-qq-group:10001:502' } },
        { ...reply, location: { kind: 'direct' as const, id: source.location.id } },
      ]) await expect(routes.send(peer, changed)).rejects.toMatchObject({ code: 'IM_ORIGINAL_CONVERSATION_UNAVAILABLE' });
      expect(await service.flushOutbox()).toBe(1);
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        kind: 'group', conversationId: '501', sourceMessageId: '1', accountId: assistant,
      }), reply.text, reply.id);
      routes.receive('onebot', assistant, { ...speech('502', '2'), contactId: '30003', replyTo: '99' });
      expect(service.listInbox()).toHaveLength(1);
      routes.receive('onebot', assistant, { ...speech('501', '3'), contactId: '30003', replyTo: '99' });
      const quoted = service.listInbox().find(row => row.message.replyTo === reply.id)!.message;
      expect(routes.groupContext(quoted.id, quoted.location.id, quoted.senderPeerId)).toMatchObject({
        senderId: '30003', isFriend: false, repliedToSelf: true, quote: { messageId: '99', assistantText: reply.text },
      });
      routes.receive('onebot', assistant, { ...speech('502', '4'), contactId: '30003', replyTo: '99' });
      expect(service.listInbox()).toHaveLength(3);
      const crossGroup = service.listInbox().find(row => row.message.location.id === 'im-qq-group:10001:502')!.message;
      expect(routes.groupContext(crossGroup.id, crossGroup.location.id, crossGroup.senderPeerId)?.quote)
        .toEqual({ messageId: '99' });
      expect(crossGroup.replyTo).toBeUndefined();
      routes.receive('onebot', assistant, { ...speech('501', '5', { repliedToSelf: true }), contactId: '40004', replyTo: '77' });
      const manual = service.listInbox().find(row => row.message.senderPeerId === 'im:onebot:10001:40004')!.message;
      expect(routes.groupContext(manual.id, manual.location.id, manual.senderPeerId)).toMatchObject({
        repliedToSelf: true, quote: { messageId: '77' },
      });
      expect(routes.groupContext(manual.id, manual.location.id, manual.senderPeerId)?.quote).not.toHaveProperty('assistantText');
    } finally { db.close(); }
  });
});
