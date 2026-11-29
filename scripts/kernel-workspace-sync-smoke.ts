import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer, request as forward } from 'node:http';
import { connect } from 'node:net';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

interface SyncView {
  workspaceId: string;
  enabled: boolean;
  writerNodeId: string;
  rootPath: string;
  epoch: number;
  revision: number;
  handoff?: { id: string; targetNodeId: string; sourceNodeId: string; state?: string };
  nodes: Array<{ nodeId: string; state: string; revision: number; rootPath?: string; message?: string }>;
}

const root = resolve('.x-agent-next/verification', 'workspace-sync-real-' + Date.now());
const officeProject = join(root, 'office', 'project');
const ownerToken = randomUUID();
const agentId = 'sync-smoke-' + randomUUID();
const devices = ['office', 'laptop', 'cloud'] as const;
type Device = (typeof devices)[number];
const deviceTokens = new Map(devices.map((device) => [device, randomUUID()]));
const steps: Array<{ at: string; name: string; result: unknown }> = [];
const network: Array<{ node: string; method: string; hash: string; status: number; size: number }> = [];
const metadata: Array<{ node: string; kind: 'poll' | 'manifest' | 'commit'; bytes: number; full?: boolean }> =
  [];
const children = new Map<string, { child: ChildProcess; log: string }>();
let passed = false;
let failure: string | undefined;
await mkdir(officeProject, { recursive: true });
async function record(name: string, result: unknown) {
  steps.push({ at: new Date().toISOString(), name, result });
  console.log(name);
  await save();
}
async function save() {
  await writeFile(
    join(root, 'evidence.json'),
    JSON.stringify({ agentId, passed, failure, steps, network, metadata }, null, 2),
  );
}
async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>((done, reject) => server.close((error) => (error ? reject(error) : done())));
  return address.port;
}
const port = await unusedPort();
const host = 'http://127.0.0.1:' + port;
// Keep the production endpoints intact and record successful blob transfers without persisting credentials.
const proxy = createServer((incoming, outgoing) => {
  const path = incoming.url ?? '/';
  const transfer = /^\/v1\/nodes\/([^/]+)\/workspace-sync\/[^/]+\/blobs\/([a-f0-9]{64})\?/.exec(path);
  const syncRequest = /^\/v1\/nodes\/([^/]+)\/workspace-sync(?:\/[^/]+\/(manifest|commit))?(?:\?|$)/.exec(
    path,
  );
  if (syncRequest?.[2] === 'commit') {
    const pieces: Buffer[] = [];
    incoming.on('data', (part) => pieces.push(Buffer.from(part)));
    incoming.on('end', () => {
      const bytes = Buffer.concat(pieces);
      metadata.push({
        node: syncRequest[1],
        kind: 'commit',
        bytes: bytes.length,
        full: Object.hasOwn(JSON.parse(bytes.toString()), 'manifest'),
      });
    });
  }
  const upstream = forward(
    new URL(path, host),
    { method: incoming.method, headers: incoming.headers },
    (response) => {
      if (syncRequest && incoming.method === 'GET' && response.statusCode === 200) {
        const pieces: Buffer[] = [];
        response.on('data', (part) => pieces.push(Buffer.from(part)));
        response.on('end', () => {
          const bytes = Buffer.concat(pieces);
          if (syncRequest[2] === 'manifest')
            metadata.push({ node: syncRequest[1], kind: 'manifest', bytes: bytes.length });
          else {
            const { assignments } = JSON.parse(bytes.toString()) as { assignments: object[] };
            metadata.push({
              node: syncRequest[1],
              kind: 'poll',
              bytes: bytes.length,
              full: assignments.some((item) => Object.hasOwn(item, 'manifest')),
            });
          }
        });
      }
      if (transfer) {
        const length =
          incoming.method === 'PUT' ? incoming.headers['content-length'] : response.headers['content-length'];
        network.push({
          node: transfer[1],
          method: incoming.method!,
          hash: transfer[2],
          status: response.statusCode ?? 500,
          size: Number(length ?? 0),
        });
      }
      outgoing.writeHead(response.statusCode ?? 500, response.headers);
      response.pipe(outgoing);
    },
  );
  upstream.on('error', () => {
    if (!outgoing.headersSent) outgoing.writeHead(502);
    outgoing.end();
  });
  incoming.pipe(upstream);
});
// Device commands use a WebSocket on the same origin as the measured file transfers.
proxy.on('upgrade', (request, client, head) => {
  const upstream = connect(port, '127.0.0.1', () => {
    const lines = [`${request.method} ${request.url} HTTP/${request.httpVersion}`];
    for (let i = 0; i < request.rawHeaders.length; i += 2)
      lines.push(request.rawHeaders[i] + ': ' + request.rawHeaders[i + 1]);
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head.length) upstream.write(head);
    client.pipe(upstream).pipe(client);
  });
  const close = () => { client.destroy(); upstream.destroy(); };
  client.on('error', close).on('close', close);
  upstream.on('error', close).on('close', close);
});
await new Promise<void>((done, reject) => proxy.once('error', reject).listen(0, '127.0.0.1', done));
const proxyAddress = proxy.address();
assert.ok(proxyAddress && typeof proxyAddress === 'object');
const nodeOrigin = 'http://127.0.0.1:' + proxyAddress.port;
const env: NodeJS.ProcessEnv = {
  ...process.env,
  X_AGENT_ID: agentId,
  X_AGENT_OWNER_ID: 'owner',
  X_AGENT_TOKEN: ownerToken,
  X_AGENT_HOST_NODE_ID: 'host',
  X_AGENT_NEXT_PORT: String(port),
  X_AGENT_HOST: '127.0.0.1',
  X_AGENT_NEXT_DATA_DIR: join(root, 'host'),
  X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
  X_AGENT_NEXT_ARTIFACT_ROOT: join(root, 'host', 'artifacts'),
  X_AGENT_READ_ROOT: join(root, 'inbox'),
  X_AGENT_WORKSPACE_ROOTS: '[]',
  X_AGENT_WORKSPACE_SYNC_INTERVAL_MS: '500',
  X_AGENT_MEMORY_URL: 'http://127.0.0.1:9',
  X_AGENT_PROVIDER: 'offline-workspace-smoke',
  X_AGENT_MODEL: 'offline-workspace-smoke',
  X_AGENT_CODEX_ENABLED: 'false',
  X_AGENT_CLAUDE_ENABLED: 'false',
  X_AGENT_DSH_ENABLED: 'false',
  X_AGENT_PI_AGENT_DIR: join(root, 'settings'),
};
for (const key of [
  'X_AGENT_PI_PROFILES_FILE',
  'X_AGENT_NODE_PI_PROFILES_FILE',
  'X_AGENT_PI_WORKSPACE_DIR',
  'X_AGENT_NODE_PI_WORKSPACE_DIR',
])
  delete env[key];
