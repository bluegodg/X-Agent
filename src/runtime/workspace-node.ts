import { createHash, randomUUID } from 'node:crypto';
import {
  MAX_WORKSPACE_FILE_BYTES,
  portableWorkspacePath,
  type Workspace,
  type WorkspaceFileAction,
  type WorkspaceFileResult,
} from '../kernel/workspaces/index.js';
import { decodeWorkspaceBytes } from './adapters/workspace-files.js';
import type { WorkspaceRootRequest } from './workspace-node-files.js';

export type WorkspaceNodeOperation =
  | { kind: 'resolve'; root: WorkspaceRootRequest }
  | {
      kind: 'file';
      workspace: Pick<Workspace, 'id' | 'rootPath' | 'access'>;
      action: Omit<WorkspaceFileAction, 'data'>;
      writeHash?: string;
    };
export interface WorkspaceNodeRequest {
  requestId: string;
  operationId: string;
  operation: WorkspaceNodeOperation;
}
export interface WorkspaceNodeError {
  message: string;
  statusCode: number;
  code?: string;
}
type WorkspaceNodeReply = { rootPath: string } | WorkspaceFileResult;
type Pending = {
  nodeId: string;
  request: WorkspaceNodeRequest;
  bytes?: Buffer;
  offered: boolean;
  complete: (reply: WorkspaceNodeReply | Error) => void;
};

const failure = (message: string, statusCode: number, code: string) =>
  Object.assign(new Error(message), { statusCode, code });

