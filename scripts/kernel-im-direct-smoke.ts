import assert from 'node:assert/strict';
import { createHash, createPrivateKey, randomUUID, sign } from 'node:crypto';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { defaultHttpInstance, type EventDispatcher, WSClient } from '@larksuiteoapi/node-sdk';
import { WebSocket } from 'ws';
import { directPeerId, type DirectProvider } from '../src/runtime/adapters/communication/direct-im.js';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';
import { renderQqReplyText } from '../src/runtime/shared/qq-reply-text.js';

// 真实 Router 模型和本机 Pi；QQ 官方签名回调、OneBot WS 或飞书 SDK 在隔离平台边界验证。
// pnpm smoke:im [qqbot|onebot|feishu] [--group|--chat|--identity|--file|--whoami|--owner|--owner-statement|--ask|--thanks]。
// --chat 与群聊冒烟使用同一句招呼。--owner-statement 使用已绑定的主人身份。
const selection = process.argv[2];
const groupExercise = process.argv[3] === '--group';
const identityQuestion = process.argv[3] === '--identity';
const fileRequest = process.argv[3] === '--file';
const whoAmI = process.argv[3] === '--whoami';
const ownerStatement = process.argv[3] === '--owner-statement';
const askAcceptance = process.argv[3] === '--ask';
const thanksAfterDelivery = process.argv[3] === '--thanks';
const greeting = process.argv[3] === '--chat';
const social = greeting || identityQuestion || ownerStatement || whoAmI;
const ownerChat = process.argv[3] === '--owner' || ownerStatement;
assert(!selection || ['qqbot', 'onebot', 'feishu'].includes(selection), 'Expected qqbot, onebot or feishu');
assert(!groupExercise || selection === 'qqbot', 'Use qqbot for the official group exercise');
assert(!process.argv[3] || groupExercise || fileRequest || social || ownerChat || askAcceptance || thanksAfterDelivery, 'Unknown IM scenario');
assert(!(fileRequest || whoAmI) || selection === 'onebot' || selection === 'qqbot', 'Select a QQ adapter for this exercise');
assert(!thanksAfterDelivery || selection === 'onebot', 'The follow-up exercise uses the OneBot test peer');
assert(process.env.DEEPSEEK_API_KEY, 'Set the model provider credential before running');
const root = resolve('.x-agent-next/verification', 'im-direct-' + Date.now());
await mkdir(root, { recursive: true });
const exercise = async (provider: DirectProvider) => {
  const directory = join(root, provider);
  await mkdir(join(directory, 'input'), { recursive: true });
  const appId = 'cli_' + randomUUID().replaceAll('-', '').slice(0, 16);
  const assistant = provider === 'feishu' ? appId : '220000001';
  const colleague = provider === 'onebot' ? '220000002' : provider === 'qqbot' ? 'OPENID_TEST_MEMBER' : 'ou_test_colleague';
  const chat = groupExercise ? 'OPENID_TEST_GROUP' : provider === 'feishu' ? 'oc_test_direct' : colleague;
  const incomingId = provider === 'onebot' ? '501' : provider === 'qqbot' ? 'ROBOT1.0_incoming' : 'om_private_request';
  const outgoingId = provider === 'onebot' ? '502' : provider === 'qqbot' ? 'ROBOT1.0_outgoing' : 'om_private_result';
  const contact = directPeerId(provider, assistant, colleague);
  const reference = 'IM-' + randomUUID().slice(0, 8).toUpperCase();
  const prompt = fileRequest ? '你好，帮我写一个helloworld python文件。' : identityQuestion ? '你好呀，请问你是谁？'
    : whoAmI ? '可以说说我是谁嘛？' : ownerStatement ? '我是你主人' : greeting ? '测试助手，晚上好呀！很高兴认识你。'
    : '我是读书会的小林，请为本周的读书会写一句欢迎词，句末保留活动代号 ' + reference + '。';
  const received: string[] = [];
  const transfers: Array<{ name: string; fileId: string; contactId: string; contentHash: string; bytes: number }> = [];
  const actions: string[] = [];
  const decisionsTaken: Array<{ id: string; kind: string; approved: boolean; at: string }> = [];
  let fileVerification: { artifactId: string; replyId: string; stdout: string; downloaded: string } | undefined;
  let receivedFile: Buffer | undefined;
  const token = randomUUID();
  const bridgeToken = randomUUID();
  const config = runtimeConfig({
    X_AGENT_ID: 'assistant-' + reference, X_AGENT_OWNER_ID: 'owner-' + reference,
    X_AGENT_TOKEN: token, X_AGENT_NEXT_PORT: '0',
    X_AGENT_NEXT_DATA_DIR: join(directory, 'state'), X_AGENT_READ_ROOT: join(directory, 'input'),
    X_AGENT_ACTIVATION_DIR: join(directory, 'activity'), X_AGENT_NEXT_ARTIFACT_ROOT: join(directory, 'artifacts'),
    X_AGENT_PI_AGENT_DIR: join(directory, 'pi'), X_AGENT_PI_WORKSPACE_DIR: join(directory, 'worker'),
    X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER || 'deepseek',
    X_AGENT_MODEL: process.env.X_AGENT_MODEL || 'deepseek-flash', X_AGENT_WORKER_HARNESS: 'pi',
    X_AGENT_CODEX_ENABLED: 'false', X_AGENT_CLAUDE_ENABLED: 'false', X_AGENT_DSH_ENABLED: 'false',
    ...(provider === 'qqbot' ? { X_AGENT_QQ_BOT_APP_ID: assistant, X_AGENT_QQ_BOT_APP_SECRET: bridgeToken.replaceAll('-', '') } :
      provider === 'onebot' ? { X_AGENT_QQ_TRANSPORT: 'onebot', X_AGENT_ONEBOT_SELF_ID: assistant, X_AGENT_ONEBOT_TOKEN: bridgeToken } :
      { X_AGENT_FEISHU_APP_ID: assistant, X_AGENT_FEISHU_APP_SECRET: randomUUID() }),
  });
  let dispatcher: EventDispatcher | undefined;
  let socket: WebSocket | undefined;
  let endpointError: string | undefined;
  const startedAt = new Date().toISOString();
  if (provider === 'qqbot') {
    const nativeFetch = globalThis.fetch;
    mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== 'https://api.bot.qq.com') return nativeFetch(input, init);
      if (url.pathname === '/app/getAppAccessToken') {
        assert.deepEqual(JSON.parse(String(init?.body)), { appId: assistant, clientSecret: config.qqbot!.appSecret });
        return Response.json({ access_token: 'controlled-access-token', expires_in: 7200 });
      }
      const base = '/v2/' + (groupExercise ? 'groups/' : 'users/') + chat;
      assert.equal(new Headers(init?.headers).get('authorization'), 'QQBot controlled-access-token');
      const body = JSON.parse(String(init?.body));
      if (fileRequest && url.pathname === base + '/files') {
        assert.equal(body.srv_send_msg, false);
        assert.equal(body.file_type, 4);
        receivedFile = Buffer.from(body.file_data, 'base64');
        transfers.push({ name: body.file_name, contactId: colleague, fileId: 'official-file-receipt',
          contentHash: createHash('sha256').update(receivedFile).digest('hex'), bytes: receivedFile.length });
        actions.push('upload_file');
        return Response.json({ file_info: 'isolated-file-info' });
      }
      assert.equal(url.pathname, base + '/messages');
      assert.equal(body.msg_id, incomingId);
      if (fileRequest && body.msg_type === 7) {
        assert.equal(body.msg_seq, 2);
        assert.equal(body.media.file_info, 'isolated-file-info');
        actions.push('send_file');
        return Response.json({ id: 'official-file-receipt' });
      }
      assert.equal(body.msg_seq, 1);
      assert.equal(body.msg_type, 0);
      actions.push('send_text');
      received.push(body.content);
      return Response.json({ id: outgoingId });
    });
  }
  if (provider === 'feishu') {
    // SDK 的鉴权输送和 HTTP 对端在此隔离，生产适配器仍负责解包、持久收件和构造回复请求。
    mock.method(WSClient.prototype, 'start', async (options: { eventDispatcher: EventDispatcher }) => {
      dispatcher = options.eventDispatcher;
    });
    mock.method(defaultHttpInstance, 'post', async (_url: string, data: { app_id: string; app_secret: string }) => {
      assert.equal(data.app_id, assistant);
      assert.equal(data.app_secret, config.feishu?.appSecret);
      return { tenant_access_token: 'test-app-token', expire: 7200 };
    });
    mock.method(defaultHttpInstance, 'request', async (request: {
      url: string; headers: { Authorization: string }; data: { content: string; msg_type: string };
    }) => {
      assert.equal(request.url, 'https://open.feishu.cn/open-apis/im/v1/messages/' + incomingId + '/reply');
      assert.equal(request.headers.Authorization, 'Bearer test-app-token');
      assert.equal(request.data.msg_type, 'text');
      received.push(JSON.parse(request.data.content).text);
      return { code: 0, data: { message_id: outgoingId, chat_id: chat } };
    });
  }
  const runtime = await createRuntime(config);
  const requester = ownerChat ? config.ownerId : contact;
  const http = createRuntimeHttp(runtime.api, token, undefined, runtime.directIm.onebot, runtime.directIm.qqbot);
  const records = () => ({
    startedAt, at: new Date().toISOString(), channel: provider,
    provider: config.provider, model: config.model, realRouter: true,
    piStarted: runtime.services.tasks.list().some(task => runtime.services.execution.listExecutions(task.id).some(e => e.session?.harness === 'pi')),
    host: 'isolated Host', realImAccount: false, realColleagueClient: false,
    endpoint: provider === 'qqbot' ? 'signed loopback QQ webhook with controlled QQ API' :
      provider === 'feishu' ? 'official SDK with controlled WS/HTTP boundary' : 'loopback reverse WebSocket peer',
    assistant, colleague, chat, incomingId, outgoingId, prompt, received,
    ...((fileRequest || whoAmI || askAcceptance) && { actions, decisionsTaken }),
    ...(fileRequest && { transfers, fileVerification }),
    inbox: runtime.services.communication.listInbox(),
    information: runtime.services.information.list(),
    outbox: runtime.services.communication.listOutbox(),
    disclosures: runtime.services.memory.coordinator.disclosures().map(({ id, state, taskId, assignmentId, recipientIds, sourceRefs, purpose, text, deliveryEvidence }) =>
      ({ id, state, taskId, assignmentId, recipientIds, sourceRefs, purpose, text, deliveryEvidence })),
    tasks: runtime.services.tasks.list().map(task => ({
      id: task.id, requesterId: task.requesterId, state: task.status, result: task.result,
      readyDeliveries: runtime.services.tasks.assignments(task.id).map(assignment =>
        runtime.services.tasks.committedResultDelivery(task.id, assignment.id, assignment.readyReplyId)),
      decisions: runtime.services.tasks.decisions(task.id).map(({ kind, question, status }) => ({ kind, question, status })),
      assignments: runtime.services.execution.listExecutions(task.id).map(execution => ({
        id: execution.id, state: execution.state, session: execution.session, report: execution.report,
        inputs: execution.inputs,
      })),
    })),
    router: runtime.services.coordinator.snapshot().turns.map(turn => ({
      id: turn.id, key: turn.key, kind: turn.kind, state: turn.state, principalId: turn.access?.principal.id, nativeRef: turn.nativeRef,
      ...(['routing', 'reply_review'].includes(turn.kind) && { decision: turn.text }),
    })),
  });
  let failure: string | undefined;
  try {
    await http.listen({ host: '127.0.0.1', port: 0 });
    await runtime.directIm.start();
    if (ownerChat) {
      const bound = await http.inject({ method: 'POST', url: '/v1/owner/im-accounts',
        headers: { authorization: 'Bearer ' + token }, payload: { provider, accountId: assistant, contactId: colleague } });
      assert.equal(bound.statusCode, 200);
      // OneBot 时间戳只到秒，使用明确晚于绑定的新来信。
      await delay(1001);
    } else if (!social && !groupExercise && (provider !== 'qqbot' || askAcceptance))
      runtime.api.setPolicy({ principalId: contact, action: 'request_task', effect: askAcceptance ? 'ask' : 'allow' });
    const time = Date.now();
    if (provider === 'qqbot') {
      const body = JSON.stringify({ op: 0, t: groupExercise ? 'GROUP_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE',
        d: { id: incomingId, timestamp: new Date(time).toISOString(), content: prompt,
          author: groupExercise ? { member_openid: colleague, bot: false } : { user_openid: colleague, bot: false },
          ...(groupExercise && { group_openid: chat }) } });
      const signingKey = createPrivateKey({ format: 'der', type: 'pkcs8', key: Buffer.concat([
        Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(config.qqbot!.appSecret),
      ]) });
      const timestamp = String(Math.floor(time / 1000));
      const submit = async (payload: string) => {
        const headers = { 'content-type': 'application/json', 'x-bot-appid': assistant, 'x-signature-timestamp': timestamp,
          'x-signature-ed25519': sign(null, Buffer.from(timestamp + payload), signingKey).toString('hex') };
        const response = await fetch(http.listeningOrigin + '/v1/im/qqbot/webhook', { method: 'POST', headers, body: payload });
        assert.deepEqual(await response.json(), { op: 12, d: 0 });
      };
      if (!groupExercise && !social && !ownerChat) await submit(JSON.stringify({ op: 0, t: 'FRIEND_ADD',
        d: { openid: colleague, timestamp: Number(timestamp) - 1 } }));
      await submit(body);
      await submit(body);
    } else if (provider === 'onebot') {
      const peer = new WebSocket(http.listeningOrigin.replace(/^http/, 'ws') + '/v1/im/onebot/ws', {
        headers: { Authorization: 'Bearer ' + bridgeToken, 'X-Self-ID': assistant, 'X-Client-Role': 'Universal' },
      });
      socket = peer;
      peer.on('message', raw => {
        const action = JSON.parse(raw.toString());
        try {
          actions.push(action.action);
          if (fileRequest && action.action === 'upload_private_file') {
            assert.equal(String(action.params.user_id), colleague);
            assert.match(action.params.name, /^[^/\\]+\.py$/i);
            assert.match(action.params.file, /^base64:\/\//);
            const bytes = Buffer.from(action.params.file.slice('base64://'.length), 'base64');
            assert(bytes.length > 0);
            receivedFile = bytes;
            const fileId = 'qq-test-file-' + randomUUID();
            transfers.push({ name: action.params.name, fileId, contactId: String(action.params.user_id),
              contentHash: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
            peer.send(JSON.stringify({ echo: action.echo, status: 'ok', retcode: 0, data: { file_id: fileId } }));
            return;
          }
          assert.equal(action.action, 'send_private_msg');
          assert.equal(String(action.params.user_id), colleague);
          assert.deepEqual(action.params.message.map((part: { type: string }) => part.type), ['text']);
          received.push(action.params.message[0].data.text);
          peer.send(JSON.stringify({ echo: action.echo, status: 'ok', retcode: 0, data: { message_id: Number(outgoingId) + received.length - 1 } }));
        } catch (error) {
          endpointError = String(error);
          peer.send(JSON.stringify({ echo: action.echo, status: 'failed', retcode: 1, message: 'unexpected test action' }));
        }
      });
      await once(peer, 'open');
      const frame = { time: Math.floor(time / 1000), self_id: Number(assistant), post_type: 'message',
        message_type: 'private', sub_type: 'friend', user_id: Number(colleague), message_id: Number(incomingId),
        message: [{ type: 'text', data: { text: prompt } }] };
      peer.send(JSON.stringify(frame));
      peer.send(JSON.stringify(frame));
    } else {
      assert(dispatcher, 'Expected an active Feishu event dispatcher');
      for (const eventId of ['first', 'redelivery']) {
        await dispatcher.invoke({
          schema: '2.0', header: { event_type: 'im.message.receive_v1', app_id: assistant, event_id: eventId },
          event: { sender: { sender_id: { open_id: colleague }, sender_type: 'user' },
            message: { message_type: 'text', chat_type: 'p2p', chat_id: chat, message_id: incomingId,
              create_time: String(time), content: JSON.stringify({ text: prompt }) } },
        }, { needCheck: false });
      }
    }
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      await runtime.api.tick();
      if (endpointError) throw Error(endpointError);
      const task = runtime.services.tasks.list()[0];
      if (social && received.length && runtime.services.communication.listOutbox().some(r => r.state === 'delivered')) break;
      if (askAcceptance && task?.status === 'waiting_decision' && task.requesterId === contact &&
          runtime.services.tasks.inputs(task.id)[0]?.text === prompt) {
        const approval = runtime.services.tasks.decisions(task.id).find(q =>
          q.kind === 'authorization' && q.recipientId === config.ownerId && q.status === 'pending');
        assert(approval, 'Expected the owner acceptance question for this work');
        assert.equal(runtime.services.execution.listExecutions(task.id).length, 0, 'Worker started before acceptance');
        assert.equal(received.length, 0);
        assert.equal(decisionsTaken.length, 0);
        const result = await http.inject({ method: 'POST', url: '/v1/decisions/' + encodeURIComponent(approval.id),
          headers: { authorization: 'Bearer ' + token }, payload: { approved: true } });
        assert.equal(result.statusCode, 200, result.body);
        decisionsTaken.push({ id: approval.id, kind: approval.kind, approved: true, at: new Date().toISOString() });
        continue;
      }
      if (fileRequest && task && task.requesterId === contact &&
          runtime.services.tasks.inputs(task.id)[0]?.text === prompt) {
        for (const question of runtime.services.tasks.decisions(task.id)) {
          if (question.status !== 'pending' || question.recipientId !== config.ownerId) continue;
          if (question.kind !== 'disclosure') continue;
          const plan = runtime.services.memory.coordinator.disclosures().find(item =>
            item.taskId === task.id && question.question.startsWith('Approve disclosure ' + item.id + ':') &&
            item.recipientIds.includes(contact) && item.recipientIds.every(id => id === contact || id === config.agentId));
          if (plan) {
            await runtime.api.decide(question.id, { approved: true });
            decisionsTaken.push({ id: question.id, kind: question.kind, approved: true, at: new Date().toISOString() });
          }
        }
      }
      if (task?.status === 'completed' && task.result?.replyId &&
          runtime.services.communication.listOutbox().some(record =>
            record.state === 'delivered' && received.includes(record.message.text) &&
            runtime.services.memory.coordinator.disclosure(record.id)?.deliveryEvidence
              .some(item => item.stage === 'transport_accepted'))) break;
      if (task && ['failed', 'cancelled', 'waiting_decision', 'idle'].includes(runtime.services.tasks.get(task.id).status))
        throw Error('Task entered ' + task.status + ' before direct delivery');
      await delay(80);
    }
    if (ownerStatement) {
      await runtime.flows.coordinator.drain();
      await runtime.api.tick();
      const { turns, actions } = runtime.services.coordinator.snapshot();
      assert(!turns.some(turn => turn.kind === 'review'), 'A standalone final reply caused another coordination turn');
      assert(!actions.some(action => action.kind === 'notice_owner'), 'A second owner notification was proposed');
    }
    const evidence = records();
    assert.equal(evidence.inbox.length, 1);
    assert.equal(evidence.inbox[0].state, 'processed');
    if (social) {
      assert.equal(evidence.tasks.length, 0, 'This exchange can be answered in the current conversation');
      const [info] = evidence.information;
      assert.equal(evidence.information.length, 1);
      assert.equal(info.principal.id, requester);
      assert.deepEqual(evidence.router.map(turn => turn.kind), ['routing']);
      assert.equal(evidence.router[0].state, 'completed');
      assert(evidence.router[0].nativeRef);
      assert.equal(evidence.outbox.length, 1);
      const [reply] = evidence.outbox;
      assert.equal(reply.id, 'conversation-reply:' + info.id);
      assert.equal(reply.state, 'delivered');
      assert.equal(reply.message.replyTo, evidence.inbox[0].message.id);
      assert.equal(reply.message.recipientPeerId, requester);
      assert.equal(reply.message.threadId, evidence.inbox[0].message.threadId);
      assert.deepEqual(reply.message.location, evidence.inbox[0].message.location);
      assert.deepEqual(reply.transportReceipt, { provider, accountId: assistant, messageId: outgoingId });
      assert.deepEqual(received, [reply.message.text]);
      assert(received[0]?.trim());
      assert.doesNotMatch(received[0], /\bWorker\b|\bRouter\b|派工|原稿|内部审[阅核]/i);
      if (ownerStatement) assert.doesNotMatch(received[0],
        /(?:无法|没法|不能|难以|还没|无法直接)(?:.{0,8})(?:确认|核实|验证|判断)(?:.{0,15})(?:身份|主人)|(?:按|当作|当成)普通联系人|请.{0,10}(?:验证身份|重新认证)/s);
      if (identityQuestion) assert.match(received[0], /助手|助理|管家/);
      if (whoAmI) assert.match(received[0], /不知|还不|不清楚|不知道|不能确定|不确定|无法|暂时|没有|还没|不认识|怎么称呼|如何称呼|介绍一下|告诉我|只知道|不了解/);
      return;
    }
    assert.equal(evidence.tasks.length, 1);
    const task = evidence.tasks[0];
    assert.equal(task.requesterId, requester);
    if (askAcceptance) assert.deepEqual(decisionsTaken.map(d => [d.kind,d.approved]), [['authorization',true]]);
    if (ownerChat) {
      assert(!task.decisions.some(decision => decision.kind === 'authorization'));
      assert(evidence.router.some(turn => turn.kind === 'routing' && turn.principalId === requester));
    }
    assert.equal(task.assignments.length, 1);
    assert(task.assignments.every(assignment => assignment.session?.harness === 'pi'));
    assert.equal(task.state, 'completed', 'Task did not settle');
    assert(task.result?.replyId, 'Missing explicit ready reply identity');
    const readyDeliveries = task.readyDeliveries.filter(delivery => !!delivery);
    assert.equal(readyDeliveries.length, 1);
    const ready = readyDeliveries[0]!;
    assert.equal(ready.result.replyId, task.result.replyId);
    assert.equal(ready.result.assignmentId, task.result.assignmentId);
    assert(task.assignments.some(assignment => assignment.id === ready.result.assignmentId && assignment.state === 'result'));
    assert(evidence.router.some(turn => turn.kind === 'routing' && turn.state === 'completed' && turn.nativeRef));
    assert.equal(evidence.outbox.length, 1);
    assert.equal(evidence.outbox[0].message.replyTo, evidence.inbox[0].message.id);
    assert.equal(evidence.outbox[0].message.recipientPeerId, requester);
    assert.equal(evidence.outbox[0].state, 'delivered');
    if (fileRequest) {
      assert.deepEqual(actions, provider === 'qqbot' ? ['send_text', 'upload_file', 'send_file'] : ['send_private_msg', 'upload_private_file']);
      assert.equal(transfers.length, 1);
      assert(receivedFile);
      assert.equal(task.result.artifacts.length, 1);
      const [file] = task.result.artifacts;
      const [transfer] = transfers;
      assert.equal(file.assignmentId, task.result.assignmentId);
      assert.equal(file.taskId, task.id);
      assert.equal(file.contentHash, transfer.contentHash);
      assert.equal(file.bytes, transfer.bytes);
      assert.equal(transfer.name, file.name.split(/[\\/]/).at(-1));
      assert.equal(ready.result.artifacts[0]?.id, file.id);
      assert.deepEqual(evidence.outbox[0].transportReceipt, { provider, accountId: assistant, messageId: outgoingId,
        attachments: [{ artifactId: file.id, fileId: transfer.fileId }] });
      assert(evidence.disclosures.find(plan => plan.id === evidence.outbox[0].id)?.sourceRefs
        .some(ref => ref.kind === 'artifact' && ref.id === file.id));
      const downloaded = await runtime.api.downloadArtifact(file.id);
      assert.deepEqual(Buffer.from(downloaded.content), receivedFile);
      const saved = join(directory, 'received.py');
      await writeFile(saved, receivedFile);
      const { stdout, stderr } = await promisify(execFile)(process.env.PYTHON || 'python', ['-I', saved],
        { cwd: directory, timeout: 10_000, windowsHide: true, env: { ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|temp|tmp|lang)$/i.test(key))) } });
      fileVerification = { artifactId: file.id, replyId: task.result.replyId, stdout, downloaded: saved };
      assert.equal(stderr.trim(), '');
      assert.match(stdout.trim(), /^hello[\s,，]*world[!！.。]?$/i);
      assert.equal(received.length, 1);
      assert.doesNotMatch(received[0], /https?:\/\/|file:\/\/|sandbox:\/|\[[^\]]+\]\([^)]+\)/i);
      assert.doesNotMatch(received[0], /`|[*]{2}|^#{1,6}\s/m,
        'The QQ file reply should use plain text; the requested Python is already attached');
    } else assert.deepEqual(evidence.outbox[0].transportReceipt, { provider, accountId: assistant, messageId: outgoingId });
    assert(evidence.disclosures.find(plan => plan.id === evidence.outbox[0].id)?.deliveryEvidence
      .some(item => item.stage === 'transport_accepted' && item.evidenceRef === evidence.outbox[0].id));
    const review = evidence.router.find(turn => turn.kind === 'reply_review' && turn.state === 'completed');
    assert(review?.decision, 'Missing pre-delivery Router decision');
    assert(review.key.includes(task.id) && review.key.includes(task.result.assignmentId) && review.key.includes(requester));
    const decision = JSON.parse(review.decision.replace(/^`{3}(?:json)?\s*|\s*`{3}$/g, ''));
    assert(['keep', 'rewrite'].includes(decision.action));
    const reviewed = decision.action === 'keep' ? task.result.text : decision.text;
    const authorized = evidence.disclosures.find(plan => plan.id === evidence.outbox[0].id);
    assert.equal(authorized?.text, evidence.outbox[0].message.text);
    assert.deepEqual(received, [authorized?.text]);
    assert.equal(received[0], provider !== 'feishu' && !decision.verbatim
      ? renderQqReplyText(reviewed, task.result.artifacts.map(file => file.name))
      : reviewed);
    if (fileRequest) {
      for (const text of [reviewed, received[0]]) {
        assert.match(text, /hello|world|python|脚本|程序|文件|附件|运行/i,
          'Expected a response about the requested Hello World file');
      }
    }
    if (!fileRequest) assert(received[0]?.includes(reference), 'The received text omitted the requested marker');
    if (thanksAfterDelivery) {
      const text = '谢谢，收到了，辛苦了。';
      const event = { time: Math.floor(Date.now() / 1000), self_id: Number(assistant), post_type: 'message',
        message_type: 'private', sub_type: 'friend', user_id: Number(colleague), message_id: 600,
        message: [{ type: 'text', data: { text } }] };
      socket!.send(JSON.stringify(event));
      socket!.send(JSON.stringify(event));
      const end = Date.now() + 90_000;
      while (Date.now() < end) {
        await runtime.api.tick();
        const info = runtime.services.information.list().find(message => message.text === text);
        if (info?.status === 'ignored' ||
          (info?.status === 'reply_queued' && runtime.services.communication.listOutbox()
            .some(row => row.message.replyTo === info.sourceId && row.state === 'delivered'))) break;
        if (info?.status === 'bound') throw Error('The acknowledgment was passed to a Worker');
        await delay(80);
      }
      const after = records();
      const info = after.information.find(message => message.text === text)!;
      assert(['reply_queued','ignored'].includes(info?.status), 'Missing final acknowledgment decision');
      assert.equal(after.inbox.length, 2);
      assert.equal(after.tasks.length, 1);
      assert.deepEqual(after.tasks[0].assignments.map(a => a.id), task.assignments.map(a => a.id));
      assert.equal(runtime.services.tasks.inputs(task.id).length, 1);
      const followup = after.outbox.filter(entry => entry.message.replyTo === info.sourceId);
      assert.equal(followup.length, info.status === 'ignored' ? 0 : 1);
      if (followup.length) {
        assert.equal(followup[0].state, 'delivered');
        assert.equal(followup[0].message.recipientPeerId, requester);
        assert.deepEqual(followup[0].message.location, evidence.outbox[0].message.location);
      }
      assert.equal(received.length, 1 + followup.length);
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : 'Private message verification failed';
    throw error;
  } finally {
    try {
      await writeFile(join(directory, 'evidence.json'), JSON.stringify({ ...records(), passed: !failure, failure }, null, 2));
    } finally {
      socket?.terminate();
      await http.close();
      await runtime.api.close();
      mock.restoreAll();
    }
  }
};
console.log('Evidence: ' + root);
for (const provider of (selection ? [selection as DirectProvider] : ['qqbot', 'feishu'] as const)) {
  try {
    await exercise(provider);
    console.log(provider + ': passed');
  } catch (error) {
    process.exitCode = 1;
    console.error(provider + ': ' + (error instanceof Error ? error.message : 'failed'));
  }
}
