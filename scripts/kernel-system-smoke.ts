import { assignmentExecutions } from './helpers/assignment-executions.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(`.x-agent-next/verification/kernel-system-${Date.now()}`);
const processes: ChildProcess[] = [];
const evidence: Record<string, unknown> = {
  root,
  startedAt: new Date().toISOString(),
  realPi: true,
  realMemory: true,
  steps: [],
};
async function port() {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const address = s.address();
  assert(address && typeof address !== 'string');
  const p = address.port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}
async function wait<T>(label: string, run: () => Promise<T | undefined>, timeout = 180000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await run();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out: ${label}`);
}
async function host(id: string) {
  const directory = join(root, id);
  const readRoot = join(directory, 'inbox');
  await mkdir(readRoot, { recursive: true });
  await writeFile(join(readRoot, 'source.txt'), 'Verified financial source: revenue 47, cost 19, profit 28.');
  const p = await port();
  const token = `isolated-${id}-${Date.now()}-owner`;
  const url = `http://127.0.0.1:${p}`;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/runtime/main.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      X_AGENT_ID: id,
      X_AGENT_OWNER_ID: `owner-${id}`,
      X_AGENT_TOKEN: token,
      X_AGENT_NEXT_PORT: String(p),
      X_AGENT_NEXT_DATA_DIR: join(directory, 'state'),
      X_AGENT_READ_ROOT: readRoot,
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_HOST_NODE_ID: 'host',
      X_AGENT_MEMORY_URL:
        process.env.KERNEL_MEMORY_URL ?? process.env.X_AGENT_MEMORY_URL ?? 'http://127.0.0.1:8431',
      X_AGENT_MEMORY_TOKEN:
        process.env.KERNEL_MEMORY_TOKEN ??
        process.env.X_AGENT_MEMORY_TOKEN ??
        'kernel-memory-local-proof-only',
      X_AGENT_MEMORY_SERVICE_ID: 'kernel-system-proof',
      X_AGENT_MODEL: 'deepseek-flash',
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  processes.push(child);
  let logs = '';
  child.stdout?.on('data', (d) => {
    logs += d.toString();
  });
  child.stderr?.on('data', (d) => {
    logs += d.toString();
  });
  const api = async (path: string, body?: unknown, method?: string, auth = token) => {
    const response = await fetch(`${url}${path}`, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(130000),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(`${id} ${path} HTTP ${response.status}: ${JSON.stringify(value)}`);
    return value as any;
  };
  await wait(
    `Host ${id} ready`,
    async () => {
      if (child.exitCode !== null) throw new Error(`Host startup exited: ${logs}`);
      try {
        return await api('/health');
      } catch {
        return undefined;
      }
    },
    30000,
  );
  return { id, url, api, token, logs: () => logs };
}
async function node(hostRef: Awaited<ReturnType<typeof host>>, id: string, marker: string) {
  const directory = join(root, id);
  const input = join(directory, 'inbox');
  await mkdir(input, { recursive: true });
  await writeFile(join(input, 'node-source.txt'), `Node source: ${marker}. Verified value: 73.`);
  const token = `isolated-${id}-node-token`;
  await hostRef.api('/v1/nodes', {
    id,
    token,
    roles: ['tools', 'harness'],
    harnesses: ['pi'],
    resources: ['input', 'artifacts'],
  });
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/runtime/node/main.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      X_AGENT_HOST_URL: hostRef.url,
      X_AGENT_NODE_ID: id,
      X_AGENT_NODE_TOKEN: token,
      X_AGENT_NODE_ROLE: 'both',
      X_AGENT_NODE_DATA_DIR: join(directory, 'state'),
      X_AGENT_NODE_READ_ROOT: input,
      X_AGENT_NODE_WRITE_ROOT: join(directory, 'output'),
      X_AGENT_MODEL: 'deepseek-flash',
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  processes.push(child);
  let log = '';
  child.stdout?.on('data', (data) => (log += data.toString()));
  child.stderr?.on('data', (data) => (log += data.toString()));
  await wait(
    `execution node ${id}`,
    async () => {
      if (child.exitCode !== null) throw new Error(`Node ${id} exited: ${log}`);
      const nodes = await hostRef.api('/v1/nodes');
      return nodes.find((n: any) => n.id === id && n.online);
    },
    30000,
  );
  return { id, marker, pid: child.pid };
}
const step = (name: string, data: unknown) => {
  (evidence.steps as unknown[]).push({ name, at: new Date().toISOString(), data });
  console.log(`verified ${name}`);
};
try {
  await mkdir(root, { recursive: true });
  const a = await host('proof-a');
  const b = await host('proof-b');
  const nodes = [
    await node(a, 'combined-edge-a', 'COMBINED-A'),
    await node(a, 'combined-edge-b', 'COMBINED-B'),
  ];
  const pair = 'kernel-two-host-peer-token';
  await a.api('/v1/peers', { id: b.id, kind: 'agent', endpoint: b.url, token: pair });
  await b.api('/v1/peers', { id: a.id, kind: 'agent', endpoint: a.url, token: pair });
  await b.api('/v1/policies', { principalId: a.id, action: 'request_task', effect: 'allow' });
  // Actual Core, same stable business identity, private generation, and correction after recorded use.
  await a.api('/v1/memory', {
    key: 'report-theme',
    text: 'Kernel report-theme preference: use cobalt as the report theme.',
  });
  const recalled = await a.api('/v1/memory/recall', { query: 'report-theme cobalt' });
  assert(recalled.items.some((i: any) => i.text.includes('cobalt')));
  await a.api('/v1/memory', {
    key: 'report-theme',
    text: 'Kernel report-theme preference: use amber as the report theme.',
  });
  await a.api('/v1/memory/rebuild', {});
  const corrected = await a.api('/v1/memory/recall', { query: 'report-theme' });
  assert(corrected.items.some((i: any) => i.text.includes('amber')));
  assert(!corrected.items.some((i: any) => i.text.includes('cobalt')));
  step('real Core correction and durable Q delivery', {
    first: recalled.deliveryId,
    corrected: corrected.deliveryId,
  });
  // Real R -> K tool calls, automatic authorized work, actual Pi artifact, Worker-owned verification and Host delivery.
  await a.api('/v1/observations', {
    kind: 'files',
    resource: 'source.txt',
    intervalMs: 60000,
    instruction:
      '发现 source.txt 财务资料后，主动创建汇总任务。判断前请调用 read_context 工具读取 files:inbox/source.txt，核对数据。要求 Worker 根据文件写一份简短的 summary.md，列出收入、成本和利润，不能编造资料。',
  });
  const proactive = await wait('proactive task Worker result delivery', async () => {
    const s = await a.api('/v1/snapshot');
    const task = s.tasks.find((t: any) => t.status === 'completed');
    return task ? { task, snapshot: s } : undefined;
  });
  assert(proactive.snapshot.contextReads.length > 0);
  assert(proactive.task.result.artifacts.length > 0);
  const artifact = proactive.task.result.artifacts[0];
  const artifactResponse = await fetch(`${a.url}/v1/artifacts/${artifact.id}`, {
    headers: { authorization: `Bearer ${a.token}` },
  });
  assert(artifactResponse.ok);
  const artifactText = await artifactResponse.text();
  assert(artifactText.includes('47') && artifactText.includes('19') && artifactText.includes('28'));
  const detail = await a.api(`/v1/tasks/${proactive.task.id}`);
  assert.equal(proactive.task.completionSource, 'worker');
  assert.deepEqual(detail.assessments, []);
  step('proactive R/K + Pi + Worker result delivery', {
    taskId: proactive.task.id,
    artifactId: artifact.id,
    contextReads: proactive.snapshot.contextReads,
    assessments: detail.assessments,
  });
  // Main task and independently executed child are separate, with actual second Host running its own Pi.
  const main = await a.api('/v1/tasks', {
    text: '根据已提供的数据写一段财务总结：收入47，成本19，利润28。请写 summary.md。',
    sourceId: 'parallel-main',
  });
  const dep = await a.api(`/v1/tasks/${main.id}/delegate`, {
    peerId: b.id,
    goal: '请核算47减19的结果，给出等式和结果。只用已提供的数据，不要查询外部信息。',
    required: true,
  });
  const completed = await wait('parallel collaboration completion', async () => {
    const view = await a.api(`/v1/tasks/${main.id}`);
    if (view.task.status !== 'completed' || view.dependencies[0]?.state !== 'result_received')
      return undefined;
    const consumed = view.inputs.some(
      (input: any) =>
        input.dependencyResult?.dependencyId === dep.id &&
        input.consumptionHistory?.some(
          (receipt: any) =>
            receipt.assignmentId === view.task.result.assignmentId &&
            (receipt.stage === 'read' || receipt.stage === 'covered'),
        ),
    );
    assert(consumed, 'The main Worker must consume actual collaborator material before final delivery');
    assert.deepEqual(view.assessments, []);
    return view;
  });
  assert(completed.task.id === main.id);
  assert(completed.dependencies[0].id === dep.id);
  step('two Hosts subsidiary collaboration and main continuation', {
    taskId: main.id,
    dependency: completed.dependencies[0],
    assignments: completed.assignments,
  });
  // Whole external Worker has its own tracking/session/delivery contract.
  const external = await a.api('/v1/tasks', {
    text: '计算13加29，并给出算式和最终结果，不需要文件。',
    sourceId: 'whole-external',
    harness: 'external',
    nodeId: `peer:${b.id}`,
  });
  const ext = await wait('whole external Worker delivery', async () => {
    const view = await a.api(`/v1/tasks/${external.id}`);
    return view.task.status === 'completed' ? view : undefined;
  });
  assert(assignmentExecutions(ext)[0].placement.harness === 'external');
  step('whole external Worker', { task: ext.task, executions: assignmentExecutions(ext) });
  for (const executionNode of nodes) {
    const remote = await a.api('/v1/tasks', {
      text: 'Read node-source.txt from resource input. Write a short node-summary.md containing the exact node marker and verified value from that file. Do not guess a source.',
      sourceId: `combined-${executionNode.id}`,
      harness: 'pi',
      nodeId: executionNode.id,
    });
    const view = await wait(`combined full Pi ${executionNode.id}`, async () => {
      const data = await a.api(`/v1/tasks/${remote.id}`);
      return data.task.status === 'completed' ? data : undefined;
    });
    assert(assignmentExecutions(view)[0].placement.nodeId === executionNode.id);
    const response = await fetch(`${a.url}/v1/artifacts/${view.artifacts[0].id}`, {
      headers: { authorization: `Bearer ${a.token}` },
    });
    assert(response.ok);
    const content = await response.text();
    assert(content.includes(executionNode.marker) && content.includes('73'));
    assert(
      assignmentExecutions(view)[0].report.sources.some(
        (source: any) => source.nodeId === executionNode.id && source.text.includes(executionNode.marker),
      ),
    );
    step('combined Core + two Hosts + independent Pi node', {
      taskId: remote.id,
      node: executionNode,
      assessment: view.assessments,
    });
  }
  const finalA = await a.api('/v1/snapshot');
  const finalB = await b.api('/v1/snapshot');
  assert(finalA.disclosures.every((p: any) => p.text && p.contentHash && p.recipientIds.length));
  evidence.hosts = [
    { id: a.id, url: a.url },
    { id: b.id, url: b.url },
  ];
  evidence.nodes = nodes;
  evidence.final = { a: finalA, b: finalB };
  evidence.finishedAt = new Date().toISOString();
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.error = error instanceof Error ? error.stack : String(error);
  console.error(evidence.error);
  process.exitCode = 1;
} finally {
  for (const child of processes) child.kill();
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(`Evidence: ${join(root, 'evidence.json')}`);
}
