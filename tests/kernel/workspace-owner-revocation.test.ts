import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WSClient, type EventDispatcher } from '@larksuiteoapi/node-sdk';
import { expect, it, vi } from 'vitest';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';

it.each(['发送前', '发送后'] as const)('主人在模型请求%s解绑私聊，原工作区写入不会执行或回复', async timing => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-owner-binding-'));
  const account = { provider: 'feishu', accountId: 'cli_workspace', contactId: 'ou_workspace_owner' };
  const token = 'workspace-owner-isolated-token';
  const headers = { authorization: 'Bearer ' + token };
  let dispatcher!: EventDispatcher;
  const start = vi.spyOn(WSClient.prototype, 'start').mockImplementation(async options => { dispatcher = options.eventDispatcher; });
  let allowDecision!: () => void;
  const decisionGate = new Promise<void>(resolve => { allowDecision = resolve; });
  const config = runtimeConfig({ X_AGENT_ID: 'workspace-helper', X_AGENT_OWNER_ID: 'owner',
    X_AGENT_TOKEN: token, X_AGENT_NEXT_DATA_DIR: join(root, 'state'), X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'input'), X_AGENT_FEISHU_APP_ID: account.accountId, X_AGENT_FEISHU_APP_SECRET: 'fixture',
    X_AGENT_HOST_WORKER_ENABLED: 'false', X_AGENT_WORKSPACE_ROOTS: JSON.stringify([{ path: root, access: 'write' }]),
  });
  let waiting = false;
  let modelRequests = 0;
  const host = await createRuntime(config, { coordinatorDriver: {
    async run(input) {
      const sessionRef = 'fixture:' + input.sessionId;
      await input.onSession(sessionRef);
      const { workspaces } = input.prompt as { workspaces: { id: string }[] };
      if (timing === '发送前') {
        waiting = true;
        await decisionGate;
      }
      await input.beforeModelRequest?.();
      modelRequests++;
      if (timing === '发送后') {
        waiting = true;
        await decisionGate;
      }
      return { sessionRef, text: JSON.stringify({ action: 'write', workspaceId: workspaces[0]!.id, path: 'note.txt', text: '读书会' }) };
    },
    async close() {},
  } });
  const server = createRuntimeHttp(host.api, token);
  try {
    await host.directIm.start();
    const registered = await server.inject({ method: 'POST', url: '/v1/workspaces', headers,
      payload: { nodeId: 'host', name: '稿件', access: 'write', rootPath: root } });
    expect(registered.statusCode, registered.body).toBe(200);
    const bound = await server.inject({ method: 'POST', url: '/v1/owner/im-accounts', headers, payload: account });
    expect(bound.statusCode, bound.body).toBe(200);
    await dispatcher.invoke({ schema: '2.0', header: { app_id: account.accountId, event_type: 'im.message.receive_v1', event_id: 'workspace-save' },
      event: { sender: { sender_type: 'user', sender_id: { open_id: account.contactId } }, message: {
        chat_type: 'p2p', message_type: 'text', chat_id: 'oc_workspace', message_id: 'om_workspace_save',
        create_time: String(Date.parse(bound.json().boundAt) + 1000), content: JSON.stringify({ text: '请在稿件工作区的 note.txt 中保存原文「读书会」。' }),
      } } }, { needCheck: false });
    await host.services.communication.processInbox();
    const info = host.services.information.list()[0]!;
    expect(info.principal).toMatchObject({ kind: 'owner', verified: true });
    const deciding = host.flows.information.decide(info.id);
    try {
      await expect.poll(() => waiting).toBe(true);
      const removed = await server.inject({ method: 'DELETE', url: '/v1/owner/im-accounts/feishu/' + account.accountId + '/' + account.contactId, headers });
      expect(removed.statusCode, removed.body).toBe(200);
    } finally {
      allowDecision();
      await deciding;
    }
    expect(modelRequests).toBe(timing === '发送前' ? 0 : 1);
    await expect(readFile(join(root, 'note.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(host.services.information.get(info.id).status).toBe('ignored');
    const snapshot = (await server.inject({ url: '/v1/snapshot', headers })).json();
    expect(snapshot.workspaceReplies).toEqual([]);
    expect(snapshot.tasks).toEqual([]);
    expect(host.services.communication.listOutbox()).toHaveLength(0);
  } finally {
    allowDecision();
    await server.close();
    await host.api.close();
    start.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
