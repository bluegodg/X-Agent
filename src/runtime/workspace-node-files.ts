import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { Workspace, WorkspaceFileAction, WorkspaceFileResult } from '../kernel/workspaces/index.js';
import { LocalWorkspaceFiles } from './adapters/workspace-files.js';
import { resolveBoundedPath } from '../connectors/files.js';
import { nativeWorkerHarnesses } from '../kernel/shared/worker-preset.js';

export interface WorkspaceRootRequest {
  rootPath: string;
  access?: Workspace['access'];
}

const grant = z
  .object({ path: z.string().min(1).refine(isAbsolute), access: z.enum(['read', 'write']) })
  .strict();
export type WorkspaceRootGrant = z.infer<typeof grant>;
export function parseWorkspaceGrants(json?: string): WorkspaceRootGrant[] {
  return json ? z.array(grant).parse(JSON.parse(json)) : [];
}
function inside(root: string, location: string) {
  const tail = relative(root, location);
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep);
}
function denied(message: string) {
  return Object.assign(new Error(message), { code: 'WORKSPACE_FORBIDDEN', statusCode: 403 });
}

/** Operator grants are enforced on the device owning the files, including when a Host asks to register a workspace. */
export class WorkspaceDeviceFiles {
  private readonly grants: WorkspaceRootGrant[];
  constructor(
    dataDir: string,
    configuredGrants: readonly WorkspaceRootGrant[],
    profileRoots: readonly string[] = [],
  ) {
    const gatewayRoots = nativeWorkerHarnesses.map((harness) => resolve(dataDir, harness + '-workspaces'));
    gatewayRoots.push(resolve(dataDir, 'workspace-sync-replicas'));
    this.grants = [
      ...configuredGrants.map((item) => ({ ...item, path: resolve(item.path) })),
      ...profileRoots.map((path) => ({ path: resolve(path), access: 'write' as const })),
      ...gatewayRoots.map((path) => ({ path, access: 'write' as const })),
    ].sort((a, b) => b.path.length - a.path.length);
  }
  private select(path: string, writing: boolean) {
    const found = this.grants.find((item) => inside(item.path, path));
    if (!found || (writing && found.access !== 'write'))
      throw denied('Workspace directory is outside device grants');
    return found;
  }
  private async assertWritable(location: string) {
    for (const item of this.grants) {
      if (item.access !== 'read') continue;
      const protectedRoot = await realpath(item.path).catch(() => undefined);
      if (inside(item.path, location) || (protectedRoot && inside(protectedRoot, location)))
        throw denied('Workspace target is read only on this device');
    }
  }
  async resolve(root: WorkspaceRootRequest): Promise<string> {
    const path = root.rootPath;
    if (!isAbsolute(path)) throw denied('Workspace root must be an absolute device path');
    const writing = root.access === 'write';
    const permitted = this.select(resolve(path), writing);
    if (writing) await this.assertWritable(resolve(path));
    const found = await new LocalWorkspaceFiles([permitted.path]).resolveRoot(path);
    this.select(found, writing);
    if (writing) await this.assertWritable(found);
    return found;
  }
  async resolveNativeRoot(root: WorkspaceRootRequest): Promise<string> {
    if (root.access !== 'write') throw denied('原生 Worker 需要可写工作目录。');
    const directory = await this.resolve({ ...root, access: 'write' });
    // Native file tools write directly. Only offer a cwd that the Worker may write throughout.
    for (const item of this.grants) {
      if (item.access !== 'read') continue;
      const protectedRoot = await realpath(item.path).catch(() => undefined);
      if (inside(directory, item.path) || (protectedRoot && inside(directory, protectedRoot)))
        throw denied('工作目录内含设备设为只读的目录，请为 Worker 选择独立的可写子目录。');
    }
    return directory;
  }
  async execute(
    workspace: Pick<Workspace, 'rootPath' | 'access'>,
    action: WorkspaceFileAction,
  ): Promise<WorkspaceFileResult> {
    const writing = action.kind === 'write' || action.kind === 'mkdir';
    if (writing && workspace.access !== 'write') throw denied('Workspace is read only');
    const rootPath = await this.resolve({ rootPath: workspace.rootPath, access: writing ? 'write' : 'read' });
    if (relative(resolve(workspace.rootPath), rootPath) !== '')
      throw Object.assign(new Error('Registered workspace location has changed'), {
        statusCode: 409,
        code: 'WORKSPACE_ROOT_CHANGED',
      });
    if (writing) {
      const destination = await resolveBoundedPath(action.path || '.', [rootPath], true);
      this.select(destination, true);
      await this.assertWritable(destination);
    }
    return new LocalWorkspaceFiles([rootPath]).execute({ rootPath, access: workspace.access }, action);
  }
}
