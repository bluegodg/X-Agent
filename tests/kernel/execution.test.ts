import { afterEach, describe, expect, it } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { ExecutionService } from '../../src/kernel/execution/service.js';
import { sampleWorkerSession } from '../../src/kernel/execution/session-status.js';
import type {
  ControlReceipt,
  ExecutionFact,
  ExecutionNode,
  AssignmentExecution,
  RecoveryPackage,
  AssignmentExecutionSpec,
  SessionRegistration,
  WorkerGateway,
  WorkerObservation,
  WorkerPlacement,
  InputConsumptionReceipt,
  WorkerWorkRecord,
} from '../../src/kernel/execution/contracts.js';

const databases: KernelDatabase[] = [];
afterEach(() => {
  databases.splice(0).forEach((db) => db.close());
});
const timestamp = '2026-11-11T00:00:00.000Z';
const recovery: RecoveryPackage = {
  criteria: ['uses evidence'],
  confirmedProgress: ['source inspected'],
  inputs: [],
  artifacts: [],
  unresolvedIssues: [{ id: 'issue', kind: 'needs_input', question: 'Missing total' }],
  collaborations: [],
  memory: [],
  authorization: {
    readResources: ['input'],
    writeResources: ['artifacts'],
    httpOrigins: [],
    allowMemory: true,
    allowLearning: true,
    allowDelegation: false,
    externalPeers: [],
  },
};
function spec(assignmentId = 'a1', epoch = 1, nodeId = 'host'): AssignmentExecutionSpec {
  return {
    taskId: 'task',
    workerId: 'worker',
    assignmentId,
    epoch,
    placement: { nodeId, harness: 'pi' },
    modelProfileId: 'default',
    criteria: ['uses evidence'],
    inputs: [{ id: 'initial-request', text: 'Prepare report' }],
    memory: [],
    authorization: recovery.authorization,
  };
}
class Gateway implements WorkerGateway {
  starts: AssignmentExecutionSpec[] = [];
  observations = new Map<string, WorkerObservation>();
  stopStage: ControlReceipt['stage'] = 'confirmed';
  effects = false;
  missingSession = false;
  capabilities() {
    return {
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: true,
      learningProposal: true,
      cooperativeStop: true,
      detachable: true,
    };
  }
  async start(value: AssignmentExecutionSpec) {
    if (this.missingSession && value.session)
      throw Object.assign(new Error('Missing native file'), { code: 'SESSION_UNAVAILABLE' });
    this.starts.push(value);
    const session = value.session ?? {
      kind: 'native' as const,
      harness: 'pi',
      nodeId: value.placement.nodeId,
      opaqueRef: `native:${value.assignmentId}`,
      contextGeneration: 1,
    };
    this.observations.set(value.assignmentId, {
      assignmentId: value.assignmentId,
      state: 'running',
      events: [],
      session,
      observedAt: timestamp,
    });
    return {
      commandId: `start:${value.assignmentId}`,
      assignmentId: value.assignmentId,
      stage: 'confirmed' as const,
      scope: 'local_assignment' as const,
      session,
    };
  }
  async observe(assignmentId: string) {
    return (
      this.observations.get(assignmentId) ?? {
        assignmentId,
        state: 'unknown' as const,
        events: [],
        observedAt: timestamp,
      }
    );
  }
  async deliverInput(assignmentId: string, _placement: WorkerPlacement, input: { id: string; text: string }) {
    return {
      commandId: input.id,
      assignmentId,
      stage: 'delivered' as const,
      scope: 'local_assignment' as const,
    };
  }
  async requestStop(assignmentId: string) {
    if (this.stopStage === 'confirmed') {
      const old = this.observations.get(assignmentId)!;
      this.observations.set(assignmentId, { ...old, state: 'stopped' });
    }
    return {
      commandId: `stop:${assignmentId}`,
      assignmentId,
      stage: this.stopStage,
      scope: 'remote_assignment' as const,
    };
  }
  async detach(assignmentId: string) {
    return {
      commandId: `detach:${assignmentId}`,
      assignmentId,
      stage: 'confirmed' as const,
      scope: 'local_tracking' as const,
    };
  }
  async pendingEffects() {
    return this.effects;
  }
}
function setup(concurrency = 2) {
  const db = new KernelDatabase(':memory:');
  databases.push(db);
  const assignments = db.repository<{ id: string; taskId: string; workerId: string; epoch: number }>(
    'assignments',
  );
  for (const epoch of [1, 2])
    assignments.save({ id: `a${epoch}`, taskId: 'task', workerId: 'worker', epoch });
  let sequence = 0;
  const facts: ExecutionFact[] = [];
  const gateway = new Gateway();
  const service = new ExecutionService({
    executions: db.assignmentExecutions<AssignmentExecution>(),
    sessions: db.repository<SessionRegistration>('sessions'),
    nodes: db.repository<ExecutionNode>('nodes'),
    uow: db,
    clock: { now: () => timestamp },
    ids: { next: () => `fact-${sequence++}` },
    gateway,
    onFact: (fact) => facts.push(fact),
    concurrency,
  });
  for (const id of ['host', 'pc'])
    service.registerNode({
      id,
      roles: ['harness', 'tools'],
      harnesses: ['pi'],
      harnessCapabilities: { pi: gateway.capabilities() },
      resources: ['input', 'artifacts'],
      lastSeenAt: timestamp,
      bootId: 'boot',
    });
  return { db, service, gateway, facts };
}

