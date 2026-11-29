import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, realpath, rmdir, symlink, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { openAssignmentJournal } from '../../adapters/harness/assignment-journal.js';
import { resolveBoundedPath } from '../../connectors/files.js';
import { MAX_WORKSPACE_FILE_BYTES, portableWorkspacePath } from '../../kernel/workspaces/index.js';
import {
  canonicalWorkspaceManifest,
  isWorkspaceSyncExcluded,
  workspaceManifestDelta,
  type WorkspaceSyncManifest,
  type WorkspaceSyncLink,
} from '../../kernel/workspaces/sync-scope.js';
import {
  checkedSyncPath,
  digestSyncFile,
  fileStamp,
  installSyncFile,
  readSyncBlob,
} from './workspace-sync-files.js';
import type { WorkspaceDeviceFiles } from '../workspace-node-files.js';

export interface SyncDeviceAssignment {
  workspaceId: string;
  rootPath?: string;
  mode: 'writer' | 'replica';
  epoch: number;
  revision: number;
  manifest: WorkspaceSyncManifest;
  barrier?: string;
}

export interface SyncDeviceReport {
  epoch: number;
  revision: number;
  state: 'ready' | 'conflict' | 'error';
  rootPath?: string;
  barrier?: string;
  message?: string;
}

interface CommitRequest {
  epoch: number;
  baseRevision: number;
  manifest: WorkspaceSyncManifest;
}
export interface WorkspaceSyncTransport {
  assignments(): Promise<SyncDeviceAssignment[]>;
  missing(workspaceId: string, epoch: number, hashes: string[]): Promise<string[]>;
  upload(workspaceId: string, epoch: number, hash: string, bytes: Buffer): Promise<void>;
  download(workspaceId: string, revision: number, hash: string): Promise<Buffer>;
  commit(workspaceId: string, request: CommitRequest): Promise<{ revision: number }>;
  report(workspaceId: string, report: SyncDeviceReport): Promise<void>;
}

interface TreeVersion {
  revision: number;
  manifest: WorkspaceSyncManifest;
}
interface DeviceBaseline extends TreeVersion {
  epoch: number;
  mode: SyncDeviceAssignment['mode'];
  rootPath: string;
  // Written before the first local mutation or remote commit; recover even if the acknowledgement was lost.
  applying?: TreeVersion;
  uploading?: WorkspaceSyncManifest;
}
type FileStamp = { stamp: string; hash: string; chunks?: string[]; verifiedAt: number };
const coarseTimestampWindowMs = 4_000;
const coarseTimestampAuditMs = 10 * 60_000;
const hashBytes = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const emptyManifest = (): WorkspaceSyncManifest => ({ files: {}, directories: [] });
const equalTrees = (a: WorkspaceSyncManifest, b: WorkspaceSyncManifest) =>
  JSON.stringify(a) === JSON.stringify(b);
class SyncConflict extends Error {}
function conflict(path: string): never {
  throw new SyncConflict('本机还有未同步的改动，已保留原文件：' + path);
}
function entries(manifest: WorkspaceSyncManifest): Map<string, string> {
  const executable = new Set(manifest.executables);
  return new Map([
    ...manifest.directories.map((path) => [path, 'directory'] as const),
    ...Object.entries(manifest.files).map(
      ([path, hash]) => [path, executable.has(path) ? hash + ':executable' : hash] as const,
    ),
    ...Object.entries(manifest.links ?? {}).map(([path, entry]) => [path, JSON.stringify(entry)] as const),
  ]);
}
type LocalBlobs = Map<string, { path: string; fileHash: string; index?: number }>;
function indexFile(sources: LocalBlobs, path: string, fileHash: string, chunks?: string[]) {
  if (chunks) chunks.forEach((piece, index) => sources.set(piece, { path, fileHash, index }));
  else sources.set(fileHash, { path, fileHash });
}
function sourceBlobs(manifest: WorkspaceSyncManifest) {
  const sources: LocalBlobs = new Map();
  for (const [path, hash] of Object.entries(manifest.files))
    indexFile(sources, path, hash, manifest.chunks?.[hash]);
  return sources;
}
export function syncedWorkspacePath(dataDir: string, workspaceId: string) {
  return resolve(dataDir, 'workspace-sync-replicas', hashBytes(workspaceId));
}

