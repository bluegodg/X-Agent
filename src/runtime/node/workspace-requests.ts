import { createHash } from 'node:crypto';
import { MAX_WORKSPACE_FILE_BYTES, type WorkspaceFileResult } from '../../kernel/workspaces/index.js';
import type { WorkspaceNodeRequest } from '../workspace-node.js';
import type { WorkspaceDeviceFiles } from '../workspace-node-files.js';
import { WorkspaceMutationJournal, workspaceError } from '../workspace-mutation-journal.js';

type NodeRequest = (route: string, init: RequestInit) => Promise<Response>;

async function fileBytes(response: Response) {
  const expected = Number(response.headers.get('content-length'));
  if (
    response.headers.get('content-length') === null ||
    !Number.isSafeInteger(expected) ||
    expected < 0 ||
    expected > MAX_WORKSPACE_FILE_BYTES ||
    !response.body
  ) {
    await response.body?.cancel();
    throw new Error('Invalid workspace transfer length');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > expected) {
      await reader.cancel();
      throw new Error('Unexpected workspace transfer size');
    }
    chunks.push(Buffer.from(value));
  }
  if (total !== expected) throw new Error('Incomplete workspace file');
  return Buffer.concat(chunks, total);
}

export function workspaceRequestHandler(options: {
  request: NodeRequest;
  files: WorkspaceDeviceFiles;
  dataDir: string;
}) {
  const receipts = new WorkspaceMutationJournal(options.dataDir);
  const submit = (route: string, value: unknown) =>
    options.request(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value),
    });
  const execute = async (request: WorkspaceNodeRequest) => {
    const route = 'workspace-requests/' + encodeURIComponent(request.requestId);
    const operation = request.operation;
    let content: Buffer | undefined;
    if (operation.kind === 'file' && operation.action.kind === 'write') {
      content = await fileBytes(await options.request(route + '/bytes', { method: 'GET' }));
      if (createHash('sha256').update(content).digest('hex') !== operation.writeHash)
        throw new Error('Workspace upload content hash mismatch');
    }
    let result: { rootPath: string } | WorkspaceFileResult;
    try {
      result =
        operation.kind === 'resolve'
          ? { rootPath: await options.files.resolve(operation.root) }
          : await receipts.execute(
              options.files,
              operation.workspace,
              {
                ...operation.action,
                ...(content && { data: content.toString('base64') }),
              },
              request.operationId,
            );
    } catch (error) {
      await submit(route + '/result', { error: workspaceError(error) });
      return;
    }
    if ('kind' in result && result.kind === 'read') {
      if (result.data === undefined || !result.version)
        throw new Error('Workspace read returned incomplete data');
      await options.request(route + '/bytes', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-content-sha256': result.version },
        body: new Uint8Array(Buffer.from(result.data, 'base64')),
      });
    } else await submit(route + '/result', { result });
  };
  let tail = Promise.resolve();
  const pending = new Map<string, Promise<void>>();
  return {
    handle(request: WorkspaceNodeRequest) {
      const current = pending.get(request.requestId);
      if (current) return current;
      const running = tail.then(() => execute(request)).finally(() => pending.delete(request.requestId));
      pending.set(request.requestId, running);
      tail = running.catch(() => {});
      return running;
    },
    async close() {
      await tail;
      receipts.close();
    },
  };
}
