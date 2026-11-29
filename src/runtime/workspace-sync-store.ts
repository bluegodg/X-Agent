import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openAssignmentJournal } from '../adapters/harness/assignment-journal.js';
import { MAX_WORKSPACE_FILE_BYTES, WorkspaceError } from '../kernel/workspaces/index.js';
import {
  canonicalWorkspaceManifest,
  WORKSPACE_SYNC_CHUNK_BYTES,
  type WorkspaceSyncManifest,
} from '../kernel/workspaces/sync-scope.js';
export type { WorkspaceSyncManifest } from '../kernel/workspaces/sync-scope.js';

export interface WorkspaceSyncStatus {
  workspaceId: string;
  writerNodeId: string;
  epoch: number;
  revision: number;
  manifest: WorkspaceSyncManifest;
  targetNodeId?: string;
}
export type WorkspaceSyncHead = Omit<WorkspaceSyncStatus, 'manifest'>;

const schema = `
  CREATE TABLE sync_workspaces (
    id TEXT PRIMARY KEY, writer_node TEXT NOT NULL, epoch INTEGER NOT NULL,
    revision INTEGER NOT NULL, target_node TEXT
  );
  CREATE TABLE sync_snapshots (
    workspace_id TEXT NOT NULL, revision INTEGER NOT NULL, manifest TEXT NOT NULL,
    PRIMARY KEY(workspace_id, revision)
  );
  CREATE TABLE sync_blobs (
    workspace_id TEXT NOT NULL, hash TEXT NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY(workspace_id, hash)
  );
`;

function validateIdentity(value: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 500)
    throw new WorkspaceError('INVALID', '工作区或设备编号无效');
}

function validateHash(value: string) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))
    throw new WorkspaceError('INVALID', '文件版本必须是 SHA-256');
}

function validateCounter(value: number) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new WorkspaceError('INVALID', '工作区修订号或写入任期无效');
}

function expectedBlobs(manifest: WorkspaceSyncManifest): Set<string> {
  const hashes = new Set<string>();
  for (const hash of Object.values(manifest.files)) {
    for (const part of manifest.chunks?.[hash] ?? [hash]) hashes.add(part);
  }
  return hashes;
}

