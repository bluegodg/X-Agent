import { randomUUID } from 'node:crypto';
import type { Repository, Entity } from '../../kernel/shared/ports.js';
import { portableWorkspacePath, WorkspaceError, type Workspace } from '../../kernel/workspaces/index.js';
import {
  applyWorkspaceManifestDelta,
  type WorkspaceManifestDelta,
  type WorkspaceSyncManifest,
} from '../../kernel/workspaces/sync-scope.js';
import type {
  SyncDeviceAssignment,
  SyncDeviceReport,
  WorkspaceSyncTransport,
} from '../node/workspace-sync.js';
import type { WorkspaceSyncStore, WorkspaceSyncHead } from '../workspace-sync-store.js';

interface Handoff {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  epoch: number;
  cancelling?: boolean;
}
interface DeviceBinding {
  nodeId: string;
  rootPath?: string;
  observation?: SyncDeviceReport;
  at?: string;
}
export interface SyncControl extends Entity {
  enabled: boolean;
  nodes: DeviceBinding[];
  handoff?: Handoff;
}

// Stored link targets are canonical entries in this revision, relative to its root.
// Consume one requested component at a time so even a link back to "." cannot loop.
function resolveSnapshotPath(manifest: WorkspaceSyncManifest, path: string) {
  let resolved = '.';
  for (const part of path.split('/')) {
    resolved = resolved === '.' ? part : resolved + '/' + part;
    if (manifest.links && Object.hasOwn(manifest.links, resolved))
      resolved = manifest.links[resolved]!.target;
  }
  return resolved;
}

export class WorkspaceSyncFlow {
  constructor(
    private readonly store: WorkspaceSyncStore,
    private readonly controls: Repository<SyncControl>,
    private readonly devices: {
      exists(id: string): boolean;
      online(id: string): boolean;
      busy(workspace: Workspace): boolean;
      cancelTaskMoves?(workspaceId: string, targetNodeId: string): void;
    },
  ) {}

  observe(workspace: Workspace) {
    if (!this.controls.get(workspace.id)) this.enable(workspace, true);
  }

  enable(workspace: Workspace, enabled: boolean) {
    let control = this.controls.get(workspace.id);
    if (!control && enabled) {
      const initial = this.store.enable(workspace.id, workspace.nodeId);
      if (initial.writerNodeId !== workspace.nodeId)
        throw new WorkspaceError('CONFLICT', '初始工作区与已保存的写入设备不一致');
      control = {
        id: workspace.id,
        enabled,
        nodes: [{ nodeId: workspace.nodeId, rootPath: workspace.rootPath }],
      };
      this.controls.save(control);
    } else if (control && enabled !== control.enabled) {
      const state = this.store.head(workspace.id)!;
      if (state.targetNodeId || control.handoff)
        throw new WorkspaceError('CONFLICT', '请先完成或取消当前工作区交接');
      if (!enabled) this.store.invalidateWriter(workspace.id, state.epoch);
      this.controls.save({ ...control, enabled });
    }
    return this.view(workspace.id);
  }

  view(workspaceId: string) {
    const control = this.controls.get(workspaceId);
    const state = this.store.head(workspaceId);
    if (!control || !state) return { workspaceId, enabled: false, revision: 0 };
    const current = control.nodes.find((node) => node.nodeId === state.writerNodeId);
    return {
      workspaceId,
      enabled: control.enabled,
      revision: state.revision,
      epoch: state.epoch,
      writerNodeId: state.writerNodeId,
      rootPath: current?.rootPath,
      files: this.store.fileCount(workspaceId, state.revision),
      online: this.devices.online(state.writerNodeId),
      nodes: control.nodes.map((node) => ({
        ...node.observation,
        nodeId: node.nodeId,
        rootPath: node.rootPath,
        at: node.at,
      })),
      handoff:
        control.handoff && state.writerNodeId !== control.handoff.targetNodeId ? control.handoff : undefined,
    };
  }

