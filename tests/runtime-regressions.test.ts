import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Application } from '../src/core/application.js';
import { MemoryCoordinator } from '../src/memory/index.js';
import { Store } from '../src/storage/store.js';
import type {
  HarnessAdapter,
  WorkerHandle,
  WorkerReport,
  WorkerStart,
} from '../src/adapters/harness/types.js';

interface Call {
  input: WorkerStart;
  stops: number;
  finish(report?: Partial<WorkerReport>): void;
}
class Harness implements HarnessAdapter {
  readonly kind = 'pi';
  readonly capabilities = { persistentSession: true };
  calls: Call[] = [];
  async start(input: WorkerStart): Promise<WorkerHandle> {
    let resolve!: (value: WorkerReport) => void;
    const completion = new Promise<WorkerReport>((done) => {
      resolve = done;
    });
    const sessionRef = input.sessionRef ?? `native:${input.taskId}`;
    const call: Call = {
      input,
      stops: 0,
      finish: (report = {}) => resolve({ status: 'completed', text: 'Task finished', sessionRef, ...report }),
    };
    this.calls.push(call);
    return {
      sessionRef,
      completion,
      addInput: async () => ({ delivery: 'queued' }),
      stop: async () => {
        call.stops++;
        call.finish({ status: 'stopped' });
      },
      dispose: () => {},
    };
  }
}
const fixtures: Array<{ directory: string; app: Application; store: Store; harness: Harness }> = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    fixture.harness.calls.forEach((call) => call.finish({ status: 'stopped' }));
    await fixture.app.close();
    fixture.store.close();
    const base = await realpath(tmpdir());
    const target = await realpath(fixture.directory);
    const rel = relative(base, target);
    if (
      !rel ||
      rel.startsWith(`..${sep}`) ||
      isAbsolute(rel) ||
      !rel.startsWith('x-agent-runtime-regression-')
    )
      throw new Error('Unexpected regression directory');
    await rm(target, { recursive: true, force: true });
  }
});
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'x-agent-runtime-regression-'));
  const config = loadConfig({
    X_AGENT_TOKEN: 'regression-owner-token-1234',
    X_AGENT_DATA_DIR: join(directory, 'state'),
    X_AGENT_READ_ROOT: join(directory, 'inbox'),
    X_AGENT_WRITE_ROOT: join(directory, 'output'),
  });
  const store = new Store(join(config.dataDir, 'business.sqlite'));
  const memory = new MemoryCoordinator({ store, ownerId: config.ownerId, logicalAgentId: config.agentId });
  const harness = new Harness();
  const app = new Application(
    config,
    store,
    new Map([['pi', harness]]),
    async () => ({ action: 'new', goal: 'digest', reason: 'Independent request' }),
    { memory },
  );
  fixtures.push({ directory, app, store, harness });
  await app.initialize();
  return { app, harness, store, memory };
}
async function until(predicate: () => boolean) {
  const timeout = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > timeout) throw new Error('Regression setup timed out');
    await new Promise<void>((done) => setTimeout(done, 10));
  }
}

