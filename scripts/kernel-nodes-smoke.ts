import { assignmentExecutions } from './helpers/assignment-executions.js';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, resolve, sep } from 'node:path';
import { loadEnvFile } from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';

try {
  loadEnvFile('.env');
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}
if (!process.env.DEEPSEEK_API_KEY)
  throw new Error('A locally configured DEEPSEEK_API_KEY is required; no key is transported to nodes');
const root = resolve('.x-agent-next/verification', `nodes-${Date.now()}`);
const token = `owner-${randomUUID()}`;
const suffix = randomUUID().slice(0, 8);
const agentId = `nodes-smoke-${suffix}`;
process.env.X_AGENT_HOST_NODE_ID = 'host';
const nodes = ['edge-a', 'edge-b'];
const nodeTokens = Object.fromEntries(nodes.map((id) => [id, `${id}-${randomUUID()}`]));
const children = new Map<string, { process: ChildProcess; log: string }>();
const evidence: Record<string, unknown> = {
  kind: 'real Pi / HTTP / independent Host and two execution processes',
  root,
  agentId,
  startedAt: new Date().toISOString(),
  checks: {},
};
const checks = evidence.checks as Record<string, unknown>;
await mkdir(root, { recursive: true });
const port = await new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const value = server.address();
    if (!value || typeof value === 'string') throw Error('No TCP port');
    server.close((error) => (error ? reject(error) : resolve(value.port)));
  });
});
const origin = `http://127.0.0.1:${port}`;
const hostRead = join(root, 'host-input');
await mkdir(hostRead, { recursive: true });
await writeFile(
  join(hostRead, 'host-restart.txt'),
  `HOST-RESUME-${suffix}: verified Host restart source, value 314.`,
);
for (const id of nodes) {
  await mkdir(join(root, id, 'input'), { recursive: true });
  await writeFile(
    join(root, id, 'input', 'location.txt'),
    `${id.toUpperCase()}-${suffix}: actual source on this execution device, value 42.`,
  );
}
await writeFile(
  join(root, 'edge-a', 'input', 'host-edge-marker.txt'),
  `EDGE-TOOL-${suffix}: file exists only on edge-a, revenue is 2718.`,
);
const common: NodeJS.ProcessEnv = {
  ...process.env,
  X_AGENT_ID: agentId,
  X_AGENT_OWNER_ID: 'owner',
  X_AGENT_TOKEN: token,
  X_AGENT_NEXT_DATA_DIR: join(root, 'host'),
  X_AGENT_NEXT_ARTIFACT_ROOT: join(root, 'host', 'artifacts'),
  X_AGENT_READ_ROOT: hostRead,
  X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
  X_AGENT_NEXT_PORT: String(port),
  X_AGENT_HOST: '127.0.0.1',
  X_AGENT_PROVIDER: 'deepseek',
  X_AGENT_MODEL: 'deepseek-flash',
  X_AGENT_CONCURRENCY: '2',
  // This suite tests execution independently. A separate suite verifies the real Core.
  X_AGENT_MEMORY_URL: 'http://127.0.0.1:9',
  X_AGENT_MEMORY_SERVICE_ID: `nodes-smoke-${suffix}`,
};
function launch(name: string, file: string, env: NodeJS.ProcessEnv): void {
  const child = spawn(process.execPath, ['--import', 'tsx', file], {
    cwd: process.cwd(),
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const record = { process: child, log: '' };
  children.set(name, record);
  const append = (data: Buffer) => {
    record.log = (record.log + data.toString()).slice(-100_000);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  child.on('error', (error) => append(Buffer.from(error.message)));
}
async function terminate(name: string): Promise<void> {
  const record = children.get(name);
  if (!record) return;
  if (record.process.exitCode === null && record.process.signalCode === null) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 4000);
      record.process.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      record.process.kill('SIGKILL');
    });
  }
  await writeFile(join(root, `${name}-${Date.now()}.log`), record.log);
  children.delete(name);
}
function host() {
  launch('host', 'src/runtime/main.ts', common);
}
function node(id: string) {
  launch(id, 'src/runtime/node/main.ts', {
    ...common,
    X_AGENT_NODE_ID: id,
    X_AGENT_NODE_TOKEN: nodeTokens[id],
    X_AGENT_HOST_URL: origin,
    X_AGENT_NODE_DATA_DIR: join(root, id, 'data'),
    X_AGENT_NODE_READ_ROOT: join(root, id, 'input'),
    X_AGENT_NODE_WRITE_ROOT: join(root, id, 'output'),
    X_AGENT_NODE_ROLE: 'both',
  });
}
async function request(path: string, body?: unknown): Promise<any> {
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.headers.get('content-type')?.includes('json') ? response.json() : response.text();
}
async function until<T>(
  description: string,
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  ms = 180_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  let last: T | undefined;
  let error: unknown;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (accept(last)) return last;
    } catch (cause) {
      error = cause;
    }
    const failed = [...children].find(
      ([, record]) => record.process.exitCode !== null || record.process.signalCode !== null,
    );
    if (failed) throw new Error(`${failed[0]} exited during ${description}: ${failed[1].log.slice(-3000)}`);
    await delay(250);
  }
  throw new Error(
    `${description} timed out; ${error instanceof Error ? error.message : JSON.stringify(last).slice(0, 2000)}`,
  );
}
async function snapshot() {
  return request('/v1/snapshot');
}
async function task(id: string) {
  return request(`/v1/tasks/${id}`);
}
function value(view: any): any {
  return view.task ?? view;
}
async function create(label: string, text: string, nodeId = 'host') {
  const created = await request('/v1/tasks', {
    sourceId: `${label}-${suffix}`,
    text,
    harness: 'pi',
    nodeId,
    criteria: [
      {
        id: 'actual-file',
        description:
          'The markdown artifact must quote the exact marker and numeric value from the actual source file, rather than fabricate missing information.',
        kind: 'artifact',
        required: true,
      },
    ],
  });
  return value(created);
}
async function complete(id: string): Promise<any> {
  return until(
    `complete ${id}`,
    () => task(id),
    (view) => value(view).status === 'completed',
  );
}
async function artifactText(view: any): Promise<string> {
  const record = value(view);
  assert.ok(record.result?.artifacts?.length, 'accepted result has no artifact');
  return request(`/v1/artifacts/${record.result.artifacts[0].id}`);
}
async function migration(id: string, nodeId: string, toolNodeId?: string): Promise<any> {
  return until(
    `migration ${id}`,
    () => request(`/v1/tasks/${id}/migrate`, { nodeId, ...(toolNodeId ? { toolNodeId } : {}) }),
    (result) => result.status === 'started',
  );
}
try {
  host();
  await until(
    'Host health',
    () => request('/health'),
    (health) => health.ok,
    45_000,
  );
  for (const id of nodes) {
    await request('/v1/nodes', {
      id,
      token: nodeTokens[id],
      roles: ['tools', 'harness'],
      resources: ['input', 'artifacts'],
      harnesses: ['pi'],
    });
    node(id);
  }
  await until(
    'two independent execution nodes',
    snapshot,
    (state) => nodes.every((id) => state.nodes.some((node: any) => node.id === id && node.online)),
    60_000,
  );
  checks.processes = { host: true, independentExecutionNodes: nodes };
  console.log('Verified Host and two independent execution nodes');

  const hostTool = await create(
    'host-edge-tool',
    '请只用授权工具完成：先 mcp__x_agent__get_resource(resource="files:inbox/host-edge-marker.txt") 读取真实文件。把读到的完整标记及数值写成简短 markdown 摘要，用原生 write 写入 outputs/host-edge-summary.md，然后正常回答。文件不存在应通过 report(state="progress", question=缺失材料问题) 询问，不能猜测。',
    'edge-a',
  );
  await migration(hostTool.id, 'host', 'edge-a');
  const hostToolDone = await complete(hostTool.id);
  const hostToolText = await artifactText(hostToolDone);
  assert.match(hostToolText, new RegExp(`EDGE-TOOL-${suffix}`));
  const hostToolState = await snapshot();
  const hostToolExecutions = assignmentExecutions(hostToolState).filter(
    (run: any) => run.taskId === hostTool.id,
  );
  assert.ok(
    hostToolExecutions.some(
      (run: any) => run.placement.nodeId === 'host' && run.placement.toolNodeId === 'edge-a',
    ),
  );
  checks.hostLoopWithRemoteTools = {
    taskId: hostTool.id,
    markerVerified: true,
    executions: hostToolExecutions.map((run: any) => ({
      id: run.id,
      placement: run.placement,
      state: run.state,
    })),
  };
  console.log('Verified Host Pi Loop with edge-a file tool');

  const missing = await create(
    'missing-session',
    '请使用原生文件工具读取授权 input 目录下的 provided-later.txt。当前可能缺少该文件；若确实缺少，必须调用 report(state="progress", question=具体材料问题) 询问材料并暂停，不能先写产物。收到回复后重新读取该文件，把完整真实标记和数值写成 markdown summary，用原生 write 写入 outputs/summary.md，然后正常回答。',
    'edge-a',
  );
  const paused = await until(
    'missing input reaches owner',
    () => task(missing.id),
    (view) => value(view).status === 'waiting_input',
  );
  const beforeMissing = await snapshot();
  const pending = beforeMissing.decisions.find(
    (decision: any) =>
      decision.taskId === missing.id && decision.kind === 'needs_input' && decision.status === 'pending',
  );
  assert.ok(pending);
  const previousExecution = assignmentExecutions(beforeMissing)
    .filter((run: any) => run.taskId === missing.id)
    .sort((a: any, b: any) => b.epoch - a.epoch)[0];
  assert.ok(previousExecution.session?.opaqueRef);
  const native = resolve(previousExecution.session.opaqueRef);
  assert.ok(native.startsWith(root + sep), 'Native Session manipulation escaped verification directory');
  await rename(native, native + '.verification-missing');
  await writeFile(
    join(root, 'edge-a', 'input', 'provided-later.txt'),
    `MISSING-RECOVER-${suffix}: supplied later, value 2048.`,
  );
  await request(`/v1/decisions/${pending.id}`, {
    approved: true,
    response: '材料现在已放到 provided-later.txt，请重新读取后按原要求继续。',
  });
  const missingDone = await complete(missing.id);
  assert.match(await artifactText(missingDone), new RegExp(`MISSING-RECOVER-${suffix}`));
  const afterMissing = await snapshot();
  const rebuilt = assignmentExecutions(afterMissing)
    .filter((run: any) => run.taskId === missing.id)
    .sort((a: any, b: any) => b.epoch - a.epoch)[0];
  assert.equal(rebuilt.taskId, missing.id);
  assert.ok(rebuilt.spec.recovery);
  assert.notEqual(rebuilt.session?.opaqueRef, previousExecution.session.opaqueRef);
  checks.wholePiMissingInputAndMissingSession = {
    taskId: missing.id,
    previousAssignmentId: previousExecution.id,
    nextAssignmentId: rebuilt.id,
    reconstructedFromRecovery: true,
    sourceVerified: true,
  };
  console.log('Verified whole edge Pi issue/reply and missing Session reconstruction');

  const moving = await create(
    'two-node-move',
    '这是执行设备切换验证。请先 report(state="progress", text=实际进展) 说明开始读取来源。然后使用原生文件工具读取授权 input 目录下的 location.txt，分 8 次独立调用反复读取，以当前执行设备真正返回的内容为准。最后把最后一次读到的完整标记和数值写入 location-summary.md，使用原生 write 写入 outputs/location-summary.md，然后正常回答。恢复时请重新读取当前设备的文件，不要把旧设备内容当作当前结果。',
    'edge-a',
  );
  await until('edge-a running before migration', snapshot, (state) =>
    assignmentExecutions(state).some(
      (run: any) => run.taskId === moving.id && run.session?.nodeId === 'edge-a' && run.state === 'running',
    ),
  );
  await migration(moving.id, 'edge-b');
  const moved = await complete(moving.id);
  assert.match(await artifactText(moved), new RegExp(`EDGE-B-${suffix}`));
  const movedState = await snapshot();
  const movedExecutions = assignmentExecutions(movedState).filter((run: any) => run.taskId === moving.id);
  assert.ok(movedExecutions.some((run: any) => run.placement.nodeId === 'edge-a'));
  assert.ok(movedExecutions.some((run: any) => run.placement.nodeId === 'edge-b' && run.spec.recovery));
  checks.twoNodeMigration = {
    taskId: moving.id,
    stableTaskId: true,
    devices: movedExecutions.map((run: any) => run.placement.nodeId),
    targetSourceVerified: true,
  };
  console.log('Verified edge-a to edge-b migration with stable Task ID');

  const nodeRestart = await create(
    'node-restart',
    '请先 report(state="progress", text=实际进展) 表明开始工作，然后用原生文件工具分 10 次独立读取授权 input 目录下的 location.txt 检查来源。最后把真实文件中的完整标记与数值写入 node-restart-summary.md，使用原生 write 写入 outputs/node-restart-summary.md，最后正常回答。执行环境重启后也按此目标继续，使用恢复资料但重新读取文件。',
    'edge-b',
  );
  const nodeRunning = await until('node running before kill', snapshot, (state) =>
    assignmentExecutions(state).some(
      (run: any) =>
        run.taskId === nodeRestart.id && run.session?.nodeId === 'edge-b' && run.state === 'running',
    ),
  );
  const nodeOld = assignmentExecutions(nodeRunning).find((run: any) => run.taskId === nodeRestart.id);
  await terminate('edge-b');
  node('edge-b');
  const nodeDone = await complete(nodeRestart.id);
  assert.match(await artifactText(nodeDone), new RegExp(`EDGE-B-${suffix}`));
  const nodeAfter = await snapshot();
  const nodeExecutions = assignmentExecutions(nodeAfter).filter((run: any) => run.taskId === nodeRestart.id);
  assert.ok(nodeExecutions.some((run: any) => run.epoch > nodeOld.epoch));
  checks.executionNodeRestart = {
    taskId: nodeRestart.id,
    previousAssignmentId: nodeOld.id,
    executions: nodeExecutions.map((run: any) => ({ id: run.id, state: run.state, epoch: run.epoch })),
    automaticContinuation: true,
  };
  console.log('Verified execution process restart and automatic continuation');

  const hostRestart = await create(
    'host-restart',
    '请先 report(state="progress", text=实际进展) 说明开始，再用原生文件工具分 10 次独立读取授权 input 目录下的 host-restart.txt。最后写 host-restart-summary.md，内容包含真实文件完整标记和数值，使用原生 write 写入 outputs/summary.md，然后正常回答。若恢复运行请重新读取，继续原目标。',
  );
  const hostRunning = await until('Host local Assignment before kill', snapshot, (state) =>
    assignmentExecutions(state).some(
      (run: any) =>
        run.taskId === hostRestart.id && run.session?.nodeId === 'host' && run.state === 'running',
    ),
  );
  const hostOld = assignmentExecutions(hostRunning).find((run: any) => run.taskId === hostRestart.id);
  await terminate('host');
  await delay(500);
  host();
  await until(
    'restarted Host',
    () => request('/health'),
    (health) => health.ok,
    45_000,
  );
  const hostDone = await complete(hostRestart.id);
  assert.match(await artifactText(hostDone), new RegExp(`HOST-RESUME-${suffix}`));
  const final = await snapshot();
  const hostExecutions = assignmentExecutions(final).filter((run: any) => run.taskId === hostRestart.id);
  assert.ok(hostExecutions.some((run: any) => run.epoch > hostOld.epoch));
  checks.hostRestart = {
    taskId: hostRestart.id,
    previousAssignmentId: hostOld.id,
    executions: hostExecutions.map((run: any) => ({ id: run.id, state: run.state, epoch: run.epoch })),
    automaticContinuation: true,
  };
  await writeFile(join(root, 'snapshot.json'), JSON.stringify(final, null, 2));
  evidence.ok = true;
  evidence.finishedAt = new Date().toISOString();
  console.log('Verified Host process restart and automatic continuation');
} catch (error) {
  evidence.ok = false;
  evidence.error = error instanceof Error ? error.message : String(error);
  try {
    await writeFile(join(root, 'failure-snapshot.json'), JSON.stringify(await snapshot(), null, 2));
  } catch {}
  throw error;
} finally {
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  for (const name of [...children.keys()]) await terminate(name);
  console.log(JSON.stringify({ ok: evidence.ok, evidence: join(root, 'evidence.json') }));
}