  current(workspace: Workspace) {
    const control = this.controls.get(workspace.id);
    const state = control && this.store.head(workspace.id);
    if (!control || !state) return;
    const rootPath = control.nodes.find((node) => node.nodeId === state.writerNodeId)?.rootPath;
    if (!rootPath) throw new WorkspaceError('CONFLICT', '缺少执行节点确认的副本目录');
    return {
      nodeId: state.writerNodeId,
      rootPath,
      revision: state.revision,
      epoch: state.epoch,
      enabled: control.enabled,
      targetNodeId:
        state.targetNodeId ??
        (control.handoff?.targetNodeId !== state.writerNodeId ? control.handoff?.targetNodeId : undefined),
      transitioning:
        !!state.targetNodeId || !!(control.handoff && control.handoff.targetNodeId !== state.writerNodeId),
    };
  }

  handoff(workspace: Workspace, sourceNodeId: string, targetNodeId: string) {
    const existing = this.controls.get(workspace.id);
    if (!existing?.enabled) throw new WorkspaceError('CONFLICT', '请先开启工作区同步，再迁移到其他设备。');
    const state = this.store.head(workspace.id)!;
    if (state.writerNodeId === targetNodeId) return Promise.resolve({ ready: true });
    if (state.writerNodeId !== sourceNodeId) throw new WorkspaceError('CONFLICT', '工作区的写入设备已经更换');
    this.startHandoff(existing, state, targetNodeId);
    return Promise.resolve({
      ready: false,
      message: this.devices.online(sourceNodeId)
        ? '正在核对原设备最后一次修改，并在目标设备准备相同版本。'
        : '原设备离线。可在工作区查看最后同步版本，由主人决定是否从该版本继续。',
    });
  }

  ownerHandoff(workspace: Workspace, targetNodeId: string) {
    const control = this.controls.get(workspace.id);
    if (!control?.enabled) throw new WorkspaceError('CONFLICT', '工作区未启用同步');
    const state = this.store.head(workspace.id)!;
    if (targetNodeId !== state.writerNodeId) {
      if (this.devices.busy(workspace))
        throw new WorkspaceError('CONFLICT', '工作区仍有活跃派工或未确认的执行动作。请从任务发起迁移。');
      this.startHandoff(control, state, targetNodeId);
    }
    return this.view(workspace.id);
  }

  private startHandoff(control: SyncControl, state: WorkspaceSyncHead, targetNodeId: string) {
    if (!this.devices.exists(targetNodeId)) throw new WorkspaceError('NOT_FOUND', '请先登记目标设备');
    if (control.handoff && control.handoff.targetNodeId !== state.writerNodeId) {
      if (control.handoff.targetNodeId !== targetNodeId)
        throw new WorkspaceError('CONFLICT', '此工作区已有另一项设备交接');
      return;
    }
    this.controls.save({
      ...control,
      handoff: { id: randomUUID(), sourceNodeId: state.writerNodeId, targetNodeId, epoch: state.epoch },
    });
  }

  useSavedVersion(workspaceId: string, handoffId: string, revision: number) {
    const control = this.controls.get(workspaceId);
    const move = control?.handoff;
    const state = this.store.head(workspaceId);
    if (
      !move ||
      move.cancelling ||
      move.id !== handoffId ||
      !state ||
      move.epoch !== state.epoch ||
      state.revision !== revision ||
      revision < 1
    )
      throw new WorkspaceError('CONFLICT', '交接请求或已保存版本已经改变，请刷新后核对。');
    if (this.devices.online(move.sourceNodeId))
      throw new WorkspaceError('CONFLICT', '原设备已在线，等待其最后一次同步。');
    this.store.beginHandoff(workspaceId, move.sourceNodeId, move.targetNodeId, move.epoch, revision);
    return this.view(workspaceId);
  }

  cancel(workspaceId: string, handoffId: string) {
    const control = this.controls.get(workspaceId);
    const state = this.store.head(workspaceId);
    if (
      !control?.handoff ||
      control.handoff.id !== handoffId ||
      !state ||
      state.writerNodeId !== control.handoff.sourceNodeId
    )
      throw new WorkspaceError('CONFLICT', '交接已完成或已改变。');
    const cancelling = { ...control, handoff: { ...control.handoff, cancelling: true } };
    this.controls.save(cancelling);
    this.reconcileHandoff(cancelling);
    return this.view(workspaceId);
  }

