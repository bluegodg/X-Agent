import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultHttpInstance, type EventDispatcher, WSClient } from '@larksuiteoapi/node-sdk';
import { expect, it, vi } from 'vitest';
import type { CoordinatorDriver } from '../../src/kernel/coordinator/types.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { systemClock } from '../../src/runtime/shared/system.js';

it('主人私聊创建的日程在 Host 重启后准点执行，登记和到期各投递一次', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xagent-private-calendar-'));
  const appId = 'cli_router_calendar', chatId = 'oc_router_calendar', contactId = 'ou_owner';
  const config = runtimeConfig({ X_AGENT_ID: 'assistant', X_AGENT_OWNER_ID: 'owner',
    X_AGENT_NEXT_DATA_DIR: root, X_AGENT_ACTIVATION_DIR: join(root, 'activation'), X_AGENT_READ_ROOT: join(root, 'input'),
    X_AGENT_FEISHU_APP_ID: appId, X_AGENT_FEISHU_APP_SECRET: 'fixture', X_AGENT_HOST_WORKER_ENABLED: 'false' });
  let now = '2030-01-06T20:00:00.000Z';
  const dueAt = '2030-01-07T01:00:00.000Z';
  const instruction = '整理并发送本周待办';
  let dispatcher!: EventDispatcher;
  vi.spyOn(systemClock, 'now').mockImplementation(() => now);
  vi.spyOn(WSClient.prototype, 'start').mockImplementation(async options => { dispatcher = options.eventDispatcher; });
  vi.spyOn(defaultHttpInstance, 'post').mockResolvedValue({ tenant_access_token: 'fixture', expire: 7200 });
  let receipts = 0;
  const wire = vi.spyOn(defaultHttpInstance, 'request').mockImplementation(async () =>
    ({ code: 0, data: { message_id: 'om_delivery_' + ++receipts, chat_id: chatId } }));
  const driver: CoordinatorDriver = {
    async run(input) {
      const sessionRef = 'fixture:' + input.sessionId;
      await input.onSession(sessionRef);
      const prompt = input.prompt as { information: { calendarOrigin?: unknown }; conversation?: { scheduledWork?: { openCount: number } } };
      if (prompt.information.calendarOrigin) {
        expect(input.tools.map(tool => tool.name)).not.toContain('schedule_recurring');
        expect(input.tools.some(tool => tool.name === 'manage_agents' || tool.name === 'inspect_agents')).toBe(false);
        expect(prompt.conversation?.scheduledWork?.openCount).toBe(0);
        return { text: JSON.stringify({ action: 'reply', reason: '已核对当前工作板', text: '目前没有在办任务。' }), sessionRef };
      }
      const tool = input.tools.find(tool => tool.name === 'schedule_recurring');
      expect(await tool!.execute({ frequency: 'weekly', weekday: 1, timeOfDay: '09:00', timeZone: 'Asia/Shanghai', instruction }))
        .toMatchObject({ prepared: true, nextOccurrence: dueAt });
      return { text: '已提交给宿主', sessionRef };
    },
    async close() {},
  };
  let host = await createRuntime(config, { coordinatorDriver: driver });
  const advance = async () => { await host.api.tick(); await host.services.operations.drain(); await host.api.tick(); };
  try {
    await host.directIm.start();
    host.api.imOwnerAccounts.bindOwnerAccount({ provider: 'feishu', accountId: appId, contactId });
    const frame = { schema: '2.0', header: { app_id: appId, event_type: 'im.message.receive_v1', event_id: 'fixture_event' },
      event: { sender: { sender_type: 'user', sender_id: { open_id: contactId } }, message: {
        chat_type: 'p2p', message_type: 'text', chat_id: chatId, message_id: 'om_order',
        content: JSON.stringify({ text: '每周一北京时间上午九点，把本周待办发给我' }), create_time: String(Date.parse(now)),
      } } };
    await dispatcher.invoke(frame, { needCheck: false });
    await dispatcher.invoke(frame, { needCheck: false });
    await advance();
    expect(host.services.observations.list()).toMatchObject([{ kind: 'calendar', nextAt: dueAt, sequence: 0 }]);
    expect(wire).toHaveBeenCalledTimes(1);
    expect(wire.mock.calls[0][0].url).toContain('/om_order/reply');
    await host.api.close();
    host = await createRuntime(config, { coordinatorDriver: driver });
    await host.directIm.start();
    now = '2030-01-07T00:59:59.999Z';
    await advance();
    expect(wire).toHaveBeenCalledTimes(1);
    now = dueAt;
    await advance();
    await advance();
    expect(host.services.observations.list()).toMatchObject([{ sequence: 1, nextAt: '2030-01-14T01:00:00.000Z' }]);
    expect(wire).toHaveBeenCalledTimes(2);
    expect(wire.mock.calls[1][0]).toMatchObject({ data: { receive_id: chatId, content: JSON.stringify({ text: '目前没有在办任务。' }) } });
  } finally {
    await host.api.close();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});
