import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { CoordinatorDriver } from '../../src/kernel/coordinator/index.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';

type Host = Awaited<ReturnType<typeof createRuntime>>;
type Turn = Parameters<CoordinatorDriver['run']>[0];
const original = {
  name: '周报编辑',
  harness: 'pi' as const,
  nodeId: 'office',
  agentProfileId: 'default',
  style: '简明',
};
async function fixture(onTurn: (turn: Turn, host: Host) => Promise<string>) {
  const root = await mkdtemp(join(tmpdir(), 'router-config-'));
  const config = runtimeConfig({
    X_AGENT_ID: 'assistant',
    X_AGENT_OWNER_ID: 'owner',
    X_AGENT_NEXT_DATA_DIR: root,
    X_AGENT_TOKEN: 'isolated-owner-test',
    X_AGENT_ACTIVATION_DIR: join(root, 'active'),
    X_AGENT_READ_ROOT: join(root, 'input'),
    X_AGENT_HOST_WORKER_ENABLED: 'false',
  });
  const driver: CoordinatorDriver = {
    async run(turn) {
      const sessionRef = turn.sessionRef ?? 'test:' + turn.sessionId;
      await turn.onSession(sessionRef);
      return { sessionRef, text: await onTurn(turn, host) };
    },
    async close() {},
  };
  let host = await createRuntime(config, { coordinatorDriver: driver });
  let server = createRuntimeHttp(host.api, config.token);
  host.api.registerNode({
    id: 'office',
    token: 'isolated-node-secret',
    roles: ['harness'],
    resources: [],
    harnesses: ['pi'],
    agentProfiles: [{ harness: 'pi', id: 'default', revision: '1' }],
    harnessCapabilities: {
      pi: {
        persistentSession: true,
        liveInput: true,
        structuredIssues: true,
        memoryRequest: true,
        learningProposal: true,
        cooperativeStop: true,
        detachable: false,
      },
    },
  });
  const post = async (path: string, body: Record<string, unknown>) => {
    const result = await server.inject({
      method: 'POST',
      url: path,
      headers: { authorization: 'Bearer ' + config.token },
      payload: body,
    });
    expect(result.statusCode, result.body).toBe(200);
    return result.json();
  };
  return {
    post,
    get host() {
      return host;
    },
    async restart() {
      await server.close();
      await host.api.close();
      host = await createRuntime(config, { coordinatorDriver: driver });
      server = createRuntimeHttp(host.api, config.token);
    },
    async close() {
      await server.close();
      await host.api.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    },
  };
}
const reply = (text: string) => JSON.stringify({ action: 'reply', reason: '已按管理请求核对', text });

