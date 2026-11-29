import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installModelRequestBoundary } from '../../src/adapters/harness/pi.js';
import { PiWorkController } from '../../src/runtime/adapters/execution/pi-work-controller.js';
import { loadPiAgentProfiles } from '../../src/runtime/profiles.js';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { AssignmentExecutionSpec } from '../../src/kernel/execution/contracts.js';
import type { NativeInputReceipt, WorkerHandle } from '../../src/adapters/harness/types.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function folder() {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-lean-adapter-'));
  cleanup.push(async () => {
    if (
      !resolve(root).startsWith(
        resolve(tmpdir()) + (process.platform === 'win32' ? '\\' : '/') + 'x-agent-lean-adapter-',
      )
    )
      throw Error('Unsafe cleanup');
    await rm(root, { recursive: true, force: true });
  });
  return root;
}
async function workFixture(registerOriginal = true) {
  const root = await folder();
  const controller = new PiWorkController({
    nodeId: 'node',
    dataDir: root,
    bridge: {
      requestMemory: async () => [],
      proposeLearning: async () => ({ id: 'candidate', state: 'pending' }),
      delegate: async () => ({ id: 'dependency', state: 'pending' }),
    },
  });
  cleanup.push(() => controller.close());
  const spec = {
    taskId: 'task',
    assignmentId: 'assignment',
    epoch: 1,
    workerId: 'worker',
    recovery: undefined,
    authorization: { nativeAgent: { trust: 'trusted-native' } },
  } as AssignmentExecutionSpec;
  const changed = vi.fn(async () => {});
  if (registerOriginal)
    controller.register({
      spec,
      cwd: root,
      handle: () => undefined,
      isLive: () => true,
      session: () => undefined,
      authorize: async () => {},
      unknown: () => {},
      changed,
    });
  const owner = {
    taskId: spec.taskId,
    assignmentId: spec.assignmentId,
    epoch: spec.epoch,
  };
  return {
    controller,
    spec,
    owner,
    changed,
    tool: (name: string) => controller.tools(spec).find((t) => t.name === name)!,
  };
}

