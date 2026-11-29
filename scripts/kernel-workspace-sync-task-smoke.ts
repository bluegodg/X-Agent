import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

if (!process.env.DEEPSEEK_API_KEY)
  throw new Error('Real DeepSeek credentials are required for Router and Pi');
const root = resolve(
  process.env.X_AGENT_VERIFICATION_ROOT ?? '.x-agent-next/verification',
  'workspace-sync-real-task-' + Date.now(),
);
const officeProject = join(root, 'office-project');
await mkdir(officeProject, { recursive: true });
const server = createServer();
const port = await new Promise<number>((done, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    server.close(() => done(address.port));
  });
});
const token = randomUUID();
const origin = 'http://127.0.0.1:' + port;
const agentId = 'sync-task-' + randomUUID().slice(0, 8);
const env: NodeJS.ProcessEnv = {
  ...process.env,
  X_AGENT_ID: agentId,
  X_AGENT_OWNER_ID: 'owner',
  X_AGENT_TOKEN: token,
  X_AGENT_HOST_NODE_ID: 'host',
  X_AGENT_HOST: '127.0.0.1',
  X_AGENT_NEXT_PORT: String(port),
  X_AGENT_HOST_URL: origin,
  X_AGENT_NEXT_DATA_DIR: join(root, 'host'),
  X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
  X_AGENT_NEXT_ARTIFACT_ROOT: join(root, 'host', 'artifacts'),
  X_AGENT_READ_ROOT: join(root, 'host-input'),
  X_AGENT_MEMORY_URL: 'http://127.0.0.1:9',
  X_AGENT_WORKER_HARNESS: 'pi',
  X_AGENT_PROVIDER: 'deepseek',
  X_AGENT_MODEL: 'deepseek-flash',
  X_AGENT_CONCURRENCY: '4',
  X_AGENT_PI_AGENT_DIR: join(root, 'pi-settings'),
  X_AGENT_DSH_ENABLED: 'false',
  X_AGENT_CLAUDE_ENABLED: 'false',
  X_AGENT_CODEX_ENABLED: 'false',
  X_AGENT_WORKSPACE_ROOTS: '[]',
};
for (const key of [
  'X_AGENT_PI_PROFILES_FILE',
  'X_AGENT_NODE_PI_PROFILES_FILE',
  'X_AGENT_PI_WORKSPACE_DIR',
  'X_AGENT_NODE_PI_WORKSPACE_DIR',
])
  delete env[key];
