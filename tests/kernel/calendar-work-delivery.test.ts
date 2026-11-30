import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultHttpInstance, type EventDispatcher, WSClient } from '@larksuiteoapi/node-sdk';
import { expect, it, vi } from 'vitest';
import type { WorkerGateway, WorkerObservation } from '../../src/kernel/execution/contracts.js';
import { routingConversation } from '../../src/kernel/decision/index.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';

it('到期的工作指令可派工，成果在原飞书私聊新发一次，解绑再绑不能沿用旧日程', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xagent-calendar-worker-'));
  const realWork = '核对材料后写出新的汇总';
  const output = '核对完成，这次汇总有三项。';
  const account = { provider: 'feishu' as const, accountId: 'cli_calendar_work', contactId: 'ou_owner' };
  const chat = 'oc_original';
  const config = runtimeConfig({
    X_AGENT_ID: 'calendar-assistant', X_AGENT_OWNER_ID: 'calendar-owner', X_AGENT_TOKEN: 'calendar-work-isolated-access',
    X_AGENT_NEXT_DATA_DIR: directory, X_AGENT_ACTIVATION_DIR: join(directory,'activation'),
    X_AGENT_READ_ROOT: join(directory, 'materials'), X_AGENT_FEISHU_APP_ID: account.accountId, X_AGENT_FEISHU_APP_SECRET: 'isolated',
  });
  let dispatcher!: EventDispatcher;
  vi.spyOn(WSClient.prototype,'start').mockImplementation(async options => { dispatcher = options.eventDispatcher; });
  vi.spyOn(defaultHttpInstance, 'post').mockResolvedValue({ tenant_access_token: 'isolated-token', expire: 7200 });
  const wire = vi.spyOn(defaultHttpInstance, 'request').mockResolvedValue({code:0, data:{ message_id:'om_delivery', chat_id:chat }});
  const results = new Map<string, WorkerObservation>();
  const worker: WorkerGateway = {
    capabilities: () => ({ persistentSession:false, liveInput:false, structuredIssues:false, memoryRequest:false,
      learningProposal:false, cooperativeStop:true, detachable:true }),
    async start(spec) {
      expect(spec.inputs.map(input => input.text)).toEqual([realWork]);
      results.set(spec.assignmentId, { assignmentId:spec.assignmentId, state:'result', events:[], observedAt:new Date().toISOString(),
        report:{ assignmentId:spec.assignmentId, epoch:spec.epoch, outcome:'result', text:output,
          handledInputIds:spec.inputs.map(item => item.id), artifacts:[] } });
      return {assignmentId:spec.assignmentId, commandId:spec.assignmentId, stage:'confirmed', scope:'local_assignment'};
    },
    async observe(id) { return results.get(id) ?? {assignmentId:id, state:'unknown', events:[], observedAt:new Date().toISOString()}; },
    async deliverInput() { throw new Error('Unexpected extra input'); },
    async requestStop(id) { return {assignmentId:id, commandId:id, stage:'confirmed', scope:'local_assignment'}; },
    async detach(id) { return {assignmentId:id, commandId:id, stage:'confirmed', scope:'local_tracking'}; },
  };
  const review = vi.fn(async () => output);
  const runtime = await createRuntime(config, { worker:() => worker, reviewReply:review,
    decision:{ decide:async input => input.information.text === realWork
      ? { action:'new', reason:'此次执行需要读取材料', complexity:'ordinary' }
      : { action:'reply', reason:'已收到约定', text:'收到' } },
  });
  try {
    await runtime.directIm.start();
    const binding = runtime.api.imOwnerAccounts.bindOwnerAccount(account);
    await dispatcher.invoke({ schema:'2.0', header:{ event_type:'im.message.receive_v1', app_id:account.accountId, event_id:'event_1' },
      event:{ sender:{ sender_id:{open_id:account.contactId},sender_type:'user' },message:{
        message_type:'text', chat_type:'p2p', chat_id:chat, message_id:'om_request',create_time:String(Date.parse(binding.boundAt)+1000),
        content:JSON.stringify({text:'每周核对材料'}), } } }, { needCheck:false });
    await runtime.services.communication.processInbox();
    const anchor = runtime.services.information.list()[0]!;
    await runtime.flows.information.decide(anchor.id);
    const watch = {id:'weekly-review', sourceInformationId:anchor.id, instruction:realWork, schedule:{timeZone:'Asia/Shanghai'}};
    const occurrenceAt = '2027-01-11T01:00:00.000Z';
    expect(runtime.flows.communication.submitCalendarOccurrence(watch, occurrenceAt)).toBe('submitted');
    expect(runtime.flows.communication.submitCalendarOccurrence(watch, occurrenceAt)).toBe('submitted');
    await expect.poll(async () => {
      await runtime.api.tick();
      return runtime.services.communication.listOutbox().filter(record => record.state === 'delivered' && record.message.text === output).length;
    }, {timeout:8000}).toBe(1);
    expect(runtime.services.tasks.list()).toHaveLength(1);
    expect(results.size).toBe(1);
    expect(review).toHaveBeenCalledWith(expect.objectContaining({ requests:[realWork], verifiedOwner:true,
      source:expect.objectContaining({sourceRef:expect.objectContaining({actorId:expect.stringContaining('im:feishu:')})}) }));
    const sends = wire.mock.calls.map(([request]) => request)
      .filter(request => (request.data as { content?: string } | undefined)?.content === JSON.stringify({text:output}));
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({url:'https://open.feishu.cn/open-apis/im/v1/messages', data:{receive_id:chat}});
    await dispatcher.invoke({schema:'2.0',header:{event_type:'im.message.receive_v1',app_id:account.accountId,event_id:'event_revision'},
      event:{sender:{sender_id:{open_id:account.contactId},sender_type:'user'},message:{
        message_type:'text',chat_type:'p2p',chat_id:chat,message_id:'om_revision',parent_id:'om_delivery',
        content:JSON.stringify({text:'修改刚才的汇总'}),create_time:String(Date.parse(binding.boundAt)+2000),
      }}},{needCheck:false});
    await runtime.services.communication.processInbox();
    const quotedTask = runtime.services.information.list().find(info => info.text === '修改刚才的汇总')!;
    expect(quotedTask.taskRef).toBe(runtime.services.tasks.list()[0]!.id);
    expect(routingConversation(quotedTask, config)).toBeUndefined();
    runtime.api.imOwnerAccounts.unbindOwnerAccount(account);
    runtime.api.imOwnerAccounts.bindOwnerAccount(account);
    expect(runtime.flows.communication.submitCalendarOccurrence(watch, '2027-01-18T01:00:00.000Z')).toBe('revoked');
    expect(runtime.services.information.list().filter(item => item.calendarOrigin)).toHaveLength(1);
  } finally {
    await runtime.api.close();
    vi.restoreAllMocks();
    await rm(directory,{recursive:true,force:true});
  }
});
