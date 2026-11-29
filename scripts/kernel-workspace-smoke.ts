import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

if (!process.env.DEEPSEEK_API_KEY)
  throw new Error('Load the real DeepSeek credential before running this smoke');
const root = resolve('.x-agent-next/verification', 'workspace-real-' + Date.now());
const project = join(root, 'office', 'project');
const name = '云帆编辑部';
const token = randomUUID();
const officeToken = randomUUID();
const agentId = 'workspace-' + randomUUID().slice(0, 8);
const office = 'office';
const cases = [
  {
    topic: '银杏诗会',
    path: 'drafts/ginkgo.md',
    marker: 'GINKGO-42',
    instruction: '创作一句关于银杏的现代诗',
  },
  {
    topic: '北桥招聘',
    path: 'drafts/hiring.md',
    marker: 'HIRING-57',
    instruction: '撰写一句招聘面试的邀请语',
  },
];
await mkdir(join(project, 'drafts'), { recursive: true });
await writeFile(join(project, 'drafts', 'unrelated.md'), 'another person wrote this');
await mkdir(join(root, 'host-input'), { recursive: true });
await mkdir(join(root, 'office', 'data'), { recursive: true });
await mkdir(join(root, 'pi-settings'), { recursive: true });
const port = await new Promise<number>((done, reject) => {
  const server = createServer();
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Missing test port');
    server.close(() => done(address.port));
  });
});
const origin = 'http://127.0.0.1:' + port;
const env: NodeJS.ProcessEnv = {
  ...process.env,
  X_AGENT_ID: agentId,
  X_AGENT_OWNER_ID: 'owner',
  X_AGENT_TOKEN: token,
  X_AGENT_HOST_NODE_ID: 'host',
  X_AGENT_HOST: '127.0.0.1',
  X_AGENT_NEXT_PORT: String(port),
  X_AGENT_READ_ROOT: join(root, 'host-input'),
  X_AGENT_NEXT_DATA_DIR: join(root, 'host'),
  X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
  X_AGENT_NEXT_ARTIFACT_ROOT: join(root, 'host', 'artifacts'),
  X_AGENT_MEMORY_URL: 'http://127.0.0.1:9',
  X_AGENT_WORKER_HARNESS: 'pi',
  X_AGENT_PROVIDER: 'deepseek',
  X_AGENT_MODEL: 'deepseek-flash',
  X_AGENT_PI_AGENT_DIR: join(root, 'pi-settings'),
  X_AGENT_DSH_ENABLED: 'false',
  X_AGENT_CLAUDE_ENABLED: 'false',
  X_AGENT_CODEX_ENABLED: 'false',
  X_AGENT_NODE_ID: office,
  X_AGENT_NODE_TOKEN: officeToken,
  X_AGENT_HOST_URL: origin,
  X_AGENT_NODE_DATA_DIR: join(root, 'office', 'data'),
  X_AGENT_NODE_READ_ROOT: join(root, 'office', 'input'),
  X_AGENT_NODE_WRITE_ROOT: join(root, 'office', 'output'),
  X_AGENT_NODE_ROLE: 'both',
  X_AGENT_WORKSPACE_ROOTS: '[]',
  X_AGENT_NODE_WORKSPACE_ROOTS: JSON.stringify([{ path: project, access: 'write' }]),
};
for (const key of [
  'X_AGENT_PI_PROFILES_FILE',
  'X_AGENT_NODE_PI_PROFILES_FILE',
  'X_AGENT_PI_WORKSPACE_DIR',
  'X_AGENT_NODE_PI_WORKSPACE_DIR',
])
  delete env[key];
