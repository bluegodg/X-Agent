import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { it, expect } from 'vitest';
import type { Workspace } from '../../src/kernel/workspaces/index.js';
import { attachRuntimeNodeControl } from '../../src/runtime/http.js';
import { WorkspaceNodeBroker } from '../../src/runtime/workspace-node.js';
import { registerWorkspaceNodeRoutes } from '../../src/runtime/workspace-node-http.js';
import { WorkspaceDeviceFiles } from '../../src/runtime/workspace-node-files.js';
import { WorkspaceMutationJournal } from '../../src/runtime/workspace-mutation-journal.js';

it('keeps an unconfirmed logical write on its original device and reuses its receipt after migration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xagent-workspace-route-'));
  let journal = new WorkspaceMutationJournal(directory);
  try {
    const source: Workspace = {
      id: 'editor',
      name: 'Editorial',
      kind: 'registered',
      access: 'write',
      nodeId: 'office',
      rootPath: '/office/files',
      createdAt: new Date().toISOString(),
    };
    const target = { ...source, nodeId: 'laptop', rootPath: '/laptop/files' };
    const action = { kind: 'write' as const, path: 'note.txt', data: 'YQ==' };
    const receipt = {
      kind: 'write' as const,
      path: 'note.txt',
      bytes: 1,
      version: createHash('sha256').update('a').digest('hex'),
    };
    const unknown = Object.assign(new Error('write receipt lost'), {
      code: 'WORKSPACE_WRITE_UNCONFIRMED',
      statusCode: 503,
    });
    await expect(
      journal.route(source, action, 'write-1', async () => {
        throw unknown;
      }),
    ).rejects.toThrow('receipt lost');
    journal.close();
    journal = new WorkspaceMutationJournal(directory);
    expect(journal.hasPendingRoute(source.id)).toBe(true);
    let targetWrites = 0;
    const newDeviceWrite = async () => {
      targetWrites++;
      return receipt;
    };
    await expect(journal.route(target, action, 'write-1', newDeviceWrite)).rejects.toMatchObject({
      code: 'WORKSPACE_WRITE_UNCONFIRMED',
    });
    expect(await journal.route(source, action, 'write-1', async () => receipt)).toEqual(receipt);
    expect(journal.hasPendingRoute(source.id)).toBe(false);
    expect(await journal.route(target, action, 'write-1', newDeviceWrite)).toEqual(receipt);
    await expect(
      journal.route(target, { ...action, data: 'Yg==' }, 'write-1', newDeviceWrite),
    ).rejects.toMatchObject({ code: 'WORKSPACE_OPERATION_CONFLICT' });
    expect(targetWrites).toBe(0);
    await expect(
      journal.route(target, action, 'write-2', async () => {
        throw Object.assign(new Error('offline before offer'), {
          statusCode: 503,
          code: 'WORKSPACE_NODE_OFFLINE',
        });
      }),
    ).rejects.toThrow('offline before offer');
    expect(journal.hasPendingRoute(source.id)).toBe(false);
  } finally {
    journal.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('an independent tools node serves private workspaces without an Assignment and reconciles lost write receipts across restarts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xagent-workspace-node-'));
  const root = join(directory, 'project'),
    readonly = join(root, 'readonly');
  await mkdir(readonly, { recursive: true });
  await writeFile(join(root, 'unpublished.bin'), Buffer.from([0xff, 0, 2, 0xfa]));
  const broker = new WorkspaceNodeBroker(12000, 3500);
  const server = Fastify();
  const nodeId = 'office',
    token = randomUUID();
  let loseReceipt = false;
  let binaryRequests = 0;
  server.addHook('onRequest', async (request, reply) => {
    if (request.url.endsWith('/bytes')) binaryRequests++;
    if (loseReceipt && request.url.endsWith('/result')) {
      loseReceipt = false;
      // The file was created by the node and its original receipt is about to be lost.
      await writeFile(join(root, 'large.bin'), 'newer external edit');
      return reply.code(503).send({ error: 'test receipt loss' });
    }
  });
  registerWorkspaceNodeRoutes(server, broker, async (request) => {
    if (
      (request.params as { id: string }).id !== nodeId ||
      request.headers.authorization !== 'Bearer ' + token
    )
      throw Object.assign(new Error('node authentication required'), { statusCode: 401 });
  });
  const closeControl = attachRuntimeNodeControl(server.server, {
    authenticateNode: (id, provided) => id === nodeId && provided === token,
    workspaceNodes: broker,
    watchNodeCommands: () => () => {},
    takeNodeCommands: () => [],
    nodeHeartbeat: () => ({ ok: true }),
    nodeEvents: () => ({ ok: true }),
  });
  server.addHook('preClose', async () => closeControl());
  const url = await server.listen({ host: '127.0.0.1', port: 0 });
  let child: ChildProcess | undefined;
  let logs = '';
  async function start() {
    child = spawn(process.execPath, ['--import', 'tsx', 'src/runtime/node/main.ts'], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        X_AGENT_NODE_TOKEN: token,
        X_AGENT_NODE_ID: nodeId,
        X_AGENT_HOST_URL: url,
        X_AGENT_NODE_DATA_DIR: join(directory, 'node'),
        X_AGENT_NODE_ROLE: 'tools',
        X_AGENT_NODE_CODEX_ENABLED: 'false',
        X_AGENT_NODE_CLAUDE_ENABLED: 'false',
        X_AGENT_NODE_DSH_ENABLED: 'false',
        X_AGENT_NODE_WORKSPACE_ROOTS: JSON.stringify([
          { path: root, access: 'write' },
          { path: readonly, access: 'read' },
        ]),
      },
    });
    child.stderr?.on('data', (chunk) => {
      logs = (logs + chunk.toString()).slice(-3000);
    });
    const end = Date.now() + 15_000;
    while (broker.status(nodeId) !== 'online' && !child.exitCode && Date.now() < end) await delay(50);
    expect(broker.status(nodeId), logs).toBe('online');
  }
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const ended = once(child, 'exit');
    child.kill('SIGKILL');
    await ended;
    child = undefined;
  }
  const workspace: Workspace = {
    id: 'office-project',
    name: 'project',
    nodeId,
    rootPath: root,
    access: 'write',
    kind: 'registered',
    createdAt: new Date().toISOString(),
  };
  try {
    expect((await fetch(url + '/v1/nodes/office/workspace-poll', { method: 'POST' })).status).toBe(401);
    await start();
    expect(await broker.resolveRoot(nodeId, { rootPath: root, access: 'write' })).toBe(await realpath(root));
    await expect(broker.resolveRoot(nodeId, { rootPath: readonly, access: 'write' })).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(broker.resolveRoot(nodeId, { rootPath: directory })).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(
      broker.execute(workspace, { kind: 'write', path: 'readonly/no.txt', data: 'YQ==' }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      (await broker.execute(workspace, { kind: 'list', path: '.' })).entries?.map((entry) => entry.name),
    ).toContain('unpublished.bin');
    const original = await broker.execute(workspace, { kind: 'read', path: 'unpublished.bin' });
    expect(Buffer.from(original.data!, 'base64')).toEqual(Buffer.from([0xff, 0, 2, 0xfa]));
    const large = randomBytes(1_200_007),
      version = createHash('sha256').update(large).digest('hex');
    await writeFile(join(root, 'unpublished-large.bin'), large);
    const download = await broker.execute(workspace, {
      kind: 'read',
      path: 'unpublished-large.bin',
      version,
    });
    expect(download.bytes).toBe(large.length);
    expect(createHash('sha256').update(Buffer.from(download.data!, 'base64')).digest('hex')).toBe(version);
    const action = { kind: 'write' as const, path: 'large.bin', data: large.toString('base64') };
    loseReceipt = true;
    const result = await broker.execute(workspace, action, 'stable-write');
    expect(result.version).toBe(version);
    expect(await readFile(join(root, 'large.bin'), 'utf8')).toBe('newer external edit');
    expect(binaryRequests).toBeGreaterThanOrEqual(2);
    await stop();
    await delay(3600);
    await expect(broker.execute(workspace, { kind: 'read', path: 'unpublished.bin' })).rejects.toMatchObject({
      code: 'WORKSPACE_NODE_OFFLINE',
    });
    await start();
    expect((await broker.execute(workspace, action, 'stable-write')).version).toBe(version);
    await expect(
      broker.execute(workspace, { ...action, path: 'other.bin' }, 'stable-write'),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await readFile(join(root, 'large.bin'), 'utf8')).toBe('newer external edit');
    expect(
      (await broker.execute(workspace, { kind: 'read', path: 'unpublished.bin', version: original.version }))
        .data,
    ).toBe(original.data);
  } finally {
    await stop();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

it('an interrupted device rechecks actual bytes before completing a write and preserves a conflicting external edit', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xagent-workspace-receipt-'));
  const rootPath = await realpath(directory);
  const files = new WorkspaceDeviceFiles(directory, [{ path: rootPath, access: 'write' }]);
  const ws = { id: 'private', rootPath, access: 'write' as const };
  const action = { kind: 'write' as const, path: 'draft.txt', data: 'YQ==' };
  let journal = new WorkspaceMutationJournal(directory);
  try {
    const saved = await journal.execute(files, ws, action, 'interrupted');
    journal.close();
    // Recreate the crash window between atomic file publication and the receipt commit.
    const db = new DatabaseSync(join(directory, 'workspace-mutations.sqlite'));
    db.prepare('UPDATE workspace_writes SET outcome=NULL WHERE id=?').run('interrupted');
    db.close();
    journal = new WorkspaceMutationJournal(directory);
    expect((await journal.execute(files, ws, action, 'interrupted')).version).toBe(saved.version);
    const initial = { ...action, path: 'other.txt' };
    await journal.execute(files, ws, initial, 'external-change');
    journal.close();
    const checkpoint = new DatabaseSync(join(directory, 'workspace-mutations.sqlite'));
    checkpoint.prepare('UPDATE workspace_writes SET outcome=NULL WHERE id=?').run('external-change');
    checkpoint.close();
    await writeFile(join(directory, 'other.txt'), 'manual revision');
    journal = new WorkspaceMutationJournal(directory);
    await expect(journal.execute(files, ws, initial, 'external-change')).rejects.toMatchObject({
      code: 'WORKSPACE_WRITE_UNCONFIRMED',
    });
    expect(await readFile(join(directory, 'other.txt'), 'utf8')).toBe('manual revision');
  } finally {
    journal.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('allows VFS access to a mixed-permission project but offers only a writable subtree as a native cwd', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xagent-workspace-native-root-'));
  try {
    const project = await realpath(directory);
    const legal = join(project, 'legal');
    const drafts = join(project, 'drafts');
    await Promise.all([mkdir(legal), mkdir(drafts)]);
    const device = new WorkspaceDeviceFiles(directory, [
      { path: project, access: 'write' },
      { path: legal, access: 'read' },
    ]);
    const root = { rootPath: project, access: 'write' as const };
    expect(await device.resolve(root)).toBe(project);
    await expect(device.resolveNativeRoot(root)).rejects.toMatchObject({ statusCode: 403 });
    expect(await device.resolveNativeRoot({ rootPath: drafts, access: 'write' })).toBe(
      await realpath(drafts),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
