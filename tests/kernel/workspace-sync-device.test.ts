import { createHash, randomBytes } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  rename,
  writeFile,
  symlink,
  realpath,
  lstat,
  utimes,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceSyncStore } from '../../src/runtime/workspace-sync-store.js';
import { WorkspaceDeviceFiles } from '../../src/runtime/workspace-node-files.js';
import {
  WorkspaceSyncDevice,
  syncedWorkspacePath,
  workspaceSyncHttp,
  type SyncDeviceReport,
  type WorkspaceSyncTransport,
} from '../../src/runtime/node/workspace-sync.js';
import { MAX_WORKSPACE_FILE_BYTES } from '../../src/kernel/workspaces/index.js';
import {
  WORKSPACE_SYNC_CHUNK_BYTES,
  applyWorkspaceManifestDelta,
  canonicalWorkspaceManifest,
  workspaceManifestDelta,
} from '../../src/kernel/workspaces/sync-scope.js';
const sessions: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (sessions.length) await sessions.pop()!();
});
const workspaceId = 'logical-workspace';
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

it('fetches metadata once per subscribed revision and sends a small manifest delta on a subsequent checkpoint', async () => {
  let manifest = canonicalWorkspaceManifest({
    files: Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => ['entry-' + index, digest('file-' + index)]),
    ),
    directories: [],
  });
  let revision = 1,
    active = true,
    fetches = 0;
  const transport = workspaceSyncHttp(async (route, init) => {
    if (route === 'workspace-sync?summary=1')
      return Response.json({
        assignments: active ? [{ workspaceId, mode: 'writer', epoch: 1, revision }] : [],
      });
    if (route.endsWith('/manifest?revision=' + revision)) {
      fetches++;
      return Response.json(manifest);
    }
    if (route.endsWith('/commit')) {
      const body = JSON.parse(String(init.body));
      expect(body.manifest).toBeUndefined();
      expect(Object.keys(body.changes.files)).toEqual(['edited']);
      manifest = applyWorkspaceManifestDelta(manifest, body.changes);
      revision++;
      return Response.json({ revision });
    }
    throw Error('unexpected route ' + route);
  });
  expect((await transport.assignments())[0].manifest).toEqual(manifest);
  await transport.assignments();
  expect(fetches).toBe(1);
  const next = canonicalWorkspaceManifest({
    ...manifest,
    files: { ...manifest.files, edited: digest('new') },
  });
  await transport.commit(workspaceId, { epoch: 1, baseRevision: revision, manifest: next });
  expect((await transport.assignments())[0].manifest).toEqual(next);
  expect(fetches).toBe(1);
  active = false;
  expect(await transport.assignments()).toEqual([]);
  active = true;
  await transport.assignments();
  expect(fetches).toBe(2);
});

