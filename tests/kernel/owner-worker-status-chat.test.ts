import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import Fastify from 'fastify';
import type { CommunicationMessage } from '../../src/communication/index.js';
import type { CoordinatorDriver } from '../../src/kernel/coordinator/index.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { conversationMessages } from '../../src/runtime/workbench/conversation.js';

it('answers through the owner workbench and main Session with or without a subscribed Task', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'router-worker-status-'));
  const token = 'isolated-status-owner-secret';
  const headers = { authorization: 'Bearer ' + token };
  const calls: Array<{ turnId: string; operation: string }> = [];
  const driver: CoordinatorDriver = {
    async run(turn) {
      const sessionRef = turn.sessionRef ?? 'native:' + turn.sessionId;
      await turn.onSession(sessionRef);
      const tool = turn.tools.find(item => item.name === 'read_worker_status');
      if (!tool) throw new Error('Expected the owner-only Worker status reader');
      const report = await tool.execute({}) as { total: number; workers: { title: string }[] };
      calls.push({ turnId: turn.turnId, operation: turn.operation });
      return { sessionRef, text: JSON.stringify({
        action: 'worker_status', reason: '已查当前派工', text: report.total + ' 项工作。' + report.workers.map(worker => worker.title).join('、'),
      }) };
    },
    async close() {},
  };
  const config = runtimeConfig({
    X_AGENT_NEXT_DATA_DIR: directory, X_AGENT_READ_ROOT: join(directory, 'materials'),
    X_AGENT_ACTIVATION_DIR: join(directory, 'active'), X_AGENT_ID: 'assistant', X_AGENT_OWNER_ID: 'owner',
    X_AGENT_TOKEN: token, X_AGENT_PROVIDER: 'fixture', X_AGENT_MODEL: 'fixture',
  });
  const runtime = await createRuntime(config, { coordinatorDriver: driver });
  const server = createRuntimeHttp(runtime.api, token);
  const receiver = Fastify();
  async function post(url: string, payload: Record<string, unknown>) {
    const response = await server.inject({ method: 'POST', url, headers, payload });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  }
  try {
    const source = { threadId: 'private-chat', sourceId: 'lookup-first', text: '中控，目前各 Worker 状态怎么样？' };
    const first = (await post('/v1/messages', source)).information.id;
    await runtime.api.tick();
    const empty = runtime.services.information.get(first);
    expect(empty).toMatchObject({ status: 'answered', replyText: '0 项工作。' });
    expect(runtime.services.tasks.list()).toHaveLength(0);
    expect((await post('/v1/messages', source)).duplicate).toBe(true);
    expect(calls).toHaveLength(1);

    const inbox: CommunicationMessage[] = [];
    const outgoingToken = 'status-private-outgoing-test-token', incomingToken = 'status-private-incoming-test-token';
    receiver.post('/v1/peer/messages', async (request, reply) => {
      if (request.headers.authorization !== 'Bearer ' + outgoingToken) return reply.code(401).send();
      const message = request.body as CommunicationMessage;
      inbox.push(message);
      return { messageId: message.id, status: 'received', duplicate: false };
    });
    const endpoint = await receiver.listen({ host: '127.0.0.1', port: 0 });
    await post('/v1/peers', { id: 'owner', kind: 'human', token: incomingToken, outgoingToken, endpoint });
    const incoming: CommunicationMessage = {
      id: 'ask-private-owner-status', senderPeerId: 'owner', recipientPeerId: 'assistant', threadId: 'owner-peer-chat',
      location: { kind: 'direct', id: 'owner-private-location' }, audiencePeerIds: ['assistant', 'owner'],
      targetPeerIds: ['assistant'], text: source.text, createdAt: new Date().toISOString(),
    };
    const send = () => server.inject({ method: 'POST', url: '/v1/peer/messages',
      headers: { authorization: 'Bearer ' + incomingToken }, payload: incoming });
    expect((await send()).statusCode).toBe(200);
    for (let attempt = 0; !inbox.length && attempt < 20; attempt++) await runtime.api.tick();
    expect(inbox).toHaveLength(1);
    const statusInfo = runtime.services.information.list().find(message => message.sourceId === incoming.id)!;
    expect(inbox[0]).toMatchObject({ id: 'conversation-reply:' + statusInfo.id, replyTo: incoming.id, recipientPeerId: 'owner',
      threadId: incoming.threadId, location: incoming.location, text: '0 项工作。' });
    expect((await send()).json().duplicate).toBe(true);
    await runtime.api.tick();
    expect(inbox).toHaveLength(1);
    expect(runtime.services.communication.listOutbox().find(entry => entry.id === inbox[0]!.id)?.state).toBe('delivered');
    expect(() => runtime.flows.communication.preflight({ ...inbox[0]!, recipientPeerId: 'contact' })).toThrow();
    expect(calls).toHaveLength(2);

    const task = await post('/v1/tasks', { sourceId: 'work', threadId: source.threadId, text: '写欢迎词' });
    const beforeInputs = runtime.services.tasks.inputs(task.id);
    const second = (await post('/v1/messages', { ...source, sourceId: 'lookup-again' })).information.id;
    await runtime.flows.information.decide(second);
    expect(runtime.services.information.get(second)).toMatchObject({ status: 'answered', replyText: expect.stringContaining('1 项工作') });
    expect(runtime.services.tasks.inputs(task.id)).toEqual(beforeInputs);
    expect(runtime.services.tasks.list()).toHaveLength(1);
    const snapshot = (await server.inject({ url: '/v1/snapshot', headers })).json();
    const visible = conversationMessages(snapshot, source.threadId, undefined, [], async () => {});
    expect(visible.filter(item => item.id === 'router:' + first).map(item => item.text)).toEqual([empty.replyText]);
    expect(visible.some(item => item.id === 'router:' + second)).toBe(true);
    expect(calls.map(call => call.operation)).toEqual(['routing', 'routing', 'delivery']);
    const coordination = runtime.services.coordinator.snapshot();
    const main = coordination.sessions.find(session => session.scopeKey === 'owner-main');
    expect(calls.every(call => coordination.turns.some(turn => turn.id === call.turnId && turn.sessionId === main?.id))).toBe(true);

    const followup = (await post('/v1/messages', {
      ...source, sourceId: 'worker-followup', taskId: task.id, followup: true, text: '请把欢迎词改成两句。',
    })).information.id;
    await runtime.flows.information.decide(followup);
    expect(runtime.services.information.get(followup)).toMatchObject({ status: 'bound', taskId: task.id });
    expect(calls).toHaveLength(3);

    await post('/v1/tasks', { sourceId: 'another-work', threadId: 'other-work', text: '准备周报' });
    const mixed = (await post('/v1/messages', { threadId: 'current-workers', sourceId: 'live-locations',
      text: '把现在两个 Worker 的情况都告诉我，分别在哪个节点、任务是不是还在跑、节点在线吗？' })).information.id;
    await runtime.flows.information.decide(mixed);
    expect(runtime.services.information.get(mixed)).toMatchObject({ status: 'answered', replyText: expect.stringContaining('2 项工作') });
    expect(runtime.services.tasks.list()).toHaveLength(2);
    expect(calls).toHaveLength(4);
    const { currentAssignmentId } = runtime.services.tasks.get(task.id);
    runtime.services.tasks.executionFact({ taskId: task.id, assignmentId: currentAssignmentId!, phase: 'started' });
    const question = runtime.services.tasks.reportIssue({
      taskId: task.id, assignmentId: currentAssignmentId!, kind: 'needs_input', question: '结尾要保留哪句原话？',
      workerIssue: { id: 'closing-sentence', origin: 'worker_material', blocking: true }, settled: true,
    });
    await post('/v1/decisions/' + question.id, { approved: true, response: '谢谢。' });
    expect(runtime.services.tasks.decisions(task.id).find(d => d.id === question.id)).toMatchObject({ status: 'resolved' });
    expect(runtime.services.tasks.inputs(task.id)).toContainEqual(expect.objectContaining({ text: '谢谢。', role: 'work' }));
    expect(calls).toHaveLength(4);
  } finally {
    await receiver.close();
    await server.close();
    await runtime.api.close();
    await rm(directory, { recursive: true, force: true });
  }
});