const children = new Map<string, { process: ChildProcess; log: string }>();
const steps: Record<string, unknown> = {};
const results: string[] = [];
let success = false;
async function save() {
  await writeFile(
    join(root, 'evidence.json'),
    JSON.stringify({ agentId, project, port, success, steps, results }, null, 2),
  );
}
function launch(role: 'host' | 'node') {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', role === 'host' ? 'src/runtime/main.ts' : 'src/runtime/node/main.ts'],
    { cwd: process.cwd(), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const state = { process: child, log: '' };
  children.set(role, state);
  [child.stdout, child.stderr].forEach((stream) =>
    stream?.on('data', (data) => {
      state.log = (state.log + String(data)).slice(-25000);
    }),
  );
  child.on('error', (err) => {
    state.log += String(err);
  });
  return child.pid;
}
async function stop(role: string) {
  const state = children.get(role);
  if (!state) return;
  if (state.process.exitCode === null && state.process.signalCode === null) {
    await new Promise<void>((done) => {
      state.process.once('exit', () => done());
      state.process.kill();
    });
  }
  await writeFile(join(root, role + '-' + state.process.pid + '.log'), state.log);
  children.delete(role);
}
function fetchApi(path: string, body?: unknown) {
  return fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
}
async function json(path: string, body?: unknown) {
  const res = await fetchApi(path, body);
  if (!res.ok) throw Error(path + ' ' + res.status + ' ' + (await res.text()));
  return res.json() as Promise<any>;
}
async function wait<T>(label: string, fn: () => Promise<T | undefined>, ms = 150000): Promise<T> {
  const deadline = Date.now() + ms;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result !== undefined) return result;
    } catch (error) {
      last = String(error);
    }
    for (const [role, state] of children) {
      if (state.process.exitCode !== null || state.process.signalCode !== null)
        throw Error(role + ' exited: ' + state.log.slice(-1000));
    }
    await delay(450);
  }
  throw Error('Timed out: ' + label + ' ' + last);
}
const snapshot = () => json('/v1/snapshot');
const online = () =>
  wait(
    'node online',
    async () =>
      (await snapshot()).nodes.some((node: any) => node.id === office && node.online) ? true : undefined,
    50000,
  );