  // The snapshot and task databases can persist on either side of a process restart.
  private reconcileHandoff(control: SyncControl) {
    const move = control.handoff;
    if (!move) return control;
    const head = this.store.head(control.id);
    if (!head) throw new WorkspaceError('CONFLICT', '工作区交接缺少已保存的写入设备');
    if (head.writerNodeId !== move.targetNodeId) {
      if (!move.cancelling) return control;
      if (head.targetNodeId) this.store.cancelHandoff(control.id, move.epoch);
      this.devices.cancelTaskMoves?.(control.id, move.targetNodeId);
    }
    const settled = { ...control, handoff: undefined };
    this.controls.save(settled);
    return settled;
  }

  assignmentSummaries(nodeId: string): Omit<SyncDeviceAssignment, 'manifest'>[] {
    return this.controls.list().flatMap((record) => {
      const control = this.reconcileHandoff(record);
      if (!control.enabled) return [];
      const state = this.store.head(control.id)!;
      if ((state.targetNodeId ?? state.writerNodeId) !== nodeId) return [];
      const binding = control.nodes.find((node) => node.nodeId === nodeId);
      return [
        {
          workspaceId: control.id,
          rootPath: binding?.rootPath,
          epoch: state.epoch,
          revision: state.revision,
          mode: state.targetNodeId ? 'replica' : 'writer',
          barrier: control.handoff?.epoch === state.epoch ? control.handoff.id : undefined,
        },
      ];
    });
  }

  assignments(nodeId: string): SyncDeviceAssignment[] {
    return this.assignmentSummaries(nodeId).map((item) => ({
      ...item,
      manifest: this.manifest(item.workspaceId, item.revision),
    }));
  }

  private manifest(workspaceId: string, revision: number) {
    return revision === 0 ? { files: {}, directories: [] } : this.store.getRevision(workspaceId, revision);
  }

  entriesAt(workspaceId: string, revision: number, requestedPath: string) {
    const path = portableWorkspacePath(requestedPath);
    const manifest = this.store.getRevision(workspaceId, revision);
    const resolved = resolveSnapshotPath(manifest, path);
    if (resolved !== '.' && !manifest.directories.includes(resolved))
      throw new WorkspaceError('NOT_FOUND', '此版本中没有所选目录');
    const prefix = resolved === '.' ? '' : resolved + '/';
    const entries: { name: string; path: string; kind: 'file' | 'directory' | 'link'; targetKind?: 'file' | 'directory' }[] = [];
    const addChildren = (paths: string[], kind: 'file' | 'directory' | 'link') => {
      for (const entry of paths) {
        if (!entry.startsWith(prefix)) continue;
        const name = entry.slice(prefix.length);
        if (name && !name.includes('/'))
          entries.push({
            name,
            path: path === '.' ? name : path + '/' + name,
            kind,
            ...(kind === 'link' && { targetKind: manifest.links![entry]!.kind }),
          });
      }
    };
    addChildren(manifest.directories, 'directory');
    addChildren(Object.keys(manifest.files), 'file');
    addChildren(Object.keys(manifest.links ?? {}), 'link');
    return { revision, path, entries };
  }

  fileAt(workspaceId: string, revision: number, requestedPath: string) {
    const path = portableWorkspacePath(requestedPath);
    const store = this.store;
    const manifest = store.getRevision(workspaceId, revision);
    const resolved = resolveSnapshotPath(manifest, path);
    if (!Object.hasOwn(manifest.files, resolved)) throw new WorkspaceError('NOT_FOUND', '此版本中没有所选文件');
    const hash = manifest.files[resolved]!;
    const parts = manifest.chunks?.[hash] ?? [hash];
    function* bytes() {
      for (const part of parts) yield store.readBlob(workspaceId, revision, part);
    }
    return { name: path.split('/').at(-1)!, hash, bytes: bytes() };
  }

