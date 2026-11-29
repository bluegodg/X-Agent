import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceSyncStore, type WorkspaceSyncManifest } from '../../src/runtime/workspace-sync-store.js';

describe('Host workspace snapshots and writer transfer', () => {
  let directory: string;
  let store: WorkspaceSyncStore;
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const original = Buffer.from([0xff, 0, 0x43]);
  const changed = Buffer.from('notebook edit');
  const originalHash = hash(original);
  const changedHash = hash(changed);
  const first: WorkspaceSyncManifest = {
    directories: ['drafts', 'empty'],
    files: { 'drafts/original.bin': originalHash },
  };
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'x-agent-sync-store-'));
    store = new WorkspaceSyncStore(directory);
    store.enable('project', 'office');
  });
  afterEach(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('exposes only complete revisions and only the blobs included in that workspace and revision', () => {
    expect(store.status('project')?.revision).toBe(0);
    expect(store.head('project')).toEqual({
      workspaceId: 'project',
      writerNodeId: 'office',
      epoch: 1,
      revision: 0,
    });
    expect(store.fileCount('project', 0)).toBe(0);
    expect(() => store.beginHandoff('project', 'office', 'laptop', 1, 0)).toThrow();
    expect(() => store.checkpoint('project', 'office', 1, 0, first)).toThrow();
    expect(store.status('project')?.revision).toBe(0);
    expect(() => store.putBlob('project', 'office', 1, originalHash, changed)).toThrow();
    expect(store.missingBlobs('project', 'office', 1, [originalHash, originalHash])).toEqual([originalHash]);
    store.putBlob('project', 'office', 1, originalHash, original);
    expect(() => store.readBlob('project', 0, originalHash)).toThrow();
    const state = store.checkpoint('project', 'office', 1, 0, first);
    expect(state).toMatchObject({ revision: 1, manifest: first });
    expect(store.readBlob('project', 1, originalHash)).toEqual(original);
    // Lost response and subsequent no-change polls all refer to the original checkpoint.
    expect(
      store.checkpoint('project', 'office', 1, 0, { ...first, directories: ['empty', 'drafts'] }),
    ).toEqual(state);
    expect(store.checkpoint('project', 'office', 1, 1, first)).toEqual(state);
    store.enable('private', 'office');
    store.checkpoint('private', 'office', 1, 0, { files: {}, directories: [] });
    expect(store.missingBlobs('private', 'office', 1, [originalHash])).toEqual([originalHash]);
    expect(() => store.readBlob('private', 1, originalHash)).toThrow();

    store.putBlob('project', 'office', 1, changedHash, changed);
    const second = { directories: ['renamed'], files: { 'renamed/new.bin': changedHash } };
    expect(() => store.checkpoint('project', 'office', 1, 0, second)).toThrow();
    expect(store.checkpoint('project', 'office', 1, 1, second)).toMatchObject({
      revision: 2,
      manifest: second,
    });
    expect(() => store.readBlob('project', 2, originalHash)).toThrow();
    store.close();
    store = new WorkspaceSyncStore(directory);
    expect(store.list().map((state) => state.workspaceId)).toEqual(['private', 'project']);
    expect(store.status('project')?.manifest).toEqual(second);
    expect(store.getRevision('project', 1)).toEqual(first);
    expect(() => store.getRevision('project', 3)).toThrow();
    expect(store.readBlob('project', 1, originalHash)).toEqual(original);
    expect(store.readBlob('project', 2, changedHash)).toEqual(changed);
  });

  it('freezes publication until the target confirms the pinned revision; a stale source cannot commit afterward', () => {
    store.putBlob('project', 'office', 1, originalHash, original);
    store.checkpoint('project', 'office', 1, 0, first);
    const otherHostConnection = new WorkspaceSyncStore(directory);
    try {
      const pending = store.beginHandoff('project', 'office', 'laptop', 1, 1);
      expect(() => store.invalidateWriter('project', 1)).toThrow();
      expect(otherHostConnection.beginHandoff('project', 'office', 'laptop', 1, 1)).toEqual(pending);
      expect(() => otherHostConnection.beginHandoff('project', 'office', 'cloud', 1, 1)).toThrow();
      expect(() => store.putBlob('project', 'office', 1, changedHash, changed)).toThrow();
      expect(() => store.checkpoint('project', 'laptop', 1, 1, first)).toThrow();
      expect(() => store.completeHandoff('project', 'laptop', 1, 2)).toThrow();
      expect(() => store.completeHandoff('project', 'cloud', 1, 1)).toThrow();
      const moved = store.completeHandoff('project', 'laptop', 1, 1);
      expect(moved).toMatchObject({ writerNodeId: 'laptop', epoch: 2, revision: 1 });
      expect(moved.targetNodeId).toBeUndefined();
      expect(store.head('project')).toEqual({
        workspaceId: 'project',
        writerNodeId: 'laptop',
        epoch: 2,
        revision: 1,
      });
      expect(store.fileCount('project', 1)).toBe(1);
      expect(store.completeHandoff('project', 'laptop', 1, 1)).toEqual(moved);
      expect(otherHostConnection.enable('project', 'office')).toEqual(moved);
      expect(() =>
        otherHostConnection.checkpoint('project', 'office', 1, 1, { files: {}, directories: [] }),
      ).toThrow();
      expect(() => otherHostConnection.putBlob('project', 'laptop', 1, changedHash, changed)).toThrow();
      store.putBlob('project', 'laptop', 2, changedHash, changed);
      const next = { files: { 'new.txt': changedHash }, directories: [] };
      expect(store.checkpoint('project', 'laptop', 2, 1, next).revision).toBe(2);
      store.beginHandoff('project', 'laptop', 'cloud', 2, 2);
      expect(otherHostConnection.cancelHandoff('project', 2)).toMatchObject({
        writerNodeId: 'laptop',
        revision: 2,
        epoch: 3,
      });
      expect(() => store.completeHandoff('project', 'cloud', 2, 2)).toThrow();
      store.beginHandoff('project', 'laptop', 'cloud', 3, 2);
      expect(store.completeHandoff('project', 'cloud', 3, 2)).toMatchObject({
        writerNodeId: 'cloud',
        epoch: 4,
        manifest: next,
      });
    } finally {
      otherHostConnection.close();
    }
  });

  it('rejects a delayed upload from before the owner paused and resumed synchronization', () => {
    store.putBlob('project', 'office', 1, originalHash, original);
    store.checkpoint('project', 'office', 1, 0, first);
    expect(store.invalidateWriter('project', 1)).toMatchObject({
      writerNodeId: 'office',
      epoch: 2,
      revision: 1,
      manifest: first,
    });
    expect(() => store.invalidateWriter('project', 1)).toThrow();
    expect(() => store.checkpoint('project', 'office', 1, 1, first)).toThrow();
    expect(() => store.putBlob('project', 'office', 1, changedHash, changed)).toThrow();
    expect(store.checkpoint('project', 'office', 2, 1, first).revision).toBe(1);
  });

  it('rejects ambiguous, out-of-scope and incomplete trees without publishing them', () => {
    store.putBlob('project', 'office', 1, originalHash, original);
    const invalid: WorkspaceSyncManifest[] = [
      { directories: ['../outside'], files: {} },
      { directories: ['.'], files: {} },
      { directories: ['One', 'one'], files: {} },
      { directories: ['d'], files: { d: originalHash } },
      { directories: [], files: { 'missing/file': originalHash } },
      { directories: ['actual'], files: { 'Actual/file': originalHash } },
    ];
    for (const manifest of invalid)
      expect(() => store.checkpoint('project', 'office', 1, 0, manifest)).toThrow();
    expect(store.status('project')?.revision).toBe(0);
    expect(store.checkpoint('project', 'office', 1, 0, { directories: [], files: {} }).revision).toBe(1);
  });

  it('keeps all ordinary project files and verifies a large file assembled from ordered chunks', () => {
    const part = Buffer.alloc(8 * 1024 * 1024, 0xe7);
    const partHash = hash(part);
    const tail = Buffer.from([7, 5]);
    const tailHash = hash(tail);
    const completeHash = createHash('sha256')
      .update(part)
      .update(part)
      .update(part)
      .update(part)
      .update(tail)
      .digest('hex');
    const parts = [partHash, partHash, partHash, partHash, tailHash];
    const commonFiles = {
      '.env': tailHash,
      '.git/config': tailHash,
      'node_modules/project/index.js': tailHash,
    };
    const directories = ['.git', 'node_modules', 'node_modules/project'];
    store.putBlob('project', 'office', 1, partHash, part);
    store.putBlob('project', 'office', 1, tailHash, tail);
    const badHash = hash(Buffer.from('different content'));
    expect(() =>
      store.checkpoint('project', 'office', 1, 0, {
        files: { ...commonFiles, 'large.bin': badHash },
        directories,
        chunks: { [badHash]: parts },
      }),
    ).toThrow();
    expect(() =>
      store.checkpoint('project', 'office', 1, 0, {
        files: { 'large.bin': completeHash },
        directories: [],
        chunks: { [completeHash]: [tailHash, partHash, ...parts.slice(2)] },
      }),
    ).toThrow();
    const verified = store.checkpoint('project', 'office', 1, 0, {
      files: { ...commonFiles, 'large.bin': completeHash },
      directories,
      chunks: { [completeHash]: parts },
    });
    expect(verified.revision).toBe(1);
    const restored = createHash('sha256');
    for (const chunkHash of store.getRevision('project', 1).chunks![completeHash])
      restored.update(store.readBlob('project', 1, chunkHash));
    expect(restored.digest('hex')).toBe(completeHash);
    expect(() => store.readBlob('project', 1, completeHash)).toThrow();
  });
});
