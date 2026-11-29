import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHost } from '../src/host/server.js';
import { loadConfig } from '../src/config.js';
import { MemoryCoordinator, TencentMemoryCoreAdapter } from '../src/memory/index.js';
import { Store } from '../src/storage/store.js';

if (!process.env.X_AGENT_MEMORY_URL)
  throw new Error('X_AGENT_MEMORY_URL is required; no simulated Core is used');
const smokeRoot = resolve('.x-agent/smoke');
mkdirSync(smokeRoot, { recursive: true });
const directory = mkdtempSync(join(smokeRoot, 'memory-host-'));
const token = `synthetic-host-${randomUUID()}`;
const config = loadConfig({
  ...process.env,
  X_AGENT_ID: `smoke-host-${randomUUID().slice(0, 8)}`,
  X_AGENT_OWNER_ID: 'synthetic-owner',
  X_AGENT_TOKEN: token,
  X_AGENT_DATA_DIR: join(directory, 'state'),
  X_AGENT_READ_ROOT: join(directory, 'inbox'),
  X_AGENT_WRITE_ROOT: join(directory, 'output'),
  X_AGENT_PORT: '0',
});

// Seed synthetic host evidence without projecting new material: this smoke exercises
// Host HTTP -> Q -> real Core read -> valid host fact, without any new extraction call.
const fixtureStore = new Store(join(config.dataDir, 'business.sqlite'));
const fixtureMemory = new MemoryCoordinator({
  store: fixtureStore,
  ownerId: config.ownerId,
  logicalAgentId: config.agentId,
});
fixtureMemory.learn({
  actorId: config.ownerId,
  key: 'preference.language',
  text: 'Synthetic Host report language: English.',
  sourceRef: 'smoke:owner-fixture',
});
for (const projection of fixtureMemory.listProjections())
  fixtureStore.delete('memory_projections', projection.id);
fixtureStore.close();
const core = new TencentMemoryCoreAdapter({
  baseUrl: config.memoryUrl!,
  ownerId: config.ownerId,
  logicalAgentId: config.agentId,
  apiKey: config.memoryToken,
  serviceId: config.memoryServiceId,
});
const health = await core.health();
if (!health.available) throw new Error('Real private Core is unavailable');
const host = await createHost(config, {
  autoStart: false,
  decide: async () => {
    throw new Error('No model judgment expected in this read-only integration smoke');
  },
});
try {
  const address = await host.server.listen({ host: '127.0.0.1', port: 0 });
  const response = await fetch(`${address}/v1/memory/recall`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'language', purpose: 'Host HTTP plus real Core read smoke' }),
  });
  const result = (await response.json()) as {
    items?: Array<{ text: string }>;
    degraded?: boolean;
    deliveryId?: string;
  };
  if (
    !response.ok ||
    result.degraded ||
    !result.items?.some((item) => item.text.includes('Synthetic Host report language'))
  )
    throw new Error('Host-to-private-Core recall integration failed');
  const usage = host.memory.listUsage();
  if (usage.length !== 1 || usage[0]?.status !== 'delivered' || usage[0]?.recipientId !== config.ownerId)
    throw new Error('Host did not durably record the recall delivery');
  const report = {
    ok: true,
    checkedAt: new Date().toISOString(),
    backend: 'real-tencent-memorycore-read',
    health,
    hostHttpRecall: true,
    usageRecordedBeforeReply: true,
    newProjectionWrites: host.memory.listProjections().length,
    newModelCalls: 0,
    evidenceDirectory: directory,
    note: 'Synthetic host fact was pre-seeded; real Core search was read-only. L0 writes are covered by memory-smoke.ts separately.',
  };
  writeFileSync(join(directory, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await host.server.close();
}
