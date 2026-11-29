import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MAX_WORKSPACE_FILE_BYTES } from '../kernel/workspaces/index.js';
import type { WorkspaceNodeBroker } from './workspace-node.js';

const route = z.object({ id: z.string().min(1), requestId: z.string().uuid() });
const entry = z.object({ name: z.string(), path: z.string(), kind: z.enum(['file', 'directory']) });
const result = z.union([
  z.object({ rootPath: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.enum(['list', 'stat', 'mkdir', 'write']),
      path: z.string(),
      entries: z.array(entry).optional(),
      type: z.enum(['file', 'directory']).optional(),
      version: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      bytes: z.number().int().nonnegative().optional(),
    })
    .strict(),
]);
const receipt = z.union([
  z.object({ result }).strict(),
  z
    .object({
      error: z.object({
        message: z.string().min(1).max(4096),
        statusCode: z.number().int().min(400).max(599),
        code: z.string().max(128).optional(),
      }),
    })
    .strict(),
]);
export function registerWorkspaceNodeRoutes(
  server: FastifyInstance,
  broker: WorkspaceNodeBroker,
  auth: (request: FastifyRequest) => Promise<void>,
) {
  server.register(async (files) => {
    files.addContentTypeParser(
      'application/octet-stream',
      { parseAs: 'buffer', bodyLimit: MAX_WORKSPACE_FILE_BYTES },
      (_request, body, done) => done(null, body),
    );
    files.post('/v1/nodes/:id/workspace-poll', { onRequest: auth }, async (request) => ({
      request: broker.poll(z.object({ id: z.string() }).parse(request.params).id),
    }));
    files.get(
      '/v1/nodes/:id/workspace-requests/:requestId/bytes',
      { onRequest: auth },
      async (request, reply) => {
        const { id, requestId } = route.parse(request.params);
        return reply.type('application/octet-stream').send(broker.uploadBody(id, requestId));
      },
    );
    files.post(
      '/v1/nodes/:id/workspace-requests/:requestId/bytes',
      { onRequest: auth, bodyLimit: MAX_WORKSPACE_FILE_BYTES },
      async (request) => {
        const { id, requestId } = route.parse(request.params);
        const version = z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .parse(request.headers['x-content-sha256']);
        if (!Buffer.isBuffer(request.body))
          throw Object.assign(new Error('Raw workspace bytes required'), { statusCode: 415 });
        broker.receiveBytes(id, requestId, request.body, version);
        return { received: true };
      },
    );
    files.post('/v1/nodes/:id/workspace-requests/:requestId/result', { onRequest: auth }, async (request) => {
      const { id, requestId } = route.parse(request.params);
      broker.receive(id, requestId, receipt.parse(request.body));
      return { received: true };
    });
  });
}
