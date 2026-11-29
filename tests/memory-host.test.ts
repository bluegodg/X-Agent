import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost } from '../src/host/server.js';
import { loadConfig } from '../src/config.js';
import { MemoryCoordinator } from '../src/memory/index.js';
import { Store } from '../src/storage/store.js';
import type {
  WorkerHandle,
  WorkerReport,
  WorkerStart,
  HarnessAdapter,
} from '../src/adapters/harness/types.js';

class MemoryHarness implements HarnessAdapter {
  readonly kind = 'memory-test';
  readonly capabilities = { memoryDelivery: true, persistentSession: true };
  readonly calls: Array<{ input: WorkerStart; finish: (status?: WorkerReport['status']) => void }> = [];
  async start(input: WorkerStart): Promise<WorkerHandle> {
    let resolve!: (value: WorkerReport) => void;
    const completion = new Promise<WorkerReport>((done) => {
      resolve = done;
    });
    const sessionRef = input.sessionRef ?? `test-session:${input.taskId}:${this.calls.length}`;
    const finish = (status: WorkerReport['status'] = 'completed') =>
      resolve({ status, text: 'summary is ready', sessionRef });
    this.calls.push({ input, finish });
    return {
      sessionRef,
      completion,
      addInput: async () => ({ delivery: 'queued' }),
      stop: async () => {
        finish('stopped');
        await completion;
      },
      dispose: () => {},
    };
  }
}

type Host = Awaited<ReturnType<typeof createHost>>;
const fixtures: Array<{ directory: string; host: Host }> = [];
afterEach(async () => {
  for (const { directory, host } of fixtures.splice(0)) {
    await host.server.close();
    const base = await realpath(tmpdir());
    const target = await realpath(directory);
    const rel = relative(base, target);
    if (
      !rel ||
      rel === '..' ||
      rel.startsWith(`..${sep}`) ||
      isAbsolute(rel) ||
      !rel.startsWith('x-agent-memory-host-')
    )
      throw new Error('Unexpected memory test cleanup path');
    await rm(target, { recursive: true, force: true });
  }
});

async function fixture(harness = new MemoryHarness()) {
  const directory = await mkdtemp(join(tmpdir(), 'x-agent-memory-host-'));
  const config = loadConfig({
    X_AGENT_TOKEN: 'owner-test-token-1234567890',
    X_AGENT_DATA_DIR: join(directory, 'state'),
    X_AGENT_READ_ROOT: join(directory, 'inbox'),
    X_AGENT_WRITE_ROOT: join(directory, 'output'),
  });
  const options = {
    autoStart: false,
    harnesses: new Map<string, HarnessAdapter>([['pi', harness]]),
    decide: async () => ({ action: 'new' as const, reason: 'Authorized fixture', goal: 'prepare report' }),
  };
  const host = await createHost(config, options);
  const cleanup = { directory, host };
  fixtures.push(cleanup);
  const headers = { authorization: `Bearer ${config.token}` };
  return { host, config, harness, options, headers, cleanup };
}

