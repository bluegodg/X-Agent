import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { CoordinatorDriver } from '../../src/kernel/coordinator/index.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';

describe('QQ 群公开对话的 Router 判断', () => {
  it('QQ 正文根据收件人的格式要求选择普通文本或逐字保留', async () => {
    const root = await mkdtemp(join(tmpdir(), 'xagent-qq-reply-format-'));
    let verbatim = false;
    const runtime = await createRuntime(runtimeConfig({
      X_AGENT_NEXT_DATA_DIR: join(root, 'state'), X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'input'), X_AGENT_HOST_WORKER_ENABLED: 'false', X_AGENT_TOKEN: 'test-qq-editor-token',
    }), { coordinatorDriver: {
      async run(input) {
        expect(input.operation).toBe('reply_review');
        expect(input.prompt).toMatchObject({ verifiedOwner: false, runtimeDetails: 'private' });
        expect(input.sessionRef).toBeUndefined();
        await input.onSession(input.sessionId);
        return { sessionRef: input.sessionId, text: JSON.stringify({ action: 'keep', verbatim }) };
      }, async close() {},
    } });
    const recipientId = 'im:onebot:100:200';
    try {
      const raw = '**欢迎来到读书会**';
      const review = async (request: string) => {
        const {information: source} = runtime.services.information.receive({
          text: request, principal: {kind: 'human', verified: true, id: recipientId}, sourceId: request,
          sourceRef: { id: request, actorId: recipientId, kind: 'authenticated-communication', occurredAt: new Date().toISOString() },
          location: {kind: 'direct', id: 'qq-chat', audienceIds: [recipientId], targetIds: []},
        });
        return runtime.flows.coordinator!.reviewReply({
          source, requests: [request], verifiedOwner: false, includesCurrentOwnerRequest: false, recipientId, files: [],
          text: raw, taskId: 'task', assignmentId: 'assignment', replyKey: source.id,
        });
      };
      expect(await review('写一句欢迎词')).toBe('欢迎来到读书会');
      verbatim = true;
      expect(await review('请把上面这句的 Markdown 源码逐字发来')).toBe(raw);
    } finally { await runtime.api.close(); await rm(root, { recursive: true, force: true }); }
  });
  it('按原群续接公开上下文，重试复用有效判断，格式错误可以重试', async () => {
    const root = await mkdtemp(join(tmpdir(), 'xagent-qq-group-router-'));
    const config = runtimeConfig({
      X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'input'),
      X_AGENT_HOST_WORKER_ENABLED: 'false',
      X_AGENT_TOKEN: 'qq-group-router-test-token',
      X_AGENT_QQ_TRANSPORT: 'onebot', X_AGENT_ONEBOT_SELF_ID: '900', X_AGENT_ONEBOT_TOKEN: 'qq-group-router-wire-token',
    });
    const calls: Parameters<CoordinatorDriver['run']>[0][] = [];
    const outputs = [
      { action: 'silent', reason: '两位群友在打招呼' },
      { action: 'reply', reason: '直接向助手问好', text: '晚上好！' },
      { action: 'new', complexity: 'ordinary', reason: '需要查当天的天气' },
      { action: 'reply', reason: '缺少回复正文' },
      { action: 'reply', reason: '直接跟助手道别', text: '下次见！' },
    ];
    const driver: CoordinatorDriver = {
      async run(request) {
        const sessionRef = request.sessionRef ?? 'native:' + request.sessionId;
        await request.onSession(sessionRef);
        await request.beforeModelRequest?.();
        if (request.operation === 'review') return { sessionRef, text: JSON.stringify({ summary: '已核对任务状态', actions: [] }) };
        expect(request.operation).toBe('routing');
        calls.push(request);
        return { sessionRef, text: JSON.stringify(outputs.shift()) };
      },
      async close() {},
    };
    const runtime = await createRuntime(config, { coordinatorDriver: driver });
    const http = createRuntimeHttp(runtime.api, config.token, undefined, runtime.directIm.onebot);
    const origin = await http.listen({ host: '127.0.0.1', port: 0 });
    const socket = new WebSocket(origin.replace(/^http/, 'ws') + '/v1/im/onebot/ws', {
      headers: { 'X-Self-ID': '900', Authorization: 'Bearer ' + config.onebot!.token },
    });
    try {
      const sent: string[] = [];
      socket.on('message', raw => {
        const frame = JSON.parse(raw.toString());
        let data: unknown;
        if (frame.action === 'get_friend_list') data = [10,11,12].map(user_id => ({ user_id }));
        else if (frame.action === 'send_group_msg') {
          sent.push(frame.params.message.find((part: {type: string}) => part.type === 'text').data.text);
          data = { message_id: 1000 + sent.length };
        } else throw new Error('Unexpected OneBot action ' + frame.action);
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: frame.echo }));
      });
      await once(socket, 'open');
      const hear = async (groupId: string, senderId: string, messageId: string, text: string, mentionedSelf = false) => {
        socket.send(JSON.stringify({ post_type: 'message', message_type: 'group', sub_type: 'normal',
          self_id: 900, user_id: Number(senderId), group_id: Number(groupId), message_id: Number(messageId),
          time: Date.parse('2026-11-28T01:00:00Z') / 1000, sender: { user_id: Number(senderId) },
          message: [...(mentionedSelf ? [{ type: 'at', data: { qq: '900' } }] : []), { type: 'text', data: { text } }],
        }));
        const find = () => runtime.services.information.list().find(message => message.text.endsWith(text));
        await expect.poll(async () => {
          await runtime.api.tick();
          return find()?.status;
        }).toMatch(/^(ignored|reply_queued|bound)$/);
        return find()!;
      };
      expect(await hear('100', '10', '1', '晚上好，小林')).toMatchObject({ status: 'ignored' });
      expect(await hear('100', '11', '2', '管家好', true)).toMatchObject({ replyText: '晚上好！' });
      expect(await hear('100', '11', '2', '管家好', true)).toMatchObject({ replyText: '晚上好！' });
      expect((await hear('200', '11', '3', '帮查广州天气')).taskId).toBeTruthy();
      expect(calls).toHaveLength(3);
      expect(calls[1]!.sessionRef).toBe('native:' + calls[0]!.sessionId);
      expect(calls[2]!.sessionId).not.toBe(calls[0]!.sessionId);
      expect(calls[2]!.sessionRef).toBeUndefined();
      expect(calls.every(call => call.operation === 'routing' && !call.tools.length)).toBe(true);
      expect(calls[1]!.prompt).toMatchObject({
        information: { text: expect.stringContaining('管家好'), sourceRef: { occurredAt: '2026-11-28T01:00:00.000Z' } },
        conversation: { kind: 'group', group: { accountId: '900', groupId: '100', senderId: '11', mentionedSelf: true } },
      });
      expect(await hear('200', '12', '4', '再见')).toMatchObject({ replyText: '下次见！' });
      await expect.poll(async () => { await runtime.api.tick(); return sent; }).toEqual(['晚上好！', '下次见！']);
      expect(calls).toHaveLength(5);
      expect(calls[4]!.prompt).toMatchObject({ information: { text: '再见' }, correction: { code: 'INVALID_ROUTING_PROPOSAL' } });
      expect(runtime.services.tasks.list()).toHaveLength(1);
    } finally {
      socket.terminate();
      await http.close();
      await runtime.api.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
