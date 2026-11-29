import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { MemoryCoordinator, TencentMemoryCoreAdapter } from '../src/memory/index.js';
import { Store } from '../src/storage/store.js';

const baseUrl = process.env.X_AGENT_MEMORY_URL;
if (!baseUrl)
  throw new Error(
    'Set X_AGENT_MEMORY_URL to a running private MemoryCore. This smoke does not substitute a mock backend.',
  );
const logicalAgentId = `x-agent-smoke-${randomUUID().slice(0, 8)}`;
const ownerId = 'x-agent-synthetic-smoke-owner';
const core = new TencentMemoryCoreAdapter({
  baseUrl,
  ownerId,
  logicalAgentId,
  ...(process.env.X_AGENT_MEMORY_TOKEN ? { apiKey: process.env.X_AGENT_MEMORY_TOKEN } : {}),
  ...(process.env.X_AGENT_MEMORY_SERVICE_ID ? { serviceId: process.env.X_AGENT_MEMORY_SERVICE_ID } : {}),
});
const health = await core.health();
if (!health.available || health.ftsAvailable !== true)
  throw new Error('MemoryCore unavailable or FTS5 health is not confirmed');
const smokeRoot = resolve('.x-agent/smoke');
mkdirSync(smokeRoot, { recursive: true });
const dataDir = mkdtempSync(join(smokeRoot, 'memory-'));
const store = new Store(join(dataDir, 'memory.sqlite'));
try {
  const memory = new MemoryCoordinator({ store, ownerId, logicalAgentId, core });
  const fact = memory.learn({
    actorId: ownerId,
    key: 'preference.language',
    text: 'Synthetic report language preference: Chinese.',
    sourceRef: 'smoke:verified-owner-message',
  });
  await memory.flushProjections();
  if (memory.listProjections().find((projection) => projection.factId === fact.id)?.status !== 'l0_confirmed')
    throw new Error('Core receipt did not reconcile to persisted L0');
  const hits = await core.search('Chinese');
  if (!hits.some((hit) => hit.content.includes(fact.id)))
    throw new Error('Core BM25 did not return the projected L0 evidence');
  const request = {
    requesterId: 'synthetic-worker',
    recipientId: 'synthetic-worker',
    taskId: 'synthetic-task',
    runId: 'synthetic-run',
    purpose: 'smoke report',
    query: 'Chinese',
    authorization: { allowMemory: true, allowedRecipients: ['synthetic-worker'] },
  };
  const delivery = await memory.request(request);
  if (delivery.degraded || delivery.items[0]?.version !== 1) throw new Error('Authorized recall failed');
  memory.recordDelivery(delivery.deliveryId, 'unconfirmed');
  const changed = memory.learn({
    actorId: ownerId,
    key: fact.key,
    text: 'Synthetic report language preference: English.',
    sourceRef: 'smoke:owner-correction',
  });
  const updated = await memory.request({ ...request, query: '*' });
  if (updated.items[0]?.version !== changed.version || updated.items.some((entry) => entry.version === 1))
    throw new Error('Correction did not stop old delivery');
  await memory.flushProjections();
  memory.forget(ownerId, fact.key);
  await memory.flushProjections();
  if ((await memory.request({ ...request, query: '*' })).items.length !== 0)
    throw new Error('Withdrawn fact is still available to Worker');
  const report = {
    ok: true,
    checkedAt: new Date().toISOString(),
    backend: 'real-tencent-memorycore',
    health,
    l0SearchHitConfirmed: true,
    projections: memory.listProjections().map(({ action, status }) => ({ action, status })),
    usageRecords: memory.listUsage().length,
    evidenceDirectory: dataDir,
    note: 'L0 cleanup confirmed separately; no claim of L1–L3 extraction or cascading erasure.',
  };
  writeFileSync(join(dataDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  store.close();
}