async function eventually(predicate: () => boolean) {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for memory lifecycle');
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function remember(host: Host, headers: Record<string, string>, text: string) {
  const response = await host.server.inject({
    method: 'POST',
    url: '/v1/memory',
    headers,
    payload: { key: 'preference.language', text, sourceRef: 'verified-owner-message' },
  });
  expect(response.statusCode).toBe(200);
}

async function run(host: Host, harness: MemoryHarness, actorId = 'owner') {
  const result = await host.app.receive({
    actorId,
    text: 'prepare report',
    sourceId: `source-${harness.calls.length}`,
    threadId: `thread-${harness.calls.length}`,
  });
  const count = harness.calls.length;
  await host.app.tick();
  await eventually(() => harness.calls.length > count);
  return { taskId: result.task!.id, call: harness.calls[count]! };
}

async function complete(host: Host, taskId: string, call: MemoryHarness['calls'][number]) {
  await call.input
    .tools!.find((tool) => tool.name === 'write_artifact')!
    .execute({ path: 'summary.md', text: 'summary' });
  call.finish();
  await eventually(() => host.app.task(taskId).status === 'completed');
}

describe('Host memory authority and native Session refresh', () => {
  it('does not claim that initial memory reached a Harness when native startup failed', async () => {
    class FailingHarness extends MemoryHarness {
      override async start(input: WorkerStart): Promise<WorkerHandle> {
        await super.start(input);
        throw new Error('Native startup failed');
      }
    }
    const { host, headers } = await fixture(new FailingHarness());
    await remember(host, headers, 'Use Chinese');
    const result = await host.app.receive({
      actorId: 'owner',
      text: 'prepare report',
      sourceId: 'failed-start',
    });
    await host.app.tick();
    await eventually(() => host.app.task(result.task!.id).status === 'failed');
    const usage = host.memory.listUsage().find((entry) => entry.taskId === result.task!.id);
    expect(usage?.status).toBe('failed');
    expect(usage?.evidence.some((entry) => entry.status === 'delivered')).toBe(false);
  });

  it('records Router and Worker accesses while keeping memory HTTP endpoints owner-only', async () => {
    const { host, headers, harness } = await fixture();
    await remember(host, headers, 'Private owner report preference');
    const { taskId, call } = await run(host, harness);
    expect(call.input.prompt).toContain('Private owner report preference');
    expect(host.memory.listUsage().some((usage) => usage.requesterId === 'x1' && !usage.taskId)).toBe(true);
    expect(host.memory.listUsage().some((usage) => usage.taskId === taskId && usage.runId)).toBe(true);
    const denied = await host.server.inject({
      method: 'GET',
      url: '/v1/memory',
      headers: { authorization: 'Bearer peer-token' },
    });
    expect(denied.statusCode).toBe(401);
  });

  it('does not include private owner background in a Peer-requested Worker', async () => {
    const { host, headers, harness } = await fixture();
    await remember(host, headers, 'Private owner report preference');
    host.store.put('peerPolicy', 'peer-3', { allowRequests: true });
    const { call } = await run(host, harness, 'peer-3');
    expect(call.input.prompt).not.toContain('Private owner report preference');
    expect(
      host.memory
        .listUsage()
        .every((usage) => usage.recipientKind === 'external' && usage.recipientId === 'peer-3'),
    ).toBe(true);
  });

  it('invalidates a completed Task Session before later follow-up can reuse stale memory', async () => {
    const { host, headers, harness } = await fixture();
    await remember(host, headers, 'Use Chinese');
    const { taskId, call } = await run(host, harness);
    await complete(host, taskId, call);
    expect(host.app.task(taskId).sessionRef).toBeTruthy();
    await remember(host, headers, 'Use English');
    expect(host.app.task(taskId).status).toBe('completed');
    expect(host.app.task(taskId).sessionRef).toBeUndefined();
    await host.app.addInput(taskId, 'Add a conclusion', 'follow-up');
    await host.app.tick();
    await eventually(() => harness.calls.length === 2);
    expect(harness.calls[1]!.input.sessionRef).toBeUndefined();
    expect(harness.calls[1]!.input.prompt).toContain('Use English');
  });

  it('reconciles a fact correction persisted before a Host crash at next startup', async () => {
    const { host, config, headers, harness, options, cleanup } = await fixture();
    await remember(host, headers, 'Use Chinese');
    const { taskId, call } = await run(host, harness);
    await complete(host, taskId, call);
    await host.server.close();
    const crashStore = new Store(join(config.dataDir, 'business.sqlite'));
    try {
      new MemoryCoordinator({
        store: crashStore,
        ownerId: config.ownerId,
        logicalAgentId: config.agentId,
      }).learn({
        actorId: config.ownerId,
        key: 'preference.language',
        text: 'Use English',
        sourceRef: 'owner-correction-before-crash',
      });
    } finally {
      crashStore.close();
    }
    const restarted = await createHost(config, options);
    cleanup.host = restarted;
    expect(restarted.app.task(taskId).sessionRef).toBeUndefined();
    expect(restarted.memory.listFacts()[0]?.text).toBe('Use English');
  });

  it('keeps a corrected active Task recoverable after the stopped Run settles', async () => {
    const { host, headers, harness } = await fixture();
    await remember(host, headers, 'Use Chinese');
    const { taskId } = await run(host, harness);
    await remember(host, headers, 'Use English');
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    expect(host.app.task(taskId).status).toBe('recoverable');
    expect(host.app.task(taskId).sessionRef).toBeUndefined();
  });
});