async function recoveredResultFixture() {
  const f = await workFixture();
  const originalSession = 'original-native-session';
  const receivingSession = 'rebuilt-native-session';
  const work = await f.controller.registry.create(
    { ...f.owner, sessionRef: originalSession, sessionGeneration: 1 },
    { id: 'checked-job', kind: 'job', source: 'managed' },
  );
  await f.controller.registry.settle(work.id, 'completed', { text: 'INDEPENDENTLY_CHECKED_RESULT' });
  const snapshot = f.controller.portable(await f.controller.registry.get(work.id));
  const recoverySpec = {
    ...f.spec,
    assignmentId: 'recovered-assignment',
    epoch: 2,
    recovery: { work: [snapshot] },
  } as AssignmentExecutionSpec;
  let handleReady = true;
  const register = (
    spec: AssignmentExecutionSpec,
    sessionRef: string,
    deliverInput?: WorkerHandle['deliverInput'],
  ) =>
    f.controller.register({
      spec,
      cwd: '',
      handle: () =>
        handleReady ? ({ sessionRef, ...(deliverInput ? { deliverInput } : {}) } as WorkerHandle) : undefined,
      isLive: () => !!deliverInput,
      session: () => undefined,
      authorize: async () => {},
      unknown: () => {},
      changed: f.changed,
    });
  register(recoverySpec, receivingSession);
  const receipt: NativeInputReceipt = {
    id: 'actual-restored-read',
    inputId: work.deliveryId,
    taskId: f.spec.taskId,
    assignmentId: recoverySpec.assignmentId,
    sessionRef: receivingSession,
    nativeMessageId: 'recovered-native-message',
    nativeEntryId: 'actual-restored-entry',
    stage: 'read',
    evidence: 'native_history',
    at: new Date().toISOString(),
  };
  return {
    ...f,
    work,
    recoverySpec,
    receipt,
    register,
    setHandleReady: (ready: boolean) => {
      handleReady = ready;
    },
  };
}
describe('native adapter simplification', () => {
  it.each(['read-then-stop', 'stop-then-read'] as const)(
    'preserves an actual recovered result consumption when %s',
    async (order) => {
      const f = await recoveredResultFixture();
      if (order === 'read-then-stop') await f.controller.noteInput(f.receipt);
      await f.controller.stopAssignment(f.spec.assignmentId);
      if (order === 'stop-then-read') await f.controller.noteInput(f.receipt);
      await f.controller.noteInput({
        ...f.receipt,
        stage: 'covered',
        evidence: 'turn_end',
        coveredByEntryId: 'answer',
      });
      const result = await f.controller.registry.get(f.work.id);
      expect(result.state).toBe('completed');
      expect(result.assignmentId).toBe(f.spec.assignmentId);
      expect(result.resultWake).toMatchObject({
        stage: 'read',
        generation: 1,
        inputId: f.work.deliveryId,
        nativeMessageId: f.receipt.nativeMessageId,
      });
      expect(result.wakeHistory?.some((wake) => wake.generation === 0)).toBe(true);
    },
  );

  it('retains an early recovered read before the native handle is attached', async () => {
    const f = await recoveredResultFixture();
    f.setHandleReady(false);
    await f.controller.noteInput(f.receipt);
    expect((await f.controller.registry.get(f.work.id)).resultWake).toMatchObject({
      stage: 'read',
      inputId: f.work.deliveryId,
      nativeMessageId: f.receipt.nativeMessageId,
    });
  });

  it('corrects a withdrawn wake with the actual same-Session read without restarting work', async () => {
    const f = await workFixture();
    const sessionRef = 'same-session';
    f.controller.register({
      spec: f.spec,
      cwd: '',
      handle: () => ({ sessionRef }) as WorkerHandle,
      isLive: () => false,
      session: () => undefined,
      authorize: async () => {},
      unknown: () => {},
      changed: f.changed,
    });
    const work = await f.controller.registry.create({ ...f.owner, sessionRef }, { kind: 'job' });
    await f.controller.registry.settle(work.id, 'completed', { text: 'ACTUAL_RESULT' });
    await f.controller.registry.acknowledgeWake(work.id, {
      stage: 'queued',
      inputId: work.deliveryId,
      nativeMessageId: 'same-native-message',
      generation: 0,
    });
    await f.controller.stopAssignment(f.spec.assignmentId);
    expect((await f.controller.registry.get(work.id)).resultWake?.stage).toBe('withdrawn');
    await f.controller.noteInput({
      id: 'late-actual-read',
      taskId: f.spec.taskId,
      assignmentId: f.spec.assignmentId,
      sessionRef,
      inputId: work.deliveryId,
      nativeMessageId: 'same-native-message',
      nativeEntryId: 'actual-entry',
      stage: 'read',
      evidence: 'native_history',
      at: new Date().toISOString(),
    });
    const checked = await f.controller.registry.get(work.id);
    expect(checked.state).toBe('completed');
    expect(checked.resultWake).toMatchObject({
      stage: 'read',
      generation: 0,
      nativeMessageId: 'same-native-message',
    });
  });

  it('does not replace a consumed native identity or re-notify on duplicate read and covered receipts', async () => {
    const f = await recoveredResultFixture();
    await f.controller.noteInput(f.receipt);
    const changed = f.changed.mock.calls.length;
    await f.controller.noteInput({ ...f.receipt, stage: 'covered', evidence: 'turn_end' });
    await f.controller.noteInput({ ...f.receipt, nativeMessageId: 'different-native-message' });
    expect(f.changed.mock.calls.length).toBe(changed);
    expect((await f.controller.registry.get(f.work.id)).resultWake).toMatchObject({
      stage: 'read',
      generation: 1,
      nativeMessageId: f.receipt.nativeMessageId,
    });
  });

  it('keeps the wake generation when another Assignment retains the actual receiving Session', async () => {
    const f = await recoveredResultFixture();
    await f.controller.registry.acknowledgeWake(f.work.id, {
      stage: 'queued',
      generation: 1,
      nativeMessageId: f.receipt.nativeMessageId,
      inputId: f.work.deliveryId,
    });
    const snapshot = f.controller.portable(await f.controller.registry.get(f.work.id));
    const retainedSpec = {
      ...f.recoverySpec,
      assignmentId: 'retained-receiving-assignment',
      epoch: 3,
      recovery: { ...f.recoverySpec.recovery!, work: [snapshot] },
    };
    f.register(retainedSpec, f.receipt.sessionRef);
    await f.controller.noteInput({ ...f.receipt, assignmentId: retainedSpec.assignmentId });
    expect((await f.controller.registry.get(f.work.id)).resultWake).toMatchObject({
      stage: 'read',
      generation: 1,
      nativeMessageId: f.receipt.nativeMessageId,
    });
  });

  it('accepts an original-Assignment read when a newer Assignment retains that same receiving Session', async () => {
    const f = await recoveredResultFixture();
    const sessionRef = 'original-native-session';
    f.register(f.spec, sessionRef);
    f.register(f.recoverySpec, sessionRef);
    await f.controller.noteInput({
      ...f.receipt,
      assignmentId: f.spec.assignmentId,
      sessionRef,
      nativeMessageId: 'original-native-message',
    });
    expect((await f.controller.registry.get(f.work.id)).resultWake).toMatchObject({
      stage: 'read',
      generation: 0,
      nativeMessageId: 'original-native-message',
    });
  });

  it('uses the known receiving Assignment when a retained inbox receipt still belongs to the old Assignment', async () => {
    const f = await workFixture(false);
    const sessionRef = 'retained-native-session';
    const work = await f.controller.registry.create({ ...f.owner, sessionRef }, { kind: 'job' });
    await f.controller.registry.settle(work.id, 'completed', { text: 'RETAINED_RESULT' });
    const snapshot = f.controller.portable(await f.controller.registry.get(work.id));
    const resumed = {
      ...f.spec,
      assignmentId: 'only-receiving-assignment',
      epoch: 2,
      recovery: { work: [snapshot] },
    } as AssignmentExecutionSpec;
    f.controller.register({
      spec: resumed,
      cwd: '',
      handle: () => ({ sessionRef }) as WorkerHandle,
      isLive: () => false,
      session: () => undefined,
      authorize: async () => {},
      unknown: () => {},
      changed: f.changed,
    });
    await f.controller.noteInput(
      {
        id: 'retained-origin-read',
        taskId: f.spec.taskId,
        assignmentId: f.spec.assignmentId,
        inputId: work.deliveryId,
        sessionRef,
        nativeMessageId: 'retained-native-message',
        nativeEntryId: 'retained-native-entry',
        stage: 'read',
        evidence: 'native_history',
        at: new Date().toISOString(),
      },
      resumed.assignmentId,
    );
    expect((await f.controller.registry.get(work.id)).resultWake).toMatchObject({
      stage: 'read',
      generation: 0,
      nativeMessageId: 'retained-native-message',
    });
  });

  it('binds a nested job result to its parent subagent actual Session rather than the root owner Session', async () => {
    const f = await workFixture();
    const parent = await f.controller.registry.create(
      { ...f.owner, sessionRef: 'root-owner-session' },
      { id: 'parent-child', kind: 'subagent' },
    );
    await f.controller.registry.update(parent.id, (record) => ({
      ...record,
      ref: 'actual-parent-subagent-session',
    }));
    const job = await f.controller.registry.create(
      { ...f.owner, sessionRef: 'root-owner-session' },
      { kind: 'job', parentId: parent.id },
    );
    await f.controller.registry.settle(job.id, 'completed', { text: 'NESTED_ACTUAL_RESULT' });
    await f.controller.noteInput({
      id: 'nested-read',
      taskId: f.spec.taskId,
      assignmentId: f.spec.assignmentId,
      inputId: job.deliveryId,
      sessionRef: 'actual-parent-subagent-session',
      nativeMessageId: 'nested-native-result',
      nativeEntryId: 'nested-entry',
      stage: 'read',
      evidence: 'native_history',
      at: new Date().toISOString(),
    });
    expect((await f.controller.registry.get(job.id)).resultWake).toMatchObject({
      stage: 'read',
      generation: 0,
      nativeMessageId: 'nested-native-result',
    });
  });

  it('does not let an old in-flight queued acknowledgement overwrite recovered consumption', async () => {
    const f = await recoveredResultFixture();
    let entered!: () => void, release!: () => void;
    const entry = new Promise<void>((done) => {
      entered = done;
    });
    const gate = new Promise<void>((done) => {
      release = done;
    });
    f.register(f.spec, 'original-native-session', async () => {
      entered();
      await gate;
      return {
        ...f.receipt,
        assignmentId: f.spec.assignmentId,
        sessionRef: 'original-native-session',
        nativeMessageId: 'late-original-native-message',
        nativeEntryId: undefined,
        stage: 'queued',
      };
    });
    const delivery = f.controller.manager.flushWakeups(f.spec.taskId);
    try {
      await entry;
      await f.controller.noteInput(f.receipt);
    } finally {
      release();
      await delivery;
    }
    expect((await f.controller.registry.get(f.work.id)).resultWake).toMatchObject({
      stage: 'read',
      generation: 1,
      nativeMessageId: f.receipt.nativeMessageId,
    });
  });

  it('does not let a stale generation or old recovery context consume a newer wake', async () => {
    const f = await recoveredResultFixture();
    await f.controller.registry.acknowledgeWake(f.work.id, {
      stage: 'queued',
      generation: 0,
      nativeMessageId: 'old-native-message',
      inputId: f.work.deliveryId,
    });
    await f.controller.registry.retryWake(f.work.id, 'The first receiving Session was lost');
    await f.controller.registry.acknowledgeWake(f.work.id, {
      stage: 'queued',
      generation: 1,
      nativeMessageId: 'later-native-message',
      inputId: f.work.deliveryId,
    });
    await f.controller.registry.retryWake(f.work.id, 'A later authorized recovery owns generation two');
    const newerSpec = { ...f.recoverySpec, assignmentId: 'newest-assignment', epoch: 3 };
    f.register(newerSpec, 'newest-session');
    await f.controller.noteInput(f.receipt);
    await f.controller.registry.acknowledgeWake(f.work.id, {
      stage: 'read',
      generation: 0,
      nativeMessageId: 'old-native-message',
      inputId: f.work.deliveryId,
    });
    expect((await f.controller.registry.get(f.work.id)).resultWake).toMatchObject({
      stage: 'pending',
      generation: 2,
    });
    expect((await f.controller.registry.get(f.work.id)).resultWake?.nativeMessageId).toBeUndefined();
  });

  it.each(['task', 'run', 'session', 'entry'] as const)(
    'does not accept a recovered result receipt with a foreign or missing %s binding',
    async (field) => {
      const f = await recoveredResultFixture();
      const bad = {
        ...f.receipt,
        ...(field === 'task' ? { taskId: 'another-task' } : {}),
        ...(field === 'run' ? { assignmentId: 'unregistered-run' } : {}),
        ...(field === 'session' ? { sessionRef: 'another-session' } : {}),
        ...(field === 'entry' ? { nativeEntryId: undefined } : {}),
      };
      await f.controller.noteInput(bad);
      expect((await f.controller.registry.get(f.work.id)).resultWake?.stage).toBe('pending');
    },
  );
  for (const selection of ['by id', 'all'])
    it(`read_work (${selection}) presents a completed result without requiring its queued duplicate`, async () => {
      const f = await workFixture();
      const work = await f.controller.registry.create(f.owner, { id: 'job', kind: 'job', source: 'managed' });
      await f.controller.registry.settle(work.id, 'completed', { text: 'REAL_RESULT' });
      await f.controller.registry.acknowledgeWake(work.id, {
        stage: 'queued',
        nativeMessageId: 'queued-result',
      });
      expect(await f.controller.awaitingResult(f.spec)).toBe(true);
      const presented = await f.tool('read_work').execute(selection === 'by id' ? { workId: work.id } : {});
      expect(Array.isArray(presented)).toBe(selection === 'all');
      expect(JSON.stringify(presented)).toContain('REAL_RESULT');
      expect((await f.controller.registry.get(work.id)).resultWake?.stage).toBe('read');
      expect(f.changed).toHaveBeenCalledOnce();
      expect(await f.controller.awaitingResult(f.spec)).toBe(false);
    });
  it('does not mark running work read just because it was listed', async () => {
    const f = await workFixture();
    await f.controller.registry.create(f.owner, { id: 'active', kind: 'job', source: 'managed' });
    await f.tool('read_work').execute({});
    expect(await f.controller.awaitingResult(f.spec)).toBe(true);
    expect((await f.controller.registry.get('active')).resultWake).toBeUndefined();
  });
  it('lists another assignment of the same task without consuming its pending result', async () => {
    const f = await workFixture();
    const other = await f.controller.registry.create(
      { ...f.owner, assignmentId: 'previous-assignment' },
      { id: 'previous-job', kind: 'job', source: 'managed' },
    );
    await f.controller.registry.settle(other.id, 'completed', { text: 'previous output' });
    await f.controller.registry.create(
      { ...f.owner, taskId: 'unrelated-task' },
      { id: 'unrelated-job', kind: 'job', source: 'managed' },
    );
    expect(f.tool('list_work')).toBeUndefined();
    expect(await f.tool('read_work').execute({})).toEqual([expect.objectContaining({ id: other.id })]);
    expect((await f.controller.registry.get(other.id)).resultWake?.stage).toBe('pending');
    await expect(f.tool('read_work').execute({ workId: other.id })).rejects.toThrow(/another execution/);
  });
  it('does not require the model to invent a subagent input delivery identity', async () => {
    const f = await workFixture();
    expect(f.tool('send_subagent_input').schema.required).toEqual(['workId', 'text']);
    await f.controller.registry.create(f.owner, { id: 'child', kind: 'subagent', source: 'managed' });
    const input = vi.spyOn(f.controller.manager, 'input').mockResolvedValue({ stage: 'queued' });
    await f
      .tool('send_subagent_input')
      .execute({ workId: 'child', text: '正常补充。' }, undefined, { toolCallId: 'same-native-call' });
    await f
      .tool('send_subagent_input')
      .execute({ workId: 'child', text: '正常补充。' }, undefined, { toolCallId: 'same-native-call' });
    expect(input.mock.calls[0]?.[1]).toEqual(input.mock.calls[1]?.[1]);
    expect(input.mock.calls[0]?.[1]).toMatchObject({ text: '正常补充。' });
  });
  it('isolates native job invocation IDs and captured results across sibling Pi Sessions', async () => {
    const fixture = await workFixture();
    const childTools = async (id: string) => {
      await fixture.controller.registry.create(fixture.owner, { id, kind: 'subagent', source: 'managed' });
      const tools = fixture.controller.tools(fixture.spec, id);
      return {
        run: tools.find((tool) => tool.name === 'run_job')!,
        read: tools.find((tool) => tool.name === 'read_work')!,
      };
    };
    const researcher = await childTools('researcher');
    const editor = await childTools('editor');
    const invocation = { toolCallId: 'first-call-in-session' };
    const command = { command: 'echo RESEARCH_ONLY' };
    const first = await researcher.run.execute(command, undefined, invocation) as { work: { id: string } };
    await expect(researcher.run.execute(command, undefined, invocation)).rejects.toThrow(/twice/);
    const second = await editor.run.execute({ command: 'echo EDIT_ONLY' }, undefined, invocation) as { work: { id: string } };
    expect(second.work.id).not.toBe(first.work.id);
    const visible = await editor.read.execute({});
    expect(visible).toEqual([expect.objectContaining({ id: second.work.id, state: 'completed' })]);
    expect(JSON.stringify(visible)).not.toContain('RESEARCH_ONLY');
    await expect(editor.read.execute({ workId: first.work.id })).rejects.toThrow(/direct children/);
  });
  it('checks each actual provider attempt once, not both payload construction and sending', async () => {
    let options: any,
      checks = 0,
      sends = 0;
    const runtime = {
      streamSimple: (_model: unknown, _context: unknown, value: any) => {
        options = value;
      },
    } as unknown as ModelRuntime;
    installModelRequestBoundary(runtime, async () => {
      checks++;
    });
    runtime.streamSimple(
      { api: 'openai-completions' } as never,
      {} as never,
      {
        fetch: async () => {
          sends++;
          return new Response('{}');
        },
      } as never,
    );
    await options.onPayload?.({}, {});
    await options.fetch('http://local.test');
    expect(checks).toBe(1);
    expect(sends).toBe(1);
    await options.fetch('http://local.test');
    expect(checks).toBe(2);
    expect(sends).toBe(2);
  });
  it('keeps one payload boundary for native providers which do not accept controlled fetch', async () => {
    let options: any,
      checks = 0;
    const runtime = {
      streamSimple: (_model: unknown, _context: unknown, value: any) => {
        options = value;
      },
    } as unknown as ModelRuntime;
    installModelRequestBoundary(runtime, async () => {
      checks++;
    });
    runtime.streamSimple(
      { api: 'google-generative-ai' } as never,
      {} as never,
      { onPayload: async () => ({ transformed: true }) } as never,
    );
    expect(options.fetch).toBeUndefined();
    expect(await options.onPayload({}, {})).toEqual({ transformed: true });
    expect(checks).toBe(1);
  });
  it('disables managed extensions for a newly synthesized profile and preserves explicit configuration', async () => {
    const root = await folder();
    expect((await loadPiAgentProfiles({ dataDir: root })).default?.managedWork).toEqual({
      jobs: false,
      subagents: false,
    });
    const file = join(root, 'profiles.json');
    await writeFile(
      file,
      JSON.stringify({ profiles: { default: { managedWork: { jobs: true, subagents: false } }, other: {} } }),
    );
    const profiles = await loadPiAgentProfiles({ dataDir: root, file });
    expect(profiles.default?.managedWork).toEqual({ jobs: true, subagents: false });
    expect(profiles.other?.managedWork).toEqual({ jobs: false, subagents: false });
  });
});