await mkdir(env.X_AGENT_READ_ROOT!, { recursive: true });

async function launch(role: 'host' | Device) {
  let processEnv = env;
  if (role !== 'host') {
    const directory = join(root, role, 'data');
    await mkdir(directory, { recursive: true });
    processEnv = {
      ...env,
      X_AGENT_HOST_URL: nodeOrigin,
      X_AGENT_NODE_ID: role,
      X_AGENT_NODE_TOKEN: deviceTokens.get(role)!,
      X_AGENT_NODE_DATA_DIR: directory,
      X_AGENT_NODE_ROLE: 'tools',
      X_AGENT_NODE_READ_ROOT: join(root, role, 'input'),
      X_AGENT_NODE_WRITE_ROOT: join(root, role, 'output'),
      X_AGENT_NODE_CODEX_ENABLED: 'false',
      X_AGENT_NODE_CLAUDE_ENABLED: 'false',
      X_AGENT_NODE_DSH_ENABLED: 'false',
      X_AGENT_NODE_WORKSPACE_ROOTS: JSON.stringify(
        role === 'office' ? [{ path: officeProject, access: 'write' }] : [],
      ),
    };
  }
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', role === 'host' ? 'src/runtime/main.ts' : 'src/runtime/node/main.ts'],
    { cwd: process.cwd(), env: processEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const entry = { child, log: '' };
  children.set(role, entry);
  for (const stream of [child.stdout, child.stderr])
    stream?.on('data', (chunk) => {
      entry.log = (entry.log + String(chunk)).slice(-120000);
    });
  child.on('error', (error) => {
    entry.log += String(error);
  });
  return child.pid;
}
async function stop(role: 'host' | Device) {
  const entry = children.get(role);
  if (!entry) return;
  if (entry.child.exitCode === null && entry.child.signalCode === null)
    await new Promise<void>((done) => {
      entry.child.once('exit', () => done());
      entry.child.kill('SIGKILL');
    });
  await writeFile(join(root, role + '-' + entry.child.pid + '.log'), entry.log);
  children.delete(role);
}
async function response(path: string, body?: unknown) {
  return fetch(host + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: 'Bearer ' + ownerToken,
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
  });
}
async function json<T>(path: string, body?: unknown): Promise<T> {
  const result = await response(path, body);
  if (!result.ok) throw Error(path + ' returned ' + result.status + ' ' + (await result.text()));
  return result.json() as Promise<T>;
}
async function wait<T>(label: string, check: () => Promise<T | undefined>, ms = 120000): Promise<T> {
  const deadline = Date.now() + ms;
  let detail = '';
  while (Date.now() < deadline) {
    for (const [role, entry] of children)
      if (entry.child.exitCode !== null || entry.child.signalCode !== null)
        throw Error(role + ' exited: ' + entry.log.slice(-550));
    try {
      const result = await check();
      if (result !== undefined) return result;
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    await delay(350);
  }
  throw Error(label + ' timed out ' + detail);
}
const healthy = () =>
  wait('Host health', async () => ((await json<{ ok: boolean }>('/health')).ok ? true : undefined), 45000);
async function online(nodeId: Device, expected: boolean) {
  await wait(nodeId + ' online=' + expected, async () => {
    const { nodes } = await json<{ nodes: { id: string; online: boolean }[] }>('/v1/snapshot');
    return nodes.find((node) => node.id === nodeId)?.online === expected ? true : undefined;
  });
}
function assertedRoot(candidate: string) {
  assert.ok(isAbsolute(candidate));
  const from = relative(root, candidate);
  assert.ok(
    from && !isAbsolute(from) && from !== '..' && !from.startsWith('..' + sep),
    'unexpected replica root ' + candidate,
  );
  return candidate;
}
const hash = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const chunkBytes = 8 * 1024 * 1024;
const binary = Buffer.alloc(4 * chunkBytes + 31, 0xd3);
const previousBinaryHash = hash(binary);
const officeDraft = 'original office draft';
const laptopDraft = 'approved laptop follow-up';
const cloudDraft = 'cloud edit after confirmed takeover';
const privateFixture = 'DUMMY_SMOKE_TOKEN=not-a-secret';
let sync = '';

try {
  for (const path of ['materials', 'empty', '.git', 'node_modules/demo'])
    await mkdir(join(officeProject, path), { recursive: true });
  await writeFile(join(officeProject, 'materials', 'record.bin'), binary);
  await writeFile(join(officeProject, 'old.md'), officeDraft);
  await writeFile(join(officeProject, 'removed.md'), 'obsolete');
  await writeFile(join(officeProject, '.git', 'config'), 'test repository configuration');
  await writeFile(join(officeProject, '.env'), privateFixture);
  await writeFile(join(officeProject, 'node_modules/demo', 'index.js'), 'module.exports = 42');
  await Promise.all(
    Array.from({ length: 64 }, (_, index) =>
      writeFile(join(officeProject, 'node_modules/demo', 'fixture-' + index + '.js'), 'module.exports = 42'),
    ),
  );
  await launch('host');
  await healthy();
  for (const device of devices) {
    await json('/v1/nodes', {
      id: device,
      token: deviceTokens.get(device),
      roles: ['tools'],
      resources: ['input', 'artifacts'],
      harnesses: [],
    });
    await launch(device);
  }
  for (const device of devices) await online(device, true);
  await record(
    'four independent production processes',
    Object.fromEntries([...children].map(([name, entry]) => [name, entry.child.pid])),
  );
  const workspace = await wait('register project on office device', () =>
    json<{ id: string }>('/v1/workspaces', {
      name: '同步验证项目',
      nodeId: 'office',
      rootPath: officeProject,
      access: 'write',
    }),
  );
  sync = '/v1/workspaces/' + workspace.id + '/sync';
  const status = () => json<SyncView>(sync);
  const bytes = async (revision: number, path: string) => {
    const result = await response(
      sync + '/content?' + new URLSearchParams({ revision: String(revision), path }),
    );
    if (!result.ok) throw Error(path + ' download ' + result.status + ' ' + (await result.text()));
    return Buffer.from(await result.arrayBuffer());
  };
  await json(sync, { enabled: true });
  const first = await wait('first complete cloud snapshot', async () => {
    const state = await status();
    if (!state.revision) return;
    assert.equal(hash(await bytes(state.revision, 'materials/record.bin')), previousBinaryHash);
    for (const path of ['.env', '.git/config', 'node_modules/demo/index.js', 'old.md', 'removed.md'])
      assert.deepEqual(await bytes(state.revision, path), await readFile(join(officeProject, path)));
    return state;
  });
  await record(
    'first published version includes ordinary hidden files, installed dependencies and large binary',
    {
      workspaceId: workspace.id,
      revision: first.revision,
      writer: first.writerNodeId,
      binaryBytes: binary.length,
      binarySha256: previousBinaryHash,
    },
  );
  const initialManifestTraffic = metadata.length;
  const idle = await wait('unchanged workspace exchanges only compact version summaries', async () => {
    const interval = metadata.slice(initialManifestTraffic).filter((item) => item.node === 'office');
    return interval.filter((item) => item.kind === 'poll').length >= 3 ? interval : undefined;
  });
  assert.ok(idle.every((item) => item.kind === 'poll' && item.full === false));
  await record('idle device polled three times with no manifest download, upload or repeated commit', idle);
  const transferStart = network.length;
  const metadataStart = metadata.length;
  await rename(join(officeProject, 'old.md'), join(officeProject, 'renamed.md'));
  await unlink(join(officeProject, 'removed.md'));
  const editOffset = chunkBytes + 9;
  binary[editOffset] = 0x58;
  const handle = await open(join(officeProject, 'materials', 'record.bin'), 'r+');
  try {
    await handle.write(binary.subarray(editOffset, editOffset + 1), 0, 1, editOffset);
  } finally {
    await handle.close();
  }
  const newBinaryHash = hash(binary);
  const delta = await wait('native rename, delete and single byte edit visible in cloud', async () => {
    const state = await status();
    if (state.revision <= first.revision) return;
    assert.equal((await bytes(state.revision, 'renamed.md')).toString(), officeDraft);
    assert.equal(hash(await bytes(state.revision, 'materials/record.bin')), newBinaryHash);
    const missing = await response(
      sync + '/content?' + new URLSearchParams({ revision: String(state.revision), path: 'removed.md' }),
    );
    assert.equal(missing.status, 404);
    return state;
  });
  assert.equal(hash(await bytes(first.revision, 'materials/record.bin')), previousBinaryHash);
  assert.equal((await bytes(first.revision, 'old.md')).toString(), officeDraft);
  const uploads = network
    .slice(transferStart)
    .filter(
      (transfer) =>
        transfer.node === 'office' &&
        transfer.method === 'PUT' &&
        transfer.status >= 200 &&
        transfer.status < 300,
    );
  assert.deepEqual(
    uploads.map((item) => item.hash),
    [hash(binary.subarray(chunkBytes, 2 * chunkBytes))],
  );
  assert.equal(uploads[0].size, chunkBytes);
  const deltaCommits = metadata
    .slice(metadataStart)
    .filter((item) => item.node === 'office' && item.kind === 'commit');
  assert.ok(deltaCommits.length && deltaCommits.every((item) => item.full === false));
  await record('native changes generated one new data block; old published bytes remain readable', {
    revision: delta.revision,
    binarySha256: newBinaryHash,
    uploadedBytes: uploads[0].size,
    totalBytes: binary.length,
    metadataChanges: deltaCommits,
  });
  await json(sync + '/handoff', { targetNodeId: 'laptop' });
  async function readyWriter(device: Device, minEpoch: number) {
    return wait('materialized writer ' + device, async () => {
      const state = await status();
      if (state.writerNodeId !== device || state.epoch <= minEpoch || state.handoff || !state.rootPath)
        return;
      const path = assertedRoot(state.rootPath);
      assert.equal(hash(await readFile(join(path, 'materials', 'record.bin'))), newBinaryHash);
      assert.deepEqual(await readFile(join(path, '.env')), Buffer.from(privateFixture));
      await access(join(path, 'empty'));
      await assert.rejects(access(join(path, 'removed.md')), { code: 'ENOENT' });
      return { state, path };
    });
  }
  const laptop = await readyWriter('laptop', first.epoch);
  assert.equal((await readFile(join(laptop.path, 'renamed.md'))).toString(), officeDraft);
  const sharedDependencyHash = hash('module.exports = 42');
  const downloads = network.filter(
    (entry) =>
      entry.node === 'laptop' &&
      entry.method === 'GET' &&
      entry.hash === sharedDependencyHash &&
      entry.status === 200,
  );
  assert.equal(downloads.length, 1);
  assert.equal(
    (await readFile(join(laptop.path, 'node_modules/demo/fixture-63.js'))).toString(),
    'module.exports = 42',
  );
  await record('online office to laptop handoff verified before target writes', {
    epoch: laptop.state.epoch,
    revision: laptop.state.revision,
    path: laptop.path,
    sharedDependencyFiles: 65,
    sharedDependencyDownloads: downloads.length,
  });
  await writeFile(join(laptop.path, 'renamed.md'), laptopDraft);
  const fromLaptop = await wait('laptop edit published', async () => {
    const state = await status();
    if (state.revision <= laptop.state.revision) return;
    return (await bytes(state.revision, 'renamed.md')).toString() === laptopDraft ? state : undefined;
  });
  await stop('laptop');
  await writeFile(join(laptop.path, 'renamed.md'), 'unsynced edit made after process exit');
  await online('laptop', false);
  await json(sync + '/handoff', { targetNodeId: 'cloud' });
  const awaiting = await wait('owner choice recorded for offline laptop', async () => {
    const state = await status();
    return state.writerNodeId === 'laptop' && state.handoff?.id && state.handoff.targetNodeId === 'cloud'
      ? state
      : undefined;
  });
  await stop('host');
  await launch('host');
  await healthy();
  const restored = await status();
  assert.equal(restored.writerNodeId, 'laptop');
  assert.equal(restored.handoff?.id, awaiting.handoff!.id);
  assert.equal((await bytes(fromLaptop.revision, 'renamed.md')).toString(), laptopDraft);
  const staleVersion = await response(sync + '/use-version', {
    handoffId: awaiting.handoff!.id,
    revision: first.revision,
  });
  assert.equal(staleVersion.status, 409);
  assert.equal((await status()).writerNodeId, 'laptop');
  await record(
    'offline transfer and pinned cloud bytes survive Host restart; outdated owner choice rejected',
    {
      handoffId: awaiting.handoff!.id,
      revision: fromLaptop.revision,
      writer: restored.writerNodeId,
      staleVersionStatus: staleVersion.status,
    },
  );
  await json(sync + '/use-version', { handoffId: awaiting.handoff!.id, revision: fromLaptop.revision });
  const cloud = await readyWriter('cloud', laptop.state.epoch);
  assert.equal((await readFile(join(cloud.path, 'renamed.md'))).toString(), laptopDraft);
  await writeFile(join(cloud.path, 'renamed.md'), cloudDraft);
  const cloudHead = await wait('cloud edit published', async () => {
    const state = await status();
    return state.revision > fromLaptop.revision &&
      (await bytes(state.revision, 'renamed.md')).toString() === cloudDraft
      ? state
      : undefined;
  });
  await launch('laptop');
  await online('laptop', true);
  assert.equal(
    (await readFile(join(laptop.path, 'renamed.md'))).toString(),
    'unsynced edit made after process exit',
  );
  await json(sync + '/handoff', { targetNodeId: 'laptop' });
  const conflict = await wait('returning former writer reports preserved offline divergence', async () => {
    const state = await status();
    const returned = state.nodes.find((node) => node.nodeId === 'laptop' && node.state === 'conflict');
    return returned ? { state, returned } : undefined;
  });
  assert.equal(conflict.state.writerNodeId, 'cloud');
  assert.equal(
    (await readFile(join(laptop.path, 'renamed.md'))).toString(),
    'unsynced edit made after process exit',
  );
  assert.equal((await bytes(conflict.state.revision, 'renamed.md')).toString(), cloudDraft);
  const afterCancel = await json<SyncView>(sync + '/cancel', { handoffId: conflict.state.handoff!.id });
  assert.ok(!afterCancel.handoff);
  assert.equal(afterCancel.writerNodeId, 'cloud');
  await record(
    'owner selected an exact version; cloud continued and old device preserved its divergent copy',
    {
      writer: conflict.state.writerNodeId,
      revision: cloudHead.revision,
      epoch: cloudHead.epoch,
      oldDevice: conflict.returned,
      cancelledHandoff: conflict.state.handoff!.id,
    },
  );
  const paused = await json<SyncView>(sync, { enabled: false });
  assert.equal(paused.enabled, false);
  await writeFile(join(cloud.path, 'renamed.md'), 'edit made while cloud synchronization was paused');
  assert.equal((await bytes(paused.revision, 'renamed.md')).toString(), cloudDraft);
  await json(sync, { enabled: true });
  const resumed = await wait(
    'same device publishes changes made while synchronization was paused',
    async () => {
      const state = await status();
      if (state.revision <= paused.revision) return;
      return (await bytes(state.revision, 'renamed.md')).toString() ===
        'edit made while cloud synchronization was paused'
        ? state
        : undefined;
    },
  );
  assert.equal(resumed.writerNodeId, 'cloud');
  await record('resume published the same device’s offline edits after its write permission was renewed', {
    pausedRevision: paused.revision,
    revision: resumed.revision,
    writer: resumed.writerNodeId,
    epoch: resumed.epoch,
  });
  passed = true;
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
  console.error(failure);
  if (sync) {
    try {
      steps.push({ at: new Date().toISOString(), name: 'failure status', result: await json(sync) });
    } catch {}
  }
  process.exitCode = 1;
} finally {
  await Promise.all(devices.map(stop));
  await stop('host');
  proxy.closeAllConnections();
  await new Promise<void>((done) => proxy.close(() => done()));
  await save();
  console.log('Workspace sync evidence ' + join(root, 'evidence.json'));
}
