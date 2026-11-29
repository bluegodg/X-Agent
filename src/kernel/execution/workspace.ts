import { portableWorkspacePath } from '../workspaces/index.js';
import type { AssignmentExecutionSpec, WorkerObservation } from './contracts.js';

type WorkspaceFacts = Pick<WorkerObservation, 'workspace' | 'workspaceFiles'>;

/** Accept only node-confirmed facts for the requested directory; delayed observations cannot clear earlier facts. */
export function mergeWorkspaceObservation(
  spec: AssignmentExecutionSpec,
  prior: WorkspaceFacts,
  next: WorkspaceFacts,
): WorkspaceFacts {
  const workspace = next.workspace ?? prior.workspace;
  if (!workspace) {
    if (next.workspaceFiles?.length) throw new Error('Workspace evidence requires a confirmed binding');
    return {};
  }
  if (
    !spec.workspace ||
    spec.workspace.id !== workspace.id ||
    spec.placement.nodeId !== workspace.nodeId ||
    spec.workspace.nodeId !== workspace.nodeId ||
    !workspace.rootPath ||
    (spec.workspace.rootPath && spec.workspace.rootPath !== workspace.rootPath) ||
    (prior.workspace && prior.workspace.rootPath !== workspace.rootPath)
  )
    throw new Error('Confirmed workspace does not match this Assignment');
  if (!next.workspaceFiles?.length)
    return { workspace: prior.workspace ?? workspace, workspaceFiles: prior.workspaceFiles };
  const files = new Map(
    (prior.workspaceFiles ?? []).map((file) => [JSON.stringify([file.toolCallId, file.path]), file]),
  );
  for (const file of next.workspaceFiles) {
    if (
      !file.toolCallId ||
      portableWorkspacePath(file.path) === '.' ||
      (file.version !== undefined && !/^[a-f0-9]{64}$/.test(file.version))
    )
      throw new Error('Invalid native workspace file evidence');
    const key = JSON.stringify([file.toolCallId, file.path]);
    const recorded = files.get(key);
    if (recorded && recorded.version !== file.version) throw new Error('Conflicting native file evidence');
    if (!recorded) files.set(key, file);
  }
  return { workspace: prior.workspace ?? workspace, workspaceFiles: [...files.values()] };
}
