import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type { CommunicationMessage } from '../../src/communication/index.js';
import type { CoordinatorDriver } from '../../src/kernel/coordinator/index.js';
import type {
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';

const ownerToken = 'workspace-isolated-owner-token';
const authorization = { authorization: 'Bearer ' + ownerToken };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const version = (value: string) => createHash('sha256').update(value).digest('hex');

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'x-workspace-owner-'));
  cleanup.push(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const projects = join(directory, 'projects');
  for (const name of ['first', 'second', 'read-only']) await mkdir(join(projects, name), { recursive: true });
  const specs: AssignmentExecutionSpec[] = [];
  const observations = new Map<string, WorkerObservation>();
  const workspaceTurns: string[] = [];
  let choose: (input: {
    request: string;
    taskRef?: string;
    workspaces: Array<{ id: string }>;
  }) => object = () => ({ action: 'ordinary' });
  const driver: CoordinatorDriver = {
    async run(input) {
      const sessionRef = input.sessionRef ?? 'controlled:' + input.sessionId;
      await input.onSession(sessionRef);
      await input.beforeModelRequest?.();
      const prompt = input.prompt as Parameters<typeof choose>[0];
      let result: object;
      if (prompt.workspaces && typeof prompt.request === 'string') {
        workspaceTurns.push(prompt.request);
        result = choose(prompt);
      } else {
        result = { action: 'new', complexity: 'ordinary', title: '新的工作', reason: '明确的新工作' };
      }
      return { text: JSON.stringify(result), sessionRef };
    },
    async close() {},
  };
  const gateway: WorkerGateway = {
    capabilities: () => ({
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: false,
      learningProposal: false,
      cooperativeStop: true,
      detachable: true,
    }),
    async start(spec) {
      specs.push(spec);
      const workspace = spec.workspace;
      const at = new Date().toISOString();
      observations.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'running',
        observedAt: at,
        events: [],
        session: {
          kind: 'native',
          nodeId: spec.placement.nodeId,
          harness: 'pi',
          opaqueRef: 'fixture:' + spec.taskId,
          contextGeneration: 1,
        },
        ...(workspace?.rootPath && {
          workspace: {
            id: workspace.id,
            nodeId: workspace.nodeId,
            rootPath: workspace.rootPath,
            confirmedAt: at,
          },
        }),
      });
      return {
        assignmentId: spec.assignmentId,
        commandId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
      };
    },
    async observe(assignmentId) {
      return observations.get(assignmentId)!;
    },
    async deliverInput(assignmentId, _placement, input) {
      return { assignmentId, commandId: input.id, stage: 'delivered', scope: 'local_assignment' };
    },
    async requestStop(assignmentId) {
      return { assignmentId, commandId: assignmentId, stage: 'confirmed', scope: 'local_assignment' };
    },
    async detach(assignmentId) {
      return { assignmentId, commandId: assignmentId, stage: 'confirmed', scope: 'local_tracking' };
    },
  };
  const config = runtimeConfig({
    X_AGENT_NEXT_DATA_DIR: join(directory, 'db'),
    X_AGENT_ACTIVATION_DIR: join(directory, 'active'),
    X_AGENT_READ_ROOT: join(directory, 'inbox'),
    X_AGENT_TOKEN: ownerToken,
    X_AGENT_ID: 'workspace-assistant',
    X_AGENT_OWNER_ID: 'owner',
    X_AGENT_PROVIDER: 'fixture',
    X_AGENT_MODEL: 'fixture',
    X_AGENT_WORKSPACE_ROOTS: JSON.stringify([{ path: projects, access: 'write' }]),
    X_AGENT_WORKSPACE_SYNC_INTERVAL_MS: '100',
  });
  const open = () =>
    createRuntime(config, {
      coordinatorDriver: driver,
      worker: () => gateway,
      reviewReply: async input => input.text,
      coordination: async () => ({ summary: '无需进一步协调', actions: [] }),
    });
  let runtime = await open();
  let server = createRuntimeHttp(runtime.api, ownerToken);
  async function close() {
    await server.close();
    await runtime.api.close();
  }
  cleanup.push(close);
  async function post(url: string, payload: Record<string, unknown>) {
    return server.inject({ method: 'POST', url, headers: authorization, payload });
  }
  async function register(folder: string, name: string, access: 'read' | 'write' = 'write') {
    const result = await post('/v1/workspaces', {
      nodeId: 'host',
      name,
      access,
      rootPath: join(projects, folder),
    });
    expect(result.statusCode, result.body).toBe(200);
    return result.json<{ id: string; rootPath: string }>();
  }
  const snapshot = async () => (await server.inject({ url: '/v1/snapshot', headers: authorization })).json();
  async function waitUntil(check: () => boolean | Promise<boolean>) {
    for (let attempt = 0; attempt < 100; attempt++) {
      await runtime.api.tick();
      if (await check()) return;
      await new Promise<void>((done) => setTimeout(done, 5));
    }
    throw new Error(
      'Timed out waiting for workspace flow; records: ' +
        JSON.stringify({
          turns: runtime.services.coordinator
            .snapshot()
            .turns.map((t) => ({ key: t.key, state: t.state, error: t.error })),
          starts: specs.length,
        }),
    );
  }
  async function message(text: string, options: Record<string, unknown> = {}) {
    const result = await post('/v1/messages', { threadId: 'workspace-conversation', text, ...options });
    expect(result.statusCode, result.body).toBe(200);
    return result.json().information.id as string;
  }
  return {
    get server() {
      return server;
    },
    get communication() {
      return runtime.flows.communication;
    },
    get workspaces() {
      return runtime.api.workspaces;
    },
    register,
    projects,
    specs,
    workspaceTurns,
    observations,
    post,
    message,
    snapshot,
    waitUntil,
    choose(fn: typeof choose) {
      choose = fn;
    },
    async restart() {
      await close();
      runtime = await open();
      server = createRuntimeHttp(runtime.api, ownerToken);
    },
  };
}

