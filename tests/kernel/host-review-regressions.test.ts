import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { InformationRouting } from '../../src/kernel/information/index.js';
import type { TaskInput } from '../../src/kernel/tasks/index.js';
import type { DisclosurePlan } from '../../src/kernel/memory/index.js';
import type { OutboxRecord } from '../../src/communication/index.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';

async function withDirectory(run: (config: ReturnType<typeof runtimeConfig>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-host-contract-'));
  try {
    await run(runtimeConfig({
      X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
      X_AGENT_READ_ROOT: join(root, 'files'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_TOKEN: 'host-contract-owner-token',
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it('allows same-process startup after invalid workspace grants or a later failure during assembly', async () => {
  await withDirectory(async (config) => {
    await expect(createRuntime({ ...config, workspaceRoots: '{' })).rejects.toThrow();
    await expect(createRuntime(config, { worker: () => { throw new Error('worker assembly failed'); } }))
      .rejects.toThrow('worker assembly failed');
    const runtime = await createRuntime(config);
    try {
      expect(runtime.api.health()).toMatchObject({ ok: true });
      await expect(createRuntime(config)).rejects.toThrow(/already owns/i);
    } finally {
      await runtime.api.close();
    }
  });
});

it('serves scoped HTTP reads even when the workspace overview fails', async () => {
  await withDirectory(async (config) => {
    const runtime = await createRuntime(config);
    const server = createRuntimeHttp(runtime.api, config.token);
    const headers = { authorization: 'Bearer ' + config.token };
    try {
      const baseline = (await server.inject({ url: '/v1/snapshot', headers })).json();
      const list = vi.spyOn(runtime.api.workspaces, 'list').mockImplementation(() => { throw Error('workspace unavailable'); });
      const disclosures = vi.spyOn(runtime.services.memory.coordinator, 'disclosures');
      for (const name of ['tasks', 'policies', 'assignments', 'nodes', 'decisions']) {
        const reply = await server.inject({ url: '/v1/' + name, headers });
        expect(reply.statusCode).toBe(200);
        expect(reply.json()).toEqual(baseline[name]);
      }
      expect(list).not.toHaveBeenCalled();
      expect(disclosures).not.toHaveBeenCalled();
      expect((await server.inject({ url: '/v1/snapshot', headers })).statusCode).toBe(500);
    } finally {
      await server.close();
      await runtime.api.close();
    }
  });
});

it('reconciles routes and delivery receipts without decoding either history for every record', async () => {
  await withDirectory(async (config) => {
    const runtime = await createRuntime(config);
    const db = new KernelDatabase(join(config.dataDir, 'kernel.sqlite'));
    const routes = db.repository<InformationRouting>('information_routing');
    const inputs = db.repository<TaskInput>('inputs');
    const outbox = db.repository<OutboxRecord>('comm_outbox');
    const savedDisclosures = db.repository<DisclosurePlan>('disclosures');
    const createdAt = new Date().toISOString();
    try {
      db.run(() => {
        for (let index = 0; index < 2000; index++) {
          const informationId = 'information-' + index;
          const taskId = 'task-' + index;
          if (index < 500) routes.save({
            id: 'route:' + informationId + ':work:1', informationId, taskId,
            revision: 1, role: 'work', state: 'active', reason: 'assigned', createdAt,
          });
          inputs.save({
            id: 'input-' + index, taskId: index === 1 ? 'previous-owner' : taskId,
            informationId, actorId: 'owner', text: 'input', createdAt,
            routeRevision: index === 2 ? 2 : undefined, disposition: index < 3 ? 'handled' : 'pending',
          });
          if (index >= 256) continue;
          savedDisclosures.save({
            id: informationId, taskId, requesterId: 'owner', recipientIds: ['recipient'], purpose: 'reply',
            text: 'delivered', contentHash: 'stored-hash', sourceRefs: [], memoryRefs: [], authorizationId: 'owner',
            authorizationRevision: 1, state: 'delivered', createdAt, deliveryEvidence: [],
          });
          outbox.save({
            id: informationId, channelId: 'channel', state: 'delivered', attempts: 1,
            nextAttemptAt: 0, createdAt, deliveredAt: createdAt,
            message: { id: informationId, senderPeerId: 'sender', recipientPeerId: 'recipient', text: 'delivered',
              threadId: 'thread', location: { kind: 'direct', id: 'channel' }, targetPeerIds: ['recipient'],
              audiencePeerIds: ['recipient'], createdAt },
          });
        }
      });
      const decode = vi.spyOn(JSON, 'parse');
      try {
        runtime.flows.information.syncDispositions();
        expect(decode.mock.calls.length).toBeLessThan(3000);
      } finally {
        decode.mockRestore();
      }
      expect(routes.get('route:information-0:work:1')?.state).toBe('handled');
      expect(routes.get('route:information-1:work:1')?.state).toBe('active');
      expect(routes.get('route:information-2:work:1')?.state).toBe('active');
      const disclosures = vi.spyOn(runtime.services.memory.coordinator, 'disclosures');
      const lookup = vi.spyOn(runtime.services.memory.coordinator, 'disclosure');
      const outboxReads = vi.spyOn(runtime.services.communication, 'listOutbox');
      runtime.flows.communication.syncReceipts();
      expect(disclosures).not.toHaveBeenCalled();
      expect(lookup).toHaveBeenCalledTimes(256);
      expect(outboxReads).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
      await runtime.api.close();
    }
  });
});
