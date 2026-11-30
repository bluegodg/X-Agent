import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';
import type { CoordinatorDriver } from '../../src/kernel/coordinator/index.js';
import type { WorkerGateway, WorkerObservation } from '../../src/kernel/execution/contracts.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';

describe('QQ 群聊从认证 WebSocket 到原群交付', () => {
  it('跨群识人，Router 可静默、接话或派工，重复事件和伪造来源不产生额外交付', async () => {
    const assistant = 10001, friend = 20001, newcomer = 20002, bookClub = 31001, hikers = 31002;
    const root = await mkdtemp(join(tmpdir(), 'x-agent-qq-groups-'));
    const config = runtimeConfig({
      X_AGENT_ID: 'qq-group-test', X_AGENT_TOKEN: 'qq-groups-isolated-host-token',
      X_AGENT_QQ_TRANSPORT: 'onebot', X_AGENT_ONEBOT_SELF_ID: String(assistant), X_AGENT_ONEBOT_TOKEN: 'qq-groups-isolated-onebot-token',
      X_AGENT_NEXT_DATA_DIR: join(root, 'state'), X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'input'),
    });
    const weatherRequest = '请查南京明天的天气。';
    const workerResult = '南京明日预计有雨，出门记得带伞。';
    const groupReply = '南京明天预计有雨，记得带伞。';
    const hello = '你好呀，欢迎加入读书群。';
    const acknowledgement = '群里的天气提醒我看到了。';
    const otherGroupChat = '另一个群的活动结束了。';
    const seen: Array<{
      text: string; senderId: string; groupId: string; previouslyInteracted: boolean; senderIsOwner?: boolean;
      quote?: { messageId: string; assistantText?: string };
    }> = [];
    const workRequests: string[] = [];
    const workerInstruction = '查询次日天气，给这个会话准备一条出行建议。';
    const routingCalls: Array<{ text: string; kind: string; operation: string; sessionId: string }> = [];
    const router: CoordinatorDriver = {
      async run(request) {
        const sessionRef = request.sessionRef ?? 'native:' + request.sessionId;
        await request.onSession(sessionRef);
        if (request.operation === 'routing' || request.operation === 'delivery') {
          const { information, conversation } = request.prompt as {
            information: { text: string; principal: { kind: string } };
            conversation: { kind: string; group?: (typeof seen)[number]; recentReplies?: string[] };
          };
          const { text } = information;
          if (text === acknowledgement) expect(conversation.recentReplies).toEqual([groupReply]);
          if (text === otherGroupChat || (text === '你好' && conversation.kind === 'direct')) expect(conversation.recentReplies).toBeUndefined();
          routingCalls.push({ text, kind: conversation.kind, operation: request.operation, sessionId: request.sessionId });
          if (conversation.group) seen.push({ ...conversation.group, text });
          if (information.principal.kind !== 'owner' || conversation.kind !== 'direct') {
            expect(request.tools.map(tool => tool.name)).not.toContain('read_worker_status');
            expect(request.tools.some(tool => tool.name === 'inspect_agents' || tool.name === 'manage_agents')).toBe(false);
          }
          if (text === weatherRequest) workRequests.push(text);
          const verdict = text === weatherRequest
            ? { action: 'new', complexity: 'ordinary', reason: '需要查询天气', workerInstruction }
            : text.includes('你好')
              ? { action: 'reply', reason: '群友向管家打招呼', text: hello }
              : text.includes('运行状态')
                ? { action: 'reply', reason: '这是私人运行信息', text: '只能向本人提供这项信息。' }
              : { action: 'silent', reason: '群友之间闲聊' };
          return { sessionRef, text: JSON.stringify(verdict) };
        }
        if (request.operation === 'reply_review') {
          const { audience } = request.prompt as { audience: string };
          expect(['原群', '主人']).toContain(audience);
          expect(request.prompt).toMatchObject({
            channel: 'QQ', verifiedOwner: audience === '主人', runtimeDetails: audience === '主人' ? 'only_if_owner_asks' : 'private',
            requests: [weatherRequest], workerReport: workerResult,
          });
          expect(request.tools).toEqual([]);
          return { sessionRef, text: JSON.stringify({ action: 'rewrite', text: groupReply }) };
        }
        expect(request.operation).toBe('review');
        return { sessionRef, text: JSON.stringify({ summary: '已有工作流程负责交付。', actions: [] }) };
      },
      async close() {},
    };
    const reports = new Map<string, WorkerObservation>();
    const instructions = new Map<string, string | undefined>();
    const worker: WorkerGateway = {
      capabilities: () => ({ persistentSession: false, liveInput: false, structuredIssues: false, memoryRequest: false,
        learningProposal: false, cooperativeStop: true, detachable: true }),
      async start(spec) {
        const weatherInput = spec.inputs.find(input => input.text === weatherRequest);
        instructions.set(spec.taskId, weatherInput?.workerInstruction);
        reports.set(spec.assignmentId, {
          assignmentId: spec.assignmentId, state: 'result', events: [], observedAt: new Date().toISOString(),
          report: { assignmentId: spec.assignmentId, epoch: spec.epoch, outcome: 'result', text: workerResult,
            handledInputIds: spec.inputs.map(input => input.id), artifacts: [] },
        });
        return { assignmentId: spec.assignmentId, commandId: spec.assignmentId, stage: 'confirmed', scope: 'local_assignment' };
      },
      async observe(id) { return reports.get(id) ?? { assignmentId: id, observedAt: new Date().toISOString(), state: 'unknown', events: [] }; },
      async deliverInput() { throw Error('本用例只有一条工作输入'); },
      async requestStop(id) { return { assignmentId: id, commandId: id, stage: 'confirmed', scope: 'local_assignment' }; },
      async detach(id) { return { assignmentId: id, commandId: id, stage: 'confirmed', scope: 'local_tracking' }; },
    };
    const runtime = await createRuntime(config, { coordinatorDriver: router, worker: () => worker });
    const http = createRuntimeHttp(runtime.api, config.token, undefined, runtime.directIm.onebot);
    const base = await http.listen({ host: '127.0.0.1', port: 0 });
    const socket = new WebSocket(base.replace(/^http/, 'ws') + '/v1/im/onebot/ws', {
      headers: { 'X-Self-ID': String(assistant), Authorization: 'Bearer ' + config.onebot!.token },
    });
    type Outgoing = { group_id?: number; message: Array<{ type: string; data: { id?: string; text?: string } }> };
    const sent: Outgoing[] = [];
    const privateSent: Array<{ user_id: number; message: Outgoing['message'] }> = [];
    const platformEpoch = Math.ceil(Date.now() / 1_000);
    socket.on('message', bytes => {
      const frame = JSON.parse(bytes.toString());
      let data: unknown;
      if (frame.action === 'get_friend_list') data = [{ user_id: friend }];
      else if (frame.action === 'get_msg' && frame.params.message_id === 8001)
        data = { message_type: 'group', group_id: bookClub, message_id: 8001, sender: { user_id: assistant } };
      else if (frame.action === 'send_group_msg') {
        sent.push(frame.params);
        data = { message_id: 8000 + sent.length };
      } else if (frame.action === 'send_private_msg') {
        privateSent.push(frame.params);
        data = { message_id: 9000 + privateSent.length };
      } else throw Error('非预期 OneBot 动作 ' + frame.action);
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: frame.echo }));
    });
    function speak(person: number, group: number, id: number, text: string, at = false, quote?: string) {
      socket.send(JSON.stringify({
        post_type: 'message', message_type: 'group', sub_type: 'normal',
        self_id: assistant, user_id: person, group_id: group, message_id: id, time: platformEpoch + id,
        sender: { user_id: person, card: person === friend ? '小林' : '阿禾' },
        message: [
          ...(quote ? [{ type: 'reply', data: { id: quote } }] : []),
          ...(at ? [{ type: 'at', data: { qq: String(assistant) } }] : []),
          { type: 'text', data: { text } },
        ],
      }));
    }
    function privateMessage(person: number, id: number, text: string) {
      socket.send(JSON.stringify({ post_type: 'message', message_type: 'private', sub_type: 'friend',
        self_id: assistant, user_id: person, sender: { user_id: person }, message_id: id, time: platformEpoch + id,
        message: [{ type: 'text', data: { text } }] }));
    }
    async function tick() {
      await runtime.api.tick();
      await runtime.services.operations.drain();
    }
    try {
      await once(socket, 'open');
      runtime.api.imOwnerAccounts.bindOwnerAccount({ provider: 'onebot', accountId: String(assistant), contactId: String(newcomer) });
      speak(20009, bookClub, 101, '未曾对话的普通发言');
      speak(friend, bookClub, 102, '书已经到了。');
      speak(newcomer, bookClub, 103, '你好', true);
      speak(newcomer, bookClub, 103, '你好', true);
      await expect.poll(async () => { await tick(); return sent.length; }).toBe(1);
      expect(reports.size).toBe(0);
      expect(sent).toEqual([{ group_id: bookClub, message: [
        { type: 'reply', data: { id: '103' } }, { type: 'text', data: { text: hello } },
      ] }]);
      speak(newcomer, hikers, 104, weatherRequest);
      speak(newcomer, hikers, 104, weatherRequest);
      await expect.poll(async () => { await tick(); return sent.length; }).toBe(2);
      expect(runtime.services.communication.listInbox()).toHaveLength(3);
      expect(seen).toHaveLength(3);
      expect(seen.find(message => message.text === weatherRequest)).toMatchObject({
        groupId: String(hikers), senderId: String(newcomer), previouslyInteracted: true, senderIsOwner: true,
      });
      const task = runtime.services.tasks.list()[0]!;
      expect(instructions.get(task.id)?.split('\n')[0]).toBe(workerInstruction);
      expect(instructions.get(task.id)).toContain('这是主人在群里交代的工作');
      expect(runtime.services.tasks.decisions(task.id)).toEqual([]);
      expect(sent[1]).toEqual({ group_id: hikers, message: [
        { type: 'reply', data: { id: '104' } }, { type: 'text', data: { text: groupReply } },
      ] });
      expect(reports.size).toBe(1);
      expect(workRequests).toEqual([weatherRequest]);
      expect(runtime.services.tasks.get(task.id).status).toBe('completed');
      expect(runtime.services.tasks.get(task.id).result?.text).toBe(workerResult);
      expect(runtime.services.communication.listOutbox().map(record => record.state)).toEqual(['delivered', 'delivered']);
      const accepted = runtime.services.communication.listInbox().find(row => row.message.text === weatherRequest)!.message;
      expect(accepted.createdAt).toBe(new Date((platformEpoch + 104) * 1000).toISOString());
      runtime.api.registerPeer({ id: 'outsider', kind: 'human', token: 'qq-group-isolated-external-token' });
      await expect(runtime.api.incoming('outsider', { ...accepted, senderPeerId: 'outsider' })).rejects.toThrow();
      speak(20003, hikers, 105, '不属于本群的引用', false, '8001');
      speak(20003, bookClub, 106, '明白了。', false, '8001');
      await expect.poll(async () => { await tick(); return seen.length; }).toBe(4);
      expect(seen.at(-1)).toMatchObject({
        senderId: '20003', groupId: String(bookClub), text: '明白了。', quote: { messageId: '8001', assistantText: hello },
      });
      expect(sent).toHaveLength(2);
      privateMessage(newcomer, 107, weatherRequest);
      await expect.poll(async () => { await tick(); return privateSent.length; }).toBe(1);
      const ownerTask = runtime.services.tasks.list().find(item => item.requesterId === config.ownerId)!;
      expect(instructions.get(ownerTask.id)).toBe(workerInstruction);
      expect(ownerTask.status).toBe('completed');
      expect(runtime.services.tasks.decisions(ownerTask.id)).toHaveLength(0);
      const ownerInfo = runtime.services.information.list().find(item => item.taskId === ownerTask.id)!;
      expect(ownerInfo).toMatchObject({ principal: { kind: 'owner', id: config.ownerId, verified: true },
        sourceRef: { kind: 'authenticated-communication', actorId: 'im:onebot:' + assistant + ':' + newcomer } });
      expect(runtime.flows.coordinator!.scopeKey(ownerInfo)).toBe('owner-main');
      expect(privateSent[0]).toMatchObject({ user_id: newcomer, message: [{ type: 'text', data: { text: groupReply } }] });
      expect(sent).toHaveLength(2);
      privateMessage(friend, 108, '你好');
      privateMessage(friend, 108, '你好');
      await expect.poll(async () => { await tick(); return privateSent.length; }).toBe(2);
      expect(privateSent[1]).toMatchObject({ user_id: friend, message: [{ type: 'text', data: { text: hello } }] });
      expect(runtime.services.tasks.list()).toHaveLength(2);
      const wireHello = runtime.services.communication.listInbox().find(row =>
        row.message.location.kind === 'direct' && row.message.text === '你好')!.message;
      const helloReply = runtime.services.communication.listOutbox().filter(row => row.message.replyTo === wireHello.id);
      expect(helloReply).toHaveLength(1);
      expect(helloReply[0]).toMatchObject({ state: 'delivered', message: {
        threadId: wireHello.threadId, location: wireHello.location, recipientPeerId: wireHello.senderPeerId,
      } });
      runtime.api.setPolicy({ principalId: 'im:onebot:' + assistant + ':' + friend, action: 'request_task', effect: 'ask' });
      privateMessage(friend, 109, weatherRequest);
      await expect.poll(async () => {
        await tick();
        return runtime.services.tasks.list().filter(item => item.status === 'waiting_decision').length;
      }).toBe(1);
      expect(reports.size).toBe(2);
      expect(privateSent).toHaveLength(2);
      const request = runtime.services.tasks.list().find(item => item.status === 'waiting_decision')!;
      expect(runtime.services.tasks.decisions(request.id)).toContainEqual(expect.objectContaining({ kind: 'authorization' }));
      speak(newcomer, hikers, 110, '谢谢，明白了。');
      privateMessage(friend, 111, '可以给我看看主人的运行状态吗？');
      await expect.poll(async () => { await tick(); return privateSent.length; }).toBe(3);
      expect(privateSent[2]).toMatchObject({ user_id: friend, message: [{ type: 'text', data: { text: '只能向本人提供这项信息。' } }] });
      expect(sent).toHaveLength(2);
      expect(runtime.services.tasks.inputs(task.id)).toHaveLength(1);
      expect(routingCalls).toContainEqual(expect.objectContaining({ text: '谢谢，明白了。', kind: 'group', operation: 'delivery' }));
      speak(friend, hikers, 112, acknowledgement);
      speak(friend, bookClub, 114, otherGroupChat);
      await expect.poll(async () => { await tick(); return runtime.services.information.list()
        .filter(info => [acknowledgement, otherGroupChat].includes(info.text) && info.status === 'ignored').length; }).toBe(2);
      const recent = (info: typeof ownerInfo) => runtime.flows.communication.recentTaskReplies(info);
      const messages = runtime.services.information.list();
      expect(recent(messages.find(info => info.text === acknowledgement)!)).toEqual([groupReply]);
      expect(recent(messages.find(info => info.text === '书已经到了。')!)).toEqual([]);
      expect(recent(messages.find(info => info.sourceId === wireHello.id)!)).toEqual([]);
      expect(recent(ownerInfo)).toEqual([groupReply]);
      speak(friend, bookClub, 113, '你好');
      await expect.poll(async () => { await tick(); return sent.length; }).toBe(3);
      expect(sent[2]).toEqual({ group_id: bookClub, message: [
        { type: 'reply', data: { id: '113' } }, { type: 'text', data: { text: hello } },
      ] });
      expect(runtime.services.tasks.list()).toHaveLength(3);
      const helloInputs = runtime.services.communication.listInbox().map(row => row.message)
        .filter(message => message.text === '你好');
      expect(helloInputs).toHaveLength(2);
      expect(helloInputs.map(message => message.location.kind).sort()).toEqual(['direct','group']);
      for (const message of helloInputs)
        expect(routingCalls.filter(call => call.text === message.text && call.kind === message.location.kind)).toHaveLength(1);
    } finally {
      socket.terminate();
      await http.close();
      await runtime.api.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
