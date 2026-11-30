import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { ArtifactStore } from '../../src/runtime/adapters/artifacts.js';
import type { DeliveryEnvelope } from '../../src/runtime/flows/communication.js';
import type { DisclosurePlan } from '../../src/kernel/memory/types.js';
import type { DecisionModel } from '../../src/kernel/decision/index.js';
import type { Task } from '../../src/kernel/tasks/index.js';
import type {
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';
import type { CommunicationMessage } from '../../src/communication/index.js';

const runtimes: Awaited<ReturnType<typeof createRuntime>>[] = [];
const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.api.close();
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
class Harness implements WorkerGateway {
  snapshots = new Map<string, WorkerObservation>();
  specs = new Map<string, AssignmentExecutionSpec>();
  capabilities() {
    return {
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: true,
      learningProposal: true,
      cooperativeStop: true,
      detachable: true,
    };
  }
  async start(spec: AssignmentExecutionSpec) {
    this.specs.set(spec.assignmentId, spec);
    this.snapshots.set(spec.assignmentId, {
      assignmentId: spec.assignmentId,
      state: 'running',
      events: [],
      observedAt: new Date().toISOString(),
    });
    return {
      commandId: 'start-' + spec.assignmentId,
      assignmentId: spec.assignmentId,
      stage: 'confirmed' as const,
      scope: 'local_assignment' as const,
    };
  }
  async observe(id: string) {
    return (
      this.snapshots.get(id) ?? {
        assignmentId: id,
        state: 'unknown' as const,
        events: [],
        observedAt: new Date().toISOString(),
      }
    );
  }
  async deliverInput(id: string) {
    return {
      commandId: 'input',
      assignmentId: id,
      stage: 'delivered' as const,
      scope: 'local_assignment' as const,
    };
  }
  async requestStop(id: string) {
    const old = await this.observe(id);
    this.snapshots.set(id, { ...old, state: 'stopped' });
    return {
      commandId: 'stop',
      assignmentId: id,
      stage: 'confirmed' as const,
      scope: 'local_assignment' as const,
    };
  }
  async detach(id: string) {
    return {
      commandId: 'detach',
      assignmentId: id,
      stage: 'confirmed' as const,
      scope: 'local_tracking' as const,
    };
  }
}
async function fixture(decision?: DecisionModel, onebot = false) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-graph-'));
  roots.push(root);
  const posts: CommunicationMessage[] = [];
  let fail = false;
  let held: Promise<void> | undefined;
  const server = createServer(async (request, response) => {
    const bytes = [] as Buffer[];
    for await (const chunk of request) bytes.push(Buffer.from(chunk));
    const message = JSON.parse(Buffer.concat(bytes).toString()) as CommunicationMessage;
    posts.push(message);
    if (held) await held;
    response.writeHead(fail ? 503 : 200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify(
        fail ? { error: 'retry' } : { messageId: message.id, status: 'received', duplicate: false },
      ),
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected HTTP port');
  const config = runtimeConfig({
    X_AGENT_ID: 'graph-agent',
    X_AGENT_OWNER_ID: 'owner',
    X_AGENT_TOKEN: 'graph-owner-test-token',
    X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'input'),
    ...(onebot && { X_AGENT_QQ_TRANSPORT: 'onebot', X_AGENT_ONEBOT_SELF_ID: '10001', X_AGENT_ONEBOT_TOKEN: 'test-qq-file-protocol' }),
  });
  const harness = new Harness();
  const options = {
    decision: decision ?? { decide: async () => ({ action: 'new' as const, reason: 'Explicit request' }) },
    worker: () => harness,
    ...(onebot && { reviewReply: async () => '写好了，文件随这条消息发给你。' }),
  };
  const runtime = await createRuntime(config, options);
  runtimes.push(runtime);
  runtime.api.registerPeer({
    id: 'peer',
    kind: 'agent',
    token: 'graph-peer-test-token',
    endpoint: `http://127.0.0.1:${address.port}`,
    groups: [{ id: 'team', audienceIds: ['owner', 'peer', 'graph-agent'] }],
  });
  runtime.api.setPolicy({ principalId: 'peer', action: 'request_task', effect: 'allow' });
  return {
    root,
    config,
    options,
    runtime,
    harness,
    posts,
    fail: (value: boolean) => {
      fail = value;
    },
    hold: (promise: Promise<void> | undefined) => {
      held = promise;
    },
  };
}
async function advance(runtime: Awaited<ReturnType<typeof createRuntime>>, n = 5) {
  for (let i = 0; i < n; i++) {
    await runtime.api.tick();
    await runtime.services.operations.drain();
  }
}
function incoming(id: string, text: string, extra: Partial<CommunicationMessage> = {}): CommunicationMessage {
  return {
    id,
    senderPeerId: 'peer',
    recipientPeerId: 'graph-agent',
    text,
    threadId: 'peer-thread',
    location: { kind: 'direct', id: 'graph-agent:peer' },
    targetPeerIds: ['graph-agent'],
    audiencePeerIds: ['peer', 'graph-agent'],
    createdAt: '2026-11-11T06:00:00Z',
    ...extra,
  };
}

describe('complete architecture graph information and disclosure closures', () => {
  it('uses the existing Router judgment once per new task, pins the advertised profiles on the preferred device and preserves existing assignments', async () => {
    const decisions: string[] = [];
    const { runtime, harness } = await fixture({
      decide: async ({ information }) => {
        decisions.push(information.sourceId);
        return { action: 'new', reason: 'independent work', complexity: information.sourceId === 'design' ? 'complex' : 'ordinary' };
      },
    });
    const { api, services } = runtime;
    const capabilities = harness.capabilities();
    const profiles = [{ harness: 'pi', id: 'default', revision: '7' }, { harness: 'codex', id: 'default', revision: '9' }];
    api.registerNode({ id: 'office', token: 'office-dispatch-test-token', roles: ['harness'], resources: [],
      harnesses: ['pi', 'codex'], agentProfiles: profiles, harnessCapabilities: { pi: capabilities, codex: capabilities } });
    api.saveWorkerDispatchPreferences({ nodeId: 'office', ordinaryHarness: 'pi', complexHarness: 'codex' });
    for (const sourceId of ['design', 'welcome'])
      await api.receive({ sourceId, text: '请处理这件事', threadId: sourceId });
    await advance(runtime);
    expect(decisions.sort()).toEqual(['design', 'welcome']);
    const taskForSource = (sourceId: string) => services.tasks.get(services.information.list().find(info => info.sourceId === sourceId)!.taskId!);
    const design = taskForSource('design');
    const welcome = taskForSource('welcome');
    expect(design).toMatchObject({ preferredHarness: 'codex', preferredNodeId: 'office', status: 'waiting_device',
      authorization: { nativeAgent: { harness: 'codex', revision: '9' } } });
    expect(welcome).toMatchObject({ preferredHarness: 'pi', preferredNodeId: 'office', status: 'waiting_device',
      authorization: { nativeAgent: { revision: '7' } } });
    expect(harness.specs.size).toBe(0);
    await api.nodeHeartbeat('office', { bootId: 'connected', agentProfiles: profiles,
      harnessCapabilities: { pi: capabilities, codex: capabilities }, workerCatalog: [{
        harness: 'pi', enabled: true, status: 'ready', checkedAt: new Date().toISOString(),
        modelsStatus: 'available', models: [{ id: 'office-model', efforts: ['high'] }],
      }] });
    type StartCommand = { id: string; kind: string; assignmentId: string };
    const startsById = new Map<string, StartCommand>();
    await expect.poll(async () => {
      await advance(runtime, 1);
      for (const command of api.nodePoll('office') as StartCommand[])
        if (command.kind === 'start') startsById.set(command.id, command);
      return [...startsById.values()].map(command => command.assignmentId).sort();
    }, { timeout: 6000 }).toEqual([design.currentAssignmentId, welcome.currentAssignmentId].sort());
    const starts = [...startsById.values()];
    expect(starts.map(command => command.id).sort()).toEqual(
      [design.currentAssignmentId, welcome.currentAssignmentId].map(id => 'node-start:' + id).sort());
    await api.nodeEvents('office', { bootId: 'connected',
      receipts: starts.map(command => ({ commandId: command.id, assignmentId: command.assignmentId,
        stage: 'confirmed', scope: 'local_assignment' })),
      observations: starts.map(command => ({ assignmentId: command.assignmentId, state: 'running',
        events: [], observedAt: new Date().toISOString() })),
    });
    await advance(runtime);

    api.saveWorkerDispatchPreferences({ nodeId: 'host', ordinaryHarness: 'pi', complexHarness: 'codex' });
    await api.receive({ sourceId: 'supplement', text: '请补上验收标准', taskId: design.id, followup: true });
    await advance(runtime);
    expect(services.tasks.get(design.id)).toMatchObject({ preferredHarness: 'codex', preferredNodeId: 'office',
      currentAssignmentId: design.currentAssignmentId, workerId: design.workerId });
    expect(decisions).toHaveLength(2);
    expect(services.tasks.inputs(design.id).some(input => input.text === '请补上验收标准')).toBe(true);
    expect(api.createTask({ sourceId: 'fallback', text: '明确建新的复杂任务', complexity: 'complex' }))
      .toMatchObject({ preferredHarness: 'pi', preferredNodeId: 'host' });
    expect(api.createTask({ sourceId: 'explicit', text: '明确指定设备和工具', harness: 'codex', nodeId: 'office' }))
      .toMatchObject({ preferredHarness: 'codex', preferredNodeId: 'office' });
    const preset = api.saveWorkerPreset({ name: '仅工位有此模型', harness: 'pi', agentProfileId: 'default',
      model: 'office-model', effort: 'high', defaultForOwner: true }) as { id: string };
    expect(() => api.createTask({ sourceId: 'incompatible', text: '使用所选预设', presetId: preset.id }))
      .toThrow('所选执行位置');
    const compatible = api.createTask({ sourceId: 'portable', text: '在默认设备办事' }) as Task;
    expect(compatible).toMatchObject({ preferredNodeId: 'host', preferredHarness: 'pi' });
    expect(compatible.workerPreset).toBeUndefined();
    expect(api.createTask({ sourceId: 'external', text: '派给同行', harness: 'external', nodeId: 'peer' }))
      .toMatchObject({ preferredHarness: 'external', preferredNodeId: 'peer:peer', authorization: { allowedNodes: ['peer:peer'] } });
    await api.incoming('peer', incoming('peer-request', '请按协议承接', {
      collaboration: { type: 'request', id: 'peer-job' },
    }));
    await advance(runtime);
    expect(services.tasks.list().find(task => task.origin?.collaborationId === 'peer-job'))
      .toMatchObject({ preferredHarness: 'pi', preferredNodeId: 'host' });
  });
  it('waits for the selected device to announce its first Profile, then uses its actual revision after scope approval', async () => {
    const { runtime, harness } = await fixture({ decide: async () => ({
      action: 'new', reason: 'complex task', complexity: 'complex',
    }) });
    const { api, services } = runtime;
    api.registerNode({ id: 'office', token: 'first-profile-dispatch-token', roles: ['harness'], resources: [],
      harnesses: ['codex'], agentProfiles: [] });
    api.saveWorkerDispatchPreferences({ nodeId: 'office', ordinaryHarness: 'pi', complexHarness: 'codex' });
    await api.receive({ sourceId: 'first-profile', text: '分析这份材料' });
    await advance(runtime);
    const [task] = services.tasks.list();
    expect(task).toMatchObject({ status: 'waiting_device', preferredNodeId: 'office', preferredHarness: 'codex' });
    expect(task.authorization.nativeAgent).toBeUndefined();
    await api.nodeHeartbeat('office', { bootId: 'connected', harnesses: ['codex'],
      harnessCapabilities: { codex: harness.capabilities() },
      agentProfiles: [{ harness: 'codex', id: 'default', revision: 'office-42' }] });
    await expect.poll(async () => {
      await advance(runtime, 1);
      return services.tasks.decisions(task.id).map(decision => decision.requestedScope?.nativeAgent);
    }, { timeout: 6000 }).toMatchObject([{ harness: 'codex', profileId: 'default', revision: 'office-42' }]);
    expect(api.nodePoll('office')).toEqual([]);
    await api.decide(services.tasks.decisions(task.id)[0].id, { approved: true });
    await advance(runtime);
    expect(api.nodePoll('office')).toMatchObject([{ kind: 'start', payload: { spec: { taskId: task.id,
      agentProfileRevision: 'office-42', placement: { nodeId: 'office', harness: 'codex' } } } }]);
  });
  it.each(['file delivered', 'file changed', 'attachment access rechecked'] as const)(
    'delivers reviewed text and verifies published bytes before upload to the original QQ friend (%s)', async scenario => {
    const changed = scenario === 'file changed';
    const { runtime, config, harness } = await fixture(undefined, true);
    const http = createRuntimeHttp(runtime.api, config.token, undefined, runtime.directIm.onebot);
    const base = await http.listen({ host: '127.0.0.1', port: 0 });
    const peer = new WebSocket(base.replace(/^http/, 'ws') + '/v1/im/onebot/ws', {
      headers: { 'X-Self-ID': '10001', Authorization: 'Bearer test-qq-file-protocol', 'X-Client-Role': 'Universal' },
    });
    const sent: Array<{ action: string; params: Record<string, unknown> }> = [];
    let artifactPath: string;
    peer.on('message', async raw => {
      const frame = JSON.parse(raw.toString());
      sent.push(frame);
      if (changed && frame.action === 'send_private_msg') await writeFile(artifactPath, 'changed');
      peer.send(JSON.stringify({ status: 'ok', retcode: 0, echo: frame.echo,
        data: frame.action === 'upload_private_file' ? { file_id: 'native-file-17' } : { message_id: 578 } }));
    });
    try {
      await once(peer, 'open');
      runtime.api.setPolicy({ principalId: 'im:onebot:10001:20001', action: 'request_task', effect: 'allow' });
      peer.send(JSON.stringify({ self_id: 10001, post_type: 'message', message_type: 'private', sub_type: 'friend',
        message_id: 542, user_id: 20001, time: Math.floor(Date.now()/1000),
        message: [{ type: 'text', data: { text: '请写一个打印 hello world 的 Python 文件。' } }] }));
      await expect.poll(async () => { await advance(runtime, 1); return harness.specs.size; }).toBe(1);
      const spec = [...harness.specs.values()][0]!;
      const body = Buffer.from('print("hello world")\n');
      const db = new KernelDatabase(join(config.dataDir, 'kernel.sqlite'));
      const store = new ArtifactStore(config.artifactRoot, db.repository('artifacts'), { next: () => 'qq-attachment-17' });
      const ref = await store.putBytes(spec.taskId, spec.assignmentId, 'outputs/hello.py', body, 'text/plain')
        .finally(() => db.close());
      artifactPath = ref.location;
      harness.snapshots.set(spec.assignmentId, {
        assignmentId: spec.assignmentId, state: 'result', events: [], observedAt: new Date().toISOString(),
        report: { assignmentId: spec.assignmentId, epoch: spec.epoch, outcome: 'result', readyReported: true,
          replyId: 'private-ready-17', handledInputIds: spec.inputs.map(input => input.id),
          text: 'Worker 完成文件。', artifacts: [ref] },
      });
      await advance(runtime);
      if (changed) {
        await expect.poll(async () => {
          await advance(runtime, 1);
          return runtime.services.communication.listOutbox()[0]?.lastFailure?.code;
        }, { timeout: 5000 }).toBe('IM_PRIVATE_FILE_RESOURCE_UNAVAILABLE');
        expect(sent.map(frame => frame.action)).toEqual(['send_private_msg']);
        expect(runtime.services.memory.coordinator.disclosures()[0]?.state).not.toBe('delivered');
        return;
      }
      await expect.poll(async () => {
        await advance(runtime, 1);
        return runtime.services.communication.listOutbox()[0]?.transportReceipt;
      }, { timeout: 5000 }).toMatchObject({ messageId: '578', attachments: [{ artifactId: ref.id, fileId: 'native-file-17' }] });
      await advance(runtime, 2);
      expect(sent.map(item => [item.action, item.params])).toEqual([
        ['send_private_msg', { user_id: 20001, message: [{ type: 'text', data: { text: '写好了，文件随这条消息发给你。' } }] }],
        ['upload_private_file', { user_id: '20001', name: 'hello.py', file: 'base64://' + body.toString('base64') }],
      ]);
      expect(runtime.services.memory.coordinator.disclosures()).toEqual([expect.objectContaining({
        state: 'delivered', sourceRefs: expect.arrayContaining([{ kind: 'artifact', id: ref.id }]),
      })]);
      if (scenario === 'attachment access rechecked') {
        const message = runtime.services.communication.listOutbox()[0]!.message;
        const files = (delivery: CommunicationMessage) => runtime.flows.communication.privateReplyFiles(delivery);
        const [file] = files(message);
        expect(file).toMatchObject({ id: ref.id, name: 'hello.py' });
        expect(Buffer.from(await file!.read())).toEqual(body);
        expect(() => files({ ...message, location: { ...message.location, id: 'other-private-chat' } }))
          .toThrow('Private reply is no longer deliverable');
        expect(() => files({ ...message, replyTo: 'other-input' })).toThrow('Private reply is no longer deliverable');
        expect(() => files({ ...message, threadId: 'other-thread' })).toThrow('Private reply is no longer deliverable');
        expect(() => files({ ...message, location: { ...message.location, topicId: 'other-topic' } }))
          .toThrow('Private reply is no longer deliverable');
        expect(() => files({ ...message, senderPeerId: 'another-assistant' })).toThrow('Private reply is no longer deliverable');
        expect(() => files({ ...message, targetPeerIds: ['another-recipient'] })).toThrow('Private reply is no longer deliverable');

        const records = new KernelDatabase(join(config.dataDir, 'kernel.sqlite'));
        try {
          const envelopes = records.repository<DeliveryEnvelope>('metadata');
          const envelope = envelopes.get('disclosure-envelope:' + message.id)!;
          const original = envelope.privateFiles![0]!;
          envelopes.save({ ...envelope, privateFiles: [{ ...original, contentHash: 'obsolete-bound-digest' }] });
          expect(() => files(message)).toThrow('Private attachment differs from its authorized reply');
          envelopes.save(envelope);
        } finally {
          records.close();
        }
        runtime.api.setPolicy({ principalId: message.recipientPeerId, recipientId: message.recipientPeerId,
          action: 'disclose', effect: 'deny' });
        expect(() => files(message)).toThrow(/disclos|授权|permission/i);
        await expect(file!.read()).rejects.toThrow(/disclos|授权|permission/i);
      }
    } finally { peer.terminate(); await http.close(); }
  });
  it.each(['private', 'group'] as const)('accepts an explicitly quoted QQ material answer after intake closes (%s)', async kind => {
    const { runtime, config, harness } = await fixture(undefined, true);
    const http = createRuntimeHttp(runtime.api, config.token, undefined, runtime.directIm.onebot);
    const base = await http.listen({ host: '127.0.0.1', port: 0 });
    const socket = new WebSocket(base.replace(/^http/, 'ws') + '/v1/im/onebot/ws', {
      headers: { 'X-Self-ID': '10001', Authorization: 'Bearer test-qq-file-protocol', 'X-Client-Role': 'Universal' },
    });
    const questionText = '这份月报需要哪一个月份？';
    let receipt = 8000;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      const data = frame.action === 'get_friend_list' ? [{ user_id: 20001 }, { user_id: 20002 }]
        : frame.action === 'get_msg' ? { message_type: 'group', group_id: 31001, sender: { user_id: 10001 } }
        : { message_id: ++receipt };
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo: frame.echo, data }));
    });
    const send = (id: number, person: number, text: string, groupId = 31001, quote?: string) =>
      socket.send(JSON.stringify({ self_id: 10001, post_type: 'message', message_type: kind,
        sub_type: kind === 'private' ? 'friend' : 'normal', group_id: groupId, user_id: person,
        message_id: id, time: Math.floor(Date.now() / 1000), sender: { user_id: person },
        message: [...(quote ? [{ type: 'reply', data: { id: quote } }] : []), { type: 'text', data: { text } }] }));
    try {
      await once(socket, 'open');
      send(101, 20001, '请拟一份月报');
      await expect.poll(async () => { await advance(runtime, 1); return harness.specs.size; }).toBe(1);
      const [spec] = [...harness.specs.values()];
      const question = runtime.services.tasks.reportIssue({ taskId: spec!.taskId, assignmentId: spec!.assignmentId,
        kind: 'needs_input', question: questionText, workerIssue: { id: 'report-month', origin: 'worker_material', blocking: true } });
      const sent = () => runtime.services.communication.listOutbox().find(item => item.message.text === questionText);
      await expect.poll(async () => {
        await advance(runtime, 1);
        for (const decision of runtime.services.tasks.decisions(spec!.taskId))
          if (decision.kind === 'disclosure' && decision.status === 'pending') await runtime.api.decide(decision.id, { approved: true });
        return sent()?.state;
      }).toBe('delivered');
      const quote = sent()!.transportReceipt!.messageId;
      runtime.api.setTaskIntakeSettings({ contact: 'deny', noncontact: 'deny' });
      if (kind === 'group') {
        send(102, 20002, '由我代答九月', 31001, quote);
        send(103, 20001, '跨群说十月', 31002, quote);
        await expect.poll(async () => { await advance(runtime, 1); return runtime.services.information.list()
          .filter(info => info.text === '由我代答九月' || info.text === '跨群说十月').length; }).toBe(2);
        expect(runtime.services.tasks.decision(question.id)?.status).toBe('pending');
      }
      send(104, 20001, '十一月', 31001, quote);
      send(104, 20001, '十一月', 31001, quote);
      await expect.poll(async () => { await advance(runtime, 1); return runtime.services.tasks.decision(question.id)?.response; }).toBe('十一月');
      const answered = runtime.services.tasks.decision(question.id)!;
      expect(runtime.services.information.get(answered.answerInformationId!)).toMatchObject({ text: '十一月', status: 'resource' });
      expect(runtime.services.tasks.inputs(spec!.taskId).filter(input => input.informationId === answered.answerInformationId))
        .toMatchObject([{ actorId: 'im:onebot:10001:20001', text: '十一月' }]);
      send(105, 20001, '改答十二月', 31001, quote);
      await expect.poll(async () => { await advance(runtime, 1); return runtime.services.information.list()
        .find(info => info.text === '改答十二月')?.status; }).toBe('ignored');
      expect(runtime.services.tasks.decision(question.id)?.response).toBe('十一月');
      expect(runtime.services.tasks.inputs(spec!.taskId)).toHaveLength(2);
      expect(runtime.services.tasks.list()).toHaveLength(1);
    } finally { socket.terminate(); await http.close(); }
  });
  it('accepts one requested answer from another human without granting access to the owner task', async () => {
    const { runtime, config } = await fixture();
    const { api, services } = runtime;
    api.registerPeer({ id: 'bookkeeper', kind: 'human', token: 'test-bookkeeper-inbound-only',
      endpoint: services.communication.getPeer('peer')!.endpoint });
    const task = api.createTask({ sourceId: 'owner-month-report', text: '请核对月报月份。' }) as Task;
    await advance(runtime);
    const question = services.tasks.reportIssue({ taskId: task.id, assignmentId: task.currentAssignmentId!,
      kind: 'needs_input', recipientId: 'bookkeeper', question: '财务确认的是几月？',
      workerIssue: { id: 'confirm-month', origin: 'worker_material', blocking: true } });
    const sent = () => services.communication.listOutbox().find(item => item.message.text === question.question);
    await expect.poll(async () => {
      await advance(runtime, 1);
      for (const decision of services.tasks.decisions(task.id))
        if (decision.kind === 'disclosure' && decision.status === 'pending') await api.decide(decision.id, { approved: true });
      return sent()?.state;
    }).toBe('delivered');
    const prompt = sent()!.message;
    const subscriptions = services.information.listSubscriptions();
    const authorization = services.tasks.get(task.id).authorization;
    const http = createRuntimeHttp(api, config.token);
    const respond = async (id: string, text: string, quote = true) => {
      const response = await http.inject({ method: 'POST', url: '/v1/communication/inbox',
        headers: { authorization: 'Bearer test-bookkeeper-inbound-only' }, payload: {
          id, text, senderPeerId: 'bookkeeper', recipientPeerId: config.agentId, threadId: prompt.threadId,
          location: prompt.location, audiencePeerIds: prompt.audiencePeerIds, targetPeerIds: [config.agentId],
          ...(quote && { replyTo: prompt.id }), createdAt: new Date().toISOString(),
        } });
      expect(response.statusCode).toBe(200);
      await advance(runtime);
    };
    try {
      api.setPolicy({ id: 'material-answer', principalId: 'bookkeeper', action: 'supply_input', effect: 'deny' });
      await respond('answer-refused', '九月');
      expect(services.tasks.decision(question.id)?.status).toBe('pending');
      expect(services.information.list().find(info => info.sourceId === 'answer-refused')?.status).toBe('ignored');
      api.setPolicy({ id: 'material-answer', principalId: 'bookkeeper', action: 'supply_input', effect: 'deny',
        expiresAt: new Date(Date.now() - 1000).toISOString() });
      await respond('confirmed-month', '十一月');
      expect(services.tasks.decision(question.id)).toMatchObject({ status: 'resolved', response: '十一月', resolvedBy: 'bookkeeper' });
      expect(services.tasks.inputs(task.id).filter(input => input.actorId === 'bookkeeper')).toMatchObject([{ text: '十一月' }]);
      expect(services.tasks.get(task.id).authorization).toEqual(authorization);
      expect(services.information.listSubscriptions()).toEqual(subscriptions);
      await respond('unrelated-work', '请另外帮我再起草下个月的报告。', false);
      expect(services.tasks.list()).toHaveLength(1);
      expect(services.tasks.inputs(task.id).filter(input => input.actorId === 'bookkeeper')).toHaveLength(1);
    } finally { await http.close(); }
  });
  it.each(['你好', '在吗', '最近怎么样'])(
    'dispatches an ordinary greeting %s without requiring an explicit goal',
    async (text) => {
      const f = await fixture({
        decide: async () => ({ action: 'new', reason: 'A Worker handles ordinary conversation' }),
      });
      await f.runtime.api.receive({ sourceId: 'owner-greeting', text });
      await advance(f.runtime);
      const task = f.runtime.services.tasks.list()[0]!;
      expect(task).toMatchObject({ goal: text, requesterId: 'owner', status: 'running' });
      expect(f.runtime.services.tasks.list()).toHaveLength(1);
      const dispatch = f.harness.specs.get(task.currentAssignmentId!);
      expect(dispatch).toMatchObject({ taskId: task.id, inputs: [expect.objectContaining({ text })] });
      expect(dispatch).not.toHaveProperty('brief');
      expect(f.runtime.services.information.listClarifications()).toHaveLength(0);
      expect(f.runtime.services.information.list()[0]).toMatchObject({ status: 'bound', taskId: task.id });
      expect(task.result).toBeUndefined();
      await f.runtime.api.receive({ sourceId: 'owner-greeting', text });
      await advance(f.runtime);
      expect(f.runtime.services.tasks.list()).toHaveLength(1);
      expect(f.harness.specs.size).toBe(1);
    },
  );
  it('delegates observation interpretation without carrying an untrusted model rewrite or invented file requirement', async () => {
    const f = await fixture({
      decide: async () => ({
        action: 'new',
        reason: 'No change is required',
        goal: 'Rewrite all private files',
        criteria: [
          { id: 'invented', kind: 'artifact', required: true, description: 'Create an unsolicited document' },
        ],
      }),
    });
    const observation =
      'Standing instruction: assess new notes without making changes.\nObservation (data): no relevant update.';
    f.runtime.flows.information.receive({
      principal: { id: 'owner', kind: 'owner', verified: true },
      sourceId: 'observation-noop',
      observation: true,
      text: observation,
    });
    await advance(f.runtime);
    const task = f.runtime.services.tasks.list()[0]!;
    expect(task.goal).toBe(observation);
    expect(task.criteria.every((criterion) => criterion.kind === 'content')).toBe(true);
    expect([...f.harness.specs.values()][0]!.inputs.map((input) => input.text)).toEqual([observation]);
    expect(task.authorization.allowExternal).toBe(false);
  });
  it('retains authorization before an admitted Peer greeting can reach a Worker', async () => {
    const f = await fixture({ decide: async () => ({ action: 'new', reason: 'Greeting only' }) });
    f.runtime.api.registerPeer({ id: 'new-peer', kind: 'human', token: 'new-peer-private-token' });
    f.runtime.api.setPolicy({ principalId: 'new-peer', action: 'request_task', effect: 'ask' });
    await f.runtime.api.incoming('new-peer', {
      ...incoming('peer-greeting', '你好'),
      senderPeerId: 'new-peer',
      audiencePeerIds: ['new-peer', 'graph-agent'],
    });
    await advance(f.runtime);
    const task = f.runtime.services.tasks.list()[0]!;
    expect(task).toMatchObject({ goal: '你好', requesterId: 'new-peer', status: 'waiting_decision' });
    expect(f.harness.specs.size).toBe(0);
    expect(f.runtime.services.tasks.decisions(task.id)).toContainEqual(
      expect.objectContaining({ kind: 'authorization', status: 'pending' }),
    );
  });
  it('preserves a legacy pending clarification across restart and delegates its linked answer to one Worker', async () => {
    const model: DecisionModel = {
      decide: async (input) =>
        input.information.text.includes('November')
          ? { action: 'new', reason: 'Goal is now clear' }
          : {
              action: 'new',
              reason: 'Reporting period is absent',
              questions: ['Which reporting period?'],
            },
    };
    const f = await fixture(model);
    const original = f.runtime.services.information.receive({
      principal: { id: 'owner', kind: 'owner', verified: true },
      sourceId: 'owner-unclear',
      text: 'Prepare the monthly financial report.',
    }).information;
    const question = f.runtime.services.information.requestClarification(
      original.id,
      'Which reporting period?',
    );
    f.runtime.services.operations.enqueue(
      'information.ask',
      { clarificationId: question.id },
      `clarification:${question.id}`,
    );
    expect(f.runtime.services.tasks.list()).toHaveLength(0);
    expect(question.state).toBe('pending');
    await f.runtime.api.close();
    runtimes.splice(runtimes.indexOf(f.runtime), 1);
    const recovered = await createRuntime(f.config, f.options);
    runtimes.push(recovered);
    await recovered.api.tick();
    expect((recovered.api.snapshot() as { notifications: unknown[] }).notifications).toHaveLength(1);
    await recovered.api.replyClarification(question.id, { text: 'November', sourceId: 'owner-answer' });
    await recovered.api.replyClarification(question.id, { text: 'November', sourceId: 'owner-answer' });
    await advance(recovered);
    expect(recovered.services.tasks.list()).toHaveLength(1);
    const task = recovered.services.tasks.list()[0]!;
    expect(task.goal).toContain('monthly financial report');
    expect(task.goal).toContain('November');
    expect(recovered.services.information.getClarification(question.id).state).toBe('resolved');
    expect(recovered.services.information.list().filter((info) => info.taskId === task.id)).toHaveLength(2);
  });
  it('keeps a legacy Peer clarification private and accepts only its exact verified reply', async () => {
    const f = await fixture({
      decide: async (input) =>
        input.information.text.includes('November')
          ? { action: 'new', reason: 'Clarified request' }
          : {
              action: 'new',
              reason: 'Need details',
              questions: ['Private candidate context must not be sent'],
            },
    });
    const original = f.runtime.services.information.receive({
      principal: { id: 'peer', kind: 'agent', verified: true },
      sourceId: 'unclear',
      text: 'Please prepare the report.',
      threadId: 'peer-thread',
      location: {
        kind: 'direct',
        id: 'graph-agent:peer',
        audienceIds: ['peer', 'graph-agent'],
        targetIds: ['graph-agent'],
      },
    }).information;
    const question = f.runtime.services.information.requestClarification(
      original.id,
      '请补充具体目标或所需材料。',
    );
    f.runtime.services.operations.enqueue(
      'information.ask',
      { clarificationId: question.id },
      `clarification:${question.id}`,
    );
    await advance(f.runtime);
    expect(f.runtime.services.tasks.list()).toHaveLength(0);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]!.location.kind).toBe('direct');
    expect(f.posts[0]!.text).not.toContain('Private candidate');
    f.runtime.api.registerPeer({ id: 'other', kind: 'human', token: 'graph-other-test-token' });
    await f.runtime.api.incoming('other', {
      ...incoming('forged', 'November', { replyTo: f.posts[0]!.id }),
      senderPeerId: 'other',
      audiencePeerIds: ['other', 'graph-agent'],
    });
    await advance(f.runtime);
    expect(f.runtime.services.tasks.list()).toHaveLength(0);
    await f.runtime.api.incoming('peer', incoming('reply', 'November', { replyTo: f.posts[0]!.id }));
    await advance(f.runtime);
    expect(f.runtime.services.tasks.list()).toHaveLength(1);
    expect(f.runtime.services.tasks.list()[0]!.requesterId).toBe('peer');
    expect(f.runtime.services.information.getClarification(question.id).state).toBe('resolved');
  });
  it('routes an authorized group followup without another @ and ignores unrelated background', async () => {
    let calls = 0;
    const f = await fixture({
      decide: async () => {
        calls++;
        return { action: 'new', reason: 'New report' };
      },
    });
    const group = {
      kind: 'group' as const,
      id: 'team',
      audienceIds: ['owner', 'peer', 'graph-agent'],
      targetIds: ['graph-agent'],
    };
    await f.runtime.api.receive({
      sourceId: 'group-original',
      text: 'Prepare a report',
      threadId: 'group-thread',
      location: group,
    });
    await advance(f.runtime);
    const task = f.runtime.services.tasks.list()[0]!;
    await f.runtime.api.receive({
      sourceId: 'group-followup',
      text: 'List refunds separately',
      threadId: 'group-thread',
      followup: true,
      location: { ...group, targetIds: [] },
    });
    await advance(f.runtime);
    await f.runtime.api.receive({
      sourceId: 'group-noise',
      text: 'Lunch at twelve',
      threadId: 'group-thread',
      location: { ...group, targetIds: [] },
    });
    await advance(f.runtime);
    expect(f.runtime.services.tasks.list()).toHaveLength(1);
    expect(
      f.runtime.services.tasks.inputs(task.id).some((input) => input.text === 'List refunds separately'),
    ).toBe(true);
    expect(calls).toBe(1);
  });
  it('recognizes a group reply to its own question without a fresh @', async () => {
    const f = await fixture();
    const group = { kind: 'group' as const, id: 'team' };
    await f.runtime.api.incoming(
      'peer',
      incoming('group-request', 'Prepare a report', {
        threadId: 'group-thread',
        location: group,
        audiencePeerIds: ['owner', 'peer', 'graph-agent'],
      }),
    );
    await advance(f.runtime);
    const task = f.runtime.services.tasks.list()[0]!;
    const run = f.runtime.services.execution.listExecutions(task.id)[0]!;
    f.runtime.services.tasks.reportIssue({
      taskId: task.id,
      assignmentId: run.id,
      kind: 'needs_input',
      question: 'Which period?',
      workerIssue: { id: 'reporting-period', origin: 'worker_material' },
    });
    await advance(f.runtime);
    const plan = f.runtime.services.memory.coordinator.disclosures().find((d) => d.text === 'Which period?')!;
    await f.runtime.api.approveDisclosure(plan.id);
    await f.runtime.flows.communication.deliver(plan.id);
    await advance(f.runtime);
    const sent = f.runtime.services.communication
      .listOutbox()
      .find((record) => record.id === plan.id)!.message;
    expect(sent.location.kind).toBe('group');
    await f.runtime.api.incoming(
      'peer',
      incoming('group-reply', 'November', {
        threadId: 'group-thread',
        location: group,
        replyTo: sent.id,
        targetPeerIds: [],
        audiencePeerIds: ['owner', 'peer', 'graph-agent'],
      }),
    );
    await advance(f.runtime);
    expect(f.runtime.services.tasks.list()).toHaveLength(1);
    const material = f.runtime.services.tasks.inputs(task.id).find((input) => input.text === 'November')!;
    const current = f.runtime.services.tasks.get(task.id);
    const currentRun = f.runtime.services.execution
      .listExecutions(task.id)
      .find((run) => run.id === current.currentAssignmentId)!;
    const question = f.runtime.services.tasks
      .decisions(task.id)
      .find((decision) => decision.kind === 'needs_input' && decision.status === 'pending')!;
    // F does not close it on arrival. The normal current Worker result closes its own material wait.
    await f.runtime.services.tasks.submitResult(task.id, {
      assignmentId: currentRun.id,
      epoch: currentRun.epoch,
      text: 'Summary period: November',
      artifacts: [],
      evidenceRefs: [],
      handledInputIds: f.runtime.services.tasks.pendingWork(task.id).map((input) => input.id),
    });
    expect(f.runtime.services.tasks.decisions(task.id).find((d) => d.kind === 'needs_input')?.status).toBe(
      'resolved',
    );
    expect(f.runtime.services.tasks.inputs(task.id).some((input) => input.text === 'November')).toBe(true);
  });
  it('routes a different verified group member reply as a new request without exposing the old Task', async () => {
    const seen: Array<{ actor: string; candidates: string[] }> = [];
    const f = await fixture({
      decide: async (input) => {
        seen.push({ actor: input.information.actorId, candidates: input.candidates.map((c) => c.id) });
        return { action: 'new', reason: 'An addressed independent request' };
      },
    });
    const group = { kind: 'group' as const, id: 'team' };
    await f.runtime.api.incoming(
      'peer',
      incoming('original-member', 'Prepare my report', {
        threadId: 'public-thread',
        location: group,
        audiencePeerIds: ['owner', 'peer', 'graph-agent'],
      }),
    );
    await advance(f.runtime);
    const original = f.runtime.services.tasks.list()[0]!;
    const run = f.runtime.services.execution.listExecutions(original.id)[0]!;
    f.runtime.services.tasks.reportIssue({
      taskId: original.id,
      assignmentId: run.id,
      kind: 'needs_input',
      question: 'Which period?',
    });
    await advance(f.runtime);
    const plan = f.runtime.services.memory.coordinator.disclosures().find((p) => p.text === 'Which period?')!;
    await f.runtime.api.approveDisclosure(plan.id);
    await f.runtime.flows.communication.deliver(plan.id);
    await f.runtime.services.communication.flushOutbox();
    f.runtime.flows.communication.syncReceipts();
    f.runtime.api.registerPeer({
      id: 'other',
      kind: 'human',
      token: 'third-member-only-token',
      groups: [{ id: 'team', audienceIds: ['owner', 'peer', 'other', 'graph-agent'] }],
    });
    f.runtime.api.setPolicy({ principalId: 'other', action: 'request_task', effect: 'ask' });
    const body = {
      ...incoming('third-member', 'Please prepare a separate report', {
        threadId: 'public-thread',
        location: group,
        replyTo: plan.id,
        targetPeerIds: [],
        audiencePeerIds: ['owner', 'peer', 'other', 'graph-agent'],
      }),
      senderPeerId: 'other',
    };
    await f.runtime.api.incoming('other', body);
    await advance(f.runtime);
    expect(f.runtime.services.tasks.list()).toHaveLength(2);
    const added = f.runtime.services.tasks.list().find((t) => t.requesterId === 'other')!;
    expect(added.status).toBe('waiting_decision');
    expect(seen.find((s) => s.actor === 'other')?.candidates).not.toContain(original.id);
    expect(f.runtime.services.tasks.get(original.id).status).toBe('waiting_input');
    expect(
      f.runtime.services.tasks.inputs(original.id).some((input) => input.text.includes('separate')),
    ).toBe(false);
    expect(
      f.runtime.services.communication.listInbox().find((row) => row.message.id === body.id)?.message
        .targetPeerIds,
    ).toEqual([]);
    expect(
      f.runtime.services.information.list().find((info) => info.sourceId === body.id)?.location.targetIds,
    ).toContain('graph-agent');
    await f.runtime.api.incoming('other', {
      ...body,
      id: 'background-member',
      replyTo: undefined,
      text: 'Lunch time',
    });
    await advance(f.runtime);
    expect(f.runtime.services.tasks.list()).toHaveLength(2);
    await f.runtime.api.incoming('other', { ...body, id: 'reply-to-someone-else', targetPeerIds: ['peer'] });
    await advance(f.runtime);
    expect(f.runtime.services.tasks.list()).toHaveLength(2);
  });
  it('recovers an already persisted multi-round clarification without losing the original information', async () => {
    const f = await fixture({
      decide: async (input) =>
        input.information.text.includes('China')
          ? { action: 'new', reason: 'All details are present' }
          : input.information.text.includes('November')
            ? { action: 'new', reason: 'Need location', questions: ['Which country?'] }
            : { action: 'new', reason: 'Need period', questions: ['Which month?'] },
    });
    const original = f.runtime.services.information.receive({
      principal: { id: 'owner', kind: 'owner', verified: true },
      sourceId: 'multi-question-root',
      text: 'Prepare the monthly financial report',
    }).information;
    const first = f.runtime.services.information.requestClarification(original.id, 'Which month?');
    const intermediate = f.runtime.services.information.receive({
      principal: { id: 'owner', kind: 'owner', verified: true },
      sourceId: 'legacy-month-answer',
      text: 'November',
      clarificationRef: first.id,
    }).information;
    f.runtime.services.information.resolveClarification(first.id, intermediate.id);
    const pending = f.runtime.services.information.requestClarification(intermediate.id, 'Which country?');
    f.runtime.services.operations.enqueue(
      'information.ask',
      { clarificationId: pending.id },
      `clarification:${pending.id}`,
    );
    await advance(f.runtime);
    await f.runtime.api.replyClarification(pending.id, { text: 'China' });
    await advance(f.runtime);
    expect(f.runtime.services.tasks.list()).toHaveLength(1);
    const task = f.runtime.services.tasks.list()[0]!;
    expect(task.goal).toContain('monthly financial report');
    expect(task.goal).toContain('November');
    expect(task.goal).toContain('China');
    expect(f.runtime.services.information.list().filter((info) => info.taskId === task.id)).toHaveLength(3);
  });
  it.each([503, 200])(
    'preserves a replaced in-flight send when the actual transport finishes with %s',
    async (status) => {
      const f = await fixture();
      f.fail(status === 503);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.hold(pending);
      const task = f.runtime.api.createTask({ sourceId: 'held-transport', text: 'Prepare report' }) as Task;
      const dep = (await f.runtime.api.delegate(task.id, { peerId: 'peer', goal: 'Original materials' })) as {
        id: string;
      };
      const operation = f.runtime.services.operations
        .list()
        .find((op) => op.kind === 'communication.prepare' && op.payload.collaborationId === dep.id)!;
      if (operation.kind !== 'communication.prepare') throw Error('Expected communication');
      await f.runtime.flows.communication.prepare(operation);
      const old = f.runtime.services.memory.coordinator.disclosures()[0]!;
      await f.runtime.flows.communication.deliver(old.id);
      const flushing = f.runtime.services.communication.flushOutbox();
      for (let i = 0; i < 100 && !f.posts.length; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(f.posts).toHaveLength(1);
      const replacement = (await f.runtime.api.replaceDisclosure(old.id, {
        text: 'Reviewed new materials',
      })) as { id: string };
      release();
      await flushing;
      f.runtime.flows.communication.syncReceipts();
      expect(
        f.runtime.services.communication.listOutbox().find((record) => record.id === old.id)?.state,
      ).toBe(status === 503 ? 'cancelled' : 'delivered');
      if (status === 200)
        expect(
          f.runtime.services.memory.coordinator.disclosures().find((plan) => plan.id === old.id)?.state,
        ).toBe('delivered');
      f.hold(undefined);
      f.fail(false);
      await f.runtime.flows.communication.deliver(replacement.id);
      await f.runtime.services.communication.flushOutbox();
      expect(f.posts.at(-1)?.text).toBe('Reviewed new materials');
    },
  );
  it('opens a T decision when a queued send loses permission and resumes the same body after approval', async () => {
    const f = await fixture();
    f.fail(true);
    const task = f.runtime.api.createTask({ sourceId: 'queued', text: 'Prepare report' }) as Task;
    await f.runtime.api.delegate(task.id, { peerId: 'peer', goal: 'Check the values' });
    await advance(f.runtime, 3);
    expect(f.posts).toHaveLength(1);
    const plan = f.runtime.services.memory.coordinator.disclosures()[0]!;
    const policy = f.runtime.api.setPolicy({
      id: 'deny-send',
      principalId: 'owner',
      action: 'disclose',
      effect: 'deny',
    }) as { id: string };
    expect(() =>
      f.runtime.flows.communication.preflight(f.runtime.services.communication.listOutbox()[0]!.message),
    ).toThrow();
    expect(
      f.runtime.services.tasks
        .decisions(task.id)
        .filter((d) => d.kind === 'disclosure' && d.status === 'pending'),
    ).toHaveLength(1);
    f.runtime.api.setPolicy({ id: policy.id, principalId: 'owner', action: 'disclose', effect: 'allow' });
    await f.runtime.api.approveDisclosure(plan.id);
    f.fail(false);
    const out = f.runtime.services.communication.listOutbox()[0]!;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, out.nextAttemptAt - Date.now()) + 20));
    await f.runtime.services.communication.flushOutbox();
    f.runtime.flows.communication.syncReceipts();
    expect(f.posts).toHaveLength(2);
    expect(f.posts[1]!.text).toBe('Check the values');
    expect(f.runtime.services.memory.coordinator.disclosures()[0]!.state).toBe('delivered');
  });
  it('requires a new Owner-reviewed body and explicit current refs after memory withdrawal and replacement', async () => {
    const f = await fixture();
    await f.runtime.api.learn({ key: 'theme', text: 'Theme is blue', allowedRecipients: ['owner', 'peer'] });
    const fact = f.runtime.services.memory.knowledge.currentFacts()[0]!;
    const task = f.runtime.api.createTask({ sourceId: 'stale-body', text: 'Prepare report' }) as Task;
    const dependency = f.runtime.services.tasks.delegateRequest(task.id, f.runtime.api.owner, {
      peerId: 'peer',
      goal: 'Use blue theme',
      refs: [{ id: fact.id, kind: 'memory', version: fact.version }],
    });
    const operation = f.runtime.services.operations
      .list()
      .find((op) => op.kind === 'communication.prepare' && op.payload.collaborationId === dependency.id)!;
    if (operation.kind !== 'communication.prepare') throw Error('Expected disclosure operation');
    await f.runtime.flows.communication.prepare(operation);
    const old = f.runtime.services.memory.coordinator.disclosures()[0]!;
    await f.runtime.flows.communication.deliver(old.id);
    await f.runtime.api.forget('theme');
    await f.runtime.api.learn({ key: 'theme', text: 'Theme is green', allowedRecipients: ['owner', 'peer'] });
    expect(() =>
      f.runtime.flows.communication.preflight(f.runtime.services.communication.listOutbox()[0]!.message),
    ).toThrow();
    await expect(f.runtime.api.approveDisclosure(old.id)).rejects.toThrow();
    const fresh = f.runtime.services.memory.knowledge.currentFacts()[0]!;
    await expect(
      f.runtime.api.replaceDisclosure(old.id, {
        text: 'Use green theme',
        memoryRefs: [{ id: fresh.id, version: old.memoryRefs[0]!.version }],
      }),
    ).rejects.toThrow('current memory');
    const replacement = (await f.runtime.api.replaceDisclosure(old.id, {
      text: 'Use green theme',
      memoryRefs: [{ id: fresh.id, version: fresh.version }],
    })) as { id: string };
    await f.runtime.flows.communication.deliver(replacement.id);
    await f.runtime.services.communication.flushOutbox();
    f.runtime.flows.communication.syncReceipts();
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]!.text).toBe('Use green theme');
    expect(f.posts[0]!.collaboration?.goal).toBe('Use green theme');
    const history = f.runtime.services.memory.coordinator.disclosures().find((d) => d.id === old.id)!;
    expect(history.text).toBe('Use blue theme');
    expect(history.memoryRefs[0]!.version).toBe(fact.version);
    expect(history.supersededByDisclosureId).toBe(replacement.id);
    expect(f.runtime.services.communication.listOutbox().find((o) => o.id === old.id)!.state).toBe(
      'cancelled',
    );
  });
  it('keeps one received work agreement across different message IDs with the same collaboration reference', async () => {
    const f = await fixture();
    const collaboration = { type: 'request', id: 'work-ref', goal: 'Prepare report' };
    await f.runtime.api.incoming('peer', incoming('agreement-first', 'Original material', { collaboration }));
    await advance(f.runtime);
    await f.runtime.api.incoming(
      'peer',
      incoming('agreement-duplicate', 'Original material', { collaboration }),
    );
    await advance(f.runtime);
    await f.runtime.api.incoming(
      'peer',
      incoming('agreement-update', 'Additional material', { collaboration }),
    );
    await advance(f.runtime);
    expect(f.runtime.services.tasks.list()).toHaveLength(1);
    const task = f.runtime.services.tasks.list()[0]!;
    expect(task.origin?.collaborationId).toBe('work-ref');
    expect(
      f.runtime.services.tasks.inputs(task.id).some((input) => input.text.includes('Additional material')),
    ).toBe(true);
  });
  it('keeps a binary result available to the owner and records that the text-only peer transport could not send it', async () => {
    const {runtime, harness, config, posts} = await fixture();
    await runtime.api.incoming('peer',incoming('image-request','Prepare an image',{
      collaboration:{type:'request',id:'image-work',goal:'Prepare an image'},
    }));
    await advance(runtime);
    const task = runtime.services.tasks.list()[0]!;
    const spec = [...harness.specs.values()].find((item)=>item.taskId === task.id)!;
    const body = Buffer.from([0x89,0x50,0x4e,0x47,0,0xff]);
    const database = new KernelDatabase(join(config.dataDir,'kernel.sqlite'));
    const store = new ArtifactStore(config.artifactRoot,database.repository('artifacts'),{next:()=>'image-result'});
    const artifact = await store.putBytes(task.id,spec.assignmentId,'image.png',body,'image/png')
      .finally(()=>database.close());
    harness.snapshots.set(spec.assignmentId,{
      assignmentId:spec.assignmentId,state:'result',events:[],observedAt:new Date().toISOString(),
      report:{assignmentId:spec.assignmentId,epoch:spec.epoch,outcome:'result',handledInputIds:spec.inputs.map(item=>item.id),
        text:'The image is ready.', artifacts:[artifact]},
    });
    await advance(runtime);
    const plan = runtime.services.memory.coordinator.disclosures().find(item=>item.collaborationId==='image-work' && item.state==='failed');
    expect(plan?.sourceRefs).toContainEqual({id:artifact.id,kind:'artifact'});
    expect(plan?.reason).toContain('binary attachment');
    expect(posts.some(item=>item.collaboration?.type==='result')).toBe(false);
    expect(runtime.services.tasks.decisions(task.id).filter(item=>item.kind==='disclosure')).toEqual([]);
    expect((await runtime.api.downloadArtifact(artifact.id)).content).toEqual(body);
  });

  it.each([0, 110_000, 1_100_000])(
    'passes accepted artifact contents through Q and retains oversized delivery bytes=%s visibly',
    async (extraBytes) => {
      const oversized = extraBytes > 0;
      const f = await fixture();
      await f.runtime.api.incoming(
        'peer',
        incoming('artifact-request', 'Calculate 47 minus 19', {
          collaboration: { type: 'request', id: 'artifact-work', goal: 'Calculate 47 minus 19' },
        }),
      );
      await advance(f.runtime);
      const task = f.runtime.services.tasks.list()[0]!;
      const spec = [...f.harness.specs.values()].find((item) => item.taskId === task.id)!;
      const body = oversized
        ? 'Large deliverable\n' + 'a'.repeat(extraBytes)
        : '# Actual result\n47 - 19 = 28. Check: 28 + 19 = 47.';
      const parts = extraBytes > 1_000_000 ? [body.slice(0, 600_000), body.slice(600_000)] : [body];
      f.harness.snapshots.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'result',
        events: [],
        observedAt: new Date().toISOString(),
        report: {
          assignmentId: spec.assignmentId,
          epoch: spec.epoch,
          outcome: 'result',
          handledInputIds: spec.inputs.filter((input) => input.role !== 'reference').map((input) => input.id),
          text: 'The result was written to calculation.md.',
          artifacts: parts.map((part, index) => ({
            id: `worker-calculation-${index}`,
            taskId: task.id,
            assignmentId: spec.assignmentId,
            name: `calculation-${index}.md`,
            contentHash: createHash('sha256').update(part).digest('hex'),
            mediaType: 'text/markdown',
            bytes: Buffer.byteLength(part),
            text: part,
          })),
        },
      });
      await advance(f.runtime);
      expect(f.runtime.services.tasks.get(task.id).status).toBe('completed');
      const plan = f.runtime.services.memory.coordinator
        .disclosures()
        .find(
          (item) => item.collaborationId === 'artifact-work' && item.text.includes('Delivered artifact:'),
        )!;
      for (const part of parts) expect(plan.text).toContain(part);
      expect(plan.sourceRefs.some((ref) => ref.kind === 'artifact')).toBe(true);
      if (!oversized) {
        const sent = f.posts.find((message) => message.collaboration?.type === 'result')!;
        expect(sent.text).toContain(body);
        expect(sent.collaboration?.result).toBe(sent.text);
        expect(plan.text).toBe(sent.text);
      } else {
        expect(plan.state).toBe('failed');
        expect(f.posts.some((message) => message.collaboration?.type === 'result')).toBe(false);
        expect(
          f.runtime.services.tasks
            .decisions(task.id)
            .some((item) => item.status === 'pending' && item.question.includes('message limit')),
        ).toBe(false);
        const replacement = (await f.runtime.api.replaceDisclosure(plan.id, {
          text: 'Reviewed usable result: 47 - 19 = 28.',
        })) as { id: string };
        await advance(f.runtime);
        expect(f.posts.find((message) => message.id === replacement.id)?.collaboration?.result).toBe(
          'Reviewed usable result: 47 - 19 = 28.',
        );
      }
    },
  );
  it.each(['request', 'input', 'request-metadata'] as const)(
    'projects an old external %s and withholds the exact previously reviewed body',
    async (record) => {
      const type = record === 'request-metadata' ? 'request' : record;
      const f = await fixture();
      const task = f.runtime.api.createTask({
        sourceId: 'old-external-request',
        text: 'Calculate 13 + 29',
        harness: 'external',
        nodeId: 'peer:peer',
      }) as Task;
      const goal = 'Host-only planning note';
      const source = {
        title: 'Arithmetic',
        inputs: [{ id: 'initial', informationId: 'sender-only', text: 'Calculate 13 + 29' }],
      };
      const response = 'Please show your arithmetic';
      const oldText =
        type === 'request'
          ? JSON.stringify({ ...source, ...(record === 'request-metadata' ? {} : { goal }) })
          : 'The owner updated the goal or completion requirements: ' +
            JSON.stringify({ goal, criteria: [], response });
      const sourceId =
        type === 'input'
          ? f.runtime.services.tasks.addInput(
              task.id,
              f.runtime.api.owner,
              'requirements:' + task.id + ':2',
              oldText,
            ).id
          : undefined;
      const oldCollaboration =
        type === 'request'
          ? { type, id: 'old-assignment', ...(record === 'request-metadata' ? {} : { goal }) }
          : { type, id: 'old-assignment', input: oldText };
      const operation = f.runtime.services.operations.enqueue(
        'communication.prepare',
        {
          taskId: task.id,
          recipientId: 'peer',
          audienceIds: ['peer'],
          threadId: 'old-external',
          purpose: 'External Worker ' + type,
          taskInputId: sourceId,
          text: oldText,
          refs: [],
          collaborationId: oldCollaboration.id,
          collaboration: oldCollaboration,
        },
        'external-message:old-assignment',
      );
      await f.runtime.flows.communication.prepare(operation);
      const [plan] = f.runtime.services.memory.coordinator.disclosures();
      expect(plan!.text).toBe(type === 'request' ? 'Calculate 13 + 29' : response);
      const db = new KernelDatabase(join(f.config.dataDir, 'kernel.sqlite'));
      try {
        const metadata = db.repository<DeliveryEnvelope>('metadata');
        const envelope = metadata.get('disclosure-envelope:' + plan!.id)!;
        expect(envelope.collaboration).toEqual(
          type === 'request'
            ? { type, id: oldCollaboration.id }
            : { type, id: oldCollaboration.id, input: response },
        );
        // Seed the later upgrade boundary: an old Host committed this exact disclosure and envelope.
        db.repository<DisclosurePlan>('disclosures').save({
          ...plan!,
          purpose: 'External Worker ' + type,
          text: oldText,
          contentHash: createHash('sha256').update(oldText).digest('hex'),
        });
        metadata.save({ ...envelope, collaboration: oldCollaboration });
      } finally {
        db.close();
      }
      await f.runtime.flows.communication.deliver(plan!.id);
      await f.runtime.services.communication.flushOutbox();
      expect(f.posts).toHaveLength(0);
      expect(
        f.runtime.services.communication.listOutbox().find((record) => record.id === plan!.id)?.state,
      ).toBe('cancelled');
      expect(
        f.runtime.services.memory.coordinator.disclosures().find((item) => item.id === plan!.id),
      ).toMatchObject({
        state: 'failed',
        deliveryEvidence: expect.arrayContaining([
          {
            stage: record === 'request-metadata' ? 'withheld_host_input_metadata' : 'withheld_host_task_goal',
            at: expect.any(String),
          },
        ]),
      });
      const replaced = (await f.runtime.api.replaceDisclosure(plan!.id, {
        text: 'Please calculate 13 + 29.',
      })) as DisclosurePlan;
      await f.runtime.flows.communication.deliver(replaced.id);
      await f.runtime.services.communication.flushOutbox();
      expect(f.posts.map((message) => message.text)).toEqual(['Please calculate 13 + 29.']);
    },
  );
  it('delivers a bound external Worker result without an independent evaluator or automatic owner review', async () => {
    const f = await fixture();
    const task = f.runtime.api.createTask({
      sourceId: 'external-proof',
      text: 'Calculate 13 + 29',
      harness: 'external',
      nodeId: 'peer:peer',
    }) as Task;
    await advance(f.runtime);
    const request = f.posts.find((message) => message.collaboration?.type === 'request')!;
    expect(request.collaboration).not.toHaveProperty('goal');
    expect(request.text).toBe('Calculate 13 + 29');
    const actual = '13 + 29 = 42. The requested arithmetic is shown in this received message.';
    await f.runtime.api.incoming(
      'peer',
      incoming('external-answer', actual, {
        collaboration: { type: 'result', id: request.collaboration!.id, result: actual },
      }),
    );
    await advance(f.runtime);
    const finished = f.runtime.services.tasks.get(task.id);
    expect(finished.status).toBe('completed');
    expect(finished.completionSource).toBe('worker');
    expect(finished.result?.text).toBe(actual);
    expect(finished.result?.evidenceRefs).toContainEqual(
      expect.objectContaining({
        sourceId: 'external-answer',
        kind: 'source',
      }),
    );
    expect(f.runtime.services.tasks.decisions(task.id).some((item) => item.kind === 'acceptance')).toBe(
      false,
    );
    expect((f.runtime.api.task(task.id) as { assessments: unknown[] }).assessments).toEqual([]);
  });
});