/** In-flight owner requests. Durable mutation receipts live on the node that changes the file. */
export class WorkspaceNodeBroker {
  private readonly nodes = new Map<string, number>();
  private readonly connections = new Map<string, (request: WorkspaceNodeRequest) => void>();
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly waitMs = 25_000,
    private readonly offlineMs = 15_000,
  ) {}

  status(nodeId: string): 'online' | 'offline' {
    if (this.connections.has(nodeId)) return 'online';
    const lastSeen = this.nodes.get(nodeId);
    return lastSeen !== undefined && Date.now() - lastSeen <= this.offlineMs ? 'online' : 'offline';
  }

  connect(nodeId: string, deliver: (request: WorkspaceNodeRequest) => void): () => void {
    this.connections.set(nodeId, deliver);
    for (const pending of this.pending.values()) {
      if (pending.nodeId === nodeId) {
        pending.offered = true;
        deliver(pending.request);
      }
    }
    return () => {
      if (this.connections.get(nodeId) === deliver) this.connections.delete(nodeId);
    };
  }

  poll(nodeId: string): WorkspaceNodeRequest | null {
    this.nodes.set(nodeId, Date.now());
    for (const pending of this.pending.values()) {
      if (pending.nodeId !== nodeId) continue;
      pending.offered = true;
      return pending.request;
    }
    return null;
  }

  private routed(nodeId: string, requestId: string) {
    const pending = this.pending.get(requestId);
    if (!pending || pending.nodeId !== nodeId || !pending.offered)
      throw failure('Workspace request unavailable', 404, 'WORKSPACE_REQUEST_UNAVAILABLE');
    return pending;
  }

  uploadBody(nodeId: string, requestId: string): Buffer {
    const pending = this.routed(nodeId, requestId);
    if (!pending.bytes)
      throw failure('Workspace write payload unavailable', 404, 'WORKSPACE_REQUEST_UNAVAILABLE');
    return pending.bytes;
  }

  receiveBytes(nodeId: string, requestId: string, bytes: Buffer, version: string): void {
    const pending = this.routed(nodeId, requestId);
    const operation = pending.request.operation;
    if (operation.kind !== 'file' || operation.action.kind !== 'read')
      throw failure('Unexpected file response', 409, 'WORKSPACE_REPLY_CONFLICT');
    if (
      bytes.length > MAX_WORKSPACE_FILE_BYTES ||
      createHash('sha256').update(bytes).digest('hex') !== version ||
      (operation.action.version && operation.action.version !== version)
    ) {
      const error = failure(
        'Workspace file download failed version verification',
        409,
        'WORKSPACE_VERSION_CONFLICT',
      );
      pending.complete(error);
      throw error;
    }
    pending.complete({
      kind: 'read',
      type: 'file',
      path: operation.action.path,
      bytes: bytes.length,
      version,
      data: bytes.toString('base64'),
    });
  }

  receive(
    nodeId: string,
    requestId: string,
    reply: { result: WorkspaceNodeReply } | { error: WorkspaceNodeError },
  ) {
    const pending = this.routed(nodeId, requestId);
    if ('error' in reply) {
      pending.complete(
        Object.assign(new Error(reply.error.message), {
          statusCode: reply.error.statusCode,
          code: reply.error.code,
        }),
      );
      return;
    }
    const operation = pending.request.operation;
    const result = reply.result;
    if (
      operation.kind === 'resolve'
        ? !('rootPath' in result)
        : !('kind' in result) ||
          result.kind === 'read' ||
          result.kind !== operation.action.kind ||
          result.path !== operation.action.path ||
          (operation.action.kind === 'write' && result.version !== operation.writeHash)
    ) {
      const error = failure('Unexpected workspace response', 409, 'WORKSPACE_REPLY_CONFLICT');
      pending.complete(error);
      throw error;
    }
    pending.complete(result);
  }

  private send(
    nodeId: string,
    operation: WorkspaceNodeOperation,
    operationId?: string,
    bytes?: Buffer,
  ): Promise<WorkspaceNodeReply> {
    if (this.status(nodeId) !== 'online')
      throw failure('Workspace node is offline or has not connected', 503, 'WORKSPACE_NODE_OFFLINE');
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const offered = this.pending.get(requestId)?.offered;
        this.pending.delete(requestId);
        const uncertain =
          offered && operation.kind === 'file' && ['write', 'mkdir'].includes(operation.action.kind);
        reject(
          failure(
            uncertain
              ? 'Workspace write receipt is unknown; retry using the same operation ID'
              : 'Workspace node did not answer',
            503,
            uncertain ? 'WORKSPACE_WRITE_UNCONFIRMED' : 'WORKSPACE_NODE_TIMEOUT',
          ),
        );
      }, this.waitMs);
      this.pending.set(requestId, {
        nodeId,
        request: { requestId, operationId: operationId ?? requestId, operation },
        bytes,
        offered: false,
        complete: (reply) => {
          clearTimeout(timer);
          this.pending.delete(requestId);
          if (reply instanceof Error) reject(reply);
          else resolve(reply);
        },
      });
      const deliver = this.connections.get(nodeId);
      if (deliver) {
        const pending = this.pending.get(requestId)!;
        pending.offered = true;
        deliver(pending.request);
      }
    });
  }

  async resolveRoot(nodeId: string, root: WorkspaceRootRequest, operationId?: string): Promise<string> {
    const reply = await this.send(nodeId, { kind: 'resolve', root }, operationId);
    if (!('rootPath' in reply)) throw new Error('Missing workspace root confirmation');
    return reply.rootPath;
  }

  async execute(
    workspace: Workspace,
    action: WorkspaceFileAction,
    operationId?: string,
  ): Promise<WorkspaceFileResult> {
    const { data, ...input } = action;
    input.path = portableWorkspacePath(input.path);
    const bytes = input.kind === 'write' ? decodeWorkspaceBytes(data) : undefined;
    const reply = await this.send(
      workspace.nodeId,
      {
        kind: 'file',
        workspace: { id: workspace.id, rootPath: workspace.rootPath, access: workspace.access },
        action: input,
        ...(bytes && { writeHash: createHash('sha256').update(bytes).digest('hex') }),
      },
      operationId,
      bytes,
    );
    if (!('kind' in reply)) throw new Error('Missing workspace operation result');
    return reply;
  }
}
