import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { ArtifactRef, IdGenerator, Repository } from '../../kernel/shared/ports.js';
import { MAX_ARTIFACT_BYTES, isTextArtifact } from '../../kernel/execution/contracts.js';
import { scopedPath } from '../../core/files.js';

// The on-disk layout is identical for older records that stored an absolute location.
function storageKey(ref: Pick<ArtifactRef, 'taskId' | 'assignmentId' | 'id'>): string {
  return [ref.taskId, ref.assignmentId, ref.id].join('/');
}

export class ArtifactStore {
  private writes = new Map<string, Promise<ArtifactRef>>();
  constructor(
    private root: string,
    private records: Repository<ArtifactRef>,
    private ids: IdGenerator,
  ) {}
  async put(
    taskId: string,
    assignmentId: string,
    name: string,
    text: string,
    expectedHash?: string,
  ): Promise<ArtifactRef> {
    if (Buffer.byteLength(text) > 1_000_000) throw new Error('Artifact exceeds 1MB');
    return this.putBytes(
      taskId,
      assignmentId,
      name,
      Buffer.from(text),
      'text/plain; charset=utf-8',
      expectedHash,
    );
  }
  async putBytes(
    taskId: string,
    assignmentId: string,
    name: string,
    content: Uint8Array,
    mediaType: string,
    expectedHash?: string,
  ): Promise<ArtifactRef> {
    if (!/^[A-Za-z0-9_-]+$/.test(taskId) || !/^[A-Za-z0-9_-]+$/.test(assignmentId))
      throw new Error('Invalid artifact ownership');
    if (content.byteLength > MAX_ARTIFACT_BYTES) throw new Error('Artifact exceeds 32 MiB');
    if (!name || name.length > 500 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('Invalid artifact name');
    if (mediaType.length > 150 || !/^[\w.+-]+\/[\w.+-]+(?:;\s*charset=utf-8)?$/i.test(mediaType))
      throw new Error('Invalid artifact media type');
    if (isTextArtifact(mediaType) && !isUtf8(content)) throw new Error('Invalid UTF-8 text artifact');
    const contentHash = createHash('sha256').update(content).digest('hex');
    if (expectedHash !== undefined && expectedHash !== contentHash)
      throw new Error('Invalid artifact content hash');
    const key = JSON.stringify([taskId, assignmentId, name, mediaType, contentHash]);
    const pending = this.writes.get(key);
    if (pending) return pending;
    const existing = this.records
      .list()
      .find(
        (a) =>
          a.taskId === taskId &&
          a.assignmentId === assignmentId &&
          a.name === name &&
          a.mediaType === mediaType &&
          a.contentHash === contentHash,
      );
    if (existing) return this.atCurrentRoot(existing);
    const write = async () => {
      const id = this.ids.next();
      await mkdir(this.root, { recursive: true });
      const path = storageKey({ taskId, assignmentId, id });
      const location = await scopedPath(this.root, path, true);
      await mkdir(dirname(location), { recursive: true });
      await scopedPath(this.root, path, true);
      await writeFile(location, content, { flag: 'wx' });
      const artifact = {
        id,
        taskId,
        assignmentId,
        name,
        mediaType,
        contentHash,
        bytes: content.byteLength,
        location,
      };
      try {
        this.records.save({ ...artifact, location: path });
      } catch (error) {
        await unlink(location);
        throw error;
      }
      return artifact;
    };
    const saving = write();
    this.writes.set(key, saving);
    try {
      return await saving;
    } finally {
      this.writes.delete(key);
    }
  }
  private atCurrentRoot(ref: ArtifactRef): ArtifactRef {
    return { ...ref, location: resolve(this.root, storageKey(ref)) };
  }
  get(id: string): ArtifactRef | undefined {
    const ref = this.records.get(id);
    return ref && this.atCurrentRoot(ref);
  }
  list(taskId?: string): ArtifactRef[] {
    return this.records
      .list()
      .filter((a) => !taskId || a.taskId === taskId)
      .map((ref) => this.atCurrentRoot(ref));
  }
  async bytes(id: string, expectedHash?: string): Promise<Buffer> {
    const ref = this.records.get(id);
    if (!ref) throw new Error('Artifact not found');
    if (expectedHash !== undefined && ref.contentHash !== expectedHash)
      throw new Error('Artifact reference no longer matches recorded evidence');
    const path = await scopedPath(this.root, storageKey(ref));
    const info = await lstat(path);
    if (!info.isFile() || info.size > MAX_ARTIFACT_BYTES || info.size !== ref.bytes)
      throw new Error('Artifact content no longer matches recorded evidence');
    const content = await readFile(path);
    if (createHash('sha256').update(content).digest('hex') !== ref.contentHash)
      throw new Error('Artifact content no longer matches recorded evidence');
    return content;
  }
  async text(id: string): Promise<string> {
    const ref = this.records.get(id);
    if (!ref) throw new Error('Artifact not found');
    if (!isTextArtifact(ref.mediaType)) throw new Error('Binary artifact requires a file download');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await this.bytes(id));
  }
}