describe('confirmed runtime regressions', () => {
  it('cannot alias two principal/source pairs into one inbox key or disclose an owner Task through dedup', async () => {
    const { app, store } = await setup();
    const owner = await app.receive({
      actorId: 'owner',
      sourceId: 'peer:collision',
      threadId: 'private-thread',
      text: 'OWNER_PRIVATE_TASK',
    });
    store.put('peerPolicy', 'owner:peer', { allowRequests: true });
    const peer = await app.receive({
      actorId: 'owner:peer',
      sourceId: 'collision',
      threadId: 'peer-thread',
      text: 'Independent peer task',
    });
    expect(peer.duplicate).not.toBe(true);
    expect(peer.task?.id).not.toBe(owner.task?.id);
    expect(peer.task?.requesterId).toBe('owner:peer');
    expect(app.tasks()).toHaveLength(2);
  });

  it('invalidates an active Session that still contains memory delivered in a previous Run', async () => {
    const { app, harness, memory } = await setup();
    memory.learn({
      actorId: 'owner',
      key: 'finance.context',
      text: 'OLD_FINANCE_CONTEXT',
      sourceRef: 'owner:old',
    });
    const received = await app.receive({ actorId: 'owner', sourceId: 'first', text: 'Write a report' });
    const taskId = received.task!.id;
    await app.tick();
    await until(() => harness.calls.length === 1);
    const first = harness.calls[0]!;
    const bundle = (await first.input.requestMemory!('finance', 'Additional finance background')) as {
      items: Array<{ text: string }>;
    };
    expect(bundle.items[0]?.text).toBe('OLD_FINANCE_CONTEXT');
    const artifact = first.input.tools!.find((tool) => tool.name === 'write_artifact')!;
    const saved = (await artifact.execute({ path: 'first.md', text: 'First report' })) as { path: string };
    expect(await readFile(saved.path, 'utf8')).toBe('First report');
    first.finish();
    await until(() => app.task(taskId).status === 'completed');
    const firstRunId = app.task(taskId).runId!;
    await app.addInput(taskId, 'Revise conclusion', 'second');
    await app.tick();
    await until(() => harness.calls.length === 2);
    const second = harness.calls[1]!;
    expect(second.input.sessionRef).toBe(`native:${taskId}`);
    expect(second.input.prompt).not.toContain('OLD_FINANCE_CONTEXT');
    memory.learn({
      actorId: 'owner',
      key: 'finance.context',
      text: 'NEW_FINANCE_CONTEXT',
      sourceRef: 'owner:new',
    });
    const invalidation = memory.listInvalidations()[0]!;
    expect(invalidation.affectedRunIds).toContain(firstRunId);
    expect(invalidation.affectedRunIds).not.toContain(app.task(taskId).runId);
    await app.refreshMemory(invalidation.affectedRunIds);
    expect(second.stops).toBeGreaterThan(0);
    expect(app.task(taskId).sessionRef).toBeUndefined();
    expect(app.task(taskId).status).toBe('recoverable');
  });

  it('persists and delivers an owner-approved result through the same acceptance boundary', async () => {
    const { app, harness, store } = await setup();
    const deliveries: Array<{ taskId: string; runId: string }> = [];
    app.services.accepted = (task, runId) => {
      deliveries.push({ taskId: task.id, runId });
    };
    const received = await app.receive({
      actorId: 'owner',
      sourceId: 'manual-review',
      text: 'Prepare a draft',
    });
    const taskId = received.task!.id;
    await app.tick();
    await until(() => harness.calls.length === 1);
    const runId = app.task(taskId).runId!;
    harness.calls[0]!.finish({ text: 'Draft requires human approval' });
    await until(() => app.task(taskId).status === 'needs_review');
    app.accept(taskId);
    expect(app.task(taskId).status).toBe('completed');
    expect(deliveries).toEqual([{ taskId, runId }]);
    expect(store.get('notifications', `${taskId}:${runId}`)).toMatchObject({
      taskId,
      runId,
      result: 'Draft requires human approval',
    });
  });

  it('recovers a collaboration result if intake fails after its terminal report was persisted', async () => {
    const { app, harness, store } = await setup();
    app.services.sendPeer = () => undefined;
    store.put('peerPolicy', 'finance-peer', { allowDelegation: true });
    const received = await app.receive({
      actorId: 'owner',
      sourceId: 'main',
      text: 'Report needing finance evidence',
    });
    const taskId = received.task!.id;
    const delegated = app.delegate(taskId, 'finance-peer', 'Verify amounts', true);
    await app.tick();
    await until(() => harness.calls.length === 1);
    const call = harness.calls[0]!;
    await call.input
      .tools!.find((tool) => tool.name === 'write_artifact')!
      .execute({ path: 'draft.md', text: 'Draft pending verification' });
    call.finish();
    await until(() => app.task(taskId).status === 'waiting_external');
    const original = app.addInput.bind(app);
    app.addInput = async () => {
      throw new Error('Injected intake failure after report persistence');
    };
    const report = { type: 'result', id: delegated.id, result: 'Amounts verified' };
    await expect(app.collaborationReport('finance-peer', report, 'thread')).rejects.toThrow(
      'Injected intake failure',
    );
    app.addInput = original;
    await app.collaborationReport('finance-peer', report, 'thread');
    expect(app.inputs(taskId).some((input) => input.sourceId === `collab-result:${delegated.id}`)).toBe(true);
    expect(app.task(taskId).status).toBe('queued');
  });
});