await Promise.all(['host-input', 'pi-settings'].map((dir) => mkdir(join(root, dir), { recursive: true })));
const children = new Map<string, { child: ChildProcess; log: string }>();
function start(id: string, overrides: NodeJS.ProcessEnv = {}) {
  const entry = id === 'host' ? 'src/runtime/main.ts' : 'src/runtime/node/main.ts';
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    env: { ...env, ...overrides },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const state = { child, log: '' };
  children.set(id, state);
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      state.log = (state.log + String(chunk)).slice(-100000);
    });
  console.log('Started', id, child.pid);
}
async function api(path: string, body?: unknown): Promise<any> {
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) throw new Error(path + ' ' + response.status + ' ' + (await response.text()));
  return response.json();
}
async function until<T>(description: string, read: () => Promise<T | undefined>, ms = 160000): Promise<T> {
  const deadline = Date.now() + ms;
  let last = '';
  while (Date.now() < deadline) {
    for (const [id, state] of children)
      if (state.child.exitCode !== null) throw new Error(id + ' exited: ' + state.log.slice(-1500));
    try {
      const found = await read();
      if (found !== undefined) return found;
    } catch (error) {
      last = String(error);
    }
    await delay(500);
  }
  throw new Error('Timed out: ' + description + ' ' + last);
}
const evidence: Record<string, unknown> = { agentId, port };
let taskPath: string | undefined;
try {
  start('host');
  await until('host', async () => ((await api('/health')).ok ? true : undefined));
  for (const id of ['office', 'laptop']) {
    const nodeToken = randomUUID();
    await api('/v1/nodes', {
      id,
      token: nodeToken,
      roles: ['harness', 'tools'],
      harnesses: ['pi'],
      resources: ['input', 'artifacts'],
    });
    start(id, {
      X_AGENT_NODE_ID: id,
      X_AGENT_NODE_TOKEN: nodeToken,
      X_AGENT_NODE_ROLE: 'both',
      X_AGENT_NODE_DATA_DIR: join(root, id, 'data'),
      X_AGENT_NODE_READ_ROOT: join(root, id, 'inputs'),
      X_AGENT_NODE_WRITE_ROOT: join(root, id, 'artifacts'),
      X_AGENT_NODE_WORKSPACE_ROOTS: JSON.stringify(
        id === 'office' ? [{ path: officeProject, access: 'write' }] : [],
      ),
    });
  }
  await until('both remote execution nodes', async () => {
    const { nodes } = await api('/v1/snapshot');
    return ['office', 'laptop'].every((id) => nodes.some((n: any) => n.id === id && n.online))
      ? true
      : undefined;
  });
  const workspace = await api('/v1/workspaces', {
    name: '云帆编辑部',
    nodeId: 'office',
    rootPath: await realpath(officeProject),
    access: 'write',
  });
  const syncPath = '/v1/workspaces/' + workspace.id + '/sync';
  const threadId = 'editor-' + randomUUID();
  const request =
    '请在「云帆编辑部」工作区为编辑部撰写一句给新作者的中文欢迎词。请把作品写入当前目录的 welcome.md 作为未发布的草稿，此次只需要告诉我已保存。';
  evidence.request = await api('/v1/messages', { sourceId: randomUUID(), threadId, text: request });
  const task = await until('Router creates and assigns the task', async () =>
    (await api('/v1/snapshot')).tasks.find((item: any) => item.goal === request),
  );
  taskPath = '/v1/tasks/' + task.id;
  const first = await until('office Pi writes source draft and closes its business turn', async () => {
    const detail = await api(taskPath!);
    return ['completed', 'idle'].includes(detail.task.status) &&
      detail.workspaceBindings.some(
        (binding: any) =>
          binding.nodeId === 'office' &&
          binding.confirmed &&
          binding.files.some((file: any) => file.path === 'welcome.md'),
      )
      ? detail
      : undefined;
  });
  const draft = await readFile(join(officeProject, 'welcome.md'));
  assert.ok(draft.length);
  const tokenFromFile = 'EDITOR-' + randomUUID();
  await writeFile(join(officeProject, 'editor-note.txt'), tokenFromFile);
  const writeKey = randomUUID();
  const ownerWrite = (id: string) =>
    fetch(origin + '/v1/workspaces/' + workspace.id + '/content?path=owner-check.txt', {
      method: 'PUT',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/octet-stream',
        'idempotency-key': id,
      },
      body: 'owner upload',
    });
  const uploaded = await ownerWrite(writeKey);
  assert.equal(uploaded.status, 200);
  const originalReceipt = await uploaded.json();
  await writeFile(join(officeProject, 'owner-check.txt'), 'edited after upload');
  const unpublishedHash = createHash('sha256').update(tokenFromFile).digest('hex');
  assert.ok(!first.artifacts.some((artifact: any) => artifact.contentHash === unpublishedHash));
  const firstBinding = first.workspaceBindings.find((binding: any) => binding.confirmed);
  evidence.first = {
    taskId: task.id,
    workerId: task.workerId,
    binding: firstBinding,
    deliveries: first.deliveredResults,
    sourceArtifacts: first.artifacts.map((artifact: any) => ({
      name: artifact.name,
      contentHash: artifact.contentHash,
    })),
    unpublishedEditorNoteHash: unpublishedHash,
    draftHash: createHash('sha256').update(draft).digest('hex'),
  };
  await until('workspace automatically starts synchronizing', async () => {
    const state = await api(syncPath);
    return state.enabled ? state : undefined;
  });
  evidence.migration = await api(taskPath + '/migrate', { nodeId: 'laptop' });
  const handoff = await until('final source scan and target verification', async () => {
    const state = await api(syncPath);
    return state.writerNodeId === 'laptop' && state.revision > 0 && state.rootPath ? state : undefined;
  });
  const target = await realpath(handoff.rootPath);
  assert.notEqual(target, await realpath(officeProject));
  assert.deepEqual(await readFile(join(target, 'welcome.md')), draft);
  assert.equal(await readFile(join(target, 'editor-note.txt'), 'utf8'), tokenFromFile);
  assert.equal(await readFile(join(target, 'owner-check.txt'), 'utf8'), 'edited after upload');
  const replay = await ownerWrite(writeKey);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), originalReceipt);
  const clobber = await ownerWrite(randomUUID());
  assert.equal(clobber.status, 409);
  const actualBytes = await readFile(join(target, 'owner-check.txt'), 'utf8');
  assert.equal(actualBytes, 'edited after upload');
  evidence.ownerWrites = {
    originalReceipt,
    replay: replay.status,
    createConflict: clobber.status,
    actualBytes,
  };
  evidence.handoff = handoff;
  const afterMove = await api(taskPath);
  assert.equal(afterMove.task.status, first.task.status);
  assert.equal(afterMove.workspaceBindings.length, first.workspaceBindings.length);
  evidence.followup = await api(taskPath + '/input', {
    threadId,
    text: '接着刚才的工作，请撰写一份新版欢迎词，保留 welcome.md 中原有的欢迎语，另起一行附上 editor-note.txt 的完整校对代号。请把新版写在 final.md，并将代号和欢迎词回复给我。',
  });
  const final = await until('same task delivers the undisclosed token read by laptop Pi', async () => {
    const detail = await api(taskPath!);
    const binding = detail.workspaceBindings.find(
      (binding: any) => binding.nodeId === 'laptop' && binding.confirmed,
    );
    return binding &&
      detail.deliveredResults.some(
        (result: any) =>
          result.assignmentId === binding.assignmentId &&
          result.ownerVisible &&
          result.deliveryState === 'acknowledged' &&
          result.text?.includes(tokenFromFile),
      )
      ? detail
      : undefined;
  });
  const second = final.workspaceBindings.find((binding: any) => binding.nodeId === 'laptop');
  assert.equal(second.workspaceId, workspace.id);
  assert.equal(second.rootPath, target);
  assert.ok(second.sessionRef);
  assert.ok((await readFile(join(target, 'final.md'), 'utf8')).includes(tokenFromFile));
  assert.notEqual(second.assignmentId, firstBinding.assignmentId);
  assert.equal(final.task.workerId, task.workerId);
  assert.equal(final.task.id, task.id);
  evidence.final = {
    taskId: task.id,
    workerId: final.task.workerId,
    tokenFromFile,
    bindings: final.workspaceBindings,
    deliveries: final.deliveredResults,
  };
  evidence.coordinator = (await api('/v1/snapshot')).coordinator?.turns?.map((turn: any) => ({
    id: turn.id,
    kind: turn.kind,
    state: turn.state,
  }));
  evidence.passed = true;
} catch (error) {
  process.exitCode = 1;
  evidence.error = String(error);
  console.error(error);
  try {
    if (taskPath) evidence.task = await api(taskPath);
    evidence.snapshot = await api('/v1/snapshot');
  } catch {}
} finally {
  await Promise.all(
    [...children].map(async ([id, { child, log }]) => {
      if (child.exitCode === null && child.signalCode === null)
        await new Promise<void>((done) => {
          child.once('exit', () => done());
          child.kill();
        });
      await writeFile(join(root, id + '.log'), log);
    }),
  );
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log('Evidence', join(root, 'evidence.json'));
}
