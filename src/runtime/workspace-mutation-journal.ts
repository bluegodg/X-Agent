import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openAssignmentJournal } from '../adapters/harness/assignment-journal.js';
import type { Workspace, WorkspaceFileAction, WorkspaceFileResult } from '../kernel/workspaces/index.js';
import { decodeWorkspaceBytes } from './adapters/workspace-files.js';
import type { WorkspaceDeviceFiles } from './workspace-node-files.js';
import type { WorkspaceNodeError } from './workspace-node.js';

export function workspaceError(value: unknown): WorkspaceNodeError {
  const error = value as Error & { statusCode?: number; code?: string };
  const status =
    error?.code === 'ENOENT' ? 404 : error?.code === 'EACCES' || error?.code === 'EPERM' ? 403 : 500;
  return {
    message: error?.message ?? 'Workspace operation failed',
    statusCode: error?.statusCode ?? status,
    code: error?.code,
  };
}
type Outcome = { result: WorkspaceFileResult } | { error: WorkspaceNodeError };
function unpack(outcome: Outcome, routed = false) {
  if ('error' in outcome)
    throw Object.assign(new Error(outcome.error.message), outcome.error, routed && { workspaceWriteSettled: true });
  return outcome.result;
}
type Binding = Pick<Workspace, 'id' | 'rootPath' | 'access'>;
function fingerprint(workspaceIdentity: string[], action: WorkspaceFileAction) {
  const contentHash =
    action.kind === 'write'
      ? createHash('sha256').update(decodeWorkspaceBytes(action.data)).digest('hex')
      : null;
  return createHash('sha256')
    .update(
      JSON.stringify([...workspaceIdentity, action.kind, action.path, action.version ?? null, contentHash]),
    )
    .digest('hex');
}
/** Save intent and the result on the device performing the mutation. Source file bytes are never journalled. */
export class WorkspaceMutationJournal {
  private readonly db: DatabaseSync;
  private readonly active = new Map<string, Promise<WorkspaceFileResult>>();
  private readonly routed = new Map<string, Promise<WorkspaceFileResult>>();
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true });
    this.db = openAssignmentJournal(
      join(directory, 'workspace-mutations.sqlite'),
      'CREATE TABLE workspace_writes (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, outcome TEXT)',
    );
    this.db.exec(`CREATE TABLE IF NOT EXISTS workspace_write_routes (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, node_id TEXT NOT NULL, fingerprint TEXT NOT NULL, outcome TEXT
    );
    CREATE INDEX IF NOT EXISTS pending_workspace_writes ON workspace_write_routes(workspace_id) WHERE outcome IS NULL;`);
  }
  close() {
    this.db.close();
  }
  hasPendingRoute(workspaceId: string) {
    return !!this.db
      .prepare('SELECT 1 FROM workspace_write_routes WHERE workspace_id=? AND outcome IS NULL LIMIT 1')
      .get(workspaceId);
  }
  /** Keep a mutation on its original device across lost acknowledgements and writer changes. */
  async route(
    workspace: Workspace,
    action: WorkspaceFileAction,
    id: string,
    send: () => Promise<WorkspaceFileResult>,
  ) {
    if (!id || id.length > 500)
      throw Object.assign(new Error('Invalid workspace operation ID'), { statusCode: 400 });
    const expected = fingerprint([workspace.id], action);
    const prior = this.db
      .prepare('SELECT node_id,fingerprint,outcome FROM workspace_write_routes WHERE id=?')
      .get(id);
    if (prior && prior.fingerprint !== expected)
      throw Object.assign(new Error('Workspace operation ID already belongs to another request'), {
        statusCode: 409,
        code: 'WORKSPACE_OPERATION_CONFLICT',
      });
    if (prior?.outcome) return unpack(JSON.parse(String(prior.outcome)) as Outcome, true);
    if (prior && prior.node_id !== workspace.nodeId)
      throw Object.assign(new Error('Original workspace writer must confirm the outstanding operation'), {
        statusCode: 409,
        code: 'WORKSPACE_WRITE_UNCONFIRMED',
      });
    const active = this.routed.get(id);
    if (active) return active;
    if (!prior)
      this.db
        .prepare('INSERT INTO workspace_write_routes(id,workspace_id,node_id,fingerprint) VALUES(?,?,?,?)')
        .run(id, workspace.id, workspace.nodeId, expected);
    const perform = async () => {
      let outcome: Outcome;
      try {
        outcome = { result: await send() };
      } catch (error) {
        const failure = workspaceError(error);
        if (
          failure.code === 'WORKSPACE_NODE_OFFLINE' ||
          failure.code === 'WORKSPACE_NODE_TIMEOUT' ||
          (failure.code === 'WORKSPACE_WRITE_UNCONFIRMED' && failure.statusCode === 503)
        ) {
          // Before the first offer, the broker can prove no write was attempted.
          if (!prior && ['WORKSPACE_NODE_OFFLINE', 'WORKSPACE_NODE_TIMEOUT'].includes(failure.code ?? ''))
            this.db.prepare('DELETE FROM workspace_write_routes WHERE id=?').run(id);
          throw error;
        }
        outcome = { error: failure };
      }
      this.db
        .prepare('UPDATE workspace_write_routes SET outcome=? WHERE id=?')
        .run(JSON.stringify(outcome), id);
      return unpack(outcome, true);
    };
    const pending = perform().finally(() => this.routed.delete(id));
    this.routed.set(id, pending);
    return pending;
  }
  async execute(
    files: WorkspaceDeviceFiles,
    workspace: Binding,
    action: WorkspaceFileAction,
    operationId: string,
  ): Promise<WorkspaceFileResult> {
    if (action.kind !== 'write' && action.kind !== 'mkdir') return files.execute(workspace, action);
    if (!operationId || operationId.length > 500)
      throw Object.assign(new Error('Invalid workspace operation ID'), { statusCode: 400 });
    const expectedFingerprint = fingerprint([workspace.id, workspace.rootPath, workspace.access], action);
    const previous = this.db
      .prepare('SELECT fingerprint,outcome FROM workspace_writes WHERE id=?')
      .get(operationId);
    if (previous && previous.fingerprint !== expectedFingerprint)
      throw Object.assign(new Error('Workspace operation ID already belongs to another request'), {
        statusCode: 409,
        code: 'WORKSPACE_OPERATION_CONFLICT',
      });
    if (previous?.outcome) return unpack(JSON.parse(String(previous.outcome)) as Outcome);
    const running = this.active.get(operationId);
    if (running) return running;
    if (!previous)
      this.db
        .prepare('INSERT INTO workspace_writes(id,fingerprint) VALUES(?,?)')
        .run(operationId, expectedFingerprint);
    const perform = async () => {
      let outcome: Outcome;
      try {
        if (!previous) outcome = { result: await files.execute(workspace, action) };
        else {
          const state = await files
            .execute(workspace, { kind: 'stat', path: action.path })
            .catch(() => undefined);
          if (
            !state ||
            (action.kind === 'mkdir'
              ? state.type !== 'directory'
              : state.type !== 'file' ||
                state.version !==
                  createHash('sha256').update(decodeWorkspaceBytes(action.data)).digest('hex'))
          )
            throw Object.assign(
              new Error('Prior workspace write could not be confirmed; current file was preserved'),
              {
                statusCode: 409,
                code: 'WORKSPACE_WRITE_UNCONFIRMED',
              },
            );
          outcome = { result: { ...state, kind: action.kind } };
        }
      } catch (error) {
        outcome = { error: workspaceError(error) };
      }
      this.db
        .prepare('UPDATE workspace_writes SET outcome=? WHERE id=?')
        .run(JSON.stringify(outcome), operationId);
      return unpack(outcome);
    };
    const pending = perform().finally(() => this.active.delete(operationId));
    this.active.set(operationId, pending);
    return pending;
  }
}