export class WorkspaceSyncDevice {
  private readonly db: DatabaseSync;
  private active?: Promise<void>;
  private signal?: AbortSignal;
  private stamps = new Map<string, Map<string, FileStamp>>();
  constructor(
    private readonly files: WorkspaceDeviceFiles,
    private readonly dataDir: string,
    private readonly transport: WorkspaceSyncTransport,
  ) {
    mkdirSync(dataDir, { recursive: true });
    this.db = openAssignmentJournal(
      join(dataDir, 'workspace-sync-device.sqlite'),
      'CREATE TABLE workspace_baselines (id TEXT PRIMARY KEY, value TEXT NOT NULL)',
    );
  }
  close() {
    this.db.close();
  }
  tick(signal?: AbortSignal): Promise<void> {
    if (this.active) return this.active;
    this.signal = signal;
    this.active = this.poll().finally(() => {
      this.active = undefined;
      this.signal = undefined;
    });
    return this.active;
  }
  private state(id: string): DeviceBaseline | undefined {
    const row = this.db.prepare('SELECT value FROM workspace_baselines WHERE id=?').get(id);
    return row ? JSON.parse(String(row.value)) : undefined;
  }
  private save(id: string, state: DeviceBaseline) {
    this.db
      .prepare(
        'INSERT INTO workspace_baselines VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
      )
      .run(id, JSON.stringify(state));
  }
  private async poll() {
    const assignments = await this.transport.assignments();
    for (const id of this.stamps.keys())
      if (!assignments.some((workspace) => workspace.workspaceId === id)) this.stamps.delete(id);
    let deliveryError: unknown;
    for (const assignment of assignments) {
      this.signal?.throwIfAborted();
      let report: SyncDeviceReport;
      try {
        report = await this.synchronize(assignment);
      } catch (error) {
        this.signal?.throwIfAborted();
        report = {
          epoch: assignment.epoch,
          revision: this.state(assignment.workspaceId)?.revision ?? 0,
          ...(assignment.barrier && { barrier: assignment.barrier }),
          state: error instanceof SyncConflict ? 'conflict' : 'error',
          message: (error instanceof Error ? error.message : String(error)).slice(0, 4096),
        };
      }
      try {
        await this.transport.report(assignment.workspaceId, report);
      } catch (error) {
        deliveryError = error;
      }
    }
    if (deliveryError) throw deliveryError;
  }

  private async root(assignment: SyncDeviceAssignment): Promise<string> {
    const managed = syncedWorkspacePath(this.dataDir, assignment.workspaceId);
    const chosen = assignment.rootPath ?? managed;
    if (relative(managed, resolve(chosen)) === '') {
      const deviceRoot = await realpath(this.dataDir);
      // No file writes follow a replaced parent, even on a previously unused device.
      for (const dir of [dirname(managed), managed]) {
        const checked = await resolveBoundedPath(dir, [deviceRoot], true);
        if (relative(resolve(dir), checked) !== '') throw new SyncConflict('设备副本目录已被替换');
        await mkdir(checked).catch((error) => {
          if (error.code !== 'EEXIST') throw error;
        });
      }
    }
    const path = await this.files.resolve({ rootPath: chosen, access: 'read' });
    if (relative(resolve(chosen), path) !== '') throw new SyncConflict('已登记工作区的目录位置发生变化');
    if (relative(this.dataDir, path) === '')
      throw new SyncConflict('工作区包含节点自身的数据库，不能作为完整同步工作区');
    return path;
  }

