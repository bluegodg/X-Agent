import { afterEach, describe, expect, it } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import {
  ExternalWorkerGateway,
  type ExternalRuntimeRecord,
} from '../../src/runtime/adapters/execution/external-gateway.js';
import type { AssignmentExecutionSpec } from '../../src/kernel/execution/contracts.js';
import type { ExternalOperation, ExternalOutbound } from '../../src/adapters/harness/external.js';

const databases: KernelDatabase[] = [];
afterEach(async () => {
  // External handles settle asynchronously after their authenticated terminal report.
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (const database of databases.splice(0)) database.close();
});

async function fixture(failFirstSend = false) {
  const db = new KernelDatabase(':memory:');
  databases.push(db);
  const records = db.repository<ExternalRuntimeRecord>('external_worker_journal');
  let reconcile: (() => void) | undefined;
  const sent: ExternalOutbound[] = [];
  const options = {
    records,
    assignments: db.repository('external_assignments'),
    operations: db.repository<ExternalOperation>('external_operations'),
    uow: db,
    send: async (_spec: AssignmentExecutionSpec, payload: ExternalOutbound) => {
      sent.push(payload);
      if (failFirstSend && sent.length === 1) throw new Error('Communication temporarily unavailable');
    },
    syncInputDeliveries: () => reconcile?.(),
  };
  const gateway = new ExternalWorkerGateway(options);
  const spec: AssignmentExecutionSpec = {
    taskId: 'task',
    workerId: 'worker',
    assignmentId: 'assignment',
    epoch: 1,
    placement: { harness: 'external', nodeId: 'peer:helper' },
    modelProfileId: 'default',
    criteria: [],
    inputs: [{ id: 'initial', text: 'Use November figures' }],
    memory: [],
    authorization: {
      readResources: [],
      writeResources: [],
      httpOrigins: [],
      allowMemory: false,
      allowLearning: false,
      allowDelegation: true,
      externalPeers: ['helper'],
    },
  };
  const receipt = await gateway.start(spec);
  const collaboration = receipt.session!.opaqueRef.slice('external:'.length);
  const finish = () =>
    gateway.acceptReport('helper', { id: collaboration, type: 'result', result: 'Summary for November' });
  return {
    gateway,
    spec,
    collaboration,
    records,
    finish,
    operations: options.operations,
    restart: () => new ExternalWorkerGateway(options),
    reconcileWith: (value: () => void) => {
      reconcile = value;
    },
    sent,
  };
}