it('reconstructs directory, chunk and link changes and treats object prototype names as ordinary path names', () => {
  const old = canonicalWorkspaceManifest({ files: { old: digest('old') }, directories: ['before'] });
  const big = digest('big');
  const next = canonicalWorkspaceManifest({
    files: Object.fromEntries([
      ['__proto__', big],
      ['constructor', big],
    ]),
    chunks: { [big]: [digest('chunk1'), digest('chunk2')] },
    directories: ['after'],
    links: { alias: { target: '__proto__', kind: 'file' } },
    executables: ['constructor'],
  });
  const delta = workspaceManifestDelta(old, next);
  expect(applyWorkspaceManifestDelta(old, delta)).toEqual(next);
  expect(applyWorkspaceManifestDelta(next, workspaceManifestDelta(next, old))).toEqual(old);
  expect(() => applyWorkspaceManifestDelta(old, { directories: { remove: ['not present'] } })).toThrow();
  expect(() => applyWorkspaceManifestDelta(old, { files: null as never })).toThrow();
  expect(() => applyWorkspaceManifestDelta(old, { files: { '../outside': big } })).toThrow();
});
async function fixture() {
  const base = await mkdtemp(
    join(process.env.X_AGENT_WORKSPACE_SYNC_TEST_ROOT ?? tmpdir(), 'x-workspace-sync-device-'),
  );
  const source = join(base, 'office');
  await mkdir(source);
  const store = new WorkspaceSyncStore(join(base, 'host-store'));
  sessions.push(async () => {
    store.close();
    await rm(base, { recursive: true, force: true });
  });
  store.enable(workspaceId, 'office');
  const nodes = new Set<WorkspaceSyncDevice>();
  sessions.push(async () => {
    for (const node of nodes) node.close();
  });
  function device(
    name: string,
    options: { tamper?: boolean; loseAck?: boolean; beforeDownload?(): Promise<void> } = {},
  ) {
    const dataDir = join(base, name + '-data');
    const disk = name === 'office' ? source : syncedWorkspacePath(dataDir, workspaceId);
    const reports: SyncDeviceReport[] = [];
    const uploads: string[] = [];
    const downloads: string[] = [];
    const transport: WorkspaceSyncTransport = {
      assignments: async () => {
        const s = store.status(workspaceId)!;
        return [
          {
            workspaceId,
            mode: s.writerNodeId === name ? 'writer' : 'replica',
            rootPath: name === 'office' ? source : undefined,
            epoch: s.epoch,
            revision: s.revision,
            manifest: s.manifest,
          },
        ];
      },
      missing: async (id, e, h) => store.missingBlobs(id, name, e, h),
      upload: async (id, e, h, b) => {
        store.putBlob(id, name, e, h, b);
        uploads.push(h);
      },
      download: async (id, r, h) => {
        downloads.push(h);
        await options.beforeDownload?.();
        return options.tamper ? Buffer.from('damaged') : store.readBlob(id, r, h);
      },
      commit: async (id, request) => {
        const result = store.checkpoint(id, name, request.epoch, request.baseRevision, request.manifest);
        if (options.loseAck) {
          options.loseAck = false;
          throw Error('lost ack');
        }
        return result;
      },
      report: async (_id, r) => {
        reports.push(r);
      },
    };
    const node = new WorkspaceSyncDevice(
      new WorkspaceDeviceFiles(dataDir, [{ path: source, access: 'write' }]),
      dataDir,
      transport,
    );
    nodes.add(node);
    return {
      disk,
      node,
      uploads,
      downloads,
      reports,
      async tick() {
        await node.tick();
        return reports.at(-1)!;
      },
      close() {
        node.close();
        nodes.delete(node);
      },
    };
  }
  return { source, store, device, base };
}