it('cannot change settings by writing a management command in ordinary model output', async () => {
  let calls = 0;
  const f = await fixture(async () => {
    if (++calls === 1)
      return JSON.stringify({
        action: 'manage_agents',
        reason: '声称已改设置',
        changes: [{ action: 'set_dispatch_preferences', patch: { complexHarness: 'pi' } }],
      });
    return reply('可以从工作台配置。');
  });
  try {
    const initial = f.host.api.view('workerDispatchPreferences');
    const { information } = await f.post('/v1/messages', {
      sourceId: 'consult',
      text: '派工偏好在哪里设置？',
    });
    await f.host.flows.information.decide(information.id);
    expect(calls).toBe(2);
    expect(f.host.services.information.get(information.id).replyText).toBe('可以从工作台配置。');
    expect(f.host.api.view('workerDispatchPreferences')).toEqual(initial);
    expect(f.host.services.tasks.list()).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('combines edits from the same request into one preset revision and preserves omitted fields', async () => {
  const f = await fixture(async (turn) => {
    const manage = turn.tools.find((tool) => tool.name === 'manage_agents')!;
    const [preset] = (await turn.tools
      .find((tool) => tool.name === 'inspect_agents')!
      .execute({ resource: 'presets' })) as Array<{ id: string }>;
    await manage.execute({ action: 'update_preset', presetId: preset.id, preset: { style: '条列式' } });
    await manage.execute({ action: 'update_preset', presetId: preset.id, preset: { description: null } });
    return reply('完成');
  });
  try {
    const preset = await f.post('/v1/worker-presets', { ...original, description: '旧说明' });
    const { information } = await f.post('/v1/messages', {
      sourceId: 'two-fields',
      text: '风格改为条列式并清除原说明',
    });
    await f.host.flows.information.decide(information.id);
    expect(f.host.api.view('workerPresets')).toEqual([
      { ...original, id: preset.id, style: '条列式', revision: 2 },
    ]);
    expect(f.host.services.information.get(information.id).replyText).toContain('说明：已清除');
  } finally {
    await f.close();
  }
});

it('receipts survive a Host restart between the settings write and private reply, including duplicate tool and sender retries', async () => {
  let turns = 0;
  const f = await fixture(async (turn) => {
    turns++;
    const inspect = turn.tools.find((t) => t.name === 'inspect_agents')!;
    const manage = turn.tools.find((t) => t.name === 'manage_agents')!;
    expect(await inspect.execute({ resource: 'devices' })).toMatchObject([
      { nodeId: 'office', online: false },
    ]);
    const changes = { action: 'create_preset', preset: original };
    await manage.execute(changes);
    await manage.execute(changes);
    await manage.execute({ action: 'set_dispatch_preferences', preferences: { complexHarness: 'dsh' } });
    return JSON.stringify({ action: 'new', complexity: 'ordinary', reason: '模型误将设置当成工作' });
  });
  try {
    const source = {
      threadId: 'owner-chat',
      sourceId: 'settings-original',
      text: '新增预设并改复杂任务偏好',
    };
    const id = (await f.post('/v1/messages', source)).information.id;
    vi.spyOn(f.host.services.information, 'recordConversationReply').mockImplementationOnce(() => {
      throw Error('interrupted before reply');
    });
    await expect(f.host.flows.information.decide(id)).rejects.toThrow('interrupted');
    expect(f.host.api.view('workerPresets')).toMatchObject([{ ...original, revision: 1 }]);
    await f.restart();
    await f.host.flows.information.decide(id);
    expect(f.host.services.information.get(id)).toMatchObject({
      status: 'answered',
      replyText: expect.stringContaining('复杂任务优先 dsh'),
    });
    expect((await f.post('/v1/messages', source)).duplicate).toBe(true);
    expect(f.host.api.view('workerPresets')).toMatchObject([{ ...original, revision: 1 }]);
    expect(f.host.api.view('workerDispatchPreferences')).toMatchObject({
      ordinaryHarness: 'pi',
      complexHarness: 'dsh',
    });
    expect(f.host.services.tasks.list()).toHaveLength(0);
    expect(turns).toBe(1);
  } finally {
    await f.close();
  }
});

it('checks inspected preset revisions on edit and keeps a subscribed conversation independent of its Task', async () => {
  const f = await fixture(async (turn, host) => {
    expect(turn.operation).toBe('delivery');
    const inspect = turn.tools.find((t) => t.name === 'inspect_agents')!;
    const manage = turn.tools.find((t) => t.name === 'manage_agents')!;
    const [preset] = (await inspect.execute({ resource: 'presets' })) as Array<{
      id: string;
      revision: number;
    }>;
    host.api.saveWorkerPreset({
      ...original,
      id: preset.id,
      expectedRevision: preset.revision,
      style: '网页刚刚修改',
    });
    await manage.execute({ action: 'update_preset', presetId: preset.id, preset: { style: '聊天修改' } });
    return reply('已修改');
  });
  try {
    await f.post('/v1/worker-presets', original);
    const task = await f.post('/v1/tasks', {
      sourceId: 'task',
      threadId: 'subscribed',
      text: '准备周报',
      harness: 'pi',
      nodeId: 'office',
    });
    const before = f.host.services.tasks.inputs(task.id);
    const { information } = await f.post('/v1/messages', {
      sourceId: 'edit',
      threadId: 'subscribed',
      text: '调整周报编辑预设',
    });
    await f.host.flows.information.decide(information.id);
    expect(f.host.services.information.get(information.id)).toMatchObject({
      status: 'answered',
      replyText: expect.stringContaining('版本已变更'),
    });
    expect(f.host.api.view('workerPresets')).toMatchObject([{ revision: 2, style: '网页刚刚修改' }]);
    expect(f.host.services.tasks.inputs(task.id)).toEqual(before);
    expect(f.host.services.tasks.list()).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it('exposes public model metadata, rejects credential arguments, and directs credential-removing changes to the correct web form', async () => {
  const key = 'isolated-web-only-secret';
  const f = await fixture(async (turn) => {
    const inspect = turn.tools.find((t) => t.name === 'inspect_agents')!;
    const manage = turn.tools.find((t) => t.name === 'manage_agents')!;
    const view = await inspect.execute({ resource: 'device_model', nodeId: 'office', harness: 'pi' });
    expect(JSON.stringify(view)).not.toContain(key);
    expect(view).toMatchObject({ current: { provider: 'deepseek', savedKey: true } });
    await expect(
      manage.execute({
        action: 'set_router_model',
        provider: 'deepseek',
        model: 'deepseek-flash',
        apiKey: key,
      }),
    ).rejects.toThrow();
    await manage.execute({ action: 'set_device_model', nodeId: 'office', harness: 'pi', useNative: true });
    await manage.execute({ action: 'set_router_model', provider: 'anthropic', model: 'claude-haiku-4-5' });
    return reply('两项已更改');
  });
  try {
    const selection = { provider: 'deepseek', model: 'deepseek-flash' };
    f.host.api.hostModels.save({ selection, apiKey: key });
    f.host.api.hostModels.save({ selection, apiKey: key }, { nodeId: 'office', harness: 'pi' });
    const { information } = await f.post('/v1/messages', {
      sourceId: 'protected',
      text: '切回原生并更换中控提供方',
    });
    await f.host.flows.information.decide(information.id);
    const answer = f.host.services.information.get(information.id).replyText!;
    expect(answer).toContain('设备上的模型与密钥');
    expect(answer).toContain('设置 → 中控模型');
    expect(answer).not.toContain(key);
    expect(await f.host.api.hostModels.view()).toMatchObject({
      router: { ...selection, savedKey: true },
      workers: [{ ...selection, savedKey: true }],
    });
    expect(f.host.services.tasks.list()).toHaveLength(0);
  } finally {
    await f.close();
  }
});