describe('external input coverage facts', () => {
  it('replays the actual inputs without disclosing an old queued Task goal after restart', async () => {
    const f = await fixture(true);
    const [first] = f.sent;
    expect(first!.collaboration).toEqual({ type: 'request', id: f.collaboration });
    expect(first!.text).toBe('Use November figures');
    const queued = f.operations.list()[0]!;
    const legacyInput = {
      id: 'change',
      informationId: 'requirements:task:2',
      text:
        'The owner updated the goal or completion requirements: ' +
        JSON.stringify({ goal: 'Host-only task goal', criteria: [], response: 'Use October too' }),
    };
    const legacyBody = JSON.stringify({
      ...JSON.parse(queued.payload.text),
      goal: 'Host-only task goal',
      inputs: [
        ...f.spec.inputs,
        legacyInput,
        {
          id: 'quote',
          role: 'reference',
          text: 'Source material',
          informationId: 'host-source',
          deliveryIntent: { timing: 'passive', wake: false },
        },
      ],
      recovery: {
        goal: 'Host-only task goal',
        authorization: f.spec.authorization,
        inputs: [legacyInput],
        confirmedProgress: ['Account reconciled'],
      },
    });
    f.operations.save({
      ...queued,
      payload: {
        ...queued.payload,
        text: legacyBody,
        collaboration: { ...queued.payload.collaboration, goal: legacyBody },
      },
    });
    const restarted = f.restart();
    await restarted.observe(f.spec.assignmentId, f.spec.placement);
    expect(f.sent).toHaveLength(2);
    const recovered = f.sent[1]!;
    expect(recovered.collaboration).toEqual(first!.collaboration);
    expect(JSON.parse(recovered.text)).toEqual({
      inputs: [
        { text: 'Use November figures' },
        { text: 'Use October too' },
        { context: true, text: 'Source material' },
      ],
      recovery: { confirmedProgress: ['Account reconciled'] },
    });
    expect(recovered.text).not.toContain('Host-only task goal');
    restarted.acceptReport('helper', { id: f.collaboration, type: 'result', result: 'Summary' });
  });
  it('never turns reference or an explicit native timing request into ordinary external work', async () => {
    const f = await fixture();
    const before = f.sent.length;
    expect(f.gateway.capabilities(f.spec.placement)).toMatchObject({
      inputSteer: false,
      inputFollowup: false,
      passiveContext: false,
      referenceWake: false,
    });
    for (const input of [
      { id: 'passive-reference', text: 'Private context', role: 'reference' as const },
      {
        id: 'steered-reference',
        text: 'Reference update',
        role: 'reference' as const,
        deliveryIntent: {
          timing: 'steer' as const,
          wake: true,
          reason: 'Current context',
          source: 'rule' as const,
        },
      },
      {
        id: 'explicit-followup',
        text: 'Wait for native work',
        deliveryIntent: {
          timing: 'followup' as const,
          wake: true,
          reason: 'Explicitly selected native order',
          source: 'rule' as const,
        },
      },
    ]) {
      const receipt = await f.gateway.deliverInput(f.spec.assignmentId, f.spec.placement, input);
      expect(receipt.stage).toBe('unsupported');
      expect(receipt.delivery).toBeUndefined();
    }
    expect(f.sent).toHaveLength(before);
    expect(f.finish()).toBe(true);
  });
  it('includes an exactly bound confirmed delivery in the later result without inventing native read receipts', async () => {
    const f = await fixture();
    const fact = { inputId: 'period-answer', messageId: 'com-answer', deliveredAt: new Date().toISOString() };
    expect(f.gateway.noteInputDelivered(f.spec.assignmentId, 'other-peer', f.collaboration, fact)).toBe(
      false,
    );
    expect(f.gateway.noteInputDelivered(f.spec.assignmentId, 'helper', 'other-collaboration', fact)).toBe(
      false,
    );
    expect(f.gateway.noteInputDelivered(f.spec.assignmentId, 'helper', f.collaboration, fact)).toBe(true);
    expect(f.gateway.noteInputDelivered(f.spec.assignmentId, 'helper', f.collaboration, fact)).toBe(true);
    expect(f.records.get(f.spec.assignmentId)!.deliveredInputs).toEqual([fact]);
    expect(f.finish()).toBe(true);
    const observed = await f.gateway.observe(f.spec.assignmentId, f.spec.placement);
    expect(observed.report?.handledInputIds).toEqual(['initial', 'period-answer']);
    expect(observed.inputs ?? []).toEqual([]);
    expect(observed.report?.inputs ?? []).toEqual([]);
  });

  it('does not treat an enqueued but unconfirmed extra input as covered by a returned result', async () => {
    const f = await fixture();
    const queued = await f.gateway.deliverInput(f.spec.assignmentId, f.spec.placement, {
      id: 'unconfirmed',
      text: 'Use November',
    });
    expect(queued.stage).toBe('accepted');
    expect(f.sent.at(-1)).toMatchObject({
      taskInputId: 'unconfirmed',
      assignmentId: f.spec.assignmentId,
      text: 'Use November',
    });
    expect(f.finish()).toBe(true);
    expect((await f.gateway.observe(f.spec.assignmentId, f.spec.placement)).report?.handledInputIds).toEqual([
      'initial',
    ]);
    expect(f.records.get(f.spec.assignmentId)!.deliveredInputs ?? []).toEqual([]);
  });

  it('covers an ordinary live input only after its stable identity has a confirmed COM receipt', async () => {
    const f = await fixture();
    await f.gateway.deliverInput(f.spec.assignmentId, f.spec.placement, {
      id: 'ordinary-input',
      text: 'Use November',
    });
    expect(f.sent.at(-1)).toMatchObject({
      taskInputId: 'ordinary-input',
      assignmentId: f.spec.assignmentId,
      text: 'Use November',
    });
    const fact = {
      inputId: 'ordinary-input',
      messageId: 'delivered-com-input',
      deliveredAt: new Date().toISOString(),
    };
    // The COM receipt exists, but its ordinary synchronization pass has not run yet.
    f.reconcileWith(() => {
      f.gateway.noteInputDelivered(f.spec.assignmentId, 'helper', f.collaboration, fact);
    });
    expect(f.finish()).toBe(true);
    const observed = await f.gateway.observe(f.spec.assignmentId, f.spec.placement);
    expect(observed.report?.handledInputIds).toEqual(['initial', 'ordinary-input']);
    expect(observed.report?.inputs ?? []).toEqual([]);
  });

  it('keeps a terminal result immutable when delivery facts arrive later or a result is repeated', async () => {
    const f = await fixture();
    expect(f.finish()).toBe(true);
    expect(
      f.gateway.noteInputDelivered(f.spec.assignmentId, 'helper', f.collaboration, {
        inputId: 'too-late',
        messageId: 'late-message',
        deliveredAt: new Date().toISOString(),
      }),
    ).toBe(false);
    expect(f.finish()).toBe(true);
    expect((await f.gateway.observe(f.spec.assignmentId, f.spec.placement)).report?.handledInputIds).toEqual([
      'initial',
    ]);
  });

  it('reconciles a persisted COM receipt before a recovered peer terminal report is frozen', async () => {
    const f = await fixture();
    const fact = { inputId: 'period-answer', messageId: 'com-answer', deliveredAt: new Date().toISOString() };
    expect(f.finish()).toBe(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const saved = f.records.get(f.spec.assignmentId)!;
    // Simulate the durable peer report having committed before the runtime snapshot.
    f.records.save({ ...saved, observation: { ...saved.observation, state: 'running', report: undefined } });
    f.reconcileWith(() => {
      f.gateway.noteInputDelivered(f.spec.assignmentId, 'helper', f.collaboration, fact);
    });
    const observed = await f.restart().observe(f.spec.assignmentId, f.spec.placement);
    expect(observed.report?.text).toBe('Summary for November');
    expect(observed.report?.handledInputIds).toEqual(['initial', 'period-answer']);
    expect(observed.report?.inputs ?? []).toEqual([]);
  });
});