it('finds two same-size edits inside one coarse timestamp interval and audits an older preserved timestamp', async () => {
  const { source, device, store } = await fixture();
  const office = device('office');
  const path = join(source, 'fast-edit.txt');
  const clock = Math.floor(Date.now() / 2000) * 2000;
  const time = vi.spyOn(Date, 'now').mockReturnValue(clock + 500);
  async function edit(bytes: string, mtime: number) {
    await writeFile(path, bytes);
    await utimes(path, new Date(mtime), new Date(mtime));
  }
  try {
    await edit('111', clock);
    expect(await office.tick()).toMatchObject({ state: 'ready', revision: 1 });
    await edit('222', clock);
    // A real exFAT volume reports identical size, mtime, ctime, inode and device for these edits.
    expect(await office.tick()).toMatchObject({ state: 'ready', revision: 2 });
    expect(store.status(workspaceId)!.manifest.files['fast-edit.txt']).toBe(digest('222'));
    const past = clock - 120_000;
    await edit('333', past);
    expect(await office.tick()).toMatchObject({ state: 'ready', revision: 3 });
    await edit('444', past);
    time.mockReturnValue(clock + 11 * 60_000);
    expect(await office.tick()).toMatchObject({ state: 'ready', revision: 4 });
    expect(store.status(workspaceId)!.manifest.files['fast-edit.txt']).toBe(digest('444'));
  } finally {
    time.mockRestore();
  }
});
it('syncs the entire project including dotfiles, dependencies, empty directories and binary changes; a promoted writer can immediately continue', async () => {
  const { device, source, store } = await fixture();
  const office = device('office'),
    laptop = device('laptop');
  for (const folder of ['.git', 'node_modules/pkg', 'empty'])
    await mkdir(join(source, folder), { recursive: true });
  await writeFile(join(source, '.git', 'HEAD'), 'ref: refs/heads/main');
  await writeFile(join(source, '.env'), 'DUMMY=fixture-only');
  await writeFile(join(source, 'node_modules/pkg', 'index.js'), 'export default 42;');
  const initial = randomBytes(1200);
  await writeFile(join(source, 'draft.bin'), initial);
  expect(await office.tick()).toMatchObject({ state: 'ready', revision: 1 });
  expect(await laptop.tick()).toMatchObject({ state: 'ready', revision: 1 });
  expect(await readFile(join(laptop.disk, 'draft.bin'))).toEqual(initial);
  expect(await readFile(join(laptop.disk, '.env'), 'utf8')).toBe('DUMMY=fixture-only');
  expect((await lstat(join(laptop.disk, 'empty'))).isDirectory()).toBe(true);
  const sent = office.uploads.length;
  const downloaded = laptop.downloads.length;
  await rename(join(source, 'draft.bin'), join(source, 'renamed.bin'));
  await rm(join(source, 'empty'), { recursive: true });
  await writeFile(join(source, '.env'), 'CHANGED=fixture-only');
  expect(await office.tick()).toMatchObject({ state: 'ready', revision: 2 });
  expect(office.uploads.slice(sent)).toEqual([digest('CHANGED=fixture-only')]);
  expect(await laptop.tick()).toMatchObject({ state: 'ready', revision: 2 });
  expect(laptop.downloads.slice(downloaded)).toEqual([digest('CHANGED=fixture-only')]);
  await expect(lstat(join(laptop.disk, 'empty'))).rejects.toThrow();
  await expect(lstat(join(laptop.disk, 'draft.bin'))).rejects.toThrow();
  expect(await readFile(join(laptop.disk, 'renamed.bin'))).toEqual(initial);
  const head = store.status(workspaceId)!;
  store.beginHandoff(workspaceId, 'office', 'laptop', head.epoch, head.revision);
  store.completeHandoff(workspaceId, 'laptop', head.epoch, head.revision);
  await writeFile(join(laptop.disk, 'authored.txt'), 'written on destination');
  expect(await laptop.tick()).toMatchObject({ state: 'ready', revision: 3 });
  expect(await office.tick()).toMatchObject({ state: 'ready', revision: 3 });
  expect(await readFile(join(source, 'authored.txt'), 'utf8')).toBe('written on destination');
});
it('recovers a source commit after a lost acknowledgement; rejects corrupted downloads and preserves divergent offline edits across restart', async () => {
  const { source, store, device } = await fixture();
  const office = device('office', { loseAck: true });
  await writeFile(join(source, 'draft.md'), 'original');
  expect(await office.tick()).toMatchObject({ state: 'error', message: 'lost ack' });
  office.close();
  const back = device('office');
  await writeFile(join(source, 'draft.md'), 'author changed after response was lost');
  expect(await back.tick()).toMatchObject({ state: 'ready', revision: 2 });
  const options = { tamper: true };
  const laptop = device('laptop', options);
  expect(await laptop.tick()).toMatchObject({ state: 'error' });
  await expect(lstat(join(laptop.disk, 'draft.md'))).rejects.toThrow();
  options.tamper = false;
  expect(await laptop.tick()).toMatchObject({ state: 'ready', revision: 2 });
  await writeFile(join(laptop.disk, 'draft.md'), 'offline unsubmitted changes');
  await writeFile(join(source, 'draft.md'), 'conflicting new upstream edit');
  expect(await back.tick()).toMatchObject({ state: 'ready', revision: 3 });
  laptop.close();
  const resumed = device('laptop');
  expect(await resumed.tick()).toMatchObject({ state: 'conflict', revision: 2 });
  expect(await readFile(join(resumed.disk, 'draft.md'), 'utf8')).toBe('offline unsubmitted changes');
  expect(store.status(workspaceId)?.manifest.files['draft.md']).toBe(digest('conflicting new upstream edit'));
});
it('streams large files as verified blocks and uploads only a changed block on the next version', async () => {
  const { source, store, device } = await fixture();
  const office = device('office'),
    cloud = device('cloud');
  const bytes = randomBytes(MAX_WORKSPACE_FILE_BYTES + 14);
  await writeFile(join(source, 'model.bin'), bytes);
  expect(await office.tick()).toMatchObject({ state: 'ready', revision: 1 });
  expect(store.status(workspaceId)!.manifest.chunks![digest(bytes)]).toHaveLength(5);
  expect(await cloud.tick()).toMatchObject({ state: 'ready' });
  expect(digest(await readFile(join(cloud.disk, 'model.bin')))).toBe(digest(bytes));
  const previous = office.uploads.length;
  const downloaded = cloud.downloads.length;
  bytes[WORKSPACE_SYNC_CHUNK_BYTES + 12] ^= 31;
  await writeFile(join(source, 'model.bin'), bytes);
  expect(await office.tick()).toMatchObject({ state: 'ready', revision: 2 });
  expect(office.uploads.slice(previous)).toHaveLength(1);
  expect(await cloud.tick()).toMatchObject({ state: 'ready', revision: 2 });
  expect(cloud.downloads.slice(downloaded)).toEqual(office.uploads.slice(previous));
  expect(digest(await readFile(join(cloud.disk, 'model.bin')))).toBe(digest(bytes));
}, 30000);
it('restores internal directory links on the target and explicitly blocks external links without advancing the head', async () => {
  const { base, source, store, device } = await fixture();
  const office = device('office'),
    cloud = device('cloud');
  const target = join(source, 'node_modules', 'physical');
  await mkdir(target, { recursive: true });
  await writeFile(join(target, 'index'), 'pkg');
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(target, join(source, 'node_modules', 'alias'), type);
  expect(await office.tick()).toMatchObject({ state: 'ready', revision: 1 });
  expect(await cloud.tick()).toMatchObject({ state: 'ready' });
  expect(await realpath(join(cloud.disk, 'node_modules', 'alias'))).toBe(
    await realpath(join(cloud.disk, 'node_modules', 'physical')),
  );
  await symlink(base, join(source, 'outside'), type);
  expect(await office.tick()).toMatchObject({ state: 'conflict' });
  expect(store.status(workspaceId)?.revision).toBe(1);
});

