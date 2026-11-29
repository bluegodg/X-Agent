import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import {
  createMemoryServices,
  type MemoryDependencies,
  type MemoryRepositories,
} from '../../src/kernel/memory/index.js';
import { TencentGenerationAdapter } from '../../src/runtime/adapters/memory/tencent.js';
import type { AuthorizationScope } from '../../src/kernel/shared/ports.js';

const url = process.env.X_AGENT_MEMORY_URL;
if (!url) throw new Error('Real Core URL required; no fixture substitution');
const root = resolve('.x-agent-next/verification', `memory-generation-${Date.now()}`);
await mkdir(root, { recursive: true });
const db = new KernelDatabase(join(root, 'kernel.sqlite'));
const repositories: MemoryRepositories = {
  facts: db.repository('memory_facts'),
  versions: db.repository('memory_versions'),
  candidates: db.repository('learning_candidates'),
  deliveries: db.repository('memory_deliveries'),
  disclosures: db.repository('disclosures'),
  generations: db.repository('projection_generations'),
  projections: db.repository('memory_projections'),
  invalidations: db.repository('memory_invalidations'),
  state: db.repository('memory_state'),
};
const identity = { agentId: `kernel-proof-${randomUUID().slice(0, 8)}`, ownerId: 'synthetic-memory-owner' };
const core = new TencentGenerationAdapter({
  baseUrl: url,
  ownerId: identity.ownerId,
  logicalAgentId: identity.agentId,
  apiKey: process.env.X_AGENT_MEMORY_TOKEN,
  serviceId: 'kernel-memory-proof',
});
const deps: MemoryDependencies = {
  repositories,
  uow: db,
  identity,
  clock: { now: () => new Date().toISOString() },
  ids: { next: randomUUID },
  hash: (text) => createHash('sha256').update(text).digest('hex'),
  core,
};
const m = createMemoryServices(deps);
const scope: AuthorizationScope = {
  id: 'proof-scope',
  revision: 1,
  actorId: identity.ownerId,
  readScopes: [],
  writeScopes: [],
  allowedPeers: [],
  allowedAudience: [],
  allowMemory: true,
  allowExternal: false,
  allowRetention: true,
  allowedNodes: [],
};
try {
  assert.deepEqual(await core.health(), { available: true, keywordIndex: true });
  const input = {
    source: 'owner' as const,
    principal: { id: identity.ownerId, kind: 'owner' as const, verified: true },
    authorization: scope,
    key: 'preference.language',
    text: 'Synthetic reports should use Chinese.',
    sourceRefs: ['owner-proof:one'],
    explicit: true,
  };
  m.gateway.submitCandidate(input);
  await m.maintenance.flush();
  assert.ok(repositories.projections.list().every((op) => op.state === 'confirmed'));
  const old = m.knowledge.state().activeGenerationId!;
  assert.ok(old);
  assert.ok((await core.search(old, 'Chinese')).some((hit) => hit.content.includes('Chinese')));
  m.gateway.submitCandidate({
    ...input,
    text: 'Synthetic reports should use English.',
    sourceRefs: ['owner-proof:two'],
  });
  await m.maintenance.flush();
  const active = m.knowledge.state().activeGenerationId!;
  assert.notEqual(active, old, 'Correction must activate a separately verified generation');
  assert.equal(repositories.generations.get(old)?.state, 'retired');
  const delivery = await m.coordinator.prepareRecall({
    requesterId: 'worker-proof',
    role: 'worker',
    taskId: 'task-proof',
    assignmentId: 'run-proof',
    sessionId: 'session-proof',
    executionRecipientId: 'worker-proof',
    purpose: 'Build current report',
    query: '*',
    authorization: scope,
  });
  assert.equal(delivery.items[0]?.text, 'Synthetic reports should use English.');
  m.coordinator.recordDelivery(delivery.deliveryId, 'unconfirmed');
  // A delayed write to the retired Core namespace cannot contaminate the active one.
  await core.add(
    old,
    'late-old-scope',
    JSON.stringify({
      x_agent_memory: { generationId: old, factId: 'late-old', version: 1 },
      key: 'legacy',
      text: 'LATE_OLD_SCOPE_MARKER',
    }),
  );
  assert.ok(
    !(await core.search(active, 'LATE_OLD_SCOPE_MARKER')).some((hit) =>
      hit.content.includes('LATE_OLD_SCOPE_MARKER'),
    ),
  );
  await m.maintenance.flush();
  m.knowledge.forget('preference.language', input.principal);
  await m.maintenance.flush();
  assert.equal(
    (
      await m.coordinator.prepareRecall({
        requesterId: 'worker-proof',
        role: 'worker',
        taskId: 'task-proof',
        assignmentId: 'run-two',
        executionRecipientId: 'worker-proof',
        purpose: 'Verify withdrawal',
        query: '*',
        authorization: scope,
      })
    ).items.length,
    0,
  );
  const evidence = {
    ok: true,
    at: new Date().toISOString(),
    identity,
    core: 'real Tencent MemoryCore 2002196f',
    oldGeneration: old,
    correctedGeneration: active,
    finalGeneration: m.knowledge.state().activeGenerationId,
    checks: [
      'SQLite effective facts+versions',
      'real L0 write/readback',
      'actual BM25 recall',
      'isolated generation activation after correction',
      'late old-generation write excluded',
      'withdrawal immediate',
      'central delivery logging',
    ],
    limitations: [
      'L1-L3 semantic quality not evaluated',
      'L0 cleanup does not prove derived-data physical erasure',
    ],
  };
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ ok: true, evidence: join(root, 'evidence.json') }));
} finally {
  db.close();
}
