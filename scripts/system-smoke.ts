import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHost } from '../src/host/server.js';
import type { Config } from '../src/config.js';

if (!process.env.DEEPSEEK_API_KEY)
  throw new Error('Real smoke requires DEEPSEEK_API_KEY; no simulated model fallback');
const root = resolve('.x-agent/verification', `system-${Date.now()}`);
await mkdir(join(root, 'inbox'), { recursive: true });
await writeFile(
  join(root, 'inbox', 'notes.txt'),
  '项目记录：本周整理了三份设计文档；下周需要核对用户反馈。请保留未完成事项。',
  'utf8',
);
const config: Config = {
  agentId: 'smoke-x1',
  ownerId: 'owner',
  token: randomUUID(),
  host: '127.0.0.1',
  port: 0,
  dataDir: join(root, 'state'),
  readRoot: join(root, 'inbox'),
  writeRoot: join(root, 'output'),
  provider: 'deepseek',
  model: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
  concurrency: 2,
  memoryUrl: process.env.X_AGENT_MEMORY_URL,
  memoryToken: process.env.X_AGENT_MEMORY_TOKEN,
  memoryServiceId: process.env.X_AGENT_MEMORY_SERVICE_ID,
};
let host = await createHost(config);
await host.server.listen({ host: '127.0.0.1', port: 0 });
let base = host.server.listeningOrigin;
const request = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const value: any = await response.json();
  assert.ok(response.ok, JSON.stringify(value));
  return value;
};
const waitTask = async (taskId: string) => {
  for (let i = 0; i < 240; i++) {
    const result = await request('GET', `/v1/tasks/${taskId}`);
    if (['completed', 'failed', 'needs_review'].includes(result.task.status)) return result;
    await new Promise<void>((r) => setTimeout(r, 500));
  }
  throw new Error('Task did not settle within 120 seconds');
};
try {
  await request('POST', '/v1/memory', {
    key: 'preference.language',
    text: '技术报告默认使用中文。',
    sourceRef: 'smoke:owner',
  });
  const input = {
    text: '读取 notes.txt，写一份简短中文摘要，列出下周待办。必须调用 write_artifact 生成 summary.md，然后报告结果。',
    sourceId: randomUUID(),
    threadId: 'smoke-thread',
  };
  const first = await request('POST', '/v1/messages', input);
  assert.ok(first.task?.id);
  const duplicate = await request('POST', '/v1/messages', input);
  assert.equal(duplicate.task.id, first.task.id);
  assert.equal(duplicate.duplicate, true);
  const result = await waitTask(first.task.id);
  assert.equal(result.task.status, 'completed', JSON.stringify(result.task));
  assert.ok(result.artifacts.length > 0);
  const artifact = await readFile(result.artifacts[0].path, 'utf8');
  assert.ok(artifact.includes('下周') || artifact.includes('待办'));
  assert.ok(host.memory.listUsage().some((u) => u.taskId === first.task.id && u.refs.length));
  await request('POST', `/v1/tasks/${first.task.id}/input`, {
    text: '把摘要再压缩为两句话，并调用 write_artifact 写入 short-summary.md。',
  });
  const updated = await waitTask(first.task.id);
  assert.equal(updated.task.status, 'completed');
  assert.ok(updated.runs.length >= 2);
  await host.server.close();
  host = await createHost(config);
  await host.server.listen({ host: '127.0.0.1', port: 0 });
  base = host.server.listeningOrigin;
  assert.equal((await request('GET', `/v1/tasks/${first.task.id}`)).task.id, first.task.id);
  const evidence = {
    at: new Date().toISOString(),
    model: config.model,
    taskId: first.task.id,
    runs: updated.runs.length,
    artifacts: updated.artifacts.map((a: any) => a.path),
    checks: [
      'real model + tools',
      'durable input dedup',
      'follow-up same Task new Run',
      'Router and Worker memory delivery logs',
      'Host close/reopen durable task',
    ],
  };
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ ok: true, evidence: join(root, 'evidence.json'), taskId: first.task.id }));
} finally {
  await host.server.close();
}