export class WorkspaceSyncStore {
  private readonly db: DatabaseSync;
  // Concurrent checkouts can interleave downloads from different immutable snapshots.
  private readonly recentReadIndexes = new Map<string, Set<string>>();
  private readonly fileCounts = new Map<string, { revision: number; count: number }>();

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true });
    this.db = openAssignmentJournal(join(directory, 'workspace-sync.sqlite'), schema);
  }

  close() {
    this.db.close();
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  head(workspaceId: string): WorkspaceSyncHead | undefined {
    const row = this.db
      .prepare('SELECT writer_node,epoch,revision,target_node FROM sync_workspaces WHERE id=?')
      .get(workspaceId);
    if (!row) return;
    return {
      workspaceId,
      writerNodeId: String(row.writer_node),
      epoch: Number(row.epoch),
      revision: Number(row.revision),
      ...(row.target_node ? { targetNodeId: String(row.target_node) } : {}),
    };
  }

  fileCount(workspaceId: string, revision: number): number {
    if (revision === 0) return 0;
    const cached = this.fileCounts.get(workspaceId);
    if (cached?.revision === revision) return cached.count;
    const count = Object.keys(this.getRevision(workspaceId, revision).files).length;
    this.fileCounts.set(workspaceId, { revision, count });
    return count;
  }

  status(workspaceId: string): WorkspaceSyncStatus | undefined {
    const row = this.db
      .prepare(
        'SELECT w.*, s.manifest FROM sync_workspaces w LEFT JOIN sync_snapshots s ON s.workspace_id=w.id AND s.revision=w.revision WHERE w.id=?',
      )
      .get(workspaceId);
    if (!row) return undefined;
    return {
      workspaceId,
      writerNodeId: String(row.writer_node),
      epoch: Number(row.epoch),
      revision: Number(row.revision),
      manifest: row.manifest
        ? (JSON.parse(String(row.manifest)) as WorkspaceSyncManifest)
        : { files: {}, directories: [] },
      ...(row.target_node ? { targetNodeId: String(row.target_node) } : {}),
    };
  }

  list(): WorkspaceSyncStatus[] {
    return this.db
      .prepare('SELECT id FROM sync_workspaces ORDER BY id')
      .all()
      .map((row) => this.require(String(row.id)));
  }

  private require(workspaceId: string): WorkspaceSyncStatus {
    const state = this.status(workspaceId);
    if (!state) throw new WorkspaceError('NOT_FOUND', '工作区尚未启用同步');
    return state;
  }

  enable(workspaceId: string, writerNodeId: string): WorkspaceSyncStatus {
    validateIdentity(workspaceId);
    validateIdentity(writerNodeId);
    return this.transaction(() => {
      // Restart or repeated enrollment must not reset a workspace which already changed devices.
      this.db
        .prepare('INSERT OR IGNORE INTO sync_workspaces(id,writer_node,epoch,revision) VALUES (?,?,1,0)')
        .run(workspaceId, writerNodeId);
      return this.require(workspaceId);
    });
  }

  private assertWriter(workspaceId: string, nodeId: string, epoch: number) {
    validateCounter(epoch);
    const writer = this.db
      .prepare('SELECT writer_node,epoch,target_node FROM sync_workspaces WHERE id=?')
      .get(workspaceId);
    if (!writer) throw new WorkspaceError('NOT_FOUND', '工作区尚未启用同步');
    if (writer.writer_node !== nodeId || Number(writer.epoch) !== epoch || writer.target_node)
      throw new WorkspaceError('CONFLICT', '当前设备没有此工作区的活动写入权');
  }

  private missing(workspaceId: string, hashes: Iterable<string>): string[] {
    const exists = this.db.prepare('SELECT 1 FROM sync_blobs WHERE workspace_id=? AND hash=?');
    const missing: string[] = [];
    for (const hash of new Set(hashes)) {
      validateHash(hash);
      if (!exists.get(workspaceId, hash)) missing.push(hash);
    }
    return missing;
  }

  missingBlobs(workspaceId: string, nodeId: string, epoch: number, hashes: string[]): string[] {
    this.assertWriter(workspaceId, nodeId, epoch);
    return this.missing(workspaceId, hashes);
  }

  putBlob(workspaceId: string, nodeId: string, epoch: number, hash: string, bytes: Uint8Array): void {
    validateHash(hash);
    if (!(bytes instanceof Uint8Array)) throw new WorkspaceError('INVALID', '同步上传需要文件字节');
    if (bytes.byteLength > MAX_WORKSPACE_FILE_BYTES)
      throw new WorkspaceError('TOO_LARGE', '单次同步上传超过 32 MiB，请分块传输');
    if (createHash('sha256').update(bytes).digest('hex') !== hash)
      throw new WorkspaceError('CONFLICT', '上传文件内容与版本不符');
    this.transaction(() => {
      this.assertWriter(workspaceId, nodeId, epoch);
      this.db
        .prepare('INSERT OR IGNORE INTO sync_blobs(workspace_id,hash,bytes) VALUES(?,?,?)')
        .run(workspaceId, hash, bytes);
    });
  }

  private verifyLargeFiles(
    workspaceId: string,
    manifest: WorkspaceSyncManifest,
    previous: WorkspaceSyncManifest,
  ) {
    const load = this.db.prepare('SELECT bytes FROM sync_blobs WHERE workspace_id=? AND hash=?');
    for (const [fileHash, parts] of Object.entries(manifest.chunks ?? {})) {
      if (JSON.stringify(previous.chunks?.[fileHash]) === JSON.stringify(parts)) continue;
      const checksum = createHash('sha256');
      let length = 0;
      for (const [index, hash] of parts.entries()) {
        const bytes = load.get(workspaceId, hash)?.bytes;
        if (
          !(bytes instanceof Uint8Array) ||
          !bytes.length ||
          bytes.length > WORKSPACE_SYNC_CHUNK_BYTES ||
          (index !== parts.length - 1 && bytes.length !== WORKSPACE_SYNC_CHUNK_BYTES)
        )
          throw new WorkspaceError('CONFLICT', '文件分块缺失或长度与清单不符');
        checksum.update(bytes);
        length += bytes.length;
      }
      if (length <= MAX_WORKSPACE_FILE_BYTES || checksum.digest('hex') !== fileHash)
        throw new WorkspaceError('CONFLICT', '分块拼接后的文件长度或完整版本不符');
    }
  }

  checkpoint(
    workspaceId: string,
    nodeId: string,
    epoch: number,
    baseRevision: number,
    input: WorkspaceSyncManifest,
  ): WorkspaceSyncStatus {
    validateCounter(baseRevision);
    const manifest = canonicalWorkspaceManifest(input);
    const serialized = JSON.stringify(manifest);
    return this.transaction(() => {
      this.assertWriter(workspaceId, nodeId, epoch);
      const head = this.require(workspaceId);
      const same = head.revision > 0 && JSON.stringify(head.manifest) === serialized;
      if (same && (head.revision === baseRevision || head.revision === baseRevision + 1)) return head;
      if (head.revision !== baseRevision)
        throw new WorkspaceError('CONFLICT', '工作区已从其他版本更新，请核对最近同步版本');
      if (this.missing(workspaceId, expectedBlobs(manifest)).length)
        throw new WorkspaceError('CONFLICT', '文件尚未全部上传，当前工作区版本保持有效');
      this.verifyLargeFiles(workspaceId, manifest, head.manifest);
      const revision = head.revision + 1;
      this.db
        .prepare('INSERT INTO sync_snapshots(workspace_id,revision,manifest) VALUES(?,?,?)')
        .run(workspaceId, revision, serialized);
      this.db.prepare('UPDATE sync_workspaces SET revision=? WHERE id=?').run(revision, workspaceId);
      return { ...head, revision, manifest };
    });
  }

  getRevision(workspaceId: string, revision: number): WorkspaceSyncManifest {
    validateCounter(revision);
    const snapshot = this.db
      .prepare('SELECT manifest FROM sync_snapshots WHERE workspace_id=? AND revision=?')
      .get(workspaceId, revision);
    if (!snapshot) throw new WorkspaceError('NOT_FOUND', '找不到此工作区的指定版本');
    return JSON.parse(String(snapshot.manifest)) as WorkspaceSyncManifest;
  }

  readBlob(workspaceId: string, revision: number, hash: string): Buffer {
    validateHash(hash);
    validateCounter(revision);
    const key = `${workspaceId}/${revision}`;
    const hashes = this.recentReadIndexes.get(key) ?? expectedBlobs(this.getRevision(workspaceId, revision));
    this.recentReadIndexes.delete(key);
    this.recentReadIndexes.set(key, hashes);
    if (this.recentReadIndexes.size > 8)
      this.recentReadIndexes.delete(this.recentReadIndexes.keys().next().value!);
    if (!hashes.has(hash)) throw new WorkspaceError('NOT_FOUND', '文件未包含在此工作区版本中');
    const value = this.db
      .prepare('SELECT bytes FROM sync_blobs WHERE workspace_id=? AND hash=?')
      .get(workspaceId, hash)?.bytes;
    if (!(value instanceof Uint8Array)) throw new Error('已发布工作区版本的文件数据缺失');
    return Buffer.from(value);
  }

  /** Fence outstanding copies of the old permission when the owner pauses an active writer. */
  invalidateWriter(workspaceId: string, epoch: number): WorkspaceSyncStatus {
    return this.transaction(() => {
      const current = this.require(workspaceId);
      if (current.epoch !== epoch || current.targetNodeId)
        throw new WorkspaceError('CONFLICT', '工作区写入任期已变化或正在交接');
      this.db.prepare('UPDATE sync_workspaces SET epoch=epoch+1 WHERE id=?').run(workspaceId);
      return this.require(workspaceId);
    });
  }

  beginHandoff(
    workspaceId: string,
    writerNodeId: string,
    targetNodeId: string,
    epoch: number,
    revision: number,
  ): WorkspaceSyncStatus {
    validateIdentity(targetNodeId);
    if (writerNodeId === targetNodeId) throw new WorkspaceError('INVALID', '目标设备已经是当前写入设备');
    return this.transaction(() => {
      const state = this.require(workspaceId);
      if (
        !revision ||
        state.revision !== revision ||
        state.epoch !== epoch ||
        state.writerNodeId !== writerNodeId ||
        (state.targetNodeId && state.targetNodeId !== targetNodeId)
      )
        throw new WorkspaceError('CONFLICT', '交接所依据的设备或工作区版本已经变化');
      this.db.prepare('UPDATE sync_workspaces SET target_node=? WHERE id=?').run(targetNodeId, workspaceId);
      return { ...state, targetNodeId };
    });
  }

  completeHandoff(
    workspaceId: string,
    targetNodeId: string,
    epoch: number,
    revision: number,
  ): WorkspaceSyncStatus {
    return this.transaction(() => {
      const state = this.require(workspaceId);
      if (
        state.epoch === epoch + 1 &&
        state.revision === revision &&
        state.writerNodeId === targetNodeId &&
        !state.targetNodeId
      )
        return state;
      if (
        !revision ||
        state.revision !== revision ||
        state.epoch !== epoch ||
        state.targetNodeId !== targetNodeId
      )
        throw new WorkspaceError('CONFLICT', '目标设备确认的版本与待交接工作区不符');
      this.db
        .prepare('UPDATE sync_workspaces SET writer_node=?,epoch=epoch+1,target_node=NULL WHERE id=?')
        .run(targetNodeId, workspaceId);
      return this.require(workspaceId);
    });
  }

  cancelHandoff(workspaceId: string, epoch: number): WorkspaceSyncStatus {
    return this.transaction(() => {
      const state = this.require(workspaceId);
      if (state.epoch !== epoch) throw new WorkspaceError('CONFLICT', '交接已结束，请重新核对当前设备');
      if (!state.targetNodeId) return state;
      this.db
        .prepare('UPDATE sync_workspaces SET target_node=NULL,epoch=epoch+1 WHERE id=?')
        .run(workspaceId);
      return this.require(workspaceId);
    });
  }
}