  private async scan(
    id: string,
    rootPath: string,
    verify: boolean,
    inherited: WorkspaceSyncManifest,
  ): Promise<WorkspaceSyncManifest> {
    const manifest: WorkspaceSyncManifest = { files: Object.create(null), directories: [] };
    const links: Record<string, WorkspaceSyncLink> = Object.create(null);
    const chunks: Record<string, string[]> = Object.create(null);
    const executables: string[] = [];
    const priorExecutable = new Set(inherited.executables);
    const old = this.stamps.get(id);
    const current = new Map<string, FileStamp>();
    const directory = async (prefix: string) => {
      const parent = join(rootPath, prefix);
      const real = await resolveBoundedPath(parent, [rootPath]);
      if (relative(parent, real) !== '') throw new SyncConflict('扫描期间目录已被替换：' + prefix);
      for (const item of await readdir(real, { withFileTypes: true })) {
        this.signal?.throwIfAborted();
        const path = prefix ? prefix + '/' + item.name : item.name;
        if (isWorkspaceSyncExcluded(path)) continue;
        portableWorkspacePath(path);
        if (relative(resolve(this.dataDir), join(rootPath, path)) === '')
          throw new SyncConflict('工作区包含节点自身的数据库，不能作为完整同步工作区：' + path);
        if (item.isSymbolicLink()) {
          try {
            const target = await resolveBoundedPath(join(rootPath, path), [rootPath]);
            const details = await lstat(target);
            if (!details.isFile() && !details.isDirectory()) throw new Error('不支持的链接类型');
            links[path] = {
              target: relative(rootPath, target).split(sep).join('/') || '.',
              kind: details.isDirectory() ? 'directory' : 'file',
            };
          } catch {
            throw new SyncConflict('无法完整同步外部、失效或特殊文件链接：' + path);
          }
        } else if (item.isDirectory()) {
          manifest.directories.push(path);
          await directory(path);
        } else if (item.isFile()) {
          const info = await lstat(join(rootPath, path), { bigint: true });
          if (!info.isFile()) throw new Error('同步扫描期间文件类型已更改：' + path);
          const stamp = fileStamp(info);
          const cached = old?.get(path);
          const now = Date.now();
          // FAT-family volumes can give many successive, same-size writes exactly the same timestamps.
          const coarse = info.mtimeNs % 10_000_000n === 0n && info.ctimeNs % 10_000_000n === 0n;
          const recent = coarse && Math.abs(now - Number(info.mtimeMs)) < coarseTimestampWindowMs;
          const audit =
            coarse &&
            cached &&
            (now < cached.verifiedAt || now - cached.verifiedAt >= coarseTimestampAuditMs);
          const digest: FileStamp =
            !verify && !recent && !audit && cached?.stamp === stamp
              ? cached
              : { ...(await digestSyncFile(rootPath, path, info, this.signal)), verifiedAt: now };
          manifest.files[path] = digest.hash;
          // Windows does not expose POSIX executable bits. Carry that attribute with a replicated file.
          if (process.platform === 'win32' ? priorExecutable.has(path) : (info.mode & 0o111n) !== 0n)
            executables.push(path);
          if (digest.chunks) chunks[digest.hash] = digest.chunks;
          if (!recent) current.set(path, digest);
        } else throw new SyncConflict('工作区含有不支持复制的特殊文件：' + path);
      }
    };
    await directory('');
    const canonical = canonicalWorkspaceManifest({ ...manifest, chunks, links, executables });
    this.stamps.set(id, current);
    return canonical;
  }

