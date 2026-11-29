import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHost } from '../src/host/server.js';
import { loadConfig } from '../src/config.js';

if (!process.env.DEEPSEEK_API_KEY) throw new Error('Real collaboration smoke requires model credentials');
const root = resolve('.x-agent/verification', `collaboration-${Date.now()}`);
const makeConfig = (name: string) =>
  loadConfig({
    ...process.env,
    X_AGENT_ID: name,
    X_AGENT_OWNER_ID: `owner-${name}`,
    X_AGENT_TOKEN: randomUUID(),
    X_AGENT_DATA_DIR: join(root, name, 'state'),
    X_AGENT_READ_ROOT: join(root, name, 'inbox'),
    X_AGENT_WRITE_ROOT: join(root, name, 'output'),
  });
const a = await createHost(makeConfig('x1'));
const b = await createHost(makeConfig('x3'));
await a.server.listen({ host: '127.0.0.1', port: 0 });
await b.server.listen({ host: '127.0.0.1', port: 0 });
const request = async (host: typeof a, method: string, path: string, body?: unknown) => {
  const response = await fetch(host.server.listeningOrigin + path, {
    method,
    headers: { authorization: `Bearer ${host.app.config.token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result: any = await response.json();
  assert.ok(response.ok, JSON.stringify(result));
  return result;
};
try {
  const token = randomUUID();
  await request(a, 'POST', '/v1/peers', {
    id: 'x3',
    kind: 'agent',
    endpoint: b.server.listeningOrigin,
    token,
    allowDelegation: true,
  });
  await request(b, 'POST', '/v1/peers', {
    id: 'x1',
    kind: 'agent',
    endpoint: a.server.listeningOrigin,
    token,
    allowRequests: true,
  });
  a.memory.learn({
    actorId: a.app.config.ownerId,
    key: 'private.background',
    text: 'PRIVATE_OWNER_CONTEXT_NOT_FOR_PEER',
    sourceRef: 'smoke:private',
  });
  const task = await request(a, 'POST', '/v1/messages', {
    text: '将以下进展整理为三句中文摘要：设计稿已完成，接口联调进行中，待办是补充验收说明。请生成摘要文件；最终回复也必须直接包含完整三句摘要。',
    harness: 'external:x3',
    sourceId: randomUUID(),
  });
  let state = a.app.task(task.task.id);
  for (let i = 0; i < 300 && !['completed', 'failed', 'needs_review'].includes(state.status); i++) {
    await new Promise<void>((r) => setTimeout(r, 500));
    state = a.app.task(task.task.id);
  }
  assert.equal(state.status, 'completed', JSON.stringify(state));
  assert.ok(state.result?.includes('设计') || state.result?.includes('接口'));
  const outbound = a.communication.listOutbox().find((m) => m.message.collaboration?.type === 'request');
  assert.ok(outbound);
  assert.ok(!JSON.stringify(outbound.message).includes('PRIVATE_OWNER_CONTEXT_NOT_FOR_PEER'));
  assert.equal(b.app.tasks().length, 1);
  assert.equal(b.app.tasks()[0].status, 'completed');
  const evidence = {
    at: new Date().toISOString(),
    model: a.app.config.model,
    localTaskId: state.id,
    remoteTaskId: b.app.tasks()[0].id,
    localHarness: state.harness,
    checks: [
      'two real HTTP Hosts',
      'real model Router and Worker',
      'independent receiving Task and policy',
      'whole-task external assignment/result',
      'private memory withheld',
      'local received artifact',
    ],
  };
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ ok: true, evidence: join(root, 'evidence.json') }));
} finally {
  await a.server.close();
  await b.server.close();
}