  nodeManifest(workspaceId: string, nodeId: string, revision: number) {
    const state = this.assertMember(workspaceId, nodeId);
    if (state.revision !== revision) throw new WorkspaceError('CONFLICT', '申请读取的版本已经改变');
    return this.manifest(workspaceId, revision);
  }

  commitChanges(
    workspaceId: string,
    nodeId: string,
    epoch: number,
    baseRevision: number,
    changes: WorkspaceManifestDelta,
  ) {
    const state = this.assertMember(workspaceId, nodeId, true);
    // After an acknowledgement is lost the same delta may be retried against its original base.
    if (state.epoch !== epoch || (state.revision !== baseRevision && state.revision !== baseRevision + 1))
      throw new WorkspaceError('CONFLICT', '工作区写入任期或同步版本已经改变');
    const manifest = applyWorkspaceManifestDelta(this.manifest(workspaceId, baseRevision), changes);
    return { revision: this.store.checkpoint(workspaceId, nodeId, epoch, baseRevision, manifest).revision };
  }

  private assertMember(workspaceId: string, nodeId: string, writing = false) {
    const state = this.store.head(workspaceId);
    if (
      !state ||
      !this.controls.get(workspaceId)?.enabled ||
      (writing
        ? state.writerNodeId !== nodeId || !!state.targetNodeId
        : (state.targetNodeId ?? state.writerNodeId) !== nodeId)
    )
      throw new WorkspaceError('FORBIDDEN', '该节点当前没有此工作区的同步授权');
    return state;
  }

  report(workspaceId: string, nodeId: string, report: SyncDeviceReport) {
    const state = this.assertMember(workspaceId, nodeId);
    if (state.epoch !== report.epoch || (report.state === 'ready' && state.revision !== report.revision))
      throw new WorkspaceError('CONFLICT', '回执所属版本或写入任期已经改变');
    const control = this.controls.get(workspaceId)!;
    const move = control.handoff;
    if (move?.cancelling || report.barrier !== move?.id) return;
    const previous = control.nodes.find((node) => node.nodeId === nodeId);
    if (previous?.rootPath && report.rootPath && previous.rootPath !== report.rootPath)
      throw new WorkspaceError('CONFLICT', '节点确认的目录与登记目录不相符');
    const rootPath = previous?.rootPath ?? report.rootPath;
    if (report.state === 'ready' && !rootPath) throw new WorkspaceError('CONFLICT', '节点尚未确认工作目录');
    const binding = { nodeId, rootPath, observation: report, at: new Date().toISOString() };
    this.controls.save({
      ...control,
      nodes: [...control.nodes.filter((node) => node.nodeId !== nodeId), binding],
    });
    if (report.state !== 'ready' || !move || move.epoch !== state.epoch) return;
    if (state.targetNodeId === nodeId) {
      this.store.completeHandoff(workspaceId, nodeId, report.epoch, report.revision);
      const latest = this.controls.get(workspaceId)!;
      this.controls.save({ ...latest, handoff: undefined });
    } else if (!state.targetNodeId && move.sourceNodeId === nodeId) {
      this.store.beginHandoff(workspaceId, nodeId, move.targetNodeId, report.epoch, report.revision);
    }
  }

  transport(nodeId: string): WorkspaceSyncTransport {
    return {
      assignments: async () => this.assignments(nodeId),
      missing: async (id, epoch, hashes) => {
        this.assertMember(id, nodeId, true);
        return this.store.missingBlobs(id, nodeId, epoch, hashes);
      },
      upload: async (id, epoch, hash, bytes) => {
        this.assertMember(id, nodeId, true);
        this.store.putBlob(id, nodeId, epoch, hash, bytes);
      },
      download: async (id, revision, hash) => {
        const state = this.assertMember(id, nodeId);
        if (state.revision !== revision) throw new WorkspaceError('CONFLICT', '申请下载的版本已经改变');
        return this.store.readBlob(id, revision, hash);
      },
      commit: async (id, input) => {
        this.assertMember(id, nodeId, true);
        return {
          revision: this.store.checkpoint(id, nodeId, input.epoch, input.baseRevision, input.manifest)
            .revision,
        };
      },
      report: async (id, observation) => this.report(id, nodeId, observation),
    };
  }
}
