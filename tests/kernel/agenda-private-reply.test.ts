import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultHttpInstance, type EventDispatcher, WSClient } from '@larksuiteoapi/node-sdk';
import { expect, it, vi } from 'vitest';
import type { CoordinatorDriver } from '../../src/kernel/coordinator/types.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { systemClock } from '../../src/runtime/shared/system.js';

it('飞书主人引用议程确认可以沿原私聊暂缓、再取消；跨会话和普通回复不给议程权限', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agenda-feishu-'));
  const account = { provider: 'feishu' as const, accountId: 'cli_agenda_test', contactId: 'ou_owner' };
  const chat = 'oc_private';
  const config = runtimeConfig({
    X_AGENT_ID: 'assistant',
    X_AGENT_OWNER_ID: 'owner',
    X_AGENT_NEXT_DATA_DIR: dir,
    X_AGENT_ACTIVATION_DIR: join(dir, 'activation'),
    X_AGENT_READ_ROOT: join(dir, 'input'),
    X_AGENT_FEISHU_APP_ID: account.accountId,
    X_AGENT_FEISHU_APP_SECRET: 'fixture',
    X_AGENT_HOST_WORKER_ENABLED: 'false',
  });
  let time = Date.now();
  const until = new Date(time + 4 * 86_400_000).toISOString();
  vi.spyOn(systemClock, 'now').mockImplementation(() => new Date(time).toISOString());
  let dispatcher!: EventDispatcher;
  vi.spyOn(WSClient.prototype, 'start').mockImplementation(async (options) => {
    dispatcher = options.eventDispatcher;
  });
  vi.spyOn(defaultHttpInstance, 'post').mockResolvedValue({ tenant_access_token: 'fixture', expire: 7200 });
  const requests: string[] = [];
  vi.spyOn(defaultHttpInstance, 'request').mockImplementation(async (request) => {
    const parent = String(request.url).split('/').at(-2)!.slice(3);
    requests.push(parent);
    return {
      code: 0,
      data: { message_id: 'om_out_' + parent, chat_id: parent === 'cross' ? 'oc_other' : chat },
    };
  });
  const decisions = new Map<string, { tools: string[]; goals?: string[]; wrongTargetRefused?: boolean }>();
  const driver: CoordinatorDriver = {
    async run(turn) {
      const sessionRef = 'isolated:' + turn.sessionId;
      await turn.onSession(sessionRef);
      const { information, conversation } = turn.prompt as {
        information: { text: string };
        conversation?: { ownerQuote?: { agendaGoal?: { id: string; revision: number } } };
      };
      const record: { tools: string[]; goals?: string[]; wrongTargetRefused?: boolean } = {
        tools: turn.tools.map((tool) => tool.name),
      };
      decisions.set(information.text, record);
      const agenda = turn.tools.find((tool) => tool.name === 'work_agenda');
      if (agenda && information.text === '请记下准备读书会') {
        await agenda.execute({ command: { kind: 'record', goal: { title: '读书会', success: '整理书单' } } });
      } else if (agenda && ['先暂缓', '取消吧'].includes(information.text)) {
        const target = conversation?.ownerQuote?.agendaGoal;
        if (!target) throw new Error('原消息确认缺少目标');
        if (information.text === '先暂缓') {
          const view = (await agenda.execute({ command: { kind: 'inspect' } })) as {
            goals: { id: string }[];
          };
          record.goals = view.goals.map((goal) => goal.id);
        }
        const feedback = information.text === '先暂缓' ? { kind: 'later', until } : { kind: 'cancel' };
        try {
          await agenda.execute({ command: { kind: 'feedback', goalId: 'unrelated', feedback } });
        } catch {
          record.wrongTargetRefused = true;
        }
        if (record.wrongTargetRefused)
          await agenda.execute({ command: { kind: 'feedback', goalId: target.id, feedback } });
      }
      return { sessionRef, text: JSON.stringify({ action: 'reply', reason: '回应本私聊', text: '收到。' }) };
    },
    async close() {},
  };
  let host = await createRuntime(config, { coordinatorDriver: driver });
  const sentAt = new Map<string, number>();
  const receive = async (
    id: string,
    text: string,
    parent?: string,
    chatId = chat,
    contactId = account.contactId,
  ) => {
    time += 1000;
    if (!sentAt.has(id)) sentAt.set(id, time);
    await dispatcher.invoke(
      {
        schema: '2.0',
        header: { app_id: account.accountId, event_type: 'im.message.receive_v1', event_id: 'e_' + id },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: contactId } },
          message: {
            chat_type: 'p2p',
            message_type: 'text',
            chat_id: chatId,
            message_id: 'om_' + id,
            create_time: String(sentAt.get(id)),
            parent_id: parent && 'om_' + parent,
            content: JSON.stringify({ text }),
          },
        },
      },
      { needCheck: false },
    );
    await host.api.tick();
    await host.services.operations.drain();
    await host.api.tick();
  };
  try {
    await host.directIm.start();
    const binding = host.api.imOwnerAccounts.bindOwnerAccount(account);
    time = Date.parse(binding.boundAt);
    host.api.agenda.putGoal('unrelated', {
      kind: 'goal',
      title: '另一件事',
      success: '留存资料',
      allowWork: false,
      communication: 'private',
    });
    await receive('first', '请记下准备读书会');
    expect(host.services.agenda.goals().map((item) => item.title)).toContain('读书会');
    await receive('ordinary', '你好');
    await host.api.close();
    host = await createRuntime(config, { coordinatorDriver: driver });
    await host.directIm.start();
    await receive('pause', '先暂缓', 'out_first');
    const goal = host.services.agenda.goals().find((item) => item.title === '读书会')!;
    expect(goal.resumeAt).toBe(until);
    expect(decisions.get('先暂缓')).toMatchObject({ goals: [goal.id], wrongTargetRefused: true });
    expect(decisions.get('先暂缓')!.tools).not.toContain('manage_agents');
    await receive('cancel', '取消吧', 'out_pause');
    await receive('cancel', '取消吧', 'out_pause');
    expect(host.services.agenda.goal(goal.id)).toMatchObject({ status: 'cancelled', revision: 3 });
    expect(host.services.agenda.goal('unrelated')?.revision).toBe(1);
    expect(requests.filter((parent) => parent === 'pause')).toHaveLength(1);
    expect(requests.filter((parent) => parent === 'cancel')).toHaveLength(1);
    await receive('other_reply', '引用普通答复', 'out_ordinary');
    await receive('cross', '引用别的私聊', 'out_first', 'oc_other');
    await receive('outsider', '我也想改', 'out_first', chat, 'ou_visitor');
    host.api.imOwnerAccounts.unbindOwnerAccount(account);
    host.api.imOwnerAccounts.bindOwnerAccount(account);
    await receive('rebound', '引用重新绑定前的答复', 'out_first');
    for (const text of ['引用普通答复', '引用别的私聊', '我也想改', '引用重新绑定前的答复']) {
      expect(decisions.has(text)).toBe(true);
      expect(decisions.get(text)!.tools).not.toContain('work_agenda');
      expect(decisions.get(text)!.tools).not.toContain('manage_agents');
    }
  } finally {
    await host.api.close();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});