it('resumes an interrupted checkout after the device restarts, retaining the already verified files', async () => {
  const { source, device } = await fixture();
  const office = device('office');
  await writeFile(join(source, 'alpha'), 'first');
  await writeFile(join(source, 'beta'), 'second');
  expect(await office.tick()).toMatchObject({ state: 'ready', revision: 1 });
  let requests = 0;
  const laptop = device('laptop', {
    async beforeDownload() {
      if (++requests === 2) throw Error('device offline');
    },
  });
  expect(await laptop.tick()).toMatchObject({ state: 'error', revision: 0 });
  expect(await readFile(join(laptop.disk, 'alpha'), 'utf8')).toBe('first');
  await expect(lstat(join(laptop.disk, 'beta'))).rejects.toThrow();
  laptop.close();
  let resumedRequests = 0;
  const resumed = device('laptop', {
    async beforeDownload() {
      resumedRequests++;
    },
  });
  expect(await resumed.tick()).toMatchObject({ state: 'ready', revision: 1 });
  expect(resumedRequests).toBe(1);
  expect(await readFile(join(resumed.disk, 'beta'), 'utf8')).toBe('second');
});

it('resumes changed files from the same writer after synchronization was paused or a handoff was cancelled', async () => {
  const { source, device, store } = await fixture();
  const office = device('office');
  await writeFile(join(source, 'work.txt'), 'initial');
  expect(await office.tick()).toMatchObject({ state: 'ready', revision: 1 });
  let head = store.status(workspaceId)!;
  head = store.invalidateWriter(workspaceId, head.epoch);
  await writeFile(join(source, 'work.txt'), 'edited during pause');
  expect(await office.tick()).toMatchObject({ state: 'ready', revision: 2 });
  head = store.status(workspaceId)!;
  store.beginHandoff(workspaceId, 'office', 'laptop', head.epoch, head.revision);
  store.cancelHandoff(workspaceId, head.epoch);
  await writeFile(join(source, 'work.txt'), 'edited while handoff cancelled');
  expect(await office.tick()).toMatchObject({ state: 'ready', revision: 3 });
  expect(store.status(workspaceId)!.manifest.files['work.txt']).toBe(
    digest('edited while handoff cancelled'),
  );
});

it('retains a published executable flag across checkout, promotion and subsequent changes', async () => {
  const { source, store, device } = await fixture();
  const office = device('office'),
    cloud = device('cloud');
  const path = 'run.sh';
  await writeFile(join(source, path), 'echo hello');
  if (process.platform !== 'win32') await chmod(join(source, path), 0o700);
  expect(await office.tick()).toMatchObject({ state: 'ready' });
  let head = store.status(workspaceId)!;
  // Simulate a POSIX source when the test itself is running on a Windows host.
  if (process.platform === 'win32')
    head = store.checkpoint(workspaceId, 'office', head.epoch, head.revision, {
      ...head.manifest,
      executables: [path],
    });
  expect(head.manifest.executables).toEqual([path]);
  expect(await cloud.tick()).toMatchObject({ state: 'ready' });
  if (process.platform !== 'win32') expect((await lstat(join(cloud.disk, path))).mode & 0o100).toBe(0o100);
  store.beginHandoff(workspaceId, 'office', 'cloud', head.epoch, head.revision);
  store.completeHandoff(workspaceId, 'cloud', head.epoch, head.revision);
  await writeFile(join(cloud.disk, path), 'echo updated');
  expect(await cloud.tick()).toMatchObject({ state: 'ready' });
  expect(store.status(workspaceId)!.manifest.executables).toEqual([path]);
});
