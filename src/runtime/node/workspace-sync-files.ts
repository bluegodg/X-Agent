import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, realpath, rename, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { resolveBoundedPath } from '../../connectors/files.js';
import { MAX_WORKSPACE_FILE_BYTES } from '../../kernel/workspaces/index.js';
import { WORKSPACE_SYNC_CHUNK_BYTES } from '../../kernel/workspaces/sync-scope.js';
import { installNewWorkspaceFile } from '../adapters/workspace-file-install.js';

export function fileStamp(info: BigIntStats) {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/');
}
export async function checkedSyncPath(root: string, path: string, creating = false) {
  if (relative(root, await realpath(root)) !== '') throw new Error('工作区根目录已被替换');
  const expected = join(root, path);
  const target = await resolveBoundedPath(expected, [root], creating);
  if (relative(expected, target) !== '') throw new Error('同步文件的路径已被替换：' + path);
  return target;
}
async function readAt(handle: FileHandle, position: number, length: number) {
  const bytes = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(bytes, done, length - done, position + done);
    if (!bytesRead) throw new Error('同步读取期间文件已变更');
    done += bytesRead;
  }
  return bytes;
}
export async function digestSyncFile(root: string, path: string, info?: BigIntStats, signal?: AbortSignal) {
  const full = await checkedSyncPath(root, path);
  const handle = await open(full, 'r');
  try {
    const before = await handle.stat({ bigint: true });
    const stamp = fileStamp(before),
      size = Number(before.size);
    if (!before.isFile() || (info && fileStamp(info) !== stamp) || !Number.isSafeInteger(size))
      throw new Error('同步文件已变更：' + path);
    const total = createHash('sha256');
    const chunks: string[] = [];
    for (let position = 0; position < size; position += WORKSPACE_SYNC_CHUNK_BYTES) {
      signal?.throwIfAborted();
      const bytes = await readAt(handle, position, Math.min(WORKSPACE_SYNC_CHUNK_BYTES, size - position));
      total.update(bytes);
      if (size > MAX_WORKSPACE_FILE_BYTES) chunks.push(createHash('sha256').update(bytes).digest('hex'));
    }
    if (fileStamp(await lstat(full, { bigint: true })) !== stamp)
      throw new Error('扫描期间文件已变更：' + path);
    return { hash: total.digest('hex'), stamp, ...(chunks.length && { chunks }) };
  } finally {
    await handle.close();
  }
}
export async function readSyncBlob(root: string, path: string, hash: string, index?: number) {
  const full = await checkedSyncPath(root, path);
  const handle = await open(full, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('预期普通文件：' + path);
    const position = index === undefined ? 0 : index * WORKSPACE_SYNC_CHUNK_BYTES;
    const size = index === undefined ? info.size : Math.min(WORKSPACE_SYNC_CHUNK_BYTES, info.size - position);
    if (size < 0 || size > MAX_WORKSPACE_FILE_BYTES) throw new Error('文件尺寸已变更：' + path);
    const bytes = await readAt(handle, position, size);
    if (createHash('sha256').update(bytes).digest('hex') !== hash)
      throw new Error('同步读取的文件内容已变更：' + path);
    return bytes;
  } finally {
    await handle.close();
  }
}
export async function installSyncFile(
  root: string,
  path: string,
  hash: string,
  parts: string[] | undefined,
  previous: string | undefined,
  download: (hash: string) => Promise<Buffer>,
) {
  const full = await checkedSyncPath(root, path, true);
  const temp = join(dirname(full), '.x-agent-vfs-' + randomUUID());
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      const total = createHash('sha256');
      for (const piece of parts ?? [hash]) {
        const bytes = await download(piece);
        if (
          bytes.length > MAX_WORKSPACE_FILE_BYTES ||
          createHash('sha256').update(bytes).digest('hex') !== piece
        )
          throw new Error('下载内容校验失败：' + path);
        await handle.writeFile(bytes);
        total.update(bytes);
      }
      if (total.digest('hex') !== hash) throw new Error('下载文件整体版本不符：' + path);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await checkedSyncPath(root, path, true);
    if (previous === undefined) await installNewWorkspaceFile(temp, full);
    else {
      if ((await digestSyncFile(root, path)).hash !== previous)
        throw new Error('本机文件已改变，已保留本地版本：' + path);
      await rename(temp, full);
    }
  } finally {
    await rm(temp, { force: true });
  }
}