  private async synchronize(assignment: SyncDeviceAssignment): Promise<SyncDeviceReport> {
    const { workspaceId, epoch, revision, mode, barrier } = assignment;
    if (mode === 'replica' && revision === 0) throw new Error('正在等待第一个已同步版本');
    const head = canonicalWorkspaceManifest(assignment.manifest);
    const rootPath = await this.root(assignment);
    let baseline = this.state(workspaceId);
    let local = await this.scan(
      workspaceId,
      rootPath,
      !!barrier || !!baseline?.applying,
      baseline?.applying?.manifest ?? baseline?.manifest ?? head,
    );
    if (baseline && relative(baseline.rootPath, rootPath) !== '')
      throw new SyncConflict('设备登记的原目录已变更，需要核对本地修改');
    baseline ??= { epoch, mode, rootPath, revision: 0, manifest: emptyManifest() };
    if (Math.max(baseline.revision, baseline.applying?.revision ?? 0) > revision || baseline.epoch > epoch)
      throw new SyncConflict('Host 版本或写入任期落后于设备最近确认的记录');
    if (baseline.uploading && equalTrees(baseline.uploading, head)) {
      baseline = { epoch: baseline.epoch, mode: baseline.mode, rootPath, revision, manifest: head };
      this.save(workspaceId, baseline);
    }
    const interruptedCheckout = baseline.applying;
    if (interruptedCheckout) {
      // A cancelled handoff can make the old download unavailable. Only reuse disk entries
      // which still match the original baseline or the recorded, interrupted checkout.
      this.validateApply(baseline.manifest, local, interruptedCheckout.manifest);
      baseline = { ...baseline, manifest: local, applying: undefined };
    }

    let confirmedRevision = revision;
    const currentWriter =
      mode === 'writer' && baseline.revision === revision && equalTrees(baseline.manifest, head);
    if (currentWriter && (revision === 0 || !equalTrees(local, head))) {
      const request = { epoch, baseRevision: revision, manifest: local };
      const pathsByHash = sourceBlobs(local);
      const previous = sourceBlobs(head);
      const hashes = [...pathsByHash.keys()].filter((hash) => !previous.has(hash));
      for (let offset = 0; offset < hashes.length; offset += 256) {
        const missing = await this.transport.missing(workspaceId, epoch, hashes.slice(offset, offset + 256));
        for (const hash of missing) {
          this.signal?.throwIfAborted();
          const entry = pathsByHash.get(hash);
          if (!entry) throw new Error('Host 请求了本次清单之外的内容');
          await this.transport.upload(
            workspaceId,
            epoch,
            hash,
            await readSyncBlob(rootPath, entry.path, hash, entry.index),
          );
        }
      }
      // Protect both sides of a commit whose response can be lost.
      this.save(workspaceId, { ...baseline, uploading: local });
      confirmedRevision = (await this.transport.commit(workspaceId, request)).revision;
      baseline = { epoch, mode, revision: confirmedRevision, manifest: local, rootPath };
      this.save(workspaceId, baseline);
    } else if (!equalTrees(local, head)) {
      const next = { revision, manifest: head };
      await this.files.resolveNativeRoot({ rootPath, access: 'write' });
      this.validateApply(baseline.manifest, local, head);
      this.save(workspaceId, { ...baseline, applying: next });
      await this.apply(workspaceId, rootPath, baseline.manifest, local, next);
      if (!equalTrees(head, await this.scan(workspaceId, rootPath, true, head))) conflict(rootPath);
      this.save(workspaceId, { ...next, epoch, mode, rootPath });
      local = head;
    } else if (
      !this.state(workspaceId) ||
      baseline.epoch !== epoch ||
      baseline.mode !== mode ||
      baseline.revision !== revision ||
      baseline.uploading ||
      interruptedCheckout
    ) {
      this.save(workspaceId, { epoch, mode, revision, manifest: head, rootPath });
    }
    if (barrier && !equalTrees(local, await this.scan(workspaceId, rootPath, true, local)))
      throw new Error('最终同步期间文件发生变化，正在重新核对');
    return { state: 'ready', revision: confirmedRevision, epoch, rootPath, ...(barrier && { barrier }) };
  }

