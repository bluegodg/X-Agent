import type { Clock, Entity, IdGenerator, Repository } from '../shared/ports.js';

export const MAX_WORKSPACE_FILE_BYTES = 32 * 1024 * 1024;

export interface Workspace extends Entity {
  name: string;
  nodeId: string;
  /** The canonical directory confirmed by its node. */
  rootPath: string;
  access: 'read' | 'write';
  kind: 'registered' | 'task';
  createdAt: string;
}

export interface WorkspaceFileEvidence extends Entity {
  workspaceId: string;
  taskId: string;
  assignmentId?: string;
  path: string;
  kind: 'input' | 'written' | 'delivered';
  version?: string;
  at: string;
}

export interface WorkspaceFileAction {
  kind: 'list' | 'stat' | 'read' | 'mkdir' | 'write';
  path: string;
  /** SHA-256 of the expected bytes. Omitting it on write means create only. */
  version?: string;
  /** Binary-safe base64 used on the data channel for write operations. */
  data?: string;
}

export interface WorkspaceFileResult {
  kind: WorkspaceFileAction['kind'];
  path: string;
  entries?: { name: string; path: string; kind: 'file' | 'directory' }[];
  type?: 'file' | 'directory';
  version?: string;
  bytes?: number;
  data?: string;
}

export class WorkspaceError extends Error {
  readonly statusCode: number;
  constructor(
    readonly code: 'INVALID' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT' | 'TOO_LARGE',
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceError';
    this.statusCode = { INVALID: 400, NOT_FOUND: 404, FORBIDDEN: 403, CONFLICT: 409, TOO_LARGE: 413 }[code];
  }
}

/** Shared by callers, storage and node providers to keep one relative path per file. */
export function portableWorkspacePath(path: string): string {
  if (path === '' || path === '.') return '.';
  if (
    typeof path !== 'string' ||
    path.length > 4096 ||
    path
      .split('/')
      .some(
        (part) =>
          !part ||
          part.length > 255 ||
          /[<>:"\\|?*\x00-\x1f]/u.test(part) ||
          /[. ]$/u.test(part) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part),
      )
  )
    throw new WorkspaceError('INVALID', 'Expected a relative workspace path');
  return path;
}

type Registration = Pick<Workspace, 'name' | 'nodeId' | 'rootPath' | 'access'> &
  Partial<Pick<Workspace, 'id' | 'kind'>>;

export class WorkspaceService {
  constructor(
    private readonly options: {
      workspaces: Repository<Workspace>;
      evidence: Repository<WorkspaceFileEvidence>;
      ids: IdGenerator;
      clock: Clock;
    },
  ) {}

  list(): Workspace[] {
    return this.options.workspaces.list();
  }

  get(id: string): Workspace {
    const workspace = this.find(id);
    if (!workspace) throw new WorkspaceError('NOT_FOUND', 'Workspace is not registered');
    return workspace;
  }

  find(id: string): Workspace | undefined {
    return this.options.workspaces.get(id);
  }

  register(input: Registration): Workspace {
    const name = input.name.trim();
    if (
      !name ||
      name.length > 240 ||
      !input.nodeId ||
      !input.rootPath ||
      !['read', 'write'].includes(input.access)
    )
      throw new WorkspaceError('INVALID', 'Invalid workspace registration');
    const existing =
      (input.id && this.options.workspaces.get(input.id)) ||
      this.list().find(
        (workspace) => workspace.nodeId === input.nodeId && workspace.rootPath === input.rootPath,
      );
    if (existing) {
      if (
        (input.id && existing.id !== input.id) ||
        existing.nodeId !== input.nodeId ||
        existing.rootPath !== input.rootPath ||
        existing.access !== input.access ||
        existing.name !== name ||
        existing.kind !== (input.kind ?? 'registered')
      )
        throw new WorkspaceError('CONFLICT', 'Workspace registration conflicts with the existing record');
      return existing;
    }
    const workspace: Workspace = {
      id: input.id ?? this.options.ids.next(),
      name,
      nodeId: input.nodeId,
      rootPath: input.rootPath,
      access: input.access,
      kind: input.kind ?? 'registered',
      createdAt: this.options.clock.now(),
    };
    this.options.workspaces.save(workspace);
    return workspace;
  }

  select(input: {
    workspaceId?: string;
    previousWorkspaceId?: string;
    name?: string;
    nodeId?: string;
  }): Workspace | undefined {
    const id = input.workspaceId ?? input.previousWorkspaceId;
    if (id) {
      const workspace = this.get(id);
      if (input.nodeId && workspace.nodeId !== input.nodeId)
        throw new WorkspaceError('CONFLICT', 'Selected workspace belongs to another node');
      return workspace;
    }
    if (!input.name?.trim()) return undefined;
    const matches = this.list().filter(
      (workspace) =>
        workspace.name === input.name!.trim() &&
        workspace.kind === 'registered' &&
        (!input.nodeId || workspace.nodeId === input.nodeId),
    );
    if (matches.length > 1)
      throw new WorkspaceError(
        'CONFLICT',
        'Multiple workspaces match this name; specify the workspace or node',
      );
    if (!matches.length) throw new WorkspaceError('NOT_FOUND', 'The named workspace is not registered');
    return matches[0];
  }

  evidenceFor(taskId: string, workspaceId?: string): WorkspaceFileEvidence[] {
    return this.options.evidence
      .list()
      .filter((entry) => entry.taskId === taskId && (!workspaceId || entry.workspaceId === workspaceId));
  }

  recordEvidence(input: Omit<WorkspaceFileEvidence, 'id' | 'at' | 'revision'>): WorkspaceFileEvidence {
    this.get(input.workspaceId);
    const path = portableWorkspacePath(input.path);
    if (path === '.' || !input.taskId)
      throw new WorkspaceError('INVALID', 'File evidence needs a task and a file path');
    const id = JSON.stringify([
      input.workspaceId,
      input.taskId,
      input.assignmentId ?? null,
      path,
      input.kind,
      input.version ?? null,
    ]);
    const existing = this.options.evidence.get(id);
    if (existing) return existing;
    const entry = { ...input, id, path, at: this.options.clock.now() };
    this.options.evidence.save(entry);
    return entry;
  }
}
