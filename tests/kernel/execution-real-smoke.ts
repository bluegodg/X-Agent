import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PiWorkerGateway } from '../../src/runtime/adapters/execution/pi-gateway.js';
import type { AssignmentExecutionSpec } from '../../src/kernel/execution/contracts.js';

if (!process.env.DEEPSEEK_API_KEY)
  throw new Error('Real execution smoke requires existing model credentials');
const root = resolve('.x-agent-next/verification', `execution-${Date.now()}`);
await mkdir(join(root, 'input'), { recursive: true });
await mkdir(join(root, 'artifacts'), { recursive: true });
const gateway = new PiWorkerGateway({
  nodeId: 'host',
  dataDir: join(root, 'runtime'),
  resources: { input: join(root, 'input') },
  artifactRoot: join(root, 'artifacts'),
  modelProfiles: { default: { provider: 'deepseek', model: 'deepseek-flash', maxTokens: 1200 } },
  bridge: {
    requestMemory: async () => [],
    proposeLearning: async () => ({ id: 'candidate', state: 'pending' }),
    delegate: async () => ({ id: 'collab', state: 'sent' }),
    checkActive: async () => true,
  },
});
const base: AssignmentExecutionSpec = {
  taskId: 'real-pause-resume',
  workerId: 'worker',
  assignmentId: 'assignment-1',
  epoch: 1,
  placement: { nodeId: 'host', harness: 'pi' },
  modelProfileId: 'default',
  criteria: ['引用实际项目材料', '生成中文摘要文件'],
  inputs: [
    {
      id: 'request',
      text: '原任务是根据 source.txt 写中文摘要，但必要资料还没有收到。现在必须且只需调用 report(state="progress", question="请提供 source.txt 的项目进展材料")，然后等待中控。不要生成文件，不要编造资料。',
    },
  ],
  memory: [],
  authorization: {
    readResources: ['input'],
    writeResources: ['artifacts'],
    httpOrigins: [],
    allowMemory: true,
    allowLearning: false,
    allowDelegation: false,
    externalPeers: [],
  },
};
const wait = async (assignmentId: string) => {
  for (let count = 0; count < 200; count++) {
    const observation = await gateway.observe(assignmentId, base.placement);
    if (observation.report) return observation;
    await new Promise<void>((resolve) => setTimeout(resolve, 400));
  }
  throw new Error('Actual Pi did not settle');
};
try {
  await gateway.start(base);
  const paused = await wait(base.assignmentId);
  assert.equal(paused.report?.outcome, 'paused', JSON.stringify(paused));
  assert.equal(paused.report?.issue?.kind, 'needs_input');
  assert.equal(paused.report?.artifacts.length, 0);
  assert.ok(paused.session);
  await writeFile(
    join(root, 'input', 'source.txt'),
    '项目进展：接口已完成，测试进行中，下一步准备验收。',
    'utf8',
  );
  const follow: AssignmentExecutionSpec = {
    ...base,
    assignmentId: 'assignment-2',
    epoch: 2,
    session: paused.session,
    inputs: [
      {
        id: 'provided',
        text: '主人已提供 source.txt。此执行只授权共享文件工具，未授予原生工作区写入。请用 mcp__x_agent__get_resource 读取 files:inbox/source.txt，调用 mcp__x_agent__publish(name="summary.md",text=实际两句中文摘要)，再 report(state="ready", text=实际结果)。不要再次请求输入。',
      },
    ],
  };
  await gateway.start(follow);
  const result = await wait(follow.assignmentId);
  assert.equal(result.report?.outcome, 'result', JSON.stringify(result));
  assert.ok(result.report?.artifacts.length);
  assert.equal(result.session?.opaqueRef, paused.session?.opaqueRef);
  assert.match(result.report!.artifacts[0].text ?? '', /接口|测试|验收/);
  const evidence = {
    at: new Date().toISOString(),
    taskId: base.taskId,
    pausedAssignment: base.assignmentId,
    resumedAssignment: follow.assignmentId,
    checks: [
      'realPi structured needs_input',
      'safe tool-boundary pause without deadlock',
      'same native Session resumed in next Assignment',
      'real file tool and artifact',
    ],
    sessionRef: result.session?.opaqueRef,
    artifacts: result.report?.artifacts.map((artifact) => ({
      id: artifact.id,
      name: artifact.name,
      locator: artifact.locator,
      contentHash: artifact.contentHash,
    })),
    usage: result.report?.usage,
  };
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ ok: true, evidence: join(root, 'evidence.json') }));
} finally {
  await gateway.close();
}
