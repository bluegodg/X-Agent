import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DshWorkController } from '../../src/runtime/adapters/execution/dsh-work-controller.js';
import type {
  NativeInputReceipt,
  NativeWorkReceipt,
  WorkerHandle,
} from '../../src/adapters/harness/types.js';
import type {
  AssignmentExecutionSpec,
  WorkerBridge,
  WorkerWorkRecord,
} from '../../src/kernel/execution/contracts.js';
import type { NativeWorkContext } from '../../src/runtime/adapters/execution/native-worker-port.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});
const at = (delta = 0) => new Date(Date.now() + delta).toISOString();
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-dsh-work-'));
  const facts: WorkerWorkRecord[] = [];
  const spec: AssignmentExecutionSpec = {
    taskId: 'task',
    workerId: 'worker',
    assignmentId: 'assignment-1',
    epoch: 1,
    placement: { nodeId: 'node', harness: 'dsh' },
    modelProfileId: 'default',
    criteria: ['Evidence'],
    inputs: [{ id: 'initial-request', text: 'A real Task' }],
    memory: [],
    session: {
      kind: 'native',
      harness: 'dsh',
      nodeId: 'node',
      opaqueRef: 'owner-session',
      contextGeneration: 3,
    },
    authorization: {
      readResources: [],
      writeResources: [],
      httpOrigins: [],
      allowMemory: true,
      allowLearning: false,
      allowDelegation: false,
      externalPeers: [],
    },
  };
  const bridge: WorkerBridge = {
    requestMemory: async () => [],
    proposeLearning: async () => ({ id: 'learning', state: 'candidate' }),
    delegate: async () => ({ id: 'dependency', state: 'requested' }),
    recordWork: async (_spec, work) => {
      facts.push(work);
    },
  };
  const controller = new DshWorkController({ nodeId: 'node', dataDir: root, bridge });
  let live = true;
  let observed: NativeWorkReceipt[] = [];
  let control: WorkerHandle['controlWork'];
  const handle: WorkerHandle = {
    sessionRef: spec.session!.opaqueRef,
    completion: new Promise(() => {}),
    addInput: async () => ({ delivery: 'queued' }),
    workRecords: () => observed,
    controlWork: async (value) => {
      if (!control) throw new Error('No native control');
      return control(value);
    },
    stop: async () => {},
    dispose: () => {},
  };
  const context: NativeWorkContext = {
    spec,
    cwd: root,
    handle: () => handle,
    isLive: () => live,
    session: () => spec.session,
    authorize: async () => {},
    changed: async () => {},
    unknown: () => {},
  };
  controller.register(context);
  cleanup.push(async () => {
    await controller.close();
    const rel = relative(resolve(tmpdir()), resolve(root));
    if (!rel || isAbsolute(rel) || rel.startsWith('..') || !rel.startsWith('x-agent-dsh-work-'))
      throw new Error('Unsafe DSH work fixture cleanup');
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const receipt = (fields: Partial<NativeWorkReceipt> = {}): NativeWorkReceipt => ({
    id: 'native-job',
    taskId: spec.taskId,
    assignmentId: spec.assignmentId,
    sessionRef: spec.session!.opaqueRef,
    kind: 'job',
    state: 'active',
    updatedAt: at(),
    ...fields,
  });
  return {
    controller,
    root,
    spec,
    facts,
    bridge,
    context,
    receipt,
    setLive: (value: boolean) => {
      live = value;
    },
    setObserved: (value: NativeWorkReceipt[]) => {
      observed = value;
    },
    setControl: (value: NonNullable<WorkerHandle['controlWork']>) => {
      control = value;
    },
  };
}

it('maps native work to its original Assignment and parent Session without adding a second work engine', async () => {
  const f = await fixture();
  const first = f.receipt({ kind: 'subagent', ref: 'actual-child-session', label: 'Native DSH child' });
  await f.controller.record(f.spec, first);
  const newer = { ...f.spec, assignmentId: 'assignment-2', epoch: 2 };
  await f.controller.record(newer, {
    ...first,
    state: 'completed',
    updatedAt: at(1),
    result: { text: 'Actual child result' },
  });
  const work = await f.controller.get(first.id);
  expect(work.assignmentId).toBe('assignment-1');
  expect(work.epoch).toBe(1);
  expect(work.session?.opaqueRef).toBe('owner-session');
  expect(work.session?.contextGeneration).toBe(3);
  expect(work.ref).toBe('actual-child-session');
  expect(f.controller.tools(f.spec)).toEqual([]);
  expect(f.facts.at(-1)?.state).toBe('completed');
  await expect(f.controller.record(f.spec, { ...first, sessionRef: 'different-owner' })).rejects.toThrow(
    'owner Session',
  );
  await expect(f.controller.record(newer, f.receipt({ id: 'unbound-old-work' }))).rejects.toThrow(
    'known original Assignment',
  );
  await expect(
    f.controller.record(f.spec, f.receipt({ id: 'foreign-owner-work', sessionRef: 'foreign-owner' })),
  ).rejects.toThrow('owner Session');
});

it('recalls only for an active native child of this Assignment, including after a pending recall', async () => {
  const fixtureState = await fixture();
  const errors: unknown[] = [];
  const hooks = fixtureState.controller.nativeWorkHooks(fixtureState.spec, (error) => errors.push(error));
  const recipients: string[] = [];
  fixtureState.bridge.requestMemory = async (_spec, _query, _purpose, recipient) => {
    recipients.push(recipient!);
    return [];
  };
  const child = fixtureState.receipt({ id: 'child', kind: 'subagent' });
  await hooks.onWork!(child);
  await expect(hooks.prepareSubagent!(child, 'prepare work')).resolves.toEqual([]);
  const job = fixtureState.receipt();
  await hooks.onWork!(job);
  await expect(hooks.requestMemoryForRecipient!('query', 'purpose', job.id)).rejects.toThrow('active');
  expect(recipients).toEqual([child.id]);
  const otherSpec = { ...fixtureState.spec, assignmentId: 'next-assignment', epoch: 2 };
  fixtureState.controller.register({ ...fixtureState.context, spec: otherSpec });
  const differentAssignment = fixtureState.controller.nativeWorkHooks(otherSpec, () => {});
  await expect(differentAssignment.requestMemoryForRecipient!('query', 'purpose', child.id)).rejects.toThrow('active');
  expect(recipients).toEqual([child.id]);
  fixtureState.bridge.requestMemory = async () => {
    await hooks.onWork!({ ...child, state: 'stopped', updatedAt: at(5) });
    return [];
  };
  await expect(hooks.requestMemoryForRecipient!('query', 'purpose', child.id)).rejects.toThrow('active');
  expect(errors).toHaveLength(2);
});

it('keeps restarted work unknown and accepts a late confirmed native outcome without replay', async () => {
  const f = await fixture();
  const first = f.receipt();
  await f.controller.record(f.spec, first);
  await f.controller.close();
  const restarted = new DshWorkController({ nodeId: 'node', dataDir: f.root, bridge: f.bridge });
  cleanup.push(() => restarted.close());
  expect((await restarted.get(first.id)).state).toBe('unknown');
  expect(await restarted.stopAssignment(first.assignmentId)).toBe(false);
  const terminal = await restarted.record(f.spec, {
    ...first,
    state: 'completed',
    settledAt: first.updatedAt,
    result: { text: 'Native result persisted before the node observation arrived' },
  });
  expect(terminal.state).toBe('completed');
  expect(await restarted.stopAssignment(first.assignmentId)).toBe(true);
});

it('does not confuse a native stop request with actual stopped work, and rejects rebound control receipts', async () => {
  const f = await fixture();
  const first = f.receipt();
  f.setObserved([first]);
  await f.controller.record(f.spec, first);
  f.setControl(async () => {
    const next = { ...first, state: 'stopping' as const, updatedAt: at(1) };
    f.setObserved([next]);
    return next;
  });
  expect(await f.controller.stopAssignment(first.assignmentId)).toBe(false);
  f.setControl(async () => ({ ...first, id: 'unrelated-native-job', state: 'stopped', updatedAt: at(2) }));
  await expect(f.controller.control(f.spec, { workId: first.id, action: 'stop' })).rejects.toThrow(
    'another native work',
  );
  f.setObserved([{ ...first, state: 'stopped', updatedAt: at(3), settledAt: at(3) }]);
  expect(await f.controller.stopAssignment(first.assignmentId)).toBe(true);
});

it('requires matching native input evidence for result read', async () => {
  const f = await fixture();
  const first = f.receipt({
    state: 'completed',
    deliveryId: 'result-input',
    result: { text: 'Actual result' },
    resultWake: {
      stage: 'queued',
      inputId: 'result-input',
      nativeMessageId: 'native-message',
      generation: 0,
    },
  });
  await f.controller.record(f.spec, first);
  const input: NativeInputReceipt = {
    id: 'read-proof',
    inputId: 'result-input',
    taskId: f.spec.taskId,
    assignmentId: f.spec.assignmentId,
    sessionRef: 'different-session',
    nativeMessageId: 'native-message',
    nativeEntryId: 'native-entry',
    stage: 'read',
    at: at(),
    evidence: 'native_history',
  };
  await f.controller.noteInput(input);
  expect((await f.controller.get(first.id)).resultWake?.stage).toBe('queued');
  await f.controller.noteInput({ ...input, sessionRef: first.sessionRef, nativeMessageId: 'wrong-message' });
  expect((await f.controller.get(first.id)).resultWake?.stage).toBe('queued');
  await f.controller.noteInput({ ...input, sessionRef: first.sessionRef });
  expect((await f.controller.get(first.id)).resultWake?.stage).toBe('read');
  expect(await f.controller.awaitingResult(f.spec)).toBe(false);
});

it('reports unsupported DSH handoff and reattach without changing native attachment or calling native control', async () => {
  const f = await fixture();
  const first = f.receipt();
  await f.controller.record(f.spec, first);
  let called = false;
  f.setControl(async () => {
    called = true;
    return first;
  });
  for (const action of ['handoff', 'reattach'] as const)
    await expect(f.controller.control(f.spec, { workId: first.id, action })).rejects.toMatchObject({
      code: 'UNSUPPORTED_WORK_CONTROL',
    });
  expect(called).toBe(false);
  expect((await f.controller.get(first.id)).attachment).toBe('attached');
  expect((await f.controller.get(first.id)).state).toBe('active');
});

it('retains owner reconciliation without pretending to control an unavailable native process', async () => {
  const f = await fixture();
  const first = f.receipt({ state: 'unknown' });
  await f.controller.record(f.spec, first);
  f.setLive(false);
  const saved = await f.controller.control(f.spec, {
    workId: first.id,
    action: 'reconcile',
    disposition: 'not_executed',
    summary: 'Checked the execution device; the command did not run',
  });
  expect(saved.state).toBe('stopped');
  expect(saved.resultWake?.stage).toBe('pending');
  await expect(
    f.controller.control(f.spec, {
      workId: first.id,
      action: 'reconcile',
      disposition: 'completed',
      summary: 'Conflicting conclusion',
    }),
  ).rejects.toThrow('conflicts');
  await expect(
    f.controller.control(f.spec, {
      workId: first.id,
      action: 'input',
      input: { id: 'more', text: 'Continue' },
    }),
  ).rejects.toThrow('not available');
});
