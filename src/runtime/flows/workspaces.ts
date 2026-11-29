import type { AssignmentExecution, AssignmentWorkspaceSelection } from '../../kernel/execution/contracts.js';
import { blocksWorkContinuation } from '../../kernel/execution/work.js';
import type { Assignment, Task } from '../../kernel/tasks/types.js';
import type {
  Workspace,
  WorkspaceFileAction,
  WorkspaceFileResult,
  WorkspaceService,
} from '../../kernel/workspaces/index.js';
import { WorkspaceError } from '../../kernel/workspaces/index.js';
import type { WorkspaceNodeBroker } from '../workspace-node.js';
import type { WorkspaceDeviceFiles } from '../workspace-node-files.js';
import type { WorkspaceMutationJournal } from '../workspace-mutation-journal.js';
import { canonicalProfileWorkspaceKey, profileWorkspaceId } from '../profiles.js';

export interface RegisterWorkspace {
  nodeId: string;
  name: string;
  rootPath: string;
  access: 'read' | 'write';
}

export interface WorkspaceSyncBinding {
  nodeId: string;
  rootPath: string;
  revision: number;
  epoch: number;
  enabled?: boolean;
  targetNodeId?: string;
  transitioning?: boolean;
}

export interface WorkspaceSyncAccess {
  observe?(workspace: Workspace): void;
  current(workspace: Workspace): WorkspaceSyncBinding | undefined;
  handoff(
    workspace: Workspace,
    sourceNodeId: string,
    targetNodeId: string,
  ): Promise<{ ready: boolean; message?: string }>;
}

function sameWorkspace(selection: AssignmentWorkspaceSelection | undefined, workspace: Workspace): boolean {
  if (!selection) return false;
  if (selection.id === workspace.id) return true;
  if (selection.nodeId !== workspace.nodeId) return false;
  return (
    selection.rootPath === workspace.rootPath ||
    (selection.kind === 'profile' &&
      selection.id === profileWorkspaceId(workspace.nodeId, canonicalProfileWorkspaceKey(workspace.rootPath)))
  );
}

export class WorkspaceFlow {
  constructor(
    private readonly options: {
      nodeId: string;
      catalog: WorkspaceService;
      local: WorkspaceDeviceFiles;
      remote: WorkspaceNodeBroker;
      journal: WorkspaceMutationJournal;
      sync?: WorkspaceSyncAccess;
      executions(taskId?: string): AssignmentExecution[];
    },
  ) {}

  confirmed(record: AssignmentExecution) {
    return this.resolveBinding(record, 'record');
  }

  private resolveBinding(record: AssignmentExecution, mode: 'read' | 'record') {
    const actual = record.workspace;
    if (
      !actual ||
      !record.spec.workspace ||
      actual.id !== record.spec.workspace.id ||
      actual.nodeId !== record.placement.nodeId
    )
      return undefined;
    const catalog = this.options.catalog;
    const selection = record.spec.workspace;
    if (selection.replica) {
      if (!selection.rootPath || selection.rootPath !== actual.rootPath)
        throw new WorkspaceError('CONFLICT', '实际副本目录与派工时已核实的目录不一致');
      return mode === 'record' ? catalog.get(actual.id) : catalog.find(actual.id);
    }
    const configured = selection.kind === 'profile';
    const existing =
      configured && catalog.list().find((w) => w.nodeId === actual.nodeId && w.rootPath === actual.rootPath);
    let workspace: Workspace | undefined;
    if (mode === 'read') workspace = existing || catalog.find(actual.id);
    else if (selection.kind === 'registered') workspace = catalog.get(actual.id);
    else workspace = existing || catalog.register({
      id: actual.id,
      nodeId: actual.nodeId,
      rootPath: actual.rootPath,
      name: configured
        ? 'Worker 预设工作区 ' + (record.spec.agentProfileId ?? 'default')
        : '任务工作区 ' + record.taskId,
      access: selection.access,
      kind: configured ? 'registered' : 'task',
    });
    if (!workspace) return undefined;
    if (workspace.rootPath !== actual.rootPath || workspace.nodeId !== actual.nodeId)
      throw new WorkspaceError('CONFLICT', '实际工作目录与登记的位置不一致');
    if (mode === 'record') this.options.sync?.observe?.(workspace);
    return workspace;
  }

