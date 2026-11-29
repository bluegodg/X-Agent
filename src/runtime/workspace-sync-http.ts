import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { WorkspaceError, MAX_WORKSPACE_FILE_BYTES, type Workspace } from '../kernel/workspaces/index.js';
import {
  canonicalWorkspaceManifest,
  type WorkspaceManifestDelta,
  type WorkspaceSyncManifest,
} from '../kernel/workspaces/sync-scope.js';
import type { WorkspaceSyncFlow } from './flows/workspace-sync.js';

const key = z.string().min(1).max(500);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const integer = z.number().int().nonnegative();
const nodePath = z.object({ id: key, workspaceId: key });
const nodeBlob = nodePath.extend({ hash: sha });
const ownerPath = z.object({ id: key });
const nodeBase = '/v1/nodes/:id/workspace-sync';
const ownerBase = '/v1/workspaces/:id/sync';
export function registerWorkspaceSyncRoutes(
  app: FastifyInstance,
  sync: WorkspaceSyncFlow,
  workspace: (id: string) => Workspace,
  owner: (req: FastifyRequest) => Promise<void>,
  node: (req: FastifyRequest) => Promise<void>,
) {
  app.get(ownerBase, { onRequest: owner }, async (req) =>
    sync.view(workspace(ownerPath.parse(req.params).id).id),
  );
  app.post(ownerBase, { onRequest: owner }, async (req) =>
    sync.enable(
      workspace(ownerPath.parse(req.params).id),
      z.object({ enabled: z.boolean() }).strict().parse(req.body).enabled,
    ),
  );
  app.post(ownerBase + '/handoff', { onRequest: owner }, async (req) =>
    sync.ownerHandoff(
      workspace(ownerPath.parse(req.params).id),
      z.object({ targetNodeId: key }).strict().parse(req.body).targetNodeId,
    ),
  );
  app.post(ownerBase + '/use-version', { onRequest: owner }, async (req) => {
    const { handoffId, revision } = z
      .object({ handoffId: key, revision: integer.positive() })
      .strict()
      .parse(req.body);
    return sync.useSavedVersion(ownerPath.parse(req.params).id, handoffId, revision);
  });
  app.post(ownerBase + '/cancel', { onRequest: owner }, async (req) =>
    sync.cancel(
      ownerPath.parse(req.params).id,
      z.object({ handoffId: key }).strict().parse(req.body).handoffId,
    ),
  );

  const query = z.object({ path: z.string().default('.'), revision: z.coerce.number().int().positive() });
  app.get(ownerBase + '/entries', { onRequest: owner }, async (req) => {
    const { id } = ownerPath.parse(req.params);
    const { path, revision } = query.parse(req.query);
    return sync.entriesAt(id, revision, path);
  });
  app.get(ownerBase + '/content', { onRequest: owner }, async (req, reply) => {
    const { id } = ownerPath.parse(req.params);
    const { path, revision } = query.parse(req.query);
    const file = sync.fileAt(id, revision, path);
    reply
      .header('cache-control', 'no-store')
      .header('etag', '"' + file.hash + '"')
      .header('x-content-type-options', 'nosniff')
      .header(
        'content-disposition',
        "attachment; filename*=UTF-8''" + encodeURIComponent(file.name).replace(/'/g, '%27'),
      );
    return reply.type('application/octet-stream').send(Readable.from(file.bytes, { objectMode: false }));
  });

  app.get(nodeBase, { onRequest: node }, async (req) => {
    const { id } = ownerPath.parse(req.params);
    const { summary } = z.object({ summary: z.literal('1').optional() }).parse(req.query);
    return { assignments: summary ? sync.assignmentSummaries(id) : sync.assignments(id) };
  });
  app.get(nodeBase + '/:workspaceId/manifest', { onRequest: node }, async (req) => {
    const { id, workspaceId } = nodePath.parse(req.params);
    const { revision } = query.pick({ revision: true }).parse(req.query);
    return sync.nodeManifest(workspaceId, id, revision);
  });
  app.post(nodeBase + '/:workspaceId/missing', { onRequest: node }, async (req) => {
    const { id, workspaceId } = nodePath.parse(req.params);
    const { epoch, hashes } = z.object({ epoch: integer, hashes: z.array(sha).max(4096) }).parse(req.body);
    return { missing: await sync.transport(id).missing(workspaceId, epoch, hashes) };
  });
  app.post(
    nodeBase + '/:workspaceId/commit',
    { onRequest: node, bodyLimit: 64 * 1024 * 1024 },
    async (req) => {
      const { id, workspaceId } = nodePath.parse(req.params);
      const commit = z.object({ epoch: integer, baseRevision: integer });
      const body = z
        .union([
          commit.extend({ changes: z.record(z.string(), z.unknown()) }).strict(),
          commit.extend({ manifest: z.record(z.string(), z.unknown()) }).strict(),
        ])
        .parse(req.body);
      if ('changes' in body)
        return sync.commitChanges(
          workspaceId,
          id,
          body.epoch,
          body.baseRevision,
          body.changes as WorkspaceManifestDelta,
        );
      return sync.transport(id).commit(workspaceId, {
        epoch: body.epoch,
        baseRevision: body.baseRevision,
        manifest: canonicalWorkspaceManifest(body.manifest as unknown as WorkspaceSyncManifest),
      });
    },
  );
  app.post(nodeBase + '/:workspaceId/status', { onRequest: node }, async (req) => {
    const { id, workspaceId } = nodePath.parse(req.params);
    const report = z
      .object({
        epoch: integer,
        revision: integer,
        state: z.enum(['ready', 'conflict', 'error']),
        rootPath: z.string().min(1).max(4096).optional(),
        barrier: key.optional(),
        message: z.string().max(4096).optional(),
      })
      .strict()
      .parse(req.body);
    await sync.transport(id).report(workspaceId, report);
    return { recorded: true };
  });
  app.register(async (files) => {
    files.addContentTypeParser(
      'application/octet-stream',
      { parseAs: 'buffer', bodyLimit: MAX_WORKSPACE_FILE_BYTES },
      (_req, body, done) => done(null, body),
    );
    files.put(
      nodeBase + '/:workspaceId/blobs/:hash',
      { onRequest: node, bodyLimit: MAX_WORKSPACE_FILE_BYTES },
      async (req) => {
        const { id, workspaceId, hash } = nodeBlob.parse(req.params);
        const { epoch } = z.object({ epoch: z.coerce.number().int().nonnegative() }).parse(req.query);
        if (!Buffer.isBuffer(req.body)) throw new WorkspaceError('INVALID', '文件内容须为原始字节');
        await sync.transport(id).upload(workspaceId, epoch, hash, req.body);
        return { stored: true };
      },
    );
  });
  app.get(nodeBase + '/:workspaceId/blobs/:hash', { onRequest: node }, async (req, reply) => {
    const { id, workspaceId, hash } = nodeBlob.parse(req.params);
    const { revision } = query.pick({ revision: true }).parse(req.query);
    return reply
      .header('cache-control', 'no-store')
      .type('application/octet-stream')
      .send(await sync.transport(id).download(workspaceId, revision, hash));
  });
}
