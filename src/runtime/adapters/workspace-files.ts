import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { resolveBoundedPath } from '../../connectors/files.js';
import { installNewWorkspaceFile } from './workspace-file-install.js';
import {
  MAX_WORKSPACE_FILE_BYTES,
  portableWorkspacePath,
  WorkspaceError,
  type Workspace,
  type WorkspaceFileAction,
  type WorkspaceFileResult,
} from '../../kernel/workspaces/index.js';

const updates = new Map<string, Promise<WorkspaceFileResult>>();
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function bounded(path: string, roots: readonly string[], creating = false): Promise<string> {
  try {
    return await resolveBoundedPath(path, [...roots], creating);
  } catch (error) {
    if (error instanceof Error && /outside authorized roots|No authorized file path/.test(error.message))
      throw new WorkspaceError('FORBIDDEN', 'Path is outside the authorized workspace roots');
    throw error;
  }
}

export function decodeWorkspaceBytes(data: string | undefined): Buffer {
  if (typeof data !== 'string') throw new WorkspaceError('INVALID', 'File bytes are required');
  if (data.length > Math.ceil(MAX_WORKSPACE_FILE_BYTES / 3) * 4)
    throw new WorkspaceError('TOO_LARGE', 'Workspace file exceeds 32 MiB');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > MAX_WORKSPACE_FILE_BYTES)
    throw new WorkspaceError('TOO_LARGE', 'Workspace file exceeds 32 MiB');
  if (bytes.toString('base64') !== data) throw new WorkspaceError('INVALID', 'Invalid base64 file bytes');
  return bytes;
}

