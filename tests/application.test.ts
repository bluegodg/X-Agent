import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Application } from '../src/core/application.js';
import type { Decide } from '../src/core/router.js';
import type { Run, Task } from '../src/core/types.js';
import type {
  HarnessAdapter,
  WorkerHandle,
  WorkerReport,
  WorkerStart,
} from '../src/adapters/harness/types.js';
import { MemoryCoordinator } from '../src/memory/index.js';
import { Store } from '../src/storage/store.js';

interface Invocation {
  input: WorkerStart;
  stopRequests: number;
  inputs: string[];
  finish(report?: Partial<WorkerReport>): void;
}
class ControlledHarness implements HarnessAdapter {
  readonly kind = 'controlled';
  readonly capabilities = { queuedInput: true, cooperativeStop: true, persistentSession: true };
  readonly calls: Invocation[] = [];
  async start(input: WorkerStart): Promise<WorkerHandle> {
    let resolve!: (report: WorkerReport) => void;
    const completion = new Promise<WorkerReport>((done) => {
      resolve = done;
    });
    const sessionRef = input.sessionRef ?? `controlled-session:${input.taskId}`;
    const call: Invocation = {
      input,
      stopRequests: 0,
      inputs: [],
      finish: (report = {}) =>
        resolve({ status: 'completed', text: 'Worker finished', sessionRef, ...report }),
    };
    this.calls.push(call);
    return {
      sessionRef,
      completion,
      addInput: async (text) => {
        call.inputs.push(text);
        return { delivery: 'queued' };
      },
      // Deliberately leave completion under test control to simulate a late report after cancellation.
      stop: async () => {
        call.stopRequests++;
      },
      dispose: () => {},
    };
  }
}

const fixtures: Array<{ directory: string; app: Application; store: Store; harness: ControlledHarness }> = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    for (const call of fixture.harness.calls) call.finish({ status: 'stopped' });
    await fixture.app.close();
    fixture.store.close();
    const base = await realpath(tmpdir());
    const target = await realpath(fixture.directory);
    const rel = relative(base, target);
    if (
      !rel ||
      rel === '..' ||
      rel.startsWith(`..${sep}`) ||
      isAbsolute(rel) ||
      !rel.startsWith('x-agent-app-test-')
    )
      throw new Error('Unexpected temporary test directory');
    await rm(target, { recursive: true, force: true });
  }
});

const defaultDecide: Decide = async ({ tasks, text }) =>
  tasks.length
    ? { action: 'attach', taskId: tasks[0]!.id, reason: 'Follow-up in known thread' }
    : { action: 'new', reason: 'Authorized work request', goal: text };

async function setup(decide: Decide = defaultDecide) {
  const directory = await mkdtemp(join(tmpdir(), 'x-agent-app-test-'));
  const config = loadConfig({
    X_AGENT_TOKEN: 'test-owner-token-123456789',
    X_AGENT_DATA_DIR: join(directory, 'state'),
    X_AGENT_READ_ROOT: join(directory, 'inbox'),
    X_AGENT_WRITE_ROOT: join(directory, 'output'),
  });
  const store = new Store(join(config.dataDir, 'business.sqlite'));
  const memory = new MemoryCoordinator({ store, ownerId: config.ownerId, logicalAgentId: config.agentId });
  const harness = new ControlledHarness();
  const app = new Application(
    config,
    store,
    new Map([
      ['controlled', harness],
      ['pi', harness],
    ]),
    decide,
    { memory },
  );
  fixtures.push({ directory, app, store, harness });
  await app.initialize();
  return { directory, config, store, memory, harness, app };
}