  private validateApply(
    base: WorkspaceSyncManifest,
    local: WorkspaceSyncManifest,
    target: WorkspaceSyncManifest,
  ) {
    const before = entries(base),
      actual = entries(local),
      after = entries(target);
    for (const path of new Set([...before.keys(), ...actual.keys(), ...after.keys()]))
      if (actual.get(path) !== before.get(path) && actual.get(path) !== after.get(path)) conflict(path);
  }

  private async apply(
    id: string,
    rootPath: string,
    base: WorkspaceSyncManifest,
    local: WorkspaceSyncManifest,
    target: TreeVersion,
  ) {
    this.validateApply(base, local, target.manifest);
    await this.files.resolveNativeRoot({ rootPath, access: 'write' });
    const after = entries(target.manifest);
    const sources = sourceBlobs(local);
    const availableFiles = new Map(Object.entries(local.files));
    const targetDirectories = new Set(target.manifest.directories);
    const targetNames = new Set([...after.keys()].map((path) => path.normalize('NFC').toLowerCase()));
    const removeLater: string[] = [];
    const removeFile = async (path: string) => {
      const checked = await checkedSyncPath(rootPath, path);
      if ((await digestSyncFile(rootPath, path)).hash !== local.files[path]) conflict(path);
      await unlink(checked);
      availableFiles.delete(path);
    };
    const binding = { rootPath, access: 'write' as const };
    for (const [path, prior] of Object.entries(local.links ?? {})) {
      if (after.get(path) === JSON.stringify(prior)) continue;
      const parent = await checkedSyncPath(rootPath, dirname(path));
      const full = join(parent, path.split('/').at(-1)!);
      if (
        !(await lstat(full)).isSymbolicLink() ||
        relative(join(rootPath, prior.target), await realpath(full)) !== ''
      )
        conflict(path);
      await unlink(full);
    }
    for (const path of Object.keys(local.files)) {
      if (Object.hasOwn(target.manifest.files, path)) continue;
      const parent = path.slice(0, path.lastIndexOf('/'));
      if (
        !targetNames.has(path.normalize('NFC').toLowerCase()) &&
        (!path.includes('/') || targetDirectories.has(parent))
      )
        removeLater.push(path);
      else await removeFile(path);
    }
    for (const path of [...local.directories].sort((left, right) => right.length - left.length)) {
      if (after.get(path) === 'directory') continue;
      const full = join(rootPath, path);
      const checked = await resolveBoundedPath(full, [rootPath]);
      if (relative(full, checked) !== '') conflict(path);
      // A local-only or excluded child is preserved. Never recursively remove a workspace directory.
      await rmdir(checked);
    }
    const localDirs = new Set(local.directories);
    for (const path of target.manifest.directories)
      if (!localDirs.has(path)) {
        await checkedSyncPath(rootPath, path, true);
        await this.files.execute(binding, { kind: 'mkdir', path });
      }
    const localExec = new Set(local.executables);
    const targetExec = new Set(target.manifest.executables);
    for (const [path, hash] of Object.entries(target.manifest.files)) {
      this.signal?.throwIfAborted();
      const previous = Object.hasOwn(local.files, path) ? local.files[path] : undefined;
      if (previous !== hash) {
        await installSyncFile(rootPath, path, hash, target.manifest.chunks?.[hash], previous, (piece) => {
          this.signal?.throwIfAborted();
          const source = sources.get(piece);
          return source && availableFiles.get(source.path) === source.fileHash
            ? readSyncBlob(rootPath, source.path, piece, source.index)
            : this.transport.download(id, target.revision, piece);
        });
        availableFiles.set(path, hash);
        indexFile(sources, path, hash, target.manifest.chunks?.[hash]);
      }
      if (
        process.platform !== 'win32' &&
        (targetExec.has(path) !== localExec.has(path) || (previous !== hash && targetExec.has(path)))
      ) {
        const full = await checkedSyncPath(rootPath, path);
        const mode = (await lstat(full)).mode & 0o777;
        await chmod(full, targetExec.has(path) ? mode | 0o100 : mode & ~0o111);
      }
    }
    for (const path of removeLater) await removeFile(path);
    for (const [path, entry] of Object.entries(target.manifest.links ?? {})) {
      if (JSON.stringify(local.links?.[path]) === JSON.stringify(entry)) continue;
      const full = await checkedSyncPath(rootPath, path, true);
      const dest = await checkedSyncPath(rootPath, entry.target);
      const junction = process.platform === 'win32' && entry.kind === 'directory';
      await symlink(
        junction ? dest : relative(dirname(full), dest) || '.',
        full,
        junction ? 'junction' : entry.kind === 'directory' ? 'dir' : 'file',
      );
    }
  }
}

