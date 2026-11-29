import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Workspace } from '../../src/kernel/workspaces/index.js';
import { WorkspaceSyncFlow, type SyncControl } from '../../src/runtime/flows/workspace-sync.js';
import { WorkspaceSyncStore } from '../../src/runtime/workspace-sync-store.js';
import { WorkspaceSyncDevice, syncedWorkspacePath, type SyncDeviceReport } from '../../src/runtime/node/workspace-sync.js';
import { WorkspaceDeviceFiles } from '../../src/runtime/workspace-node-files.js';

const project: Workspace = {
  id: 'shared',
  name: '编辑部',
  rootPath: '/office/editorial',
  nodeId: 'office',
  kind: 'registered',
  access: 'write',
  createdAt: '2026-11-25',
};
const pending = new Map<string, SyncControl>();
const repository = {
  get: (id: string) => pending.get(id),
  list: () => [...pending.values()],
  save: (record: SyncControl) => {
    pending.set(record.id, record);
  },
  delete: (id: string) => {
    pending.delete(id);
  },
};
let dir: string, store: WorkspaceSyncStore, flow: WorkspaceSyncFlow;
let online: Set<string>;
const cancelTaskMove = vi.fn();
beforeEach(() => {
  pending.clear();
  cancelTaskMove.mockReset();
  online = new Set(['office', 'laptop']);
  dir = mkdtempSync(join(tmpdir(), 'x-agent-sync-flow-'));
  store = new WorkspaceSyncStore(dir);
  flow = new WorkspaceSyncFlow(store, repository, {
    exists: () => true,
    online: (id) => online.has(id),
    busy: () => false,
    cancelTaskMoves: cancelTaskMove,
  });
  flow.observe(project);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

it('keeps polling small, binds version reads to the authorized device and reuses a committed delta after a lost receipt', () => {
  const initial = { files: {}, directories: ['drafts'] };
  store.checkpoint(project.id, 'office', 1, 0, initial);
  expect(flow.assignmentSummaries('office')[0]).not.toHaveProperty('manifest');
  expect(flow.nodeManifest(project.id, 'office', 1)).toEqual(initial);
  expect(() => flow.nodeManifest(project.id, 'stranger', 1)).toThrow();
  const changes = { directories: { add: ['archive'] } };
  expect(flow.commitChanges(project.id, 'office', 1, 1, changes)).toEqual({ revision: 2 });
  expect(flow.commitChanges(project.id, 'office', 1, 1, changes)).toEqual({ revision: 2 });
  expect(() =>
    flow.commitChanges(project.id, 'office', 1, 1, { directories: { remove: ['drafts'] } }),
  ).toThrow();
  expect(() => flow.commitChanges(project.id, 'stranger', 1, 2, {})).toThrow();
  expect(() => flow.nodeManifest(project.id, 'office', 1)).toThrow();
  expect(store.getRevision(project.id, 1)).toEqual(initial);
});

it('browses internal snapshot links by their visible paths and downloads their revision-specific bytes', () => {
  const releases = ['first', 'second'].map((name) => {
    const bytes = Buffer.from(name);
    const hash = createHash('sha256').update(bytes).digest('hex');
    store.putBlob(project.id, 'office', 1, hash, bytes);
    return { name, hash };
  });
  for (const [index, { name }] of releases.entries()) {
    store.checkpoint(project.id, 'office', 1, index, {
      directories: releases.map((release) => release.name),
      files: Object.fromEntries(releases.map((release) => [release.name + '/notes.txt', release.hash])),
      links: {
        current: { target: name, kind: 'directory' },
        latest: { target: name + '/notes.txt', kind: 'file' },
        [name + '/home']: { target: '.', kind: 'directory' },
      },
    });
  }
  for (const [index, { name }] of releases.entries()) {
    const revision = index + 1;
    expect(flow.entriesAt(project.id, revision, 'current').entries).toEqual(expect.arrayContaining([
      { kind: 'link', targetKind: 'directory', name: 'home', path: 'current/home' },
      { kind: 'file', name: 'notes.txt', path: 'current/notes.txt' },
    ]));
    expect(flow.entriesAt(project.id, revision, '.').entries).toContainEqual(
      { kind: 'link', targetKind: 'file', name: 'latest', path: 'latest' },
    );
    for (const path of ['current/notes.txt', 'current/home/current/home/latest', 'latest'])
      expect(Buffer.concat([...flow.fileAt(project.id, revision, path).bytes]).toString()).toBe(name);
    expect(() => flow.entriesAt(project.id, revision, 'latest')).toThrow();
    expect(() => flow.fileAt(project.id, revision, 'current')).toThrow();
    expect(() => flow.fileAt(project.id, revision, 'current/../latest')).toThrow();
  }
});

it('continues a persisted owner cancellation after an interruption before the task intent was cleared', async () => {
  store.checkpoint(project.id, 'office', 1, 0, { files: {}, directories: [] });
  await flow.handoff(project, 'office', 'laptop');
  const handoffId = flow.view(project.id).handoff!.id;
  online.delete('office');
  expect(() => flow.useSavedVersion(project.id, 'wrong-request', 1)).toThrow();
  expect(() => flow.useSavedVersion(project.id, handoffId, 2)).toThrow();
  flow.useSavedVersion(project.id, handoffId, 1);
  expect(flow.assignmentSummaries('laptop')).toHaveLength(1);
  cancelTaskMove.mockImplementationOnce(() => {
    throw new Error('interrupted');
  });
  expect(() => flow.cancel(project.id, handoffId)).toThrow('interrupted');
  expect(store.head(project.id)).toMatchObject({ writerNodeId: 'office', epoch: 2 });
  expect(repository.get(project.id)?.handoff?.cancelling).toBe(true);
  expect(flow.assignmentSummaries('laptop')).toEqual([]);
  expect(repository.get(project.id)?.handoff).toBeUndefined();
  expect(cancelTaskMove).toHaveBeenCalledTimes(2);
  expect(cancelTaskMove).toHaveBeenCalledWith(project.id, 'laptop');
  expect(flow.current(project)).toMatchObject({ nodeId: 'office', transitioning: false });
});

it('ignores a cancelled task migration acknowledgement and copies the final edit on the retried move', async () => {
  flow.enable(project, false);
  const sourcePath = join(dir, 'project');
  await mkdir(sourcePath);
  const workspace = { ...project, id: 'task-workspace', rootPath: await realpath(sourcePath) };
  flow.observe(workspace);
  const office = join(dir, 'office');
  const laptop = join(dir, 'laptop');
  const transport = flow.transport('office');
  let delayed: SyncDeviceReport | undefined;
  let hold = false;
  const source = new WorkspaceSyncDevice(
    new WorkspaceDeviceFiles(office, [{ path: workspace.rootPath, access: 'write' }]), office,
    { ...transport, report: async (id, report) => {
      if (hold) delayed = report;
      else await transport.report(id, report);
    } },
  );
  const target = new WorkspaceSyncDevice(new WorkspaceDeviceFiles(laptop, []), laptop, flow.transport('laptop'));
  try {
    await writeFile(join(sourcePath, 'draft.txt'), 'first');
    await source.tick();
    await flow.handoff(workspace, 'office', 'laptop');
    hold = true;
    await source.tick();
    expect(delayed).toMatchObject({ state: 'ready', revision: 1 });
    flow.cancel(workspace.id, delayed!.barrier!);
    await writeFile(join(sourcePath, 'draft.txt'), 'edit-before-second-handoff');
    await flow.handoff(workspace, 'office', 'laptop');
    const retryId = flow.view(workspace.id).handoff!.id;
    expect(retryId).not.toBe(delayed!.barrier);
    await flow.handoff(workspace, 'office', 'laptop');
    expect(flow.view(workspace.id).handoff!.id).toBe(retryId);
    const observations = flow.view(workspace.id).nodes;
    await transport.report(workspace.id, delayed!);
    expect(flow.view(workspace.id).nodes).toEqual(observations);
    await target.tick();
    expect(flow.view(workspace.id)).toMatchObject({ writerNodeId: 'office', handoff: { id: retryId } });
    expect(flow.assignmentSummaries('laptop')).toEqual([]);
    hold = false;
    await source.tick();
    await target.tick();
    const result = flow.current(workspace)!;
    expect(result).toMatchObject({ nodeId: 'laptop', revision: 2, transitioning: false });
    expect(await readFile(join(result.rootPath, 'draft.txt'), 'utf8')).toBe('edit-before-second-handoff');
    expect(Buffer.concat([...flow.fileAt(workspace.id, result.revision, 'draft.txt').bytes]).toString())
      .toBe('edit-before-second-handoff');
  } finally {
    source.close();
    target.close();
  }
});

it('rejects a delayed target receipt from the cancelled epoch when a new handoff has the same revision', async () => {
  store.checkpoint(project.id, 'office', 1, 0, { files: {}, directories: [] });
  const source = flow.transport('office'), target = flow.transport('laptop');
  async function offer() {
    await flow.handoff(project, 'office', 'laptop');
    const { epoch, revision, barrier } = (await source.assignments())[0];
    await source.report(project.id, { epoch, revision, barrier, rootPath: project.rootPath, state: 'ready' });
    const assignment = (await target.assignments())[0];
    return { epoch: assignment.epoch, revision: assignment.revision, barrier: assignment.barrier,
      state: 'ready' as const, rootPath: '/laptop/editorial' };
  }
  const cancelled = await offer();
  flow.cancel(project.id, cancelled.barrier!);
  const current = await offer();
  expect(current.revision).toBe(cancelled.revision);
  expect(current.epoch).toBeGreaterThan(cancelled.epoch);
  const observations = flow.view(project.id).nodes;
  await expect(target.report(project.id, cancelled)).rejects.toThrow('任期');
  expect(flow.view(project.id)).toMatchObject({ writerNodeId: 'office', handoff: { id: current.barrier }, nodes: observations });
  await target.report(project.id, current);
  expect(flow.current(project)).toMatchObject({ nodeId: 'laptop', transitioning: false });
});

it('resumes a partially downloaded, cancelled handoff against the new head and preserves divergent local edits', async () => {
  flow.enable(project, false);
  const root = join(dir, 'source');
  await mkdir(root);
  const workspace = { ...project, id: 'partial-copy', rootPath: await realpath(root) };
  flow.observe(workspace);
  const sourceData = join(dir, 'office');
  const targetData = join(dir, 'laptop');
  const source = new WorkspaceSyncDevice(
    new WorkspaceDeviceFiles(sourceData, [{ path: workspace.rootPath, access: 'write' }]), sourceData,
    flow.transport('office'),
  );
  const targetFiles = new WorkspaceDeviceFiles(targetData, []);
  const incoming = flow.transport('laptop');
  const downloads: number[] = [];
  const transport = { ...incoming, download: async (id: string, revision: number, hash: string) => {
    downloads.push(revision);
    if (downloads.length === 2) throw Error('interrupted after first file');
    return incoming.download(id, revision, hash);
  } };
  let target = new WorkspaceSyncDevice(targetFiles, targetData, transport);
  const copy = syncedWorkspacePath(targetData, workspace.id);
  try {
    await writeFile(join(root, 'alpha'), 'one');
    await writeFile(join(root, 'beta'), 'two');
    await source.tick();
    await flow.handoff(workspace, 'office', 'laptop');
    await source.tick();
    await target.tick();
    expect(await readFile(join(copy, 'alpha'), 'utf8')).toBe('one');
    await expect(readFile(join(copy, 'beta'))).rejects.toMatchObject({ code: 'ENOENT' });
    flow.cancel(workspace.id, flow.view(workspace.id).handoff!.id);
    target.close();
    target = new WorkspaceSyncDevice(targetFiles, targetData, transport);
    await writeFile(join(root, 'alpha'), 'latest');
    await flow.handoff(workspace, 'office', 'laptop');
    await source.tick();
    await writeFile(join(copy, 'alpha'), 'manual change');
    await target.tick();
    expect(flow.view(workspace.id).nodes?.find(node => node.nodeId === 'laptop')?.state).toBe('conflict');
    expect(await readFile(join(copy, 'alpha'), 'utf8')).toBe('manual change');
    await writeFile(join(copy, 'alpha'), 'one');
    await target.tick();
    expect(flow.current(workspace)).toMatchObject({ nodeId: 'laptop', revision: 2, transitioning: false });
    expect(downloads).toEqual([1, 1, 2, 2]);
    expect(await readFile(join(copy, 'alpha'), 'utf8')).toBe('latest');
    expect(await readFile(join(copy, 'beta'), 'utf8')).toBe('two');
  } finally {
    target.close();
    source.close();
  }
});
