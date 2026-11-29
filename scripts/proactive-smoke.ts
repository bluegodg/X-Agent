import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { createHost } from '../src/host/server.js';

if (!process.env.DEEPSEEK_API_KEY) throw new Error('Requires real model credentials');
const root = resolve('.x-agent/verification', `proactive-${Date.now()}`);
const config = loadConfig({
  ...process.env,
  X_AGENT_ID: 'proactive-smoke',
  X_AGENT_TOKEN: randomUUID(),
  X_AGENT_DATA_DIR: join(root, 'state'),
  X_AGENT_READ_ROOT: join(root, 'inbox'),
  X_AGENT_WRITE_ROOT: join(root, 'output'),
});
const host = await createHost(config, { autoStart: false });
try {
  host.app.addWatch({
    instruction:
      '留意新资料和项目风险，有必要时主动整理资料、提出缺失材料的跟进建议，写成文件；只做准备，不向外发消息。',
  });
  await writeFile(
    join(config.readRoot, 'project-update.txt'),
    '项目新进展：明天14点要交本周总结。已确认完成三份设计稿，但财务统计附件还没收到，最终数字尚未核对。',
    'utf8',
  );
  await host.app.scanWatches();
  const task = host.app.tasks()[0];
  assert.ok(task, 'Router should discover work from new information');
  host.app.start();
  let result = host.app.task(task.id);
  for (let i = 0; i < 240 && !['completed', 'failed', 'needs_review'].includes(result.status); i++) {
    await new Promise<void>((r) => setTimeout(r, 500));
    result = host.app.task(task.id);
  }
  assert.equal(result.status, 'completed', JSON.stringify(result));
  const artifacts = host.app.artifacts(task.id);
  assert.ok(artifacts.length);
  const contents = (await Promise.all(artifacts.map((a) => readFile(a.path, 'utf8')))).join('\n');
  assert.match(contents, /附件|财务|核对/);
  await host.app.scanWatches();
  assert.equal(host.app.tasks().length, 1);
  const evidence = {
    at: new Date().toISOString(),
    taskId: task.id,
    goal: task.goal,
    decision: host.app
      .history()
      .filter((e) => e.type === 'routing_decision')
      .map((e) => e.data),
    artifactPaths: artifacts.map((a) => a.path),
    checks: [
      'no per-event owner command',
      'model-based task discovery',
      'missing materials follow-up draft',
      'duplicate observation no extra task',
    ],
  };
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ ok: true, evidence: join(root, 'evidence.json') }));
} finally {
  await host.server.close();
}