export async function runWorkspaceSync(
  device: WorkspaceSyncDevice,
  options: { signal: AbortSignal; intervalMs?: number; onError?(error: unknown): void },
) {
  try {
    while (!options.signal.aborted) {
      try {
        await device.tick(options.signal);
      } catch (error) {
        if (!options.signal.aborted) options.onError?.(error);
      }
      await delay(options.intervalMs ?? 5000, undefined, { signal: options.signal }).catch(() => {});
    }
  } finally {
    device.close();
  }
}

export function workspaceSyncHttp(
  request: (route: string, init: RequestInit) => Promise<Response>,
): WorkspaceSyncTransport {
  const prefix = 'workspace-sync';
  const current = new Map<string, TreeVersion>();
  const root = (id: string) => prefix + '/' + encodeURIComponent(id);
  const post = (route: string, body: unknown) =>
    request(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return {
    async assignments() {
      const { assignments } = (await (await request(prefix + '?summary=1', { method: 'GET' })).json()) as {
        assignments: Omit<SyncDeviceAssignment, 'manifest'>[];
      };
      const active = new Set(assignments.map((item) => item.workspaceId));
      for (const id of current.keys()) if (!active.has(id)) current.delete(id);
      const result: SyncDeviceAssignment[] = [];
      for (const item of assignments) {
        let version = current.get(item.workspaceId);
        if (version?.revision !== item.revision) {
          const manifest =
            item.revision === 0
              ? emptyManifest()
              : canonicalWorkspaceManifest(
                  await (
                    await request(root(item.workspaceId) + '/manifest?revision=' + item.revision, {
                      method: 'GET',
                    })
                  ).json(),
                );
          version = { revision: item.revision, manifest };
          current.set(item.workspaceId, version);
        }
        result.push({ ...item, manifest: version.manifest });
      }
      return result;
    },
    missing: async (id, epoch, hashes) =>
      (await (await post(root(id) + '/missing', { epoch, hashes })).json()).missing,
    async upload(id, epoch, hash, bytes) {
      await request(root(id) + '/blobs/' + hash + '?epoch=' + epoch, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: new Uint8Array(bytes),
      });
    },
    async download(id, revision, hash) {
      return fileBytes(
        await request(root(id) + '/blobs/' + hash + '?revision=' + revision, { method: 'GET' }),
      );
    },
    async commit(id, body) {
      const base = current.get(id);
      let payload: object = body;
      if (base?.revision === body.baseRevision && body.baseRevision > 0) {
        const changes = workspaceManifestDelta(base.manifest, body.manifest);
        if (Buffer.byteLength(JSON.stringify(changes)) < Buffer.byteLength(JSON.stringify(body.manifest)))
          payload = { epoch: body.epoch, baseRevision: body.baseRevision, changes };
      }
      const result = await (await post(root(id) + '/commit', payload)).json();
      current.set(id, { revision: result.revision, manifest: body.manifest });
      return { revision: result.revision };
    },
    async report(id, body) {
      await post(root(id) + '/status', body);
    },
  };
}

async function fileBytes(response: Response): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('同步下载缺少文件内容');
  const parts: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_WORKSPACE_FILE_BYTES) {
      await reader.cancel();
      throw new Error('同步文件超过 32 MiB');
    }
    parts.push(value);
  }
  return Buffer.concat(parts, size);
}