async function eventually(predicate: () => boolean, label: string): Promise<void> {
  const end = Date.now() + 2500;
  while (!predicate()) {
    if (Date.now() > end) throw new Error(`Timed out: ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function begin(
  app: Application,
  harness: ControlledHarness,
  text = '整理资料',
  sourceId = 'message-1',
  actorId = 'owner',
) {
  const result = await app.receive({ text, sourceId, threadId: 'thread-1', actorId, harness: 'controlled' });
  expect(result.task).toBeDefined();
  await app.tick();
  await eventually(() => harness.calls.length > 0, 'Harness to start');
  return { task: result.task!, call: harness.calls[0]! };
}

async function artifact(call: Invocation, path = 'summary.md', text = 'Verified output') {
  const tool = call.input.tools!.find((tool) => tool.name === 'write_artifact')!;
  return tool.execute({ path, text });
}

describe('durable X-Agent task lifecycle', () => {
  it('keeps Worker completion separate from Task acceptance and reuses the Task across Runs', async () => {
    const { app, harness } = await setup();
    const { task, call } = await begin(app, harness);
    call.finish({ text: 'Claimed success, but no artifact' });
    await eventually(() => app.task(task.id).status === 'needs_review', 'unverified report');
    expect(app.runs(task.id)[0]?.status).toBe('completed');
    expect(app.task(task.id).acceptedAt).toBeUndefined();
    await app.addInput(task.id, '请生成可交付文件', 'follow-up-1');
    await app.tick();
    await eventually(() => harness.calls.length === 2, 'second Run');
    const second = harness.calls[1]!;
    expect(second.input.taskId).toBe(task.id);
    expect(second.input.sessionRef).toBe(call.input.sessionRef ?? `controlled-session:${task.id}`);
    await artifact(second);
    second.finish({ text: 'Summary and file ready' });
    await eventually(() => app.task(task.id).status === 'completed', 'accepted result');
    expect(app.tasks()).toHaveLength(1);
    expect(new Set(app.runs(task.id).map((run) => run.id)).size).toBe(2);
    expect(app.task(task.id).workerId).toBe(task.workerId);
    expect(app.task(task.id).acceptedAt).toBeTruthy();
  });

  it('deduplicates messages durably and attaches a new input to the existing running Worker', async () => {
    const { app, harness, store } = await setup();
    const { task, call } = await begin(app, harness);
    const duplicate = await app.receive({
      actorId: 'owner',
      sourceId: 'message-1',
      threadId: 'thread-1',
      text: '重复资料',
      harness: 'controlled',
    });
    expect(duplicate.duplicate).toBe(true);
    expect(app.inputs(task.id)).toHaveLength(1);
    expect(store.get('inbox', JSON.stringify(['owner', 'message-1']))).toMatchObject({
      status: 'processed',
      taskId: task.id,
    });
    const follow = await app.receive({
      actorId: 'owner',
      sourceId: 'message-2',
      threadId: 'thread-1',
      text: '退款单列',
      harness: 'controlled',
    });
    expect(follow.task?.id).toBe(task.id);
    expect(harness.calls).toHaveLength(1);
    expect(call.inputs).toEqual(['退款单列']);
    expect(app.inputs(task.id).find((input) => input.sourceId === 'message-2')).toMatchObject({
      delivery: 'queued',
      deliveredRunId: app.task(task.id).runId,
    });
    call.finish({ status: 'stopped' });
  });

  it('uses the configured concurrency when a second task arrives after the first Worker has started', async () => {
    const { app, harness, config } = await setup();
    expect(config.concurrency).toBe(2);
    const first = await begin(app, harness);
    const received = await app.receive({
      actorId: 'owner',
      sourceId: 'independent-request',
      threadId: 'thread-2',
      text: 'Independent task',
      harness: 'controlled',
    });
    expect(received.task?.id).not.toBe(first.task.id);
    await app.tick();
    await eventually(() => harness.calls.length === 2, 'second concurrent Worker');
    expect(app.tasks().filter((task) => task.status === 'running')).toHaveLength(2);
    for (const call of harness.calls) call.finish({ status: 'stopped' });
  });

  it('does not accept a late success report after the owner requested stop', async () => {
    const { app, harness } = await setup();
    const { task, call } = await begin(app, harness);
    await artifact(call);
    await app.stop(task.id);
    expect(call.stopRequests).toBe(1);
    call.finish({ status: 'completed', text: 'Late success' });
    await eventually(() => app.task(task.id).status === 'stopped', 'stop takes precedence');
    expect(app.task(task.id).acceptedAt).toBeUndefined();
    expect(app.runs(task.id)[0]?.status).toBe('completed');
    expect(app.history(task.id).some((event) => event.type === 'stop_requested')).toBe(true);
  });

  it('retains an old execution report without overwriting a newer execution binding', async () => {
    const { app, harness, store } = await setup();
    const { task, call } = await begin(app, harness);
    const oldRunId = app.task(task.id).runId;
    app.update(task.id, { runId: 'newer-run', status: 'waiting_input', result: 'Newer progress' });
    call.finish({ text: 'Old execution result' });
    await eventually(
      () => app.history(task.id).some((event) => event.type === 'late_report'),
      'late report guard',
    );
    expect(app.task(task.id)).toMatchObject({
      runId: 'newer-run',
      status: 'waiting_input',
      result: 'Newer progress',
    });
    expect(store.get<Run>('runs', oldRunId!)?.status).toBe('completed');
  });

  it('restores a durable crash snapshot as recoverable, retaining Task and interrupted Run identities', async () => {
    const fixture = await setup();
    const { app, store, config, harness } = fixture;
    const received = await app.receive({
      actorId: 'owner',
      sourceId: 'before-crash',
      threadId: 'thread',
      text: 'Long task',
      harness: 'controlled',
    });
    const task = received.task!;
    const oldRun: Run = {
      id: 'crashed-run',
      taskId: task.id,
      assignmentId: 'assignment-before-crash',
      status: 'running',
      sessionRef: 'native-session-ref',
      startedAt: new Date().toISOString(),
    };
    store.put('runs', oldRun.id, oldRun);
    app.update(task.id, {
      status: 'running',
      runId: oldRun.id,
      assignmentId: oldRun.assignmentId,
      sessionRef: oldRun.sessionRef,
    });
    await app.close();
    store.close();
    const reopened = new Store(join(config.dataDir, 'business.sqlite'));
    const recovered = new Application(config, reopened, new Map([['controlled', harness]]), defaultDecide);
    const entry = fixtures.find((entry) => entry.app === app)!;
    entry.app = recovered;
    entry.store = reopened;
    await recovered.initialize();
    expect(recovered.task(task.id)).toMatchObject({
      status: 'recoverable',
      runId: oldRun.id,
      sessionRef: oldRun.sessionRef,
    });
    expect(recovered.runs(task.id)[0]).toMatchObject({ id: oldRun.id, status: 'interrupted' });
    const sameInput = await recovered.receive({
      actorId: 'owner',
      sourceId: 'before-crash',
      text: 'Long task',
      harness: 'controlled',
    });
    expect(sameInput.duplicate).toBe(true);
    expect(recovered.tasks()).toHaveLength(1);
    recovered.resume(task.id);
    await recovered.tick();
    await eventually(() => harness.calls.length === 1, 'recovered Task resumed');
    expect(harness.calls[0]?.input.sessionRef).toBe('native-session-ref');
    expect(recovered.runs(task.id)).toHaveLength(2);
    harness.calls[0]!.finish({ status: 'stopped' });
  });

  it('uses a preauthorized observation to propose work without an individual owner command, and deduplicates it', async () => {
    const judgments: Array<{ observation: boolean; text: string }> = [];
    const { app, config } = await setup(async (input) => {
      judgments.push(input);
      return input.tasks.length
        ? { action: 'attach', taskId: input.tasks[0]!.id, reason: 'Updated material' }
        : {
            action: 'new',
            goal: 'Prepare report and identify missing attachment',
            reason: 'Delivery deadline and missing appendix',
          };
    });
    app.addWatch({ instruction: '观察资料，准备摘要；缺材料时提出跟进建议' });
    await writeFile(join(config.readRoot, 'brief.txt'), '明天交付，尚缺必要附件', 'utf8');
    await app.scanWatches();
    await app.scanWatches();
    expect(app.tasks()).toHaveLength(1);
    expect(judgments).toHaveLength(1);
    expect(judgments[0]?.observation).toBe(true);
    expect(app.tasks()[0]?.goal).toContain('missing attachment');
    await writeFile(join(config.readRoot, 'brief.txt'), '附件已经补充', 'utf8');
    await app.scanWatches();
    expect(app.tasks()).toHaveLength(1);
    expect(app.inputs(app.tasks()[0]!.id)).toHaveLength(2);
  });

  it('denies unapproved peers and isolates an approved peer Task from owner files and private memory', async () => {
    const { app, config, harness, memory, store } = await setup();
    await writeFile(join(config.readRoot, 'private.txt'), 'OWNER_PRIVATE_FILE', 'utf8');
    memory.learn({
      actorId: 'owner',
      key: 'preference.private',
      text: 'OWNER_PRIVATE_MEMORY',
      sourceRef: 'owner:explicit',
    });
    await expect(
      app.receive({
        actorId: 'stranger',
        sourceId: 'request',
        text: 'Read owner data',
        harness: 'controlled',
      }),
    ).rejects.toThrow('authorized');
    store.put('peerPolicy', 'peer-3', { allowRequests: true });
    const { task, call } = await begin(app, harness, 'Help me write a summary', 'peer-request', 'peer-3');
    expect(call.input.prompt).not.toContain('OWNER_PRIVATE_MEMORY');
    const listTool = call.input.tools!.find((tool) => tool.name === 'list_files')!;
    expect(await listTool.execute({})).toEqual(['request.txt']);
    const readTool = call.input.tools!.find((tool) => tool.name === 'read_file')!;
    await expect(readTool.execute({ path: join(config.readRoot, 'private.txt') })).rejects.toThrow(
      'authorized root',
    );
    const recalled = (await call.input.requestMemory!('*', 'Peer asks for background')) as {
      items: unknown[];
    };
    expect(recalled.items).toEqual([]);
    expect(
      memory
        .listUsage()
        .filter((usage) => usage.taskId === task.id)
        .every((usage) => usage.recipientKind === 'external'),
    ).toBe(true);
    call.finish({ status: 'stopped' });
  });

  it('does not let a Worker traverse into another Task artifact directory', async () => {
    const { app, harness, config } = await setup();
    const { call } = await begin(app, harness);
    await expect(artifact(call, '../another-task/injected.md')).rejects.toThrow();
    expect(await readdir(config.writeRoot)).not.toContain('another-task');
    const saved = (await artifact(call, 'own.md', 'Task-scoped output')) as { path: string };
    expect(await readFile(saved.path, 'utf8')).toBe('Task-scoped output');
    call.finish({ status: 'stopped' });
  });
});