  available(nodeId: string) {
    return this.options.nodeId === nodeId || this.options.remote.status(nodeId) === 'online';
  }

  list() {
    return this.options.catalog.list().map((origin) => {
      const workspace = this.writerWorkspace(origin);
      return { ...workspace, online: this.available(workspace.nodeId) };
    });
  }

  private writerWorkspace(origin: Workspace, writing = false): Workspace {
    const writer = this.options.sync?.current(origin);
    if (writer?.transitioning && writing)
      throw new WorkspaceError('CONFLICT', '工作区正在交接，确认目标设备的文件版本后才能继续写入');
    return writer ? { ...origin, nodeId: writer.nodeId, rootPath: writer.rootPath } : origin;
  }

  async register(input: RegisterWorkspace) {
    const request = { rootPath: input.rootPath, access: input.access };
    const rootPath =
      input.nodeId === this.options.nodeId
        ? await this.options.local.resolve(request)
        : await this.options.remote.resolveRoot(input.nodeId, request);
    return this.options.catalog.register({ ...input, rootPath });
  }

  explicit(text: string, id?: string, nodeId?: string) {
    const registered = this.options.catalog
      .list()
      .filter((w) => w.kind === 'registered')
      .map((workspace) => this.writerWorkspace(workspace));
    const identified = registered.filter((w) => text.includes(w.id));
    const quoted = [...text.matchAll(/[「“"]([^」”"\n]{1,240})[」”"]\s*(?:工作区|项目目录)/g)].map(
      (match) => match[1]!,
    );
    const mentioned = registered.filter((workspace) =>
      quoted.length ? quoted.includes(workspace.name) : text.includes(workspace.name),
    );
    if (!id && !identified.length && quoted.length && !mentioned.length)
      throw new WorkspaceError(
        'NOT_FOUND',
        '找不到已登记的工作区 ' + quoted.join('、') + '，请指定已登记的工作区或先登记目录。',
      );
    // Only an explicit workspace name or a project-location instruction can steer a new dispatch.
    const hasLocation = /工作区|项目目录|项目中|项目里|项目下|workspace|project directory/i.test(text);
    if (!id && !identified.length && (!hasLocation || !mentioned.length)) return;
    let selected: Workspace;
    if (id) {
      selected = this.writerWorkspace(this.options.catalog.get(id), true);
      if (nodeId && selected.nodeId !== nodeId)
        throw new WorkspaceError('CONFLICT', '指定设备与工作区的写入设备不符');
    } else {
      const named = identified.length
        ? identified
        : mentioned.filter(
            (w) => !mentioned.some((other) => other.name !== w.name && other.name.includes(w.name)),
          );
      const onDevice = named.filter((w) => (nodeId ? w.nodeId === nodeId : text.includes(w.nodeId)));
      const matches = onDevice.length || nodeId ? onDevice : named;
      if (!matches.length)
        throw new WorkspaceError('CONFLICT', '指定工作区不在所选设备上，请核对工作区和设备。');
      if (matches.length !== 1)
        throw new WorkspaceError(
          'CONFLICT',
          '工作区名称不唯一，请指定设备和工作区：' +
            matches.map((w) => w.name + ' (' + w.nodeId + ' / ' + w.id + ')').join('、'),
        );
      selected = matches[0]!;
    }
    if (selected.access !== 'write')
      throw new WorkspaceError('FORBIDDEN', '只读工作区可浏览，但不能在其中启动可写的原生 Worker');
    return { workspace: selected, reason: id ? '主人明确指定工作区' : '请求明确提及已登记工作区' };
  }

  selection(task: Task, assignment: Assignment): AssignmentWorkspaceSelection | undefined {
    const previous = this.options
      .executions(task.id)
      .filter((e) => e.workspace && e.epoch < assignment.epoch)
      .sort((a, b) => b.epoch - a.epoch)[0];
    const nodeId = assignment.nodeId;
    const origin = previous
      ? this.confirmed(previous)
      : task.workspaceRequest
        ? this.options.catalog.get(task.workspaceRequest.id)
        : undefined;
    const writer = origin && this.options.sync?.current(origin);
    const nativeProfile =
      previous?.spec.workspace?.kind === 'profile' &&
      previous.placement.harness === assignment.harness &&
      previous.spec.agentProfileId ===
        (assignment.agentProfileId ??
          task.agentProfileId ??
          task.authorization.nativeAgent?.profileId ??
          'default')
        ? previous.spec.workspace
        : undefined;
    if (origin && writer) {
      if (writer.transitioning) throw new WorkspaceError('CONFLICT', '等待工作区完成设备交接');
      const replica = origin.nodeId !== writer.nodeId || origin.rootPath !== writer.rootPath;
      if (!replica && nativeProfile && nativeProfile.nodeId === writer.nodeId)
        return {
          ...nativeProfile,
          rootPath: writer.rootPath,
          sync: { revision: writer.revision, epoch: writer.epoch },
          reason: '沿用上次派工确认的预设目录',
        };
      const differentHarness =
        origin.kind === 'task' && previous && previous.placement.harness !== assignment.harness;
      return {
        ...origin,
        nodeId: writer.nodeId,
        rootPath: writer.rootPath,
        sync: { revision: writer.revision, epoch: writer.epoch },
        ...((replica || differentHarness) && { replica: true }),
        reason: '使用已确认的工作区写入设备',
      };
    }
    const relocating = previous?.migrationTarget?.nodeId === nodeId && previous?.placement.nodeId !== nodeId;
    if (previous?.workspace && (!nodeId || previous.workspace.nodeId === nodeId)) {
      const workspace = origin;
      if (workspace && nativeProfile)
        return {
          ...nativeProfile,
          rootPath: workspace.rootPath,
          reason: '沿用上次派工确认的预设目录',
        };
      if (workspace) return { ...workspace, reason: '沿用上次派工确认的工作区' };
    }
    if (task.workspaceRequest) {
      const requested = this.options.catalog.get(task.workspaceRequest.id);
      if (!nodeId || requested.nodeId === nodeId)
        return { ...requested, reason: task.workspaceRequest.reason };
      if (!relocating) throw new WorkspaceError('CONFLICT', '所选设备与任务指定的工作区不一致');
    }
    return undefined;
  }

  bindings(taskId: string) {
    const material = this.options.catalog.evidenceFor(taskId);
    return this.options.executions(taskId).sort((a, b) => a.epoch - b.epoch).map((record) => {
      const actual = this.resolveBinding(record, 'read');
      const planned = record.spec.workspace;
      const writes = (record.workspaceFiles ?? []).map((file) => ({
        path: file.path,
        kind: 'written' as const,
        version: file.version,
        at: file.at,
        toolCallId: file.toolCallId,
      }));
      const files = [
        ...writes,
        ...material.filter((file) => file.assignmentId === record.id && file.workspaceId === actual?.id),
      ];
      return {
        assignmentId: record.id,
        workspaceId: actual?.id ?? planned?.id,
        nodeId: record.placement.nodeId,
        harness: record.placement.harness,
        rootPath: actual ? record.workspace?.rootPath : undefined,
        name: actual?.name,
        reason: planned?.reason ?? '历史派工未记录工作区',
        confirmed: !!actual,
        online: this.available(record.placement.nodeId),
        sessionRef: record.session?.opaqueRef,
        files,
      };
    });
  }

  recordInput(taskId: string, file: { workspaceId: string; path: string; version: string }) {
    const assignment = this.options
      .executions(taskId)
      .filter((record) => this.confirmed(record)?.id === file.workspaceId)
      .sort((left, right) => right.epoch - left.epoch)[0];
    if (!assignment) throw new WorkspaceError('CONFLICT', '任务没有在指定工作区运行的记录');
    this.options.catalog.recordEvidence({ ...file, taskId, assignmentId: assignment.id, kind: 'input' });
  }

  async execute(id: string, action: WorkspaceFileAction, operationId?: string): Promise<WorkspaceFileResult> {
    const writing = action.kind === 'write' || action.kind === 'mkdir';
    const workspace = this.writerWorkspace(this.options.catalog.get(id), writing);
    if (writing && !operationId) throw new WorkspaceError('INVALID', '写操作需要稳定的操作编号');
    const send = async () => {
      if (workspace.nodeId !== this.options.nodeId)
        return this.options.remote.execute(workspace, action, operationId);
      if (operationId && writing)
        return this.options.journal.execute(this.options.local, workspace, action, operationId);
      return this.options.local.execute(workspace, action);
    };
    return writing && operationId ? this.options.journal.route(workspace, action, operationId, send) : send();
  }

  /** Called only after execution has reconciled the old Worker and its in-flight effects. */
  async handoff(
    prior: AssignmentExecution,
    targetNodeId: string,
    checkOnly = false,
  ): Promise<{ ready: boolean; message?: string; synchronized?: boolean }> {
    const origin =
      this.confirmed(prior) ??
      this.options.catalog.list().find((workspace) => workspace.id === prior.spec.workspace?.id);
    const writer = origin && this.options.sync?.current(origin);
    if (!origin || !writer || !this.options.sync) return { ready: true, synchronized: false };
    if (!writer.transitioning && writer.nodeId === targetNodeId) return { ready: true, synchronized: true };
    if (writer.enabled === false)
      throw new WorkspaceError('CONFLICT', '请先开启工作区同步，再迁移到其他设备。');
    if (writer.targetNodeId && writer.targetNodeId !== targetNodeId)
      throw new WorkspaceError('CONFLICT', '此工作区已有另一项设备交接。');
    if (checkOnly) return { ready: true, synchronized: true };
    if (this.busy(origin, prior.id))
      return {
        ready: false,
        synchronized: true,
        message: '共享工作区仍有其他派工或在途写入，等待其结束后再同步。',
      };
    return {
      ...(await this.options.sync.handoff(origin, writer.nodeId, targetNodeId)),
      synchronized: true,
    };
  }

  busy(origin: Workspace, exceptAssignment?: string) {
    const writer = this.writerWorkspace(origin);
    return (
      this.options.journal.hasPendingRoute(origin.id) ||
      this.options
        .executions()
        .some(
          (record) =>
            record.id !== exceptAssignment &&
            record.placement.nodeId === writer.nodeId &&
            (sameWorkspace(record.spec.workspace, origin) ||
              sameWorkspace(record.spec.workspace, writer) ||
              (!!record.workspace && this.confirmed(record)?.id === origin.id)) &&
            (['starting', 'running', 'unknown'].includes(record.state) ||
              record.work?.some(blocksWorkContinuation) ||
              record.nativeEffects?.some((effect) => effect.effect !== 'read' && effect.state !== 'result')),
        )
    );
  }

  pendingTransfers(workspaceId: string, targetNodeId: string): string[] {
    // A previous Assignment keeps its historical migration target after its successor has started.
    const latest = new Map<string, AssignmentExecution>();
    for (const execution of this.options.executions()) {
      if (execution.epoch > (latest.get(execution.taskId)?.epoch ?? -1))
        latest.set(execution.taskId, execution);
    }
    return [...latest.values()]
      .filter(execution => execution.migrationTarget?.nodeId === targetNodeId && this.confirmed(execution)?.id === workspaceId)
      .map(execution => execution.id);
  }

  canStart(selection: AssignmentWorkspaceSelection | undefined): boolean {
    if (!selection || !this.options.sync) return true;
    let origin = this.options.catalog.list().find((workspace) => sameWorkspace(selection, workspace));
    if (!origin && selection.kind === 'profile') {
      const record = this.options
        .executions()
        .find((item) => item.spec.workspace?.id === selection.id && item.workspace);
      if (record) origin = this.confirmed(record);
    }
    const writer = origin && this.options.sync.current(origin);
    return (
      !writer ||
      (!writer.transitioning &&
        writer.nodeId === selection.nodeId &&
        (selection.sync?.epoch === undefined || selection.sync.epoch === writer.epoch) &&
        (!selection.rootPath || writer.rootPath === selection.rootPath))
    );
  }
}