const health = () => wait('host health', async () => ((await json('/health')).ok ? true : undefined), 50000);
try {
  steps.initialHostPid = launch('host');
  await health();
  await json('/v1/nodes', {
    id: office,
    token: officeToken,
    roles: ['tools', 'harness'],
    resources: ['input', 'artifacts'],
    harnesses: ['pi'],
  });
  steps.initialNodePid = launch('node');
  await online();
  const workspace = await json('/v1/workspaces', {
    nodeId: office,
    name,
    rootPath: await realpath(project),
    access: 'write',
  });
  steps.registered = workspace;
  await save();
  for (const fixture of cases) {
    const prompt =
      '请在「' +
      name +
      '」工作区完成「' +
      fixture.topic +
      '」这项工作：' +
      fixture.instruction +
      '，并在末尾保留校对标记 ' +
      fixture.marker +
      '。请用 Pi 原生 write 工具把你的作品作为工作草稿保存在 ' +
      fixture.path +
      '，供下次接着改。本次只需口头确认，无需发布附件。';
    const threadId = 'new-' + randomUUID();
    const receipt = await json('/v1/messages', { sourceId: randomUUID(), threadId, text: prompt });
    steps['request:' + fixture.topic] = { threadId, prompt, receipt };
    await save();
    const task = await wait('create ' + fixture.topic, async () =>
      (await snapshot()).tasks.find((t: any) => t.goal?.includes(fixture.topic)),
    );
    const detail = await wait('record native writes for ' + fixture.topic, async () => {
      const d = await json('/v1/tasks/' + task.id);
      const b = d.workspaceBindings.find(
        (v: any) => v.confirmed && v.files.some((f: any) => f.path === fixture.path),
      );
      return b && ['completed', 'idle'].includes(d.task.status) ? d : undefined;
    });
    const binding = detail.workspaceBindings.find(
      (v: any) => v.confirmed && v.files.some((f: any) => f.path === fixture.path),
    );
    assert.equal(binding.nodeId, office);
    assert.equal(binding.harness, 'pi');
    assert.equal(binding.workspaceId, workspace.id);
    assert.equal(binding.rootPath, await realpath(project));
    assert.ok(binding.sessionRef);
    assert.deepEqual([...new Set(binding.files.map((f: any) => f.path))], [fixture.path]);
    assert.equal(detail.artifacts.length, 0);
    const bytes = await readFile(join(project, fixture.path));
    assert.ok(bytes.toString().includes(fixture.marker));
    const hash = createHash('sha256').update(bytes).digest('hex');
    assert.equal(binding.files.at(-1).version, hash);
    results.push(task.id);
    steps['completed:' + fixture.topic] = {
      id: task.id,
      title: task.title,
      status: detail.task.status,
      routing: detail.routing,
      binding,
      deliveries: detail.deliveredResults,
      artifacts: detail.artifacts,
      hash,
    };
    await save();
    console.log('Verified remote Pi write for ' + fixture.topic);
  }
  assert.notEqual(results[0], results[1]);
  const prior = await snapshot();
  const priorAssignments = prior.assignments
    .filter((a: any) => results.includes(a.taskId))
    .map((a: any) => a.id)
    .sort();
  await stop('node');
  await stop('host');
  steps.restartedHostPid = launch('host');
  await health();
  const reloaded = await json('/v1/tasks/' + results[0]);
  assert.ok(reloaded.workspaceBindings[0]?.confirmed);
  const contentPath =
    '/v1/workspaces/' +
    encodeURIComponent(workspace.id) +
    '/content?path=' +
    encodeURIComponent(cases[0]!.path);
  const offline = await fetchApi(contentPath);
  const offlineText = await offline.text();
  assert.equal(offline.status, 503);
  steps.offline = { status: offline.status, text: offlineText };
  await save();
  steps.restartedNodePid = launch('node');
  await wait('office workspace channel reconnected', async () =>
    (await json('/v1/workspaces')).some((w: any) => w.id === workspace.id && w.online) ? true : undefined,
  );
  const threadId = 'retrieve-' + randomUUID();
  const prompt = '请把上次「银杏诗会」这项工作留下的、还没有发布的那份草稿取给我下载。';
  const receipt = await json('/v1/messages', { sourceId: randomUUID(), threadId, text: prompt });
  const reply = await wait('private owner file reply', async () =>
    (await snapshot()).workspaceReplies.find((r: any) => r.id === receipt.information.id),
  );
  steps.retrieval = { threadId, prompt, receipt, reply };
  await save();
  assert.equal(reply.file?.path, cases[0]!.path);
  assert.equal(reply.taskId, results[0]);
  assert.equal(reply.file.workspaceId, workspace.id);
  const download = await fetchApi(contentPath + '&version=' + reply.file.version);
  assert.equal(download.status, 200);
  const bytes = Buffer.from(await download.arrayBuffer());
  assert.deepEqual(bytes, await readFile(join(project, cases[0]!.path)));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), reply.file.version);
  const after = await snapshot();
  assert.deepEqual(
    after.assignments
      .filter((a: any) => results.includes(a.taskId))
      .map((a: any) => a.id)
      .sort(),
    priorAssignments,
  );
  assert.ok(!after.tasks.some((t: any) => t.goal === prompt));
  steps.final = {
    bytes: bytes.length,
    sha256: reply.file.version,
    body: bytes.toString(),
    businessTasks: results,
    assignments: priorAssignments,
    coordinator: after.coordinator?.turns?.map((t: any) => ({
      id: t.id,
      kind: t.kind,
      key: t.key,
      state: t.state,
    })),
  };
  success = true;
  console.log(
    'Verified private owner retrieval and byte-exact remote download after both processes restarted',
  );
} catch (error) {
  steps.failure = String(error);
  try {
    const state = await snapshot();
    steps.failureState = {
      nodes: state.nodes,
      workspaceReplies: state.workspaceReplies,
      tasks: state.tasks.map((t: any) => ({ id: t.id, goal: t.goal, status: t.status })),
      feedback: state.feedback,
    };
    await writeFile(join(root, 'failure-snapshot.json'), JSON.stringify(state, null, 2));
  } catch {
    /* Host startup failure has its own process log. */
  }
  process.exitCode = 1;
  console.error(steps.failure);
} finally {
  await Promise.all([...children.keys()].map(stop));
  await save();
  console.log(join(root, 'evidence.json'));
}