describe('Owner workspace access through the actual Host HTTP and durable information flow', () => {
  it('lets only the owner persist ordinary and complex Worker preferences, including an offline node', async () => {
    const app = await fixture();
    const url = '/v1/worker-dispatch-preferences';
    const defaults = { ordinaryHarness: 'pi', complexHarness: 'codex' };
    const get = () => app.server.inject({ method: 'GET', url, headers: authorization });
    const put = (payload: Record<string, unknown>) => app.server.inject({ method: 'PUT', url, headers: authorization, payload });
    expect((await get()).json()).toEqual(defaults);
    expect((await app.server.inject({ method: 'PUT', url, payload: defaults })).statusCode).toBe(401);
    const nodeToken = 'dispatch-office-node-token';
    expect((await app.post('/v1/nodes', {
      id: 'office', token: nodeToken, roles: ['harness'], resources: [], harnesses: ['pi'],
    })).statusCode).toBe(200);
    expect((await app.snapshot()).nodes).toContainEqual(expect.objectContaining({ id: 'office', online: false }));
    const preferences = { nodeId: 'office', ordinaryHarness: 'dsh', complexHarness: 'claude' };
    expect((await app.server.inject({
      method: 'PUT', url, headers: { authorization: 'Bearer ' + nodeToken }, payload: preferences,
    })).statusCode).toBe(401);
    expect((await put(preferences)).json()).toEqual(preferences);
    await app.restart();
    expect((await get()).json()).toEqual(preferences);
    expect((await app.snapshot()).workerDispatchPreferences).toEqual(preferences);
    expect((await app.post('/v1/peers', { id: 'colleague-agent', kind: 'agent' })).statusCode).toBe(200);
    expect((await app.snapshot()).nodes).toContainEqual(expect.objectContaining({ id: 'peer:colleague-agent' }));
    expect((await put({ ...defaults, nodeId: 'peer:colleague-agent' })).statusCode).toBe(400);
    expect((await put({ ...defaults, nodeId: 'unknown' })).statusCode).toBe(400);
    expect((await put({ ...defaults, ordinaryHarness: 'unknown' })).statusCode).toBe(400);
    expect((await get()).json()).toEqual(preferences);
    expect((await put(defaults)).json()).toEqual(defaults);
    expect((await app.snapshot()).workerDispatchPreferences).toEqual(defaults);
  });
  it('uses the explicitly chosen workspace device for an implicit default in chat and task creation', async () => {
    const app = await fixture();
    const workspace = await app.register('first', '校刊审稿');
    const registration = await app.post('/v1/nodes', {
      id: 'office', token: 'workspace-preset-office-token', roles: ['harness'], resources: [],
      harnesses: ['pi'], agentProfiles: [{ harness: 'pi', id: 'default', revision: '1' }],
    });
    expect(registration.statusCode).toBe(200);
    const chosen = await app.post('/v1/worker-presets', {
      name: '办公预设', harness: 'pi', agentProfileId: 'default', nodeId: 'office',
      defaultForOwner: true, style: '使用简洁中文',
    });
    expect(chosen.statusCode, chosen.body).toBe(200);
    const presetId = chosen.json().id;
    const explicitConflict = await app.post('/v1/tasks', { text: '写校刊介绍', workspaceId: workspace.id, presetId });
    expect(explicitConflict.statusCode).toBeGreaterThanOrEqual(400);
    expect((await app.snapshot()).tasks).toHaveLength(0);
    const task = await app.post('/v1/tasks', { text: '写一份第一期卷首语', workspaceId: workspace.id });
    expect(task.statusCode, task.body).toBe(200);
    const text = '请在「校刊审稿」工作区撰写另一份独立的欢迎辞。';
    await app.message(text);
    await app.waitUntil(() => app.specs.length === 2);
    for (const spec of app.specs) {
      expect(spec.placement).toMatchObject({ nodeId: 'host', harness: 'pi' });
      expect(spec.workspace?.id).toBe(workspace.id);
    }
    const snapshot = await app.snapshot();
    expect(snapshot.workerPresets.find((entry: { id: string }) => entry.id === presetId).nodeId).toBe('office');
    for (const created of snapshot.tasks) {
      expect(created.workerPreset).toMatchObject({ id: presetId, style: '使用简洁中文', agentProfileId: 'default' });
      expect(created.preferredNodeId).toBe('host');
    }
  });
  it('returns the named snapshot through owner chat even after live bytes change', async () => {
    const app = await fixture();
    const project = await app.register('first', '归档资料');
    const syncUrl = '/v1/workspaces/' + project.id + '/sync';
    const filePath = join(project.rootPath, 'note.txt');
    await writeFile(filePath, 'first bytes');
    await app.post(syncUrl, { enabled: true });
    await app.waitUntil(async () => (await app.server.inject({ url: syncUrl, headers: authorization })).json().revision >= 1);
    await app.post(syncUrl, { enabled: false });
    await writeFile(filePath, 'second bytes');
    app.choose(() => ({ action: 'get', workspaceId: project.id, path: 'note.txt', revision: 1 }));
    const id = await app.message('请给我归档资料工作区里 note.txt 的云端第 1 版。');
    await app.waitUntil(async () => (await app.snapshot()).workspaceReplies.some((r: { id: string }) => r.id === id));
    const snapshot = await app.snapshot();
    const file = snapshot.workspaceReplies.find((r: { id: string }) => r.id === id).file;
    expect(file).toEqual({ workspaceId: project.id, path: 'note.txt', version: version('first bytes'), revision: 1 });
    const url = syncUrl + '/content?path=note.txt&revision=' + file.revision;
    expect((await app.server.inject({ url })).statusCode).toBe(401);
    expect((await app.server.inject({ url, headers: authorization })).body).toBe('first bytes');
    // 即便模型沿用上次的快照版本，显式请求实时文件也要读取新的设备字节。
    const liveId = await app.message('请给我工作区当前的 note.txt，不用云端快照。');
    const liveReply = async () => (await app.snapshot()).workspaceReplies.find((r: { id: string }) => r.id === liveId);
    await app.waitUntil(async () => Boolean(await liveReply()));
    expect((await liveReply()).file).toEqual({ workspaceId: project.id, path: 'note.txt', version: version('second bytes') });
    expect(snapshot.tasks).toHaveLength(0);
    expect(app.specs).toHaveLength(0);
  });
  it('keeps the exact file and revision offered before an offline owner accepts in the same conversation', async () => {
    const app = await fixture();
    const project = await app.register('first', '校样归档');
    await writeFile(join(project.rootPath, '新名.txt'), '已确认的原稿');
    const syncUrl = '/v1/workspaces/' + project.id + '/sync';
    await app.post(syncUrl, { enabled: true });
    await app.waitUntil(async () => (await app.server.inject({ url: syncUrl, headers: authorization })).json().revision === 1);
    app.choose(() => ({ action: 'get', workspaceId: project.id, path: '新名.txt' }));
    const offline = Object.assign(new Error('offline'), { code: 'WORKSPACE_NODE_OFFLINE' });
    vi.spyOn(app.workspaces, 'execute').mockRejectedValueOnce(offline);
    const reply = async (text: string) => {
      const id = await app.message(text);
      const find = async () => (await app.snapshot()).workspaceReplies.find((item: { id: string }) => item.id === id);
      await app.waitUntil(async () => !!await find());
      return find();
    };
    expect(await reply('请给我校样归档工作区里 新名.txt 的实时文件。')).toMatchObject({
      workspaceId: project.id, offeredFilePath: '新名.txt', offeredRevision: 1,
    });
    await writeFile(join(project.rootPath, '新名.txt'), '后来编辑的内容');
    await app.waitUntil(async () => (await app.server.inject({ url: syncUrl, headers: authorization })).json().revision > 1);
    await app.restart();
    app.choose(() => ({ action: 'ordinary' }));
    const accepted = await reply('好，就用那份');
    expect(accepted.file).toEqual({ workspaceId: project.id, path: '新名.txt', revision: 1, version: version('已确认的原稿') });
    expect((await app.server.inject({ url: syncUrl + '/content?revision=1&path=' + encodeURIComponent('新名.txt'), headers: authorization })).body).toBe('已确认的原稿');
    expect(app.workspaceTurns).toHaveLength(1);
    expect(app.specs).toHaveLength(0);
  });
  it('answers a task location request from its confirmed dispatch without launching a Worker', async () => {
    const app = await fixture();
    const project = await app.register('first', '编辑部');
    const task = (await app.post('/v1/tasks', { text: '拟一份欢迎词', workspaceId: project.id })).json();
    const detail = async () => (await app.server.inject({ url: '/v1/tasks/' + task.id, headers: authorization })).json();
    await app.waitUntil(async () => (await detail()).workspaceBindings.some((row: { confirmed: boolean }) => row.confirmed));
    const binding = (await detail()).workspaceBindings[0];
    app.choose(() => ({ action: 'location', taskId: 'other-task' }));
    const id = await app.message('这项任务在哪台机器执行，用了哪个会话？', { taskId: task.id });
    const reply = async () => (await app.snapshot()).workspaceReplies.find((row: { id: string }) => row.id === id);
    await app.waitUntil(async () => Boolean(await reply()));
    const result = await reply();
    expect(result.taskId).toBe(task.id);
    for (const value of [task.workerId, binding.assignmentId, binding.harness, binding.nodeId, project.rootPath, binding.sessionRef])
      expect(result.text).toContain(value);
    app.choose(() => ({ action: 'location', taskId: task.id }));
    const historicId = await app.message('上次拟欢迎词的工作在哪台机器上完成的？用的是哪个会话？', { threadId: 'prior-work' });
    await app.waitUntil(async () => (await app.snapshot()).workspaceReplies.some((item: { id: string }) => item.id === historicId));
    const historical = (await app.snapshot()).workspaceReplies.find((item: { id: string }) => item.id === historicId);
    expect(historical).toMatchObject({ taskId: task.id, text: expect.stringContaining(binding.sessionRef) });
    expect(app.specs).toHaveLength(1);
  });
  it('dispatches a request to write a new draft in a named workspace without asking the file reader', async () => {
    const app = await fixture();
    const project = await app.register('first', '云帆编辑部');
    await app.message('请在「云帆编辑部」工作区为编辑部写一句给新作者的中文欢迎词。请将原文写入当前目录的 welcome.md，作为未发布的草稿。');
    await app.waitUntil(async () => app.specs.length === 1);
    expect(app.workspaceTurns).toHaveLength(0);
    expect(app.specs[0]?.workspace?.id).toBe(project.id);
  });
  it('uses a proposed directory listing to deliver only one exactly named current file', async () => {
    const app = await fixture();
    const project = await app.register('first', '校样工作区');
    await writeFile(join(project.rootPath, '校样 1.txt'), '核对校样');
    app.choose(() => ({ action: 'list', workspaceId: project.id, path: '.' }));
    const ask = async (text: string) => {
      const id = await app.message(text);
      const reply = async () => (await app.snapshot()).workspaceReplies.find((row: { id: string }) => row.id === id);
      await app.waitUntil(async () => Boolean(await reply()));
      return reply();
    };
    expect((await ask('请从校样工作区取回当前文件「校样 1.txt」给我下载。')).file).toEqual({
      workspaceId: project.id, path: '校样 1.txt', version: version('核对校样'),
    });
    for (const request of [
      '请列出校样工作区的文件列表，看是否有「校样 1.txt」可供下载。',
      '能帮我从校样工作区取回「子目录/校样 1.txt」吗？',
      '请从校样工作区取回「校样 1.txt」和「下期.txt」。',
    ]) {
      const reply = await ask(request);
      expect(reply.entries).toContain('校样 1.txt');
      expect(reply.file).toBeUndefined();
    }
    expect(app.specs).toHaveLength(0);
  });
  it('keeps a shared project on its writer while another task is still using the directory', async () => {
    const app = await fixture();
    const project = await app.register('first', '编辑部');
    const path = '/v1/workspaces/' + project.id + '/sync';
    await app.post('/v1/nodes', {
      id: 'laptop',
      token: 'isolated-laptop-token',
      roles: ['tools'],
      resources: ['input'],
    });
    const task = await app.post('/v1/tasks', { text: '请起草编辑部的一份邀请。', workspaceId: project.id });
    expect(task.statusCode, task.body).toBe(200);
    await app.waitUntil(async () => {
      const detail = (
        await app.server.inject({ url: '/v1/tasks/' + task.json().id, headers: authorization })
      ).json();
      return detail.workspaceBindings.some((record: { confirmed: boolean }) => record.confirmed);
    });
    const handoff = await app.post(path + '/handoff', { targetNodeId: 'laptop' });
    expect(handoff.statusCode, handoff.body).toBe(409);
    const state = (await app.server.inject({ url: path, headers: authorization })).json();
    expect(state).toMatchObject({ enabled: true, writerNodeId: 'host' });
    expect(state.handoff).toBeUndefined();
  });
  it('sends exactly one private response to the original authenticated owner peer and rejects modified transport bindings', async () => {
    const app = await fixture();
    const project = await app.register('first', '共享稿件');
    await writeFile(join(project.rootPath, 'current.txt'), 'private-file-bytes');
    const receiver = Fastify();
    const received: CommunicationMessage[] = [];
    const incomingToken = 'owner-peer-inbound-test-token';
    const outgoingToken = 'owner-peer-outbound-test-token';
    receiver.post('/v1/peer/messages', async (request, reply) => {
      if (request.headers.authorization !== 'Bearer ' + outgoingToken) return reply.code(401).send();
      const message = request.body as CommunicationMessage;
      received.push(message);
      return { messageId: message.id, status: 'received', duplicate: false };
    });
    const endpoint = await receiver.listen({ host: '127.0.0.1', port: 0 });
    cleanup.push(() => receiver.close());
    const owner = await app.post('/v1/peers', {
      id: 'owner',
      kind: 'human',
      token: incomingToken,
      outgoingToken,
      endpoint,
      groups: [{ id: 'public', audienceIds: ['owner', 'colleague', 'workspace-assistant'] }],
    });
    expect(owner.statusCode, owner.body).toBe(200);
    app.choose(() => ({ action: 'get', workspaceId: project.id, path: 'current.txt' }));
    const incoming: CommunicationMessage = {
      id: 'lookup',
      senderPeerId: 'owner',
      recipientPeerId: 'workspace-assistant',
      threadId: 'original-owner-thread',
      createdAt: new Date().toISOString(),
      location: { kind: 'direct', id: 'original-direct-location', topicId: 'original-topic' },
      audiencePeerIds: ['workspace-assistant', 'owner'],
      targetPeerIds: ['workspace-assistant'],
      text: '把共享稿件里的 current.txt 发给我',
    };
    const submit = (payload: CommunicationMessage) =>
      app.server.inject({
        method: 'POST',
        url: '/v1/peer/messages',
        headers: { authorization: 'Bearer ' + incomingToken },
        payload,
      });
    expect((await submit(incoming)).statusCode).toBe(200);
    await app.waitUntil(() => received.length > 0);
    const snapshot = await app.snapshot();
    const saved = snapshot.workspaceReplies[0];
    expect(saved.file).toMatchObject({ path: 'current.txt', workspaceId: project.id });
    const message = received[0]!;
    expect(message).toMatchObject({
      id: 'workspace-reply:' + saved.id,
      senderPeerId: 'workspace-assistant',
      recipientPeerId: 'owner',
      location: incoming.location,
      threadId: incoming.threadId,
      replyTo: incoming.id,
      targetPeerIds: ['owner'],
      audiencePeerIds: ['workspace-assistant', 'owner'],
    });
    expect(message.text).toContain('登录主人工作台');
    for (const sensitive of [
      incomingToken,
      outgoingToken,
      ownerToken,
      'private-file-bytes',
      project.rootPath,
    ])
      expect(message.text).not.toContain(sensitive);
    for (const tampered of [
      { ...message, text: '给同事的文件' },
      { ...message, recipientPeerId: 'colleague' },
      { ...message, audiencePeerIds: ['owner', 'colleague', 'workspace-assistant'] },
      { ...message, location: { kind: 'group' as const, id: 'public' } },
      { ...message, threadId: 'other-thread' },
      { ...message, replyTo: 'another-message' },
      { ...message, id: 'workspace-reply:unknown' },
    ])
      expect(() => app.communication.preflight(tampered)).toThrow();
    expect((await submit(incoming)).json()).toMatchObject({ duplicate: true });
    const group = {
      ...incoming,
      id: 'shared-lookup',
      location: { kind: 'group' as const, id: 'public' },
      audiencePeerIds: ['owner', 'colleague', 'workspace-assistant'],
    };
    expect((await submit(group)).statusCode).toBe(200);
    await app.waitUntil(async () => (await app.snapshot()).tasks.length > 0);
    expect((await app.snapshot()).workspaceReplies).toHaveLength(1);
    expect(received.filter((item) => item.id.startsWith('workspace-reply:'))).toHaveLength(1);
  });
  it('reads and downloads current bytes directly for a private owner, preserves the response on restart, and excludes groups', async () => {
    const app = await fixture();
    const project = await app.register('first', '市场项目');
    const bytes = Buffer.from([0, 128, 244, 255, 1]);
    await writeFile(join(project.rootPath, 'budget.bin'), bytes);
    app.choose(() => ({ action: 'get', workspaceId: project.id, path: 'budget.bin' }));
    const informationId = await app.message('把市场项目工作区里的 budget.bin 发给我');
    await app.waitUntil(async () =>
      (await app.snapshot()).workspaceReplies.some((reply: { id: string }) => reply.id === informationId),
    );
    const snapshot = await app.snapshot();
    const reply = snapshot.workspaceReplies.find((item: { id: string }) => item.id === informationId);
    expect(reply.file).toMatchObject({ workspaceId: project.id, path: 'budget.bin' });
    expect(snapshot.tasks).toHaveLength(0);
    expect(app.specs).toHaveLength(0);
    const url = '/v1/workspaces/' + project.id + '/content?path=budget.bin&version=' + reply.file.version;
    expect((await app.server.inject({ url })).statusCode).toBe(401);
    expect((await app.server.inject({ url, headers: authorization })).rawPayload).toEqual(bytes);
    await app.restart();
    expect((await app.snapshot()).workspaceReplies).toContainEqual(reply);
    await app.message('把市场项目工作区里的 budget.bin 发给我', {
      threadId: 'public-project',
      location: {
        kind: 'group',
        id: 'group-work',
        audienceIds: ['owner', 'colleague', 'workspace-assistant'],
        targetIds: ['workspace-assistant'],
      },
    });
    await app.waitUntil(async () => (await app.snapshot()).tasks.length > 0);
    expect(app.workspaceTurns).toEqual(['把市场项目工作区里的 budget.bin 发给我']);
    expect((await app.snapshot()).workspaceReplies).toEqual([reply]);
  });

  it('resolves an explicit project, rejects ambiguous or read-only dispatch atomically and returns the confirmed workspace and evidence', async () => {
    const app = await fixture();
    const project = await app.register('first', '市场项目');
    const other = await app.register('second', '市场项目');
    const readonly = await app.register('read-only', '市场归档', 'read');
    const ambiguous = await app.post('/v1/tasks', { text: '在市场项目工作区撰写预算' });
    expect(ambiguous.statusCode, ambiguous.body).toBe(409);
    const unknown = await app.post('/v1/tasks', { text: '在「市场项目总部」工作区撰写预算' });
    expect(unknown.statusCode, unknown.body).toBe(404);
    const denied = await app.post('/v1/tasks', { text: '撰写预算', workspaceId: readonly.id });
    expect(denied.statusCode, denied.body).toBe(403);
    expect((await app.snapshot()).tasks).toHaveLength(0);
    const created = await app.post('/v1/tasks', { text: '在市场项目工作区撰写预算', workspaceId: other.id });
    expect(created.statusCode, created.body).toBe(200);
    const taskId = created.json().id as string;
    await app.waitUntil(() => app.specs.some((s) => s.taskId === taskId));
    const spec = app.specs.find((s) => s.taskId === taskId)!;
    expect(spec.workspace).toMatchObject({ id: other.id, rootPath: other.rootPath });
    const at = new Date().toISOString();
    await writeFile(join(other.rootPath, 'budget.md'), '工作区草稿');
    app.observations.get(spec.assignmentId)!.workspaceFiles = [
      { path: 'budget.md', at, toolCallId: 'native-write', version: version('工作区草稿') },
    ];
    const detail = async () =>
      (await app.server.inject({ url: '/v1/tasks/' + taskId, headers: authorization })).json();
    await app.waitUntil(async () =>
      (await detail()).workspaceBindings.some((binding: { files: unknown[] }) => binding.files?.length),
    );
    const [binding] = (await detail()).workspaceBindings;
    expect(binding).toMatchObject({
      confirmed: true,
      workspaceId: other.id,
      nodeId: 'host',
      sessionRef: 'fixture:' + taskId,
      assignmentId: spec.assignmentId,
      files: [expect.objectContaining({ path: 'budget.md', version: version('工作区草稿') })],
    });
    expect(binding.workspaceId).not.toBe(project.id);
    app.choose(() => ({ action: 'get', taskId, workspaceId: other.id, path: 'budget.md' }));
    const id = await app.message('把刚才任务的草稿发给我', { taskId });
    await app.waitUntil(async () =>
      (await app.snapshot()).workspaceReplies.some((item: { id: string }) => item.id === id),
    );
    const reply = (await app.snapshot()).workspaceReplies.find((item: { id: string }) => item.id === id);
    expect(reply.file).toEqual({ workspaceId: other.id, path: 'budget.md', version: version('工作区草稿') });
    expect(app.specs).toHaveLength(1);
    expect(await readFile(join(other.rootPath, 'budget.md'), 'utf8')).toBe('工作区草稿');
    app.choose(() => ({
      action: 'write',
      taskId,
      workspaceId: other.id,
      path: 'source.txt',
      text: '主人给出的原始材料',
    }));
    const upload = await app.message('在工作区写入 source.txt，内容为：主人给出的原始材料', { taskId });
    await app.waitUntil(async () =>
      (await app.snapshot()).workspaceReplies.some((item: { id: string }) => item.id === upload),
    );
    expect((await detail()).workspaceBindings[0].files).toContainEqual(
      expect.objectContaining({
        kind: 'input',
        path: 'source.txt',
        version: version('主人给出的原始材料'),
        assignmentId: spec.assignmentId,
      }),
    );
    expect(await readFile(join(other.rootPath, 'source.txt'), 'utf8')).toBe('主人给出的原始材料');
    expect(app.specs).toHaveLength(1);
  });

  it('asks for the specific workspace when an ordinary chat names two matching projects and dispatches after the owner replies', async () => {
    const app = await fixture();
    const first = await app.register('first', '同名项目');
    const second = await app.register('second', '同名项目');
    const request = await app.message('请在同名项目工作区编写一个预算提纲');
    await app.waitUntil(async () =>
      (await app.snapshot()).clarifications.some(
        (q: { informationId: string }) => q.informationId === request,
      ),
    );
    const snapshot = await app.snapshot();
    const question = snapshot.clarifications.find(
      (q: { informationId: string }) => q.informationId === request,
    );
    expect(JSON.stringify(question)).toContain(first.id);
    expect(JSON.stringify(question)).toContain(second.id);
    expect(snapshot.tasks).toHaveLength(0);
    expect(app.specs).toHaveLength(0);
    const answer = await app.post('/v1/clarifications/' + question.id + '/reply', {
      text: '选择工作区 ' + second.id,
    });
    expect(answer.statusCode, answer.body).toBe(200);
    await app.waitUntil(() => app.specs.length > 0);
    expect(app.specs).toHaveLength(1);
    expect(app.specs[0]!.workspace?.id).toBe(second.id);
  });

  it('returns the archived attachment requested by the owner even after the live file with the same name was edited', async () => {
    const app = await fixture();
    const project = await app.register('first', '项目周报');
    const created = await app.post('/v1/tasks', { text: '编写并交付本周报告', workspaceId: project.id });
    const taskId = created.json().id as string;
    await app.waitUntil(() => app.specs.some((spec) => spec.taskId === taskId));
    const spec = app.specs.find((item) => item.taskId === taskId)!;
    const observation = app.observations.get(spec.assignmentId)!;
    const filename = 'weekly.md';
    const delivered = '上周正式交付的内容';
    const current = '本周正在修改的草稿';
    const at = new Date().toISOString();
    await writeFile(join(project.rootPath, filename), delivered);
    observation.workspaceFiles = [
      { path: filename, at, toolCallId: 'write-weekly', version: version(delivered) },
    ];
    const covered = spec.inputs.map((input) => ({
      id: 'covered:' + input.id,
      inputId: input.id,
      taskId,
      assignmentId: spec.assignmentId,
      epoch: spec.epoch,
      stage: 'covered' as const,
      nativeMessageId: 'message:' + input.id,
      nativeEntryId: 'entry:' + input.id,
      coveredByEntryId: 'reply:weekly',
      at,
      evidence: 'turn_end' as const,
    }));
    Object.assign(observation, {
      state: 'result',
      inputs: covered,
      report: {
        assignmentId: spec.assignmentId,
        epoch: spec.epoch,
        outcome: 'result',
        readyReported: true,
        replyId: 'weekly:first',
        handledInputIds: spec.inputs.map((item) => item.id),
        inputs: covered,
        text: '周报已完成',
        artifacts: [
          {
            id: 'local-weekly',
            taskId,
            assignmentId: spec.assignmentId,
            name: filename,
            mediaType: 'text/markdown',
            text: delivered,
          },
        ],
      },
    });
    const detail = async () =>
      (await app.server.inject({ url: '/v1/tasks/' + taskId, headers: authorization })).json();
    await app.waitUntil(async () => !!(await detail()).task.result);
    const result = (await detail()).task.result;
    expect(result.artifacts[0]).toBeDefined();
    const artifactId = result.artifacts[0].id;
    await writeFile(join(project.rootPath, filename), current);
    app.choose(({ request }) =>
      request.includes('正式交付')
        ? { action: 'delivered', taskId, artifactId }
        : { action: 'get', taskId, workspaceId: project.id, path: filename },
    );
    const past = await app.message('把上周正式交付的附件发给我', { taskId });
    const live = await app.message('给我看看当前工作区的 weekly.md', { taskId });
    await app.waitUntil(async () => (await app.snapshot()).workspaceReplies.length === 2);
    const replies = (await app.snapshot()).workspaceReplies;
    const archive = replies.find((item: { id: string }) => item.id === past);
    const draft = replies.find((item: { id: string }) => item.id === live);
    expect(archive.artifact).toMatchObject({ id: artifactId, name: filename });
    expect(archive.file).toBeUndefined();
    expect(draft.file).toEqual({ workspaceId: project.id, path: filename, version: version(current) });
    expect(draft.text).toContain('文件内容已变更');
    expect(draft.text).toContain('当前版本');
    expect(draft.text).not.toContain('与这次派工写入的版本一致');
    const attachment = await app.server.inject({
      url: '/v1/artifacts/' + artifactId,
      headers: authorization,
    });
    expect(attachment.body).toBe(delivered);
    const downloaded = await app.server.inject({
      url: '/v1/workspaces/' + project.id + '/content?path=' + filename + '&version=' + draft.file.version,
      headers: authorization,
    });
    expect(downloaded.body).toBe(current);
    expect(app.specs).toHaveLength(1);
  });

  it('requires an unambiguous relative path for similarly named files in a shared workspace and never dispatches a failed resource choice', async () => {
    const app = await fixture();
    const project = await app.register('first', '共享稿件');
    for (const folder of ['marketing', 'finance']) {
      await mkdir(join(project.rootPath, folder));
      await writeFile(join(project.rootPath, folder, 'report.md'), folder);
    }
    app.choose(() => ({ action: 'get', workspaceId: project.id, path: 'finance/report.md' }));
    const broad = await app.message('给我共享稿件里的 report.md');
    const replyById = async (id: string) =>
      (await app.snapshot()).workspaceReplies.find((reply: { id: string }) => reply.id === id);
    await app.waitUntil(async () => !!(await replyById(broad)));
    expect(await replyById(broad)).toMatchObject({ needsClarification: true });
    expect((await replyById(broad)).file).toBeUndefined();
    const exact = await app.message('我说的是 finance/report.md');
    await app.waitUntil(async () => !!(await replyById(exact)));
    expect((await replyById(exact)).file).toEqual({
      workspaceId: project.id,
      path: 'finance/report.md',
      version: version('finance'),
    });
    const request = '把工作区里那份旧文件发给我';
    app.choose(() => ({ action: 'new', title: '误判的派工' }));
    const malformed = await app.message(request);
    await app.waitUntil(async () => !!(await replyById(malformed)));
    const snapshot = await app.snapshot();
    expect(await replyById(malformed)).toMatchObject({
      needsClarification: true,
      text: expect.stringContaining('请说明'),
    });
    expect(app.workspaceTurns.filter((text) => text === request)).toHaveLength(1);
    expect(
      snapshot.operations.filter(
        (operation: { kind: string; payload: { informationId?: string } }) =>
          operation.kind === 'information.decide' && operation.payload.informationId === malformed,
      ),
    ).toEqual([expect.objectContaining({ state: 'acknowledged' })]);
    expect(snapshot.tasks).toHaveLength(0);
    expect(app.specs).toHaveLength(0);
  });
});