describe('new kernel execution ownership and recovery', () => {
  it('keeps per-field native sample times and ignores a delayed or absent snapshot on the same Assignment', async () => {
    const { service, gateway } = setup();
    await service.start(spec());
    const first = sampleWorkerSession(undefined, {
      model: 'reported-by-worker', context: { usedTokens: 2300, windowTokens: 8000 },
      rateLimits: { scope: 'account', windows: [{ windowMinutes: 10080, usedPercent: 7 }] },
    }, timestamp);
    const later = '2026-11-11T00:01:00.000Z';
    const afterCompaction = sampleWorkerSession(first, { context: { windowTokens: 8000 } }, later);
    const observation = gateway.observations.get('a1')!;
    for (const sessionStatus of [first, afterCompaction, first, undefined])
      service.applyObservation('a1', { ...observation, sessionStatus });
    const stored = service.getExecution('a1').sessionStatus!;
    expect(stored.values.context).toEqual({ windowTokens: 8000 });
    expect(stored.values.rateLimits?.windows).toHaveLength(1);
    expect(stored.sampledAt).toEqual({ model: timestamp, rateLimits: timestamp, context: later });
    expect(stored.revision).toBe(2);
  });
  it('reserves the last slot only once after concurrent prior-effect checks return', async () => {
    const { db, service, gateway } = setup(1);
    const assignments = db.repository<{ id: string; taskId: string; workerId: string; epoch: number }>('assignments');
    const history = ['first', 'second'].map(taskId => ({ ...spec('old-' + taskId), taskId }));
    const revisions = history.map(old => ({ ...old, epoch: 2, assignmentId: 'new-' + old.taskId }));
    for (const item of [...history, ...revisions])
      assignments.save({ id: item.assignmentId, taskId: item.taskId, epoch: item.epoch, workerId: item.workerId });
    for (const item of history) {
      await service.start(item);
      service.applyObservation(item.assignmentId, { assignmentId: item.assignmentId, state: 'result', events: [], observedAt: timestamp });
    }
    let bothWaiting!: () => void;
    let releaseChecks!: (value: boolean) => void;
    const checks = new Promise<void>(resolve => { bothWaiting = resolve; });
    const resume = new Promise<boolean>(resolve => { releaseChecks = resolve; });
    let waiting = 0;
    gateway.pendingEffects = () => {
      if (++waiting === 2) bothWaiting();
      return resume;
    };
    const starts = revisions.map(item => service.start(item));
    await checks;
    releaseChecks(false);
    const results = await Promise.allSettled(starts);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')?.reason.message).toMatch(/concurrency/);
    expect(gateway.starts.filter(item => item.epoch === 2)).toHaveLength(1);
    expect(service.listExecutions().filter(item => item.state === 'running')).toHaveLength(1);
  });
  it('persists execution facts without creating or mutating business Tasks and fences stale event epochs', async () => {
    const { db, service, gateway, facts } = setup();
    await service.start(spec());
    gateway.observations.set('a1', {
      assignmentId: 'a1',
      state: 'result',
      observedAt: timestamp,
      events: [
        {
          id: 'valid',
          assignmentId: 'a1',
          epoch: 1,
          at: timestamp,
          type: 'progress',
          text: 'read source',
        },
        { id: 'stale', assignmentId: 'a0', epoch: 0, at: timestamp, type: 'result' },
      ],
      report: {
        assignmentId: 'a1',
        epoch: 1,
        outcome: 'result',
        text: 'Needs independent acceptance',
        artifacts: [],
      },
    });
    await service.poll();
    await service.poll();
    expect(db.repository('tasks').list()).toEqual([]);
    expect(service.getExecution('a1').state).toBe('result');
    expect(facts.filter((f) => f.type === 'execution_report')).toHaveLength(1);
    expect(facts.some((f) => f.event?.id === 'stale')).toBe(false);
  });
  it('accepts a second native settlement on the same dispatch and ignores the old terminal snapshot after waking it', async () => {
    const { service, facts } = setup();
    const original = await service.start(spec());
    const idle: WorkerObservation = {
      assignmentId: original.id, session: original.session, observedAt: timestamp, state: 'result', events: [],
      report: { assignmentId: original.id, epoch: original.epoch, outcome: 'result', text: 'Waiting for finance', progressOnly: true, artifacts: [] },
    };
    service.applyObservation(original.id, idle);
    await service.deliverInput(original.id, { id: 'finance', text: 'Finance confirmed the figures.' });
    expect(service.applyObservation(original.id, idle)).toMatchObject({ state: 'starting', continuationInputId: 'finance' });
    const fresh: WorkerObservation = {
      ...idle, events: [{ id: 'reopened', assignmentId: original.id, epoch: original.epoch, at: timestamp, type: 'started', inputId: 'finance' }],
      report: { assignmentId: original.id, epoch: original.epoch, outcome: 'result', text: 'Completed with finance figures', replyId: 'summary', readyReported: true, artifacts: [] },
    };
    service.applyObservation(original.id, fresh);
    service.applyObservation(original.id, idle);
    expect(service.getExecution(original.id)).toMatchObject({ state: 'result', session: original.session, report: { replyId: 'summary' } });
    expect(facts.filter(fact => fact.type === 'execution_report').map(fact => fact.report?.text))
      .toEqual([idle.report!.text, fresh.report!.text]);
    expect(facts.filter(fact => fact.type === 'execution_report').map(fact => fact.continuationInputId))
      .toEqual([undefined, 'finance']);
  });
  it('accepts the node wake and its result when it continued before the Host observed idle', async () => {
    const { service, facts } = setup();
    const original = await service.start(spec());
    await service.deliverInput(original.id, { id: 'finance', text: 'Verified figures' });
    const wake = { id: 'woke', assignmentId: original.id, epoch: original.epoch, at: timestamp, type: 'started' as const, inputId: 'finance' };
    const input: InputConsumptionReceipt = {
      id: 'finance-read', inputId: 'finance', taskId: original.taskId, assignmentId: original.id, epoch: original.epoch,
      stage: 'read', nativeMessageId: 'native-finance', nativeEntryId: 'entry', at: timestamp, evidence: 'native_history',
      session: original.session!,
    };
    const terminal: WorkerObservation = {
      assignmentId: original.id, observedAt: timestamp, state: 'result', events: [wake], inputs: [input],
      report: { assignmentId: original.id, epoch: original.epoch, outcome: 'result', text: 'Confirmed 7319', replyId: 'checked', readyReported: true, artifacts: [] },
    };
    service.applyObservation(original.id, terminal);
    expect(facts.filter(fact => fact.type === 'execution_report')).toMatchObject([{ continuationInputId: 'finance', report: { replyId: 'checked' } }]);
    const oldIdle = { ...terminal, events: [], inputs: [], report: { ...terminal.report!, progressOnly: true, replyId: undefined, readyReported: undefined } };
    expect(service.applyObservation(original.id, oldIdle).report?.replyId).toBe('checked');
  });
  it('rebuilds a missing Session only from an explicit recovery package', async () => {
    const { service, gateway } = setup();
    gateway.missingSession = true;
    const value = {
      ...spec(),
      session: {
        kind: 'native' as const,
        harness: 'pi',
        nodeId: 'host',
        opaqueRef: 'missing.jsonl',
        contextGeneration: 1,
      },
      recovery,
    };
    const run = await service.start(value);
    expect(run.state).toBe('running');
    expect(gateway.starts).toHaveLength(1);
    expect(gateway.starts[0].session).toBeUndefined();
    expect(gateway.starts[0].recovery?.confirmedProgress).toEqual(['source inspected']);
  });
  it.each([false, true])(
    'prepares cold inputs only after the original Session is missing (%s)',
    async (missing) => {
      const { gateway, service } = setup();
      gateway.missingSession = missing;
      const warm: AssignmentExecutionSpec = {
        ...spec(),
        session: {
          kind: 'native',
          harness: 'pi',
          nodeId: 'host',
          opaqueRef: 'original',
          contextGeneration: 2,
        },
        inputs: [{ id: 'new', text: 'Change only the date' }],
      };
      let prepared = 0;
      const assignment = await service.start(warm, undefined, async (original) => {
        expect(original).toEqual(warm);
        prepared++;
        return {
          ...original,
          session: undefined,
          sessionGeneration: 3,
          recovery,
          inputs: [{ id: 'old', role: 'reference', text: 'The initial request' }, ...original.inputs],
        };
      });
      expect(prepared).toBe(missing ? 1 : 0);
      expect(assignment.spec).toEqual(gateway.starts[0]);
      expect(assignment.spec.inputs.map((input) => input.id)).toEqual(missing ? ['old', 'new'] : ['new']);
      expect(assignment.spec.recovery).toEqual(missing ? recovery : undefined);
      expect(assignment.state).toBe('running');
    },
  );
  it('keeps a confirmed missing Session starting during preparation and reuses the same recovery request', async () => {
    const { gateway, service } = setup();
    gateway.missingSession = true;
    const warm = {
      ...spec(),
      session: {
        kind: 'native' as const,
        harness: 'pi',
        nodeId: 'host',
        opaqueRef: 'missing',
        contextGeneration: 1,
      },
    };
    let entered!: () => void;
    let release!: () => void;
    const preparing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let preparations = 0;
    const prepare = async () => {
      preparations++;
      entered();
      await released;
      return { ...warm, session: undefined, sessionGeneration: 2, recovery };
    };
    const start = service.start(warm, undefined, prepare);
    await preparing;
    const repeated = service.recoverMissingSession(warm.assignmentId, prepare);
    await service.poll();
    expect(service.getExecution(warm.assignmentId).state).toBe('starting');
    release();
    const [execution, restored] = await Promise.all([start, repeated]);
    expect(preparations).toBe(1);
    expect(execution.state).toBe('running');
    expect(execution.spec).toEqual(restored);
  });
  it('does not start a migration until old execution stopping is actually confirmed', async () => {
    const { service, gateway } = setup();
    await service.start(spec());
    gateway.stopStage = 'accepted';
    expect((await service.requestStop('a1')).stage).toBe('accepted');
    await expect(service.start({ ...spec('a2', 2, 'pc'), recovery })).rejects.toThrow('unresolved execution');
    expect(gateway.starts).toHaveLength(1);
    gateway.stopStage = 'confirmed';
    expect((await service.requestStop('a1')).stage).toBe('confirmed');
    const moved = await service.start({ ...spec('a2', 2, 'pc'), recovery });
    expect(moved.taskId).toBe('task');
    expect(moved.spec.session).toBeUndefined();
    expect(moved.spec.recovery).toEqual(recovery);
  });
  it('does not replay an unresolved non-idempotent action by changing devices', async () => {
    const { service, gateway } = setup();
    await service.start(spec());
    gateway.effects = true;
    expect(await service.hasUnsettledEffects('a1')).toBe(true);
    await expect(service.start({ ...spec('a2', 2, 'pc'), recovery })).rejects.toThrow();
    expect(service.listExecutions()).toHaveLength(1);
  });
  it('tracks supplemental memory across resumed Session lineage and invalidates the current Assignment', async () => {
    const { service, gateway } = setup();
    await service.start(spec());
    service.noteMemoryDelivery('a1', [{ id: 'preference', version: 1 }]);
    const session = service.getExecution('a1').session!;
    gateway.observations.set('a1', {
      assignmentId: 'a1',
      state: 'result',
      events: [],
      observedAt: timestamp,
      report: { assignmentId: 'a1', epoch: 1, outcome: 'result', text: 'done', artifacts: [] },
    });
    await service.poll();
    await service.start({ ...spec('a2', 2), session });
    expect(service.sessionForAssignment('a2')?.memoryRefs).toContainEqual({ id: 'preference', version: 1 });
    const affected = await service.invalidateMemory([{ id: 'preference', version: 1 }]);
    expect(affected.sort()).toEqual(['a1', 'a2']);
    expect(service.sessionForTask('task')).toBeUndefined();
    expect(service.getExecution('a2').state).toBe('stopped');
  });
  it('keeps a remote Assignment observed as running during Host recovery without starting it again', async () => {
    const { service, gateway } = setup();
    await service.start(spec('a1', 1, 'pc'));
    expect(await service.recover()).toEqual([]);
    expect(gateway.starts).toHaveLength(1);
    expect(service.getExecution('a1').state).toBe('running');
  });
  it('invalidates a recalled version while native Session startup is still pending', async () => {
    const { service, gateway } = setup();
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nativeStart = gateway.start.bind(gateway);
    gateway.start = async (value) => {
      await barrier;
      return nativeStart(value);
    };
    const nativeStop = gateway.requestStop.bind(gateway);
    gateway.requestStop = async (assignmentId) =>
      gateway.observations.has(assignmentId)
        ? nativeStop(assignmentId)
        : { commandId: `stop:${assignmentId}`, assignmentId, stage: 'accepted', scope: 'remote_assignment' };
    const pending = service.start({
      ...spec(),
      memory: [{ id: 'fact', version: 1, text: 'old', sourceRef: 'source' }],
    });
    expect(await service.invalidateMemory([{ id: 'fact', version: 1 }])).toEqual(['a1']);
    release();
    await pending;
    expect(service.getExecution('a1').contextInvalidated).toBe(true);
    expect(service.getExecution('a1').state).toBe('stopped');
    expect(service.sessionForAssignment('a1')?.state).toBe('invalidated');
    expect(service.sessionForTask('task')).toBeUndefined();
  });
  it('keeps a confirmed terminal result immutable when a later stop is acknowledged', async () => {
    const { service, gateway } = setup();
    await service.start(spec());
    const report = {
      assignmentId: 'a1',
      epoch: 1,
      outcome: 'result' as const,
      text: 'Original final result',
      artifacts: [],
    };
    gateway.observations.set('a1', {
      assignmentId: 'a1',
      state: 'result',
      events: [],
      observedAt: timestamp,
      report,
    });
    await service.poll();
    await service.requestStop('a1');
    expect(service.getExecution('a1').state).toBe('result');
    expect(service.getExecution('a1').report).toEqual(report);
    expect(service.getExecution('a1').stopReceipt?.stage).toBe('confirmed');
  });
  it('requires the tool device itself to be authorized and to provide requested resources', () => {
    const { service } = setup();
    expect(
      service.selectPlacement({
        harness: 'pi',
        resources: ['artifacts'],
        toolResources: ['input'],
        preferredNodeId: 'host',
        toolNodeId: 'pc',
        allowedNodes: ['host'],
      }),
    ).toBeUndefined();
    expect(
      service.selectPlacement({
        harness: 'pi',
        resources: ['artifacts'],
        toolResources: ['unavailable'],
        preferredNodeId: 'host',
        toolNodeId: 'pc',
        allowedNodes: ['host', 'pc'],
      }),
    ).toBeUndefined();
    expect(
      service.selectPlacement({
        harness: 'pi',
        resources: ['artifacts'],
        toolResources: ['input'],
        preferredNodeId: 'host',
        toolNodeId: 'pc',
        allowedNodes: ['host', 'pc'],
      })?.toolNodeId,
    ).toBe('pc');
  });

  it('records native queued/read/covered monotonically, validates native Session identity and emits only original Assignment facts', async () => {
    const { db, service, facts } = setup();
    const run = await service.start(spec());
    const receipt: InputConsumptionReceipt = {
      id: 'receipt-1',
      inputId: 'input-1',
      taskId: run.taskId,
      assignmentId: run.id,
      epoch: run.epoch,
      stage: 'queued',
      at: timestamp,
      nativeMessageId: 'native-input-1',
      session: run.session,
    };
    service.recordInputReceipt('a1', receipt);
    service.recordInputReceipt('a1', {
      ...receipt,
      stage: 'read',
      nativeEntryId: 'entry-1',
      evidence: 'native_history',
    });
    service.recordInputReceipt('a1', receipt);
    expect(service.getExecution('a1').inputs?.[0].stage).toBe('read');
    service.recordInputReceipt('a1', {
      ...receipt,
      stage: 'covered',
      nativeEntryId: 'entry-1',
      coveredByEntryId: 'assistant-turn-1',
      evidence: 'turn_end',
    });
    service.recordInputReceipt('a1', { ...receipt, stage: 'read' });
    expect(service.inputReceipts('task')).toHaveLength(1);
    expect(service.inputReceipts('task')[0].stage).toBe('covered');
    expect(facts.filter((fact) => fact.type === 'execution_input')).toHaveLength(3);
    expect(new Set(facts.filter((fact) => fact.type === 'execution_input').map((fact) => fact.id)).size).toBe(
      3,
    );
    expect(() =>
      service.recordInputReceipt('a1', { ...receipt, stage: 'read', nativeMessageId: 'other-native-input' }),
    ).toThrow(/conflicts/);
    expect(() =>
      service.recordInputReceipt('a1', {
        ...receipt,
        session: { ...run.session!, opaqueRef: 'other-session' },
      }),
    ).toThrow(/another native Session/);
    expect(() =>
      service.recordInputReceipt('a1', {
        ...receipt,
        inputId: 'bad',
        stage: 'covered',
        evidence: 'native_history',
      }),
    ).toThrow(/coverage/);
    expect(() =>
      service.recordInputReceipt('a1', {
        ...receipt,
        stage: 'covered',
        evidence: 'turn_end',
        coveredByEntryId: 'different-assistant-turn',
      }),
    ).toThrow(/conflicts/);
    expect(db.repository('tasks').list()).toEqual([]);
  });

  it('retains delayed consumption in the original Assignment instead of relabeling it as a new epoch input', async () => {
    const { service, gateway, facts } = setup();
    const old = await service.start(spec());
    gateway.observations.set('a1', {
      assignmentId: 'a1',
      state: 'result',
      events: [],
      observedAt: timestamp,
    });
    await service.poll();
    await service.start({ ...spec('a2', 2), session: old.session });
    const input: InputConsumptionReceipt = {
      id: 'late-read',
      inputId: 'late-input',
      taskId: 'task',
      assignmentId: 'a1',
      epoch: 1,
      stage: 'read',
      nativeMessageId: 'late-native-message',
      session: old.session,
      at: timestamp,
      evidence: 'native_history',
    };
    service.applyObservation('a2', { ...(await gateway.observe('a2')), inputs: [input] });
    expect(service.getExecution('a1').inputs?.[0].stage).toBe('read');
    expect(service.getExecution('a2').inputs).toBeUndefined();
    expect(facts.find((fact) => fact.input?.id === 'late-read')).toMatchObject({
      assignmentId: 'a1',
      epoch: 1,
    });
    expect(() => service.recordInputReceipt('a2', { ...input, epoch: 2 })).toThrow(/original Assignment/);
    expect(() => service.recordInputReceipt('a2', { ...input, taskId: 'another-task' })).toThrow(
      /original Assignment/,
    );
  });

  it('keeps a settled loop pending until its managed child result is read and a final parent report is observed', async () => {
    const { service, facts } = setup();
    await service.start(spec());
    const work: WorkerWorkRecord = {
      id: 'child-1',
      kind: 'subagent',
      state: 'active',
      taskId: 'task',
      assignmentId: 'a1',
      epoch: 1,
      updatedAt: timestamp,
      attachment: 'attached',
    };
    service.recordWork('a1', work);
    const report = {
      assignmentId: 'a1',
      epoch: 1,
      outcome: 'result' as const,
      text: 'Parent loop ended before child',
      artifacts: [],
    };
    const observation: WorkerObservation = {
      assignmentId: 'a1',
      state: 'result',
      events: [],
      report,
      work: [work],
      observedAt: timestamp,
    };
    service.applyObservation('a1', observation);
    expect(service.getExecution('a1').state).toBe('running');
    expect(service.getExecution('a1').pendingReport?.text).toBe(report.text);
    expect(service.getExecution('a1').report).toBeUndefined();
    const completed: WorkerWorkRecord = {
      ...work,
      state: 'completed',
      result: { text: 'Child result' },
      resultWake: { stage: 'pending', inputId: 'work-result:child-1' },
    };
    service.applyObservation('a1', { ...observation, work: [completed] });
    service.applyObservation('a1', {
      ...observation,
      work: [{ ...completed, resultWake: { ...completed.resultWake!, stage: 'queued' } }],
    });
    expect(facts.filter((fact) => fact.type === 'execution_report')).toHaveLength(0);
    const read: WorkerWorkRecord = {
      ...completed,
      resultWake: { ...completed.resultWake!, stage: 'read', nativeMessageId: 'child-result-message' },
    };
    service.applyObservation('a1', { ...observation, state: 'running', report: undefined, work: [read] });
    expect(service.getExecution('a1').report).toBeUndefined();
    const final = { ...report, text: 'Parent integrated the child result' };
    service.applyObservation('a1', { ...observation, report: final, work: [read] });
    expect(service.getExecution('a1').state).toBe('result');
    expect(service.getExecution('a1').report?.text).toBe(final.text);
    expect(facts.filter((fact) => fact.type === 'execution_report')).toHaveLength(1);
    service.applyObservation('a1', { ...observation, work: [work] });
    expect(service.listWork('task')[0].state).toBe('completed');
    expect(service.listWork('task')[0].resultWake?.stage).toBe('read');
  });

  it('counts paused attached child work toward concurrency and requires actual child stop or explicit withdrawal', async () => {
    const { service, gateway } = setup(1);
    await service.start(spec());
    const work: WorkerWorkRecord = {
      id: 'job-1',
      kind: 'job',
      state: 'active',
      taskId: 'task',
      assignmentId: 'a1',
      epoch: 1,
      updatedAt: timestamp,
    };
    service.recordWork('a1', work);
    service.applyObservation('a1', {
      assignmentId: 'a1',
      state: 'paused',
      events: [],
      observedAt: timestamp,
      work: [work],
    });
    await expect(
      service.start({ ...spec('other-run', 1), taskId: 'other-task', workerId: 'other-worker' }),
    ).rejects.toThrow(/concurrency/);
    expect((await service.requestStop('a1')).stage).toBe('accepted');
    expect(service.getExecution('a1').state).not.toBe('stopped');
    const finished = { ...work, state: 'stopped' as const, resultWake: { stage: 'withdrawn' as const } };
    gateway.observations.set('a1', {
      assignmentId: 'a1',
      state: 'stopped',
      events: [],
      observedAt: timestamp,
      work: [finished],
    });
    expect((await service.requestStop('a1')).stage).toBe('confirmed');
    expect(service.getExecution('a1').state).toBe('stopped');
  });

  it('does not forget an unknown handed-off job across epochs and does not treat an empty work array as a stop', async () => {
    const { service, gateway } = setup();
    await service.start(spec());
    const work: WorkerWorkRecord = {
      id: 'unknown-job',
      kind: 'job',
      state: 'unknown',
      attachment: 'handed_off',
      taskId: 'task',
      assignmentId: 'a1',
      epoch: 1,
      updatedAt: timestamp,
    };
    service.recordWork('a1', work);
    gateway.observations.set('a1', {
      assignmentId: 'a1',
      state: 'result',
      events: [],
      observedAt: timestamp,
      work: [],
    });
    await service.poll();
    expect(await service.hasUnsettledEffects('a1')).toBe(true);
    await expect(service.start(spec('a2', 2))).rejects.toThrow(/unresolved non-idempotent/);
    expect(service.listWork('task')).toHaveLength(1);
    expect((await service.requestStop('a1')).stage).toBe('accepted');
  });

  it('allows recovery of a terminated parent with an unread child result without relabeling it as read', async () => {
    const { service, gateway } = setup(1);
    await service.start(spec());
    const work: WorkerWorkRecord = {
      id: 'finished-child',
      kind: 'subagent',
      state: 'completed',
      taskId: 'task',
      assignmentId: 'a1',
      epoch: 1,
      updatedAt: timestamp,
      result: { text: 'Durable child answer' },
      resultWake: { stage: 'pending', inputId: 'work-result:finished-child' },
    };
    gateway.observations.set('a1', {
      assignmentId: 'a1',
      state: 'interrupted',
      events: [],
      work: [work],
      observedAt: timestamp,
      report: {
        assignmentId: 'a1',
        epoch: 1,
        outcome: 'interrupted',
        text: 'Parent process restarted',
        artifacts: [],
      },
    });
    await service.poll();
    expect(service.getExecution('a1').state).toBe('interrupted');
    expect(await service.hasUnsettledEffects('a1')).toBe(false);
    const resumed = await service.start({ ...spec('a2', 2), recovery: { ...recovery, work: [work] } });
    expect(resumed.state).toBe('running');
    expect(resumed.spec.recovery?.work?.[0].resultWake?.stage).toBe('pending');
    expect(service.listWork('task')[0].resultWake?.stage).toBe('pending');
  });

  it('controls only an owned managed work and keeps unknown stop acknowledgments unconfirmed', async () => {
    const { service, gateway } = setup();
    await service.start(spec());
    const work: WorkerWorkRecord = {
      id: 'controlled-job',
      kind: 'job',
      state: 'unknown',
      taskId: 'task',
      assignmentId: 'a1',
      epoch: 1,
      updatedAt: timestamp,
    };
    service.recordWork('a1', work);
    (gateway as WorkerGateway).controlWork = async (assignmentId, _placement, control) => ({
      commandId: `control:${control.action}`,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_assignment',
      work:
        control.action === 'reconcile'
          ? {
              ...work,
              state: 'completed',
              result: { text: 'Owner verified the actual outcome' },
              resultWake: { stage: 'pending', inputId: 'work-result:controlled-job' },
            }
          : work,
    });
    expect((await service.controlWork('a1', { workId: work.id, action: 'stop' })).stage).toBe('accepted');
    await expect(service.controlWork('a1', { workId: 'another-job', action: 'stop' })).rejects.toThrow(
      /does not belong/,
    );
    await expect(service.controlWork('a1', { workId: work.id, action: 'input' })).rejects.toThrow(/Invalid/);
    const receipt = await service.controlWork('a1', {
      workId: work.id,
      action: 'reconcile',
      disposition: 'completed',
      summary: 'Actually completed',
    });
    expect(receipt.stage).toBe('confirmed');
    expect(service.listWork('task')[0].state).toBe('completed');
    expect(service.listWork('task')[0].resultWake?.stage).toBe('pending');
    expect(await service.hasUnsettledEffects('a1')).toBe(false);
  });

  it('can reattach an explicitly handed-off unread result without changing a real read back to pending', async () => {
    const { service } = setup();
    await service.start(spec());
    const work: WorkerWorkRecord = {
      id: 'reattached-child',
      kind: 'subagent',
      state: 'completed',
      attachment: 'handed_off',
      taskId: 'task',
      assignmentId: 'a1',
      epoch: 1,
      updatedAt: timestamp,
      result: { text: 'Child answer' },
      resultWake: { stage: 'withdrawn', inputId: 'work-result:reattached-child' },
    };
    service.recordWork('a1', work);
    const reattached = {
      ...work,
      attachment: 'attached' as const,
      resultWake: { ...work.resultWake!, stage: 'pending' as const, generation: 1 },
    };
    service.recordWork('a1', reattached);
    expect(service.listWork('task')[0].resultWake?.stage).toBe('pending');
    service.recordWork('a1', {
      ...reattached,
      resultWake: { ...reattached.resultWake, stage: 'read', nativeMessageId: 'read-result' },
    });
    service.recordWork('a1', reattached);
    expect(service.listWork('task')[0].resultWake?.stage).toBe('read');
    expect(() => service.recordWork('a1', { ...work, result: { text: 'Different result' } })).toThrow(
      /result conflicts/,
    );
  });

  it('retries a work wake in a new generation without reusing stale native-message proof or erasing prior facts', async () => {
    const { service, facts } = setup();
    await service.start(spec());
    const work: WorkerWorkRecord = {
      id: 'wake-retry',
      taskId: 'task',
      assignmentId: 'a1',
      epoch: 1,
      kind: 'subagent',
      state: 'completed',
      updatedAt: timestamp,
      result: { text: 'Answer' },
      resultWake: {
        stage: 'read',
        generation: 0,
        inputId: 'work-result:wake-retry',
        nativeMessageId: 'old-session-message',
      },
    };
    service.recordWork('a1', work);
    service.recordWork('a1', { ...work, resultWake: { ...work.resultWake!, stage: 'pending' } });
    expect(service.listWork('task')[0].resultWake?.stage).toBe('read');
    expect(() =>
      service.recordWork('a1', {
        ...work,
        resultWake: { ...work.resultWake!, nativeMessageId: 'forged-same-generation' },
      }),
    ).toThrow(/native message/);
    service.recordWork('a1', {
      ...work,
      resultWake: { stage: 'pending', generation: 1, inputId: work.resultWake!.inputId },
    });
    expect(service.listWork('task')[0].resultWake).toEqual({
      stage: 'pending',
      generation: 1,
      inputId: 'work-result:wake-retry',
    });
    service.recordWork('a1', {
      ...work,
      resultWake: {
        stage: 'read',
        generation: 1,
        inputId: work.resultWake!.inputId,
        nativeMessageId: 'new-session-message',
      },
    });
    service.recordWork('a1', work);
    expect(service.listWork('task')[0].resultWake?.nativeMessageId).toBe('new-session-message');
    expect(facts.some((fact) => fact.work?.resultWake?.nativeMessageId === 'old-session-message')).toBe(true);
    expect(
      facts.some(
        (fact) => fact.work?.resultWake?.generation === 1 && fact.work.resultWake.stage === 'pending',
      ),
    ).toBe(true);
  });

  it('uses a real current-Session recovery receipt to unblock a terminal old work without forging its old wake', async () => {
    const { service, gateway } = setup();
    await service.start(spec());
    const work: WorkerWorkRecord = {
      id: 'cross-node-result',
      taskId: 'task',
      assignmentId: 'a1',
      epoch: 1,
      kind: 'subagent',
      state: 'completed',
      updatedAt: timestamp,
      deliveryId: 'work-result:cross-node-result',
      result: { text: 'Verified old child answer' },
      resultWake: { stage: 'pending', inputId: 'work-result:cross-node-result' },
    };
    gateway.observations.set('a1', {
      assignmentId: 'a1',
      state: 'interrupted',
      events: [],
      observedAt: timestamp,
      work: [work],
    });
    await service.poll();
    const next = await service.start({ ...spec('a2', 2, 'pc'), recovery: { ...recovery, work: [work] } });
    const report = {
      assignmentId: 'a2',
      epoch: 2,
      outcome: 'result' as const,
      text: 'Integrated recovered child output',
      artifacts: [],
    };
    const observation: WorkerObservation = {
      assignmentId: 'a2',
      state: 'result',
      events: [],
      observedAt: timestamp,
      report,
    };
    service.applyObservation('a2', observation);
    expect(service.getExecution('a2').report).toBeUndefined();
    const receipt: InputConsumptionReceipt = {
      id: 'recovery-native-receipt',
      inputId: work.deliveryId!,
      taskId: 'task',
      assignmentId: 'a2',
      epoch: 2,
      stage: 'read',
      at: timestamp,
      session: next.session,
      nativeMessageId: 'new-device-message',
      nativeEntryId: 'new-device-entry',
      evidence: 'native_history',
    };
    service.applyObservation('a2', { ...observation, inputs: [{ ...receipt, stage: 'queued' }] });
    expect(service.getExecution('a2').report).toBeUndefined();
    service.applyObservation('a2', { ...observation, inputs: [receipt] });
    expect(service.getExecution('a2').report?.text).toBe(report.text);
    expect(service.workResultReceipt('a2', work.id)?.session?.nodeId).toBe('pc');
    expect(service.getExecution('a1').work?.[0].resultWake?.stage).toBe('pending');
    service.recordWork('a2', {
      ...work,
      id: 'unreconciled',
      assignmentId: 'a2',
      epoch: 2,
      state: 'unknown',
      deliveryId: work.deliveryId,
    });
    expect(service.workResultReceipt('a2', 'unreconciled')).toBeUndefined();
    expect(await service.hasUnsettledEffects('a2')).toBe(true);
  });

  it('does not observe an error-bearing confirmed work-control receipt as a successful command', async () => {
    const { service, gateway } = setup();
    await service.start(spec());
    const work: WorkerWorkRecord = {
      id: 'control-error',
      kind: 'job',
      state: 'active',
      taskId: 'task',
      assignmentId: 'a1',
      epoch: 1,
      updatedAt: timestamp,
    };
    service.recordWork('a1', work);
    let observations = 0;
    gateway.observe = async (assignmentId) => {
      observations++;
      return gateway.observations.get(assignmentId)!;
    };
    (gateway as WorkerGateway).controlWork = async (assignmentId) => ({
      commandId: 'failed-control',
      assignmentId,
      stage: 'confirmed',
      scope: 'local_assignment',
      error: 'Execution node refused the control',
    });
    await expect(
      service.controlWork('a1', { requestId: 'owner-control-1', workId: work.id, action: 'stop' }),
    ).rejects.toThrow(/control failed/);
    expect(observations).toBe(0);
    expect(service.listWork('task')[0].state).toBe('active');
  });

  it('retires invalidated terminal work delivery without fabricating a read or ignoring unresolved execution', async () => {
    const { service, gateway } = setup();
    await service.start(spec());
    const old: WorkerWorkRecord = {
      id: 'withdrawn-memory-result',
      taskId: 'task',
      assignmentId: 'a1',
      epoch: 1,
      kind: 'subagent',
      state: 'completed',
      updatedAt: timestamp,
      deliveryId: 'work-result:old-private-context',
      result: { text: 'Old private memory, no longer eligible for delivery' },
      resultWake: { stage: 'pending' },
    };
    gateway.observations.set('a1', {
      assignmentId: 'a1',
      state: 'interrupted',
      events: [],
      observedAt: timestamp,
      work: [old],
    });
    await service.poll();
    service.fenceAssignmentContext('a1');
    await service.start({ ...spec('a2', 2), recovery: { ...recovery, work: [] } });
    const unknown = {
      ...old,
      id: 'still-unknown',
      state: 'unknown' as const,
      result: undefined,
      resultWake: undefined,
    };
    service.recordWork('a1', unknown);
    const report = {
      assignmentId: 'a2',
      epoch: 2,
      outcome: 'result' as const,
      text: 'Freshly recomputed answer',
      artifacts: [],
    };
    const observation: WorkerObservation = {
      assignmentId: 'a2',
      state: 'result',
      events: [],
      observedAt: timestamp,
      report,
    };
    service.applyObservation('a2', observation);
    expect(service.getExecution('a2').report).toBeUndefined();
    expect(await service.hasUnsettledEffects('a1')).toBe(true);
    service.recordWork('a1', { ...unknown, state: 'stopped', resultWake: { stage: 'pending' } });
    service.applyObservation('a2', observation);
    expect(service.getExecution('a2').report?.text).toBe('Freshly recomputed answer');
    expect(service.getExecution('a1').work?.find((work) => work.id === old.id)?.resultWake?.stage).toBe(
      'pending',
    );
    expect(service.workResultReceipt('a2', old.id)).toBeUndefined();
  });
});