async function stableFile(target: string): Promise<Buffer> {
  const info = await lstat(target, { bigint: true });
  if (!info.isFile()) throw new WorkspaceError('INVALID', 'Expected a regular workspace file');
  if (info.size > MAX_WORKSPACE_FILE_BYTES)
    throw new WorkspaceError('TOO_LARGE', 'Workspace file exceeds 32 MiB');
  const handle = await open(target, 'r');
  try {
    const initial = await handle.stat({ bigint: true });
    if (
      !initial.isFile() ||
      initial.size !== info.size ||
      initial.ino !== info.ino ||
      initial.dev !== info.dev
    )
      throw new WorkspaceError('CONFLICT', 'Workspace file changed before reading');
    const bytes = Buffer.alloc(Number(initial.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new WorkspaceError('CONFLICT', 'Workspace file changed during reading');
      offset += bytesRead;
    }
    const current = await lstat(target, { bigint: true });
    if (
      current.ino !== initial.ino ||
      current.dev !== initial.dev ||
      current.size !== initial.size ||
      current.mtimeNs !== initial.mtimeNs ||
      current.ctimeNs !== initial.ctimeNs
    )
      throw new WorkspaceError('CONFLICT', 'Workspace file changed during reading');
    return bytes;
  } finally {
    await handle.close();
  }
}

/** Serialize competing VFS updates even when several requests open new provider instances. */
async function serializeUpdate(key: string, operation: () => Promise<WorkspaceFileResult>) {
  const pending = updates.get(key);
  const next = pending ? pending.then(operation, operation) : operation();
  updates.set(key, next);
  try {
    return await next;
  } finally {
    if (updates.get(key) === next) updates.delete(key);
  }
}

export class LocalWorkspaceFiles {
  constructor(private readonly allowedRoots: readonly string[]) {}

  async resolveRoot(rootPath: string, create = false): Promise<string> {
    if (!isAbsolute(rootPath))
      throw new WorkspaceError('INVALID', 'The node must resolve an absolute workspace root');
    let root = await bounded(rootPath, this.allowedRoots, create);
    if (create) {
      await mkdir(root, { recursive: true });
      root = await bounded(root, this.allowedRoots);
    }
    if (!(await lstat(root)).isDirectory())
      throw new WorkspaceError('INVALID', 'Workspace root must be a directory');
    return root;
  }

  async execute(
    workspace: Pick<Workspace, 'rootPath' | 'access'>,
    action: WorkspaceFileAction,
  ): Promise<WorkspaceFileResult> {
    try {
      return await this.access(workspace, action);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new WorkspaceError('NOT_FOUND', 'Workspace file or directory is unavailable');
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new WorkspaceError('CONFLICT', 'A workspace entry already exists at this path');
      throw error;
    }
  }

  private async access(
    workspace: Pick<Workspace, 'rootPath' | 'access'>,
    action: WorkspaceFileAction,
  ): Promise<WorkspaceFileResult> {
    const path = portableWorkspacePath(action.path);
    if (action.version !== undefined && !/^[a-f0-9]{64}$/.test(action.version))
      throw new WorkspaceError('INVALID', 'Expected a SHA-256 file version');
    const writing = action.kind === 'mkdir' || action.kind === 'write';
    if (writing && workspace.access !== 'write')
      throw new WorkspaceError('FORBIDDEN', 'Workspace is read-only');
    const root = await this.resolveRoot(workspace.rootPath);
    if (relative(resolve(workspace.rootPath), root) !== '')
      throw new WorkspaceError('CONFLICT', 'The registered workspace root changed');
    const target = await bounded(join(root, path), [root], writing);
    switch (action.kind) {
      case 'list': {
        const entries = await readdir(target, { withFileTypes: true });
        if (entries.length > 2_000) throw new WorkspaceError('TOO_LARGE', 'Directory exceeds listing limit');
        return {
          kind: 'list',
          path,
          type: 'directory',
          entries: entries
            .filter(
              (entry) => (entry.isDirectory() || entry.isFile()) && !entry.name.startsWith('.x-agent-vfs-'),
            )
            .map((entry) => ({
              name: entry.name,
              path: path === '.' ? entry.name : path + '/' + entry.name,
              kind: entry.isDirectory() ? ('directory' as const) : ('file' as const),
            }))
            .sort((left, right) => left.name.localeCompare(right.name)),
        };
      }
      case 'stat':
      case 'read': {
        if (action.kind === 'stat' && (await lstat(target)).isDirectory())
          return { kind: 'stat', path, type: 'directory' };
        const content = await stableFile(target);
        const version = hash(content);
        if (action.version && version !== action.version)
          throw new WorkspaceError('CONFLICT', 'Workspace file version changed');
        return {
          kind: action.kind,
          path,
          type: 'file',
          bytes: content.length,
          version,
          ...(action.kind === 'read' ? { data: content.toString('base64') } : {}),
        };
      }
      case 'mkdir':
        await mkdir(target, { recursive: true });
        await bounded(target, [root]);
        return { kind: 'mkdir', path, type: 'directory' };
      case 'write': {
        if (path === '.') throw new WorkspaceError('INVALID', 'Expected a workspace file path');
        const content = decodeWorkspaceBytes(action.data);
        const lockKey = process.platform === 'win32' ? target.toLowerCase() : target;
        return serializeUpdate(lockKey, () => this.write(root, target, path, content, action.version));
      }
      default:
        throw new WorkspaceError('INVALID', 'Unsupported workspace operation');
    }
  }

  private async write(
    root: string,
    target: string,
    path: string,
    content: Buffer,
    expectedVersion?: string,
  ): Promise<WorkspaceFileResult> {
    const parent = await bounded(dirname(target), [root]);
    const destination = join(parent, basename(target));
    const temporary = join(parent, '.x-agent-vfs-' + randomUUID());
    await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
    try {
      if (expectedVersion === undefined) {
        await installNewWorkspaceFile(temporary, destination);
      } else {
        const current = await bounded(destination, [root]);
        if (current !== destination || hash(await stableFile(current)) !== expectedVersion)
          throw new WorkspaceError('CONFLICT', 'Workspace file version changed');
        await rename(temporary, destination);
      }
    } finally {
      await rm(temporary, { force: true });
    }
    return { kind: 'write', path, type: 'file', bytes: content.length, version: hash(content) };
  }
}
