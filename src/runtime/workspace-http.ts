import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MAX_WORKSPACE_FILE_BYTES } from '../kernel/workspaces/index.js';
import type { WorkspaceFlow } from './flows/workspaces.js';

export function registerOwnerWorkspaceRoutes(
  server: FastifyInstance,
  flow: WorkspaceFlow,
  owner: (request: FastifyRequest) => Promise<void>,
) {
  const id = z.string().min(1).max(500);
  const path = z.string().min(1).max(4096);
  const query = z
    .object({
      path,
      version: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    })
    .strict();
  const workspaceId = (req: FastifyRequest) => z.object({ id }).parse(req.params).id;
  const operation = (req: FastifyRequest) => id.parse(req.headers['idempotency-key']);
  server.get('/v1/workspaces', { preHandler: owner }, async () => flow.list());
  server.post('/v1/workspaces', { preHandler: owner }, (req) =>
    flow.register(
      z
        .object({
          name: z.string().trim().min(1).max(240),
          nodeId: id,
          rootPath: path,
          access: z.enum(['read', 'write']),
        })
        .strict()
        .parse(req.body),
    ),
  );
  server.get('/v1/workspaces/:id/entries', { preHandler: owner }, (req) =>
    flow.execute(workspaceId(req), {
      kind: 'list',
      path: z
        .object({ path: path.default('.') })
        .strict()
        .parse(req.query).path,
    }),
  );
  server.get('/v1/workspaces/:id/stat', { preHandler: owner }, (req) =>
    flow.execute(workspaceId(req), { kind: 'stat', ...query.parse(req.query) }),
  );
  server.post('/v1/workspaces/:id/directories', { preHandler: owner }, (req) =>
    flow.execute(
      workspaceId(req),
      { kind: 'mkdir', ...z.object({ path }).strict().parse(req.body) },
      operation(req),
    ),
  );
  server.register(async (files) => {
    files.addContentTypeParser(
      'application/octet-stream',
      { parseAs: 'buffer', bodyLimit: MAX_WORKSPACE_FILE_BYTES },
      (_req, body, done) => done(null, body),
    );
    files.put(
      '/v1/workspaces/:id/content',
      { onRequest: owner, bodyLimit: MAX_WORKSPACE_FILE_BYTES },
      async (req) => {
        if (!Buffer.isBuffer(req.body))
          throw Object.assign(new Error('Expected application/octet-stream'), { statusCode: 415 });
        return flow.execute(
          workspaceId(req),
          { kind: 'write', ...query.parse(req.query), data: req.body.toString('base64') },
          operation(req),
        );
      },
    );
  });
  server.get('/v1/workspaces/:id/content', { onRequest: owner }, async (req, reply) => {
    const result = await flow.execute(workspaceId(req), { kind: 'read', ...query.parse(req.query) });
    if (typeof result.data !== 'string' || !result.version) throw new Error('Incomplete file response');
    const name = result.path.split('/').at(-1)!;
    return reply
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .header(
        'content-disposition',
        "attachment; filename*=UTF-8''" + encodeURIComponent(name).replace(/'/g, '%27'),
      )
      .header('etag', '"' + result.version + '"')
      .type('application/octet-stream')
      .send(Buffer.from(result.data, 'base64'));
  });
}
