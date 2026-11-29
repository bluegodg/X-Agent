import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import type { CommunicationMessage } from '../src/communication/index.js';
import type { ModelTraceEvent } from '../src/adapters/harness/types.js';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';

if (!process.env.DEEPSEEK_API_KEY) throw Error('This live scenario requires a configured DeepSeek account.');
const root = resolve(
  '.x-agent-next/verification',
  'router-agent-management-' + new Date().toISOString().replace(/[:.]/g, '-'),
);
const nodeId = 'office-test',
  owner = 'management-owner',
  agent = 'management-router';
const ownerToken = randomUUID(),
  incomingToken = randomUUID(),
  outgoingToken = randomUUID(),
  nodeToken = randomUUID();
const fast = 'deepseek-flash',
  pro = 'deepseek-v4-pro';
const cfg = runtimeConfig({
  X_AGENT_NEXT_DATA_DIR: join(root, 'host'),
  X_AGENT_HOST_WORKER_ENABLED: 'false',
  X_AGENT_ACTIVATION_DIR: join(root, 'active'),
  X_AGENT_READ_ROOT: join(root, 'input'),
  X_AGENT_TOKEN: ownerToken,
  X_AGENT_ID: agent,
  X_AGENT_OWNER_ID: owner,
  X_AGENT_PROVIDER: 'deepseek',
  X_AGENT_MODEL: fast,
});
const rt = await createRuntime(cfg);
const http = createRuntimeHttp(rt.api, ownerToken);
const peer = Fastify();
const inbox: CommunicationMessage[] = [];
peer.post('/v1/peer/messages', async (req, reply) => {
  if (req.headers.authorization !== 'Bearer ' + outgoingToken) return reply.code(401).send();
  const message = req.body as CommunicationMessage;
  inbox.push(message);
  return { messageId: message.id, status: 'received', duplicate: false };
});
const origin = await http.listen({ port: 0, host: '127.0.0.1' });
const endpoint = await peer.listen({ port: 0, host: '127.0.0.1' });
let daemon: ChildProcess | undefined;
const cases: Array<Record<string, unknown>> = [];
const evidence: Record<string, unknown> = {
  root,
  transport: 'authenticated private peer over loopback HTTP',
  cases,
};
const save = () => writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
async function api(path: string, body?: unknown, method = body ? 'POST' : 'GET', token: string = ownerToken) {
  const result = await fetch(origin + path, {
    method,
    headers: {
      authorization: 'Bearer ' + token,
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  assert.equal(result.status, 200, path + ' HTTP ' + result.status);
  return result.json();
}
async function until<T>(name: string, probe: () => T | undefined | Promise<T | undefined>) {
  for (const started = Date.now(); Date.now() - started < 150_000;) {
    await rt.api.tick();
    const found = await probe();
    if (found) return found;
    await delay(200);
  }
  throw Error('Timed out: ' + name);
}
async function state() {
  const [presets, preferences, models, nodes] = await Promise.all(
    ['/v1/worker-presets', '/v1/worker-dispatch-preferences', '/v1/owner/models', '/v1/nodes'].map((path) =>
      api(path),
    ),
  );
  return {
    presets,
    preferences,
    routerModel: models.router,
    deviceModels: models.workers,
    nodes,
    tasks: rt.services.tasks.list().length,
    assignments: rt.services.tasks.list().flatMap((t) => rt.services.tasks.assignments(t.id)).length,
  };
}
async function traces() {
  const folder = join(cfg.dataDir, 'coordinator-native', 'model-calls');
  const files = await readdir(folder).catch((): string[] => []);
  const rows: Array<ModelTraceEvent & { turnId: string }> = [];
  for (const file of files.sort()) {
    for (const line of (await readFile(join(folder, file), 'utf8')).trim().split(/\r?\n/).filter(Boolean))
      rows.push(JSON.parse(line));
  }
  return rows;
}
async function ask(key: string, prompt: string, expected: 'inspect_agents' | 'manage_agents' | 'advice') {
  const before = await state();
  const previous = (await traces()).length;
  const message: CommunicationMessage = {
    id: randomUUID(),
    senderPeerId: owner,
    recipientPeerId: agent,
    threadId: 'owner-chat',
    location: { kind: 'direct', id: 'private-management' },
    audiencePeerIds: [owner, agent],
    targetPeerIds: [agent],
    text: prompt,
    createdAt: new Date().toISOString(),
  };
  const send = () => api('/v1/peer/messages', message, 'POST', incomingToken);
  await send();
  const reply = await until(key, () => {
    const unintended = rt.services.tasks.list().length;
    if (unintended) throw Error('Unexpected Task during ' + key);
    const reply = inbox.find((item) => item.replyTo === message.id);
    return reply &&
      rt.services.communication
        .listOutbox()
        .some((item) => item.id === reply.id && item.state === 'delivered')
      ? reply
      : undefined;
  });
  const after = await state();
  const trace = (await traces()).slice(previous);
  const calls = trace.flatMap((row) =>
    row.type === 'completion' ? row.content.filter((item) => item.type === 'toolCall') : [],
  );
  const item = {
    key,
    prompt,
    informationId: rt.services.information.list().find((info) => info.sourceId === message.id)?.id,
    sentId: message.id,
    receivedId: reply.id,
    outboxState: rt.services.communication.listOutbox().find((entry) => entry.id === reply.id)?.state,
    receivedAt: new Date().toISOString(),
    reply: reply.text,
    actualRouterModels: [...new Set(trace.filter((r) => r.type === 'request').map((r) => r.model))],
    tools: calls,
    before,
    after,
  };
  cases.push(item);
  await save();
  console.log(
    key,
    item.actualRouterModels,
    calls.map((c) => c.name),
    reply.text,
  );
  assert.equal(reply.threadId, message.threadId);
  assert.equal(reply.recipientPeerId, owner);
  assert.equal(
    rt.services.communication.listOutbox().find((item) => item.id === reply.id)?.state,
    'delivered',
  );
  if (expected === 'advice') assert.ok(!calls.some((tool) => tool.name === 'manage_agents'), key);
  else
    assert.ok(
      calls.some((tool) => tool.name === expected),
      key,
    );
  if (expected !== 'manage_agents') {
    assert.deepEqual(after.presets, before.presets);
    assert.deepEqual(after.preferences, before.preferences);
    assert.deepEqual(after.routerModel, before.routerModel);
    assert.deepEqual(after.deviceModels, before.deviceModels);
  }
  assert.equal(after.tasks, 0);
  assert.equal(after.assignments, 0);
  assert.equal(inbox.filter((item) => item.replyTo === message.id).length, 1);
  return { before, after, reply: reply.text, models: item.actualRouterModels, send, sourceId: message.id };
}
try {
  console.log(root);
  await api('/v1/peers', { id: owner, kind: 'human', token: incomingToken, outgoingToken, endpoint });
  await api('/v1/nodes', {
    id: nodeId,
    token: nodeToken,
    roles: ['harness', 'tools'],
    resources: ['input', 'artifacts'],
    harnesses: ['pi'],
  });
  const deviceDir = join(root, 'device');
  const piDir = join(deviceDir, 'pi');
  await mkdir(piDir, { recursive: true });
  await writeFile(
    join(piDir, 'settings.json'),
    JSON.stringify({ defaultProvider: 'deepseek', defaultModel: pro }),
  );
  daemon = spawn(process.execPath, ['--import', 'tsx', 'src/runtime/node/main.ts'], {
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      X_AGENT_HOST_URL: origin,
      X_AGENT_NODE_ID: nodeId,
      X_AGENT_NODE_TOKEN: nodeToken,
      X_AGENT_NODE_DATA_DIR: deviceDir,
      X_AGENT_NODE_PI_AGENT_DIR: piDir,
      PI_CODING_AGENT_DIR: piDir,
      X_AGENT_NODE_PI_WORKSPACE_DIR: join(deviceDir, 'workspace'),
      X_AGENT_NODE_READ_ROOT: join(deviceDir, 'in'),
      X_AGENT_NODE_WRITE_ROOT: join(deviceDir, 'out'),
      X_AGENT_NODE_DSH_ENABLED: 'false',
      X_AGENT_NODE_CODEX_ENABLED: 'false',
      X_AGENT_NODE_CLAUDE_ENABLED: 'false',
      X_AGENT_NODE_WORKSPACE_ROOTS: '[]',
    },
  });
  const piCatalog = (nodes: Awaited<ReturnType<typeof api>>) =>
    nodes
      .find((n: { id: string }) => n.id === nodeId)
      ?.workerCatalog?.find((e: { harness: string }) => e.harness === 'pi');
  await until('real daemon catalog', async () =>
    piCatalog(await api('/v1/nodes'))?.models?.some((m: { id: string }) => m.id === fast),
  );
  const preset = await api('/v1/worker-presets', {
    name: '周报编辑',
    harness: 'pi',
    agentProfileId: 'default',
    nodeId,
    model: pro,
    style: '简明扼要',
  });
  await api(
    '/v1/owner/devices/' + nodeId + '/models/pi',
    { selection: { provider: 'deepseek', model: pro } },
    'PUT',
  );
  await ask(
    'inventory',
    '我接入了哪些执行设备？工位机上探测到了哪些 Agent，哪些已经启用？',
    'inspect_agents',
  );
  const refresh = await ask('refresh', '请让 office-test 重新探测一次安装的 Agent。', 'manage_agents');
  assert.match(refresh.reply, /等待设备回报/);
  await until('fresh daemon acknowledgement', async () => {
    const nodes = await api('/v1/nodes');
    return (
      !nodes.find((n: { id: string }) => n.id === nodeId)?.refreshPending &&
      piCatalog(nodes)?.checkedAt > piCatalog(refresh.before.nodes).checkedAt
    );
  });
  const refreshed = await ask(
    'fresh-catalog',
    '刚刚刷新完那台工位机了吧？看一下 Pi 的版本、可选模型和这次目录的探测时间。',
    'inspect_agents',
  );
  const observedCatalog = piCatalog(refreshed.after.nodes);
  assert.ok(refreshed.reply?.includes(observedCatalog.version));
  for (const model of observedCatalog.models)
    assert.ok(
      [model.id, model.label].some(
        (name) => name && refreshed.reply?.toLowerCase().includes(name.toLowerCase()),
      ),
      'owner received the discovered model ' + model.id,
    );
  const edited = await ask(
    'preset',
    '把「周报编辑」这个 Worker 预设的风格改为“先列事实，再列风险”，其他项保持。',
    'manage_agents',
  );
  assert.deepEqual(edited.after.presets, [
    { ...preset, style: '先列事实，再列风险', revision: preset.revision + 1 },
  ]);
  assert.equal((await edited.send()).duplicate, true);
  await rt.api.tick();
  assert.deepEqual((await state()).presets, edited.after.presets);
  assert.equal(inbox.filter((message) => message.replyTo === edited.sourceId).length, 1);
  evidence.duplicatePresetMessage = {
    duplicate: true,
    revision: edited.after.presets[0].revision,
    ownerReplies: 1,
  };
  const dispatched = await ask(
    'dispatch',
    '以后新建的复杂任务也优先用 Pi，默认执行设备选 office-test，普通任务的偏好保持原样。',
    'manage_agents',
  );
  assert.deepEqual(dispatched.after.preferences, {
    ...dispatched.before.preferences,
    complexHarness: 'pi',
    nodeId,
  });
  const router = await ask(
    'router-model',
    '把你自己的中控模型切换到 DeepSeek 的 deepseek-v4-pro，工位机上的设置保持。',
    'manage_agents',
  );
  assert.equal(router.after.routerModel.model, pro);
  assert.deepEqual(router.after.deviceModels, router.before.deviceModels);
  const pi = await ask(
    'pi-model',
    '只把 office-test 上 Pi 的默认模型改成 DeepSeek 的 deepseek-flash。',
    'manage_agents',
  );
  assert.deepEqual(pi.models, [pro]);
  assert.deepEqual(pi.after.routerModel, router.after.routerModel);
  assert.equal(
    pi.after.deviceModels.find(
      (m: { nodeId: string; harness: string }) => m.nodeId === nodeId && m.harness === 'pi',
    )?.model,
    fast,
  );
  const readback = await ask(
    'readback',
    '最后查一下，中控现在配置的是哪个模型，office-test 上 Pi 的默认模型又是哪个？分别告诉我。',
    'inspect_agents',
  );
  for (const model of observedCatalog.models)
    assert.ok(
      [model.id, model.label].some(
        (name) => name && readback.reply?.toLowerCase().includes(name.toLowerCase()),
      ),
      'owner received the configured model ' + model.id,
    );
  const advice = await ask(
    'device-enablement',
    '我可以直接在聊天里让你启用设备上尚未启用的 Codex 吗？只想了解谁来操作，先别动设置。',
    'advice',
  );
  assert.equal(
    advice.after.nodes
      .find((node: { id: string }) => node.id === nodeId)
      .workerCatalog.find((entry: { harness: string }) => entry.harness === 'codex').enabled,
    false,
  );
  evidence.managementTotals = {
    tasks: advice.after.tasks,
    assignments: advice.after.assignments,
    ownerReplies: inbox.length,
  };
  // This explicit task verifies the effective Worker model after all zero-Task assertions.
  const task = await api('/v1/tasks', {
    sourceId: randomUUID(),
    threadId: 'explicit-pi-check',
    harness: 'pi',
    nodeId,
    text: '请为周五的读书会写一句中文欢迎词。',
  });
  const execution = await until('new Pi session reports effective model', () =>
    rt.services.execution.listExecutions(task.id).find((run) => run.sessionStatus?.values.model),
  );
  const finished = await until(
    'explicit Pi task completes',
    () => rt.services.tasks.get(task.id).status === 'completed' && rt.services.tasks.get(task.id),
  );
  assert.ok(finished);
  assert.equal(execution.sessionStatus?.values.model, fast);
  const detail = await until('explicit Pi result reaches the owner Task view', async () => {
    const snapshot = await api('/v1/tasks/' + task.id);
    return snapshot.deliveredResults.some(
      (result: { ownerVisible: boolean; text: string }) => result.ownerVisible && result.text.trim(),
    )
      ? snapshot
      : undefined;
  });
  evidence.explicitPiTask = {
    id: task.id,
    node: execution.placement.nodeId,
    effectiveModel: execution.sessionStatus?.values.model,
    deliveries: detail.deliveredResults,
    status: finished.status,
  };
  assert.ok(detail.deliveredResults.length > 0);
  evidence.passed = true;
} catch (error) {
  evidence.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
  console.error(String(error));
} finally {
  await save();
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) daemon.kill();
  await http.close();
  await peer.close();
  await rt.api.close();
}
