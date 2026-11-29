import Fastify from 'fastify';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { Store } from '../storage/store.js';
import type { Config } from '../config.js';
import { Application } from '../core/application.js';
import { modelDecision } from '../core/model-decision.js';
import type { Decide } from '../core/router.js';
import { PiHarness } from '../adapters/harness/pi.js';
import type { HarnessAdapter } from '../adapters/harness/types.js';
import { MemoryCoordinator, TencentMemoryCoreAdapter } from '../memory/index.js';
import { CommunicationService } from '../communication/index.js';
import { EndpointService } from '../endpoint/index.js';
import { acquireHostLease } from './lease.js';
import { ui } from './ui.js';
import { ExternalHarness, type ExternalReport } from '../adapters/harness/external.js';
import { CodexHarness } from '../adapters/harness/codex.js';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
function equal(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));
}
const string = z.string().min(1).max(200_000);
const collaborationSchema = z.object({
  type: z.enum(['request', 'accepted', 'rejected', 'progress', 'result', 'cancel', 'cancelled', 'input']),
  id: z.string().min(1).max(500),
  goal: string.optional(),
  result: string.optional(),
  input: string.optional(),
});
interface PeerCredential {
  id: string;
  inboundHash: string;
  outboundToken: string;
}

type HostOptions = { harnesses?: Map<string, HarnessAdapter>; decide?: Decide; autoStart?: boolean };
export async function createHost(config: Config, options: HostOptions = {}) {
  const release = await acquireHostLease(config.dataDir);
  try {
    const host = await makeHost(config, options);
    host.server.addHook('onClose', release);
    return host;
  } catch (error) {
    await release();
    throw error;
  }
}
async function makeHost(config: Config, options: HostOptions) {
  const server = Fastify({ logger: false, bodyLimit: 1_100_000 });
  const store = new Store(join(config.dataDir, 'business.sqlite'));
  const pi = new PiHarness({ dataDir: config.dataDir, provider: config.provider, model: config.model });
  const harnesses = options.harnesses ?? new Map<string, HarnessAdapter>([['pi', pi]]);
  if (config.codexEnabled && config.codexIsolationVerified)
    harnesses.set(
      'codex',
      new CodexHarness({
        dataDir: config.dataDir,
        binary: config.codexBinary,
        enabled: true,
        isolationVerified: true,
      }),
    );
  const core = config.memoryUrl
    ? new TencentMemoryCoreAdapter({
        baseUrl: config.memoryUrl,
        apiKey: config.memoryToken,
        serviceId: config.memoryServiceId,
        ownerId: config.ownerId,
        logicalAgentId: config.agentId,
      })
    : undefined;
  const memory = new MemoryCoordinator({
    store,
    ownerId: config.ownerId,
    logicalAgentId: config.agentId,
    core,
  });
  const endpoint = new EndpointService({ store });
  endpoint.recover();
  let app: Application;
  const externalHarnesses = new Map<string, ExternalHarness>();
  const communication = new CommunicationService({
    store,
    selfPeerId: config.agentId,
    resolveToken: (peerId) => store.get<PeerCredential>('peerCredentials', peerId)?.outboundToken,
    onMessage: async (message) => {
      // A group location does not make every message a request directed at this Agent.
      const isNewRequest = !message.collaboration || message.collaboration.type === 'request';
      if (
        message.location.kind === 'group' &&
        !message.targetPeerIds.includes(config.agentId) &&
        isNewRequest
      ) {
        app.event('background_message', undefined, { messageId: message.id, sender: message.senderPeerId });
        return;
      }
      if (message.collaboration) {
        const payload = collaborationSchema.safeParse(message.collaboration);
        if (
          !payload.success ||
          (payload.data.type === 'request' && !payload.data.goal?.trim()) ||
          (payload.data.type === 'result' && !payload.data.result?.trim()) ||
          (payload.data.type === 'input' && !payload.data.input?.trim())
        ) {
          app.event('invalid_collaboration', undefined, { messageId: message.id });
          return;
        }
        const adapter = externalHarnesses.get(message.senderPeerId);
        if (
          adapter &&
          ['accepted', 'rejected', 'progress', 'result', 'cancelled'].includes(payload.data.type) &&
          adapter.acceptReport(message.senderPeerId, payload.data as ExternalReport)
        )
          return;
        await app.collaborationReport(message.senderPeerId, payload.data, message.threadId, message.id);
      } else {
        const policy = store.get<{ allowedGroupIds: string[] }>('peerPolicy', message.senderPeerId);
        const publicReply =
          message.location.kind === 'group' && (policy?.allowedGroupIds ?? []).includes(message.location.id);
        const internalThread = JSON.stringify([
          message.location.kind,
          message.location.id,
          message.location.topicId ?? '',
          message.threadId,
        ]);
        const result = await app.receive({
          actorId: message.senderPeerId,
          text: message.text,
          threadId: internalThread,
          sourceId: message.id,
          publicReply,
        });
        // Default material visibility is the requester. Group replies require an explicit sharing policy.
        const context = {
          peerId: message.senderPeerId,
          threadId: message.threadId,
          ...(publicReply
            ? {
                location: message.location,
                targetPeerIds: [message.senderPeerId],
                audiencePeerIds: message.audiencePeerIds,
              }
            : {}),
        };
        communication.send({
          ...context,
          text: result.task
            ? `Task ${result.task.id} accepted`
            : 'Message recorded; clarification may be needed',
          correlationId: message.id,
        });
        if (result.task) store.put('taskReplies', result.task.id, context);
      }
    },
  });
  const registerExternal = (peerId: string) => {
    const adapter = new ExternalHarness({ store, peerId, send: (payload) => communication.send(payload) });
    externalHarnesses.set(peerId, adapter);
    harnesses.set(adapter.kind, adapter);
  };
  for (const peer of communication.listPeers())
    if (
      peer.kind === 'agent' &&
      store.get<{ allowDelegation: boolean }>('peerPolicy', peer.id)?.allowDelegation
    )
      registerExternal(peer.id);
  app = new Application(
    config,
    store,
    harnesses,
    options.decide ?? modelDecision(config, pi, (data) => app.event('router_usage', undefined, data)),
    {
      memory,
      device: endpoint,
      sendPeer: (input) =>
        communication.send({
          ...input,
          collaboration: input.collaboration as Record<string, unknown> | undefined,
        }),
      accepted: (task, runId) => {
        const reply = store.get<{
          peerId: string;
          threadId: string;
          location?: any;
          targetPeerIds?: string[];
          audiencePeerIds?: string[];
        }>('taskReplies', task.id);
        if (reply)
          communication.send({
            ...reply,
            text: task.result ?? 'Completed',
            messageId: `task-result:${task.id}:${runId}`,
          });
      },
    },
  );
  await app.initialize();
  const pendingInvalidations = memory
    .listInvalidations()
    .filter((inv) => !store.get('handledInvalidations', inv.id));
  await app.refreshMemory(pendingInvalidations.flatMap((inv) => inv.affectedRunIds));
  for (const inv of pendingInvalidations)
    store.put('handledInvalidations', inv.id, { at: new Date().toISOString() });
  const background = new Set<Promise<unknown>>();
  const pumps = setInterval(() => {
    const work = Promise.allSettled([
      communication.processInbox(),
      communication.flushOutbox(),
      memory.flushProjections(),
      ...[...externalHarnesses.values()].map((h) => h.flushOutbound()),
    ]);
    background.add(work);
    void work.finally(() => background.delete(work));
  }, 500);
  if (options.autoStart !== false) app.start();
  const owner = async (request: any, reply: any) => {
    const provided = String(request.headers.authorization ?? '');
    if (!equal(provided, `Bearer ${config.token}`))
      return reply.code(401).send({ error: 'Owner authentication required' });
  };
  const deviceAuth = async (request: any, reply: any) => {
    const credential = store.get<{ hash: string }>('deviceCredentials', request.params.id);
    const token = String(request.headers.authorization ?? '').replace(/^Bearer /, '');
    if (!credential || !equal(digest(token), credential.hash))
      return reply.code(401).send({ error: 'Device authentication required' });
  };
  server.setErrorHandler((error: any, _request, reply) => {
    reply.code(error instanceof z.ZodError ? 400 : 400).send({
      error: error instanceof z.ZodError ? 'Invalid request' : String(error.message ?? 'Request failed'),
    });
  });
  server.get('/health', async () => ({ status: 'ok', agentId: config.agentId }));
  server.get('/', async (_request, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .header('X-Content-Type-Options', 'nosniff')
      .header(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      )
      .send(ui),
  );
  server.get('/v1/tasks', { preHandler: owner }, async () => app.tasks());
  server.post('/v1/messages', { preHandler: owner }, async (request) => {
    const data = z
      .object({
        text: string,
        sourceId: z.string().default(randomUUID),
        threadId: z.string().optional(),
        taskId: z.string().optional(),
        harness: z.string().optional(),
        deviceId: z.string().optional(),
        allowExternalDelegation: z.boolean().optional(),
      })
      .parse(request.body);
    return app.receive({ ...data, actorId: config.ownerId });
  });
  server.get<{ Params: { id: string } }>('/v1/tasks/:id', { preHandler: owner }, async (request) => ({
    task: app.task(request.params.id),
    inputs: app.inputs(request.params.id),
    runs: app.runs(request.params.id),
    artifacts: app.artifacts(request.params.id),
    collaborations: app.collaborations(request.params.id),
  }));
  server.get<{ Params: { id: string; artifactId: string } }>(
    '/v1/tasks/:id/artifacts/:artifactId',
    { preHandler: owner },
    async (request, reply) => {
      const artifact = app.artifacts(request.params.id).find((a) => a.id === request.params.artifactId);
      if (!artifact) throw new Error('Artifact not found');
      const { scopedRead } = await import('../core/files.js');
      const { relative } = await import('node:path');
      return reply
        .type('text/plain; charset=utf-8')
        .header('Content-Disposition', 'attachment; filename="artifact.txt"')
        .send(await scopedRead(config.writeRoot, relative(config.writeRoot, artifact.path)));
    },
  );
  server.post<{ Params: { id: string } }>('/v1/tasks/:id/input', { preHandler: owner }, async (request) => {
    const b = z.object({ text: string, sourceId: z.string().optional() }).parse(request.body);
    return app.addInput(request.params.id, b.text, b.sourceId);
  });
  server.post<{ Params: { id: string } }>('/v1/tasks/:id/stop', { preHandler: owner }, async (request) =>
    app.stop(request.params.id),
  );
  server.post<{ Params: { id: string } }>('/v1/tasks/:id/resume', { preHandler: owner }, async (request) =>
    app.resume(request.params.id),
  );
  server.post<{ Params: { id: string } }>('/v1/tasks/:id/accept', { preHandler: owner }, async (request) =>
    app.accept(request.params.id),
  );
  server.post<{ Params: { id: string } }>(
    '/v1/tasks/:id/delegate',
    { preHandler: owner },
    async (request) => {
      const b = z
        .object({ peerId: z.string(), goal: string, required: z.boolean().default(false) })
        .parse(request.body);
      return app.delegate(request.params.id, b.peerId, b.goal, b.required);
    },
  );
  server.get('/v1/harnesses', { preHandler: owner }, async () =>
    [...harnesses.values()].map((h) => ({ kind: h.kind, capabilities: h.capabilities })),
  );
  server.get('/v1/metrics', { preHandler: owner }, async () => {
    const byStatus: Record<string, number> = {};
    for (const task of app.tasks()) byStatus[task.status] = (byStatus[task.status] ?? 0) + 1;
    const reports = app.history().filter((e) => ['worker_report', 'router_usage'].includes(e.type));
    const usage = reports.reduce(
      (sum, e) => {
        const u = (e.data as any).usage;
        if (u) {
          sum.input += u.input ?? 0;
          sum.output += u.output ?? 0;
          sum.totalTokens += u.totalTokens ?? 0;
          sum.estimatedCost += u.cost ?? 0;
          sum.usageReports++;
          sum.modelResponses += u.modelResponses ?? 0;
        }
        return sum;
      },
      { input: 0, output: 0, totalTokens: 0, estimatedCost: 0, usageReports: 0, modelResponses: 0 },
    );
    return {
      tasks: byStatus,
      usage,
      costSource: 'SDK estimate, not a provider billing reconciliation',
      latencySource: 'Persisted Run timestamps and router_usage durations; no throughput benchmark claimed',
    };
  });
  server.get('/v1/events', { preHandler: owner }, async (request: any, reply) => {
    if (!String(request.headers.accept ?? '').includes('text/event-stream'))
      return app.history(request.query.taskId);
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    const send = (e: any) => {
      if (!request.query.taskId || e.taskId === request.query.taskId)
        reply.raw.write(`id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`);
    };
    app.history(request.query.taskId).slice(-100).forEach(send);
    app.events.on('event', send);
    const heartbeat = setInterval(() => reply.raw.write(': heartbeat\n\n'), 15000);
    request.raw.on('close', () => {
      clearInterval(heartbeat);
      app.events.off('event', send);
    });
  });
  server.post('/v1/watches', { preHandler: owner }, async (request) =>
    app.addWatch(z.object({ path: z.string().optional(), instruction: string }).parse(request.body)),
  );
  server.get('/v1/watches', { preHandler: owner }, async () => store.list('watches'));
  server.get('/v1/memory', { preHandler: owner }, async () => ({
    facts: memory.listFacts(),
    usage: memory.listUsage(),
    projections: memory.listProjections(),
  }));
  const memoryRefresh = async () => {
    const invalidations = memory.listInvalidations();
    for (const inv of invalidations) {
      if (store.get('handledInvalidations', inv.id)) continue;
      await app.refreshMemory(inv.affectedRunIds);
      store.put('handledInvalidations', inv.id, { at: new Date().toISOString() });
    }
  };
  server.post('/v1/memory', { preHandler: owner }, async (request) => {
    const b = z
      .object({
        key: z.string(),
        text: string,
        sourceRef: z.string().default('owner:explicit'),
        subjectId: z.string().optional(),
        allowedRecipients: z.array(z.string()).optional(),
        evidenceProviderId: z.string().optional(),
        evidenceKind: z.enum(['owner-confirmed', 'peer-self-report', 'accepted-task']).optional(),
      })
      .parse(request.body);
    const fact = memory.learn({ ...b, actorId: config.ownerId });
    await memoryRefresh();
    return fact;
  });
  server.delete<{ Params: { key: string } }>('/v1/memory/:key', { preHandler: owner }, async (request) => {
    const fact = memory.forget(config.ownerId, request.params.key);
    await memoryRefresh();
    return fact;
  });
  server.post('/v1/memory/recall', { preHandler: owner }, async (request) => {
    const b = z.object({ query: string, purpose: string.default('Owner recall') }).parse(request.body);
    const delivery = await memory.request({
      ...b,
      requesterId: config.ownerId,
      recipientId: config.ownerId,
      authorization: { allowMemory: true, allowedRecipients: [config.ownerId] },
    });
    memory.recordDelivery(delivery.deliveryId, 'delivered');
    return delivery;
  });
  server.post('/v1/peers', { preHandler: owner }, async (request) => {
    const b = z
      .object({
        id: z.string().min(1),
        kind: z.enum(['human', 'agent']),
        endpoint: z.string().url().optional(),
        displayName: z.string().optional(),
        token: z.string().min(16),
        allowRequests: z.boolean().default(false),
        allowDelegation: z.boolean().default(false),
        allowedGroupIds: z.array(z.string()).default([]),
      })
      .parse(request.body);
    if (equal(b.token, config.token)) throw new Error('Peer credential must differ from owner credential');
    if (
      store
        .list<PeerCredential>('peerCredentials')
        .some((c) => c.id !== b.id && c.inboundHash === digest(b.token))
    )
      throw new Error('Each peer requires a distinct credential');
    const peer = communication.registerPeer({
      id: b.id,
      kind: b.kind,
      endpoint: b.endpoint,
      displayName: b.displayName,
    });
    store.put('peerCredentials', b.id, { id: b.id, inboundHash: digest(b.token), outboundToken: b.token });
    store.put('peerPolicy', b.id, {
      allowRequests: b.allowRequests,
      allowDelegation: b.allowDelegation,
      allowedGroupIds: b.allowedGroupIds,
    });
    if (b.kind === 'agent' && b.allowDelegation) {
      if (!externalHarnesses.has(b.id)) registerExternal(b.id);
      else harnesses.set(`external:${b.id}`, externalHarnesses.get(b.id)!);
    }
    if (!b.allowDelegation) harnesses.delete(`external:${b.id}`);
    return peer;
  });
  server.get('/v1/peers', { preHandler: owner }, async () => ({
    peers: communication.listPeers(),
    channels: communication.listChannels(),
    inbox: communication.listInbox(),
    outbox: communication.listOutbox(),
  }));
  server.post('/v1/peer/messages', async (request, reply) => {
    const token = String(request.headers.authorization ?? '').replace(/^Bearer /, '');
    const credential = store
      .list<PeerCredential>('peerCredentials')
      .find((c) => equal(digest(token), c.inboundHash));
    if (!credential) return reply.code(401).send({ error: 'Peer authentication required' });
    return communication.receive(request.body, credential.id);
  });
  server.post('/v1/send', { preHandler: owner }, async (request) =>
    communication.send(
      z
        .object({
          peerId: z.string(),
          text: string,
          threadId: z.string().optional(),
          location: z
            .object({ kind: z.enum(['direct', 'group']), id: z.string(), topicId: z.string().optional() })
            .optional(),
          targetPeerIds: z.array(z.string()).optional(),
          audiencePeerIds: z.array(z.string()).optional(),
        })
        .parse(request.body),
    ),
  );
  server.post('/v1/devices', { preHandler: owner }, async (request) => {
    const b = z
      .object({
        id: z.string(),
        name: z.string().optional(),
        token: z.string().min(16),
        capabilities: z.array(z.enum(['read_file', 'write_file', 'list_files'])),
      })
      .parse(request.body);
    if (equal(b.token, config.token)) throw new Error('Device credential must differ from owner credential');
    store.put('deviceCredentials', b.id, { hash: digest(b.token) });
    return endpoint.registerDevice({ id: b.id, name: b.name, capabilities: b.capabilities });
  });
  server.get('/v1/devices', { preHandler: owner }, async () => ({
    devices: endpoint.listDevices().map((d) => ({ ...d, online: endpoint.isOnline(d.id) })),
    actions: endpoint.listActions(),
  }));
  server.post<{ Params: { id: string } }>(
    '/v1/devices/:id/heartbeat',
    { preHandler: deviceAuth },
    async (request) =>
      endpoint.heartbeat(
        request.params.id,
        z
          .object({
            bootId: z.string(),
            capabilities: z.array(z.enum(['read_file', 'write_file', 'list_files'])).optional(),
            receipts: z
              .array(
                z.object({
                  actionId: z.string(),
                  bootId: z.string().optional(),
                  status: z.enum(['succeeded', 'failed', 'uncertain']),
                  result: z.unknown().optional(),
                  error: z.string().optional(),
                }),
              )
              .optional(),
          })
          .parse(request.body),
      ),
  );
  server.post<{ Params: { id: string } }>(
    '/v1/devices/:id/poll',
    { preHandler: deviceAuth },
    async (request) => endpoint.poll(request.params.id),
  );
  server.post<{ Params: { id: string } }>(
    '/v1/devices/:id/ack',
    { preHandler: deviceAuth },
    async (request) =>
      endpoint.ack(
        request.params.id,
        z
          .object({
            actionId: z.string(),
            bootId: z.string().optional(),
            status: z.enum(['succeeded', 'failed', 'uncertain']),
            result: z.unknown().optional(),
            error: z.string().optional(),
          })
          .parse(request.body),
      ),
  );
  server.addHook('onClose', async () => {
    clearInterval(pumps);
    await app.close();
    await Promise.allSettled([...background]);
    store.close();
  });
  return { server, app, store, memory, communication, endpoint };
}
