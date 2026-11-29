import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { TaskService, type TaskRepositories } from '../../src/kernel/tasks/index.js';
import { OperationRunner } from '../../src/kernel/operations/index.js';
import { PolicyService } from '../../src/kernel/policy/index.js';
import { WorkspaceError } from '../../src/kernel/workspaces/index.js';
import { ExecutionService } from '../../src/kernel/execution/service.js';
import type {
  ControlReceipt,
  ExecutionFact,
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
  WorkerPlacement,
  ExecutionInput,
} from '../../src/kernel/execution/contracts.js';
import { ArtifactStore } from '../../src/runtime/adapters/artifacts.js';
import { SourceEvidenceStore } from '../../src/runtime/adapters/sources.js';
import type { FeedbackSignal, FeedbackSink } from '../../src/kernel/shared/feedback.js';
import { FeedbackService } from '../../src/kernel/feedback/index.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import {
  RuntimeExecutionFlow,
  type ExecutionInboxRecord,
  type ExecutionMemory,
  type RuntimeExecutionFlowOptions,
} from '../../src/runtime/flows/execution.js';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
class Gateway implements WorkerGateway {
  starts: AssignmentExecutionSpec[] = [];
  delivered: ExecutionInput[] = [];
  inputFollowup = true;
  observations = new Map<string, WorkerObservation>();
  stage: ControlReceipt['stage'] = 'confirmed';
  effects = false;
  capabilities() {
    return {
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: true,
      learningProposal: true,
      cooperativeStop: true,
      detachable: true,
      inputFollowup: this.inputFollowup,
      inputSteer: true,
      passiveContext: true,
      referenceWake: true,
    };
  }
  async start(spec: AssignmentExecutionSpec): ReturnType<WorkerGateway['start']> {
    this.starts.push(spec);
    const session = spec.session ?? {
      kind: 'native' as const,
      harness: 'pi',
      nodeId: spec.placement.nodeId,
      opaqueRef: `native:${spec.assignmentId}`,
      contextGeneration: 1,
    };
    this.observations.set(spec.assignmentId, {
      assignmentId: spec.assignmentId,
      state: 'running',
      events: [],
      session,
      observedAt: new Date().toISOString(),
    });
    return {
      commandId: spec.assignmentId,
      assignmentId: spec.assignmentId,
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
        observedAt: new Date().toISOString(),
      }
    );
  }
  async requestStop(assignmentId: string) {
    if (this.stage === 'confirmed')
      this.observations.set(assignmentId, { ...this.observations.get(assignmentId)!, state: 'stopped' });
    return {
      commandId: `stop:${assignmentId}`,
      assignmentId,
      stage: this.stage,
      scope: 'remote_assignment' as const,
    };
  }
  async deliverInput(
    assignmentId: string,
    _placement: WorkerPlacement,
    input: ExecutionInput,
  ): ReturnType<WorkerGateway['deliverInput']> {
    this.delivered.push(structuredClone(input));
    return {
      commandId: input.id,
      assignmentId,
      stage: 'delivered' as const,
      scope: 'local_assignment' as const,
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
it('publishes management-report delays separately from the actual successful execution and resolves them after reporting', async () => {
  const signals: FeedbackSignal[] = [];
  const resolveNotice = vi.fn();
  const f = await setup(undefined, {
    report: (signal) => {
      signals.push(signal);
    },
    resolve: resolveNotice,
  });
  const run = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
  const observation = f.gateway.observations.get(run.id)!;
  const event = {
    id: 'report-pending',
    assignmentId: run.id,
    epoch: run.epoch,
    at: f.clock.now(),
    type: 'progress' as const,
    text: 'sensitive internal diagnostics',
    runtimeNotice: { code: 'NATIVE_REPORT_PENDING' as const, state: 'retrying' as const },
  };
  observation.events.push(event);
  await f.execution.poll();
  await f.flow.processFacts();
  expect(signals.find((s) => s.code === 'NATIVE_REPORT_PENDING')).toMatchObject({
    state: 'retrying',
    taskId: f.task.id,
    assignmentId: run.id,
  });
  expect(JSON.stringify(signals)).not.toContain('sensitive internal diagnostics');
  expect(f.tasks.get(f.task.id).status).not.toBe('failed');
  observation.events.push({
    ...event,
    id: 'report-recovered',
    runtimeNotice: { code: 'NATIVE_REPORT_PENDING', state: 'resolved' },
  });
  await f.execution.poll();
  await f.flow.processFacts();
  expect(resolveNotice).toHaveBeenCalledWith(`assignment:${run.id}:native-report`, expect.any(String));
});
async function setup(
  memory?: ExecutionMemory,
  feedback?: FeedbackSink,
  workspaces: Pick<
    RuntimeExecutionFlowOptions,
    'workspaceForTask' | 'workspaceHandoff' | 'workspaceCanStart'
  > = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'x-agent-execution-flow-'));
  const db = new KernelDatabase(join(directory, 'host.sqlite'));
  cleanups.push(async () => {
    db.close();
    if (
      resolve(directory).startsWith(resolve(tmpdir()) + '\\x-agent-execution-flow-') ||
      resolve(directory).startsWith(resolve(tmpdir()) + '/x-agent-execution-flow-')
    )
      await rm(directory, { recursive: true, force: true });
  });
  let seq = 0;
  let time = Date.parse('2026-11-11T00:00:00Z');
  const ids = { next: () => `id-${++seq}` };
  const clock = { now: () => new Date(time).toISOString() };
  const identity = { agentId: 'x1', ownerId: 'owner' };
  const durableFeedback = new FeedbackService({
    incidents: db.repository('feedback_incidents'),
    notices: db.repository('feedback_notices'),
    uow: db,
    clock,
    ids,
  });
  feedback ??= durableFeedback;
  const operations = new OperationRunner({ operations: db.repository('operations'), uow: db, clock, ids });
  const artifacts = new ArtifactStore(join(directory, 'artifacts'), db.repository('artifacts'), ids);
  const sources = new SourceEvidenceStore(db.repository('source_evidence'));
  const repos: TaskRepositories = {
    tasks: db.repository('tasks'),
    inputs: db.repository('inputs'),
    assignments: db.repository('assignments'),
    decisions: db.repository('decisions'),
    followups: db.repository('followups'),
    dependencies: db.repository('dependencies'),
    assessments: db.repository('acceptances'),
    reports: db.repository('reports'),
  };
  const tasks = new TaskService({
    feedback,
    repos,
    uow: db,
    clock,
    ids,
    identity,
    operations,
    policy: new PolicyService({ identity, rules: db.repository('policies'), clock }),
  });
  const events = db.repository<ExecutionInboxRecord>('runtime_events');
  const gateway = new Gateway();
  const execution = new ExecutionService({
    feedback,
    executions: db.assignmentExecutions(),
    sessions: db.repository('sessions'),
    nodes: db.repository('nodes'),
    uow: db,
    clock,
    ids,
    gateway,
    onFact: (fact) => events.save({ id: fact.id, fact, state: 'pending' }),
  });
  const config = runtimeConfig({
    X_AGENT_TOKEN: 'execution-flow-token-123',
    X_AGENT_NEXT_DATA_DIR: directory,
  });
  for (const nodeId of ['host', 'pc'])
    execution.registerNode({
      id: nodeId,
      roles: ['harness', 'tools'],
      harnesses: ['pi'],
      harnessCapabilities: { pi: gateway.capabilities() },
      agentProfiles: [{ harness: 'pi', id: 'default', revision: '1' }],
      resources: ['input', 'artifacts'],
      bootId: 'boot',
      lastSeenAt: clock.now(),
    });
  const flow = new RuntimeExecutionFlow({
    ...workspaces,
    feedback,
    tasks,
    execution,
    memory: memory ?? { initialRecall: async () => [] },
    artifacts,
    sources,
    uow: db,
    events,
    operations,
    config,
  });
  const task = tasks.create({
    principal: { id: 'owner', kind: 'owner', verified: true },
    informationId: 'request-1',
    threadId: 'thread',
    text: 'Write a summary based on source facts',
    criteria: [
      {
        id: 'criterion',
        kind: 'artifact',
        required: true,
        description: 'A summary document based on the source',
      },
    ],
    authorization: {
      id: 'scope',
      revision: 1,
      actorId: 'owner',
      readScopes: ['files:inbox'],
      writeScopes: ['artifacts'],
      allowedPeers: [],
      allowedAudience: [],
      allowedNodes: ['host', 'pc'],
      allowMemory: true,
      allowExternal: false,
      allowRetention: true,
    },
  });
  return {
    db,
    tasks,
    execution,
    flow,
    gateway,
    events,
    artifacts,
    sources,
    task,
    clock,
    advance: (ms: number) => {
      time += ms;
    },
    repos,
    feedback: durableFeedback,
  };
}
function feedbackFixture() {
  const reports: FeedbackSignal[] = [],
    resolutions: Array<{ key: string; message?: string }> = [];
  const sink: FeedbackSink = {
    report: (signal) => {
      reports.push(structuredClone(signal));
    },
    resolve: (key, message) => {
      resolutions.push({ key, message });
    },
  };
  return { reports, resolutions, sink };
}

it.each([false, true])('carries the retained Session memory history into the next dispatch (received: %s)', async (received) => {
  const f = await setup();
  const first = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
  expect(first.spec.sessionHasMemory).toBeUndefined();
  if (received) f.execution.noteMemoryDelivery(first.id, [{ id: 'preference', version: 1 }]);
  f.advance(1000);
  const next = f.tasks.assign(f.task.id);
  const resumed = (await f.flow.start(f.task.id, next.id))!;
  expect(resumed.spec.session).toEqual(first.session);
  expect(resumed.spec.memory).toEqual([]);
  expect(resumed.spec.sessionHasMemory).toBe(received);
});

it('continues with new collaborator material once in the original Session without a recovery brief', async () => {
  const f = await setup();
  const owner = { id: 'owner', kind: 'owner' as const, verified: true };
  const first = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
  await f.flow.processFacts();
  const task = f.tasks.get(f.task.id);
  f.gateway.observations.set(first.id, { ...(await f.gateway.observe(first.id)), state: 'paused' });
  f.tasks.reportIssue({
    taskId: task.id,
    assignmentId: first.id,
    kind: 'needs_input',
    question: 'Wait for the colleague calculation.',
    workerIssue: { id: 'finance-material', origin: 'worker_material', blocking: true },
    settled: true,
  });
  const dependency = f.tasks.delegateRequest(task.id, owner, {
    peerId: 'finance',
    goal: 'Check the supplied revenue and cost.',
    required: true,
  });
  f.advance(1000);
  const result = 'Verified finance receipt COLLAB-RECEIPT-71: profit is 28.';
  await f.tasks.receiveDependency(dependency.id, 'finance', { kind: 'result', text: result });
  const next = f.tasks.get(task.id);
  const material = f.tasks.inputs(task.id).find((input) => input.dependencyResult)!;
  expect(next.currentAssignmentId).toBe(first.id);
  await f.flow.input(next.id, material.id, first.id);
  const resumed = f.execution.getExecution(first.id);
  expect(resumed.spec.recovery).toBeUndefined();
  expect(f.tasks.dependencies(task.id)).toContainEqual(
    expect.objectContaining({
      id: dependency.id,
      state: 'result_received',
    }),
  );
  expect(f.gateway.delivered.filter((input) => input.id === material.id)).toEqual([
    expect.objectContaining({ text: material.text, role: 'work' }),
  ]);
  expect(material.text).toContain(result);
  expect(resumed.session?.opaqueRef).toBe(first.session?.opaqueRef);
  expect(f.gateway.starts).toHaveLength(1);
});

it('distinguishes finished work, retained reads, uncertain delivery and new material on warm continuation', async () => {
  const f = await setup();
  const taskId = f.task.id;
  const owner = { id: 'owner', kind: 'owner' as const, verified: true };
  const reference = f.tasks.addInput(taskId, owner, 'old-source', 'Background only', { role: 'reference' });
  const unfinished = f.tasks.addInput(taskId, owner, 'unfinished', 'Continue working on this');
  const first = (await f.flow.start(taskId, f.task.currentAssignmentId!))!;
  f.tasks.reportInputDisposition({
    taskId,
    assignmentId: first.id,
    epoch: first.epoch,
    routeRevision: 1,
    inputId: first.spec.inputs[0]!.id,
    disposition: 'handled',
  });
  for (const input of [reference, unfinished]) {
    f.execution.recordInputReceipt(first.id, {
      id: 'read-' + input.id,
      taskId,
      inputId: input.id,
      assignmentId: first.id,
      epoch: first.epoch,
      stage: 'read',
      session: first.session,
      nativeMessageId: input.id,
      nativeEntryId: 'entry-' + input.id,
      at: f.clock.now(),
      evidence: 'native_history',
    });
  }
  const uncertain = f.tasks.addInput(taskId, owner, 'uncertain', 'Possibly sent just before disconnect');
  f.tasks.markInputDelivery(uncertain.id, first.id, 'unconfirmed');
  const fresh = f.tasks.addInput(taskId, owner, 'new-source', 'New background', { role: 'reference' });
  f.advance(1000);
  const next = f.tasks.assign(taskId);
  const resumed = (await f.flow.start(taskId, next.id))!;
  expect(resumed.spec.session).toEqual(first.session);
  expect(resumed.spec.recovery).toBeUndefined();
  expect(resumed.spec.inputs.map((input) => input.id)).toEqual([unfinished.id, uncertain.id, fresh.id]);
  expect(resumed.spec.retainedReads).toMatchObject([{ inputId: unfinished.id, assignmentId: first.id }]);
  expect(resumed.spec.inputs.find((input) => input.id === uncertain.id)?.previousDelivery).toMatchObject({
    assignmentId: first.id,
  });
  expect(resumed.spec.inputs.find((input) => input.id === fresh.id)?.previousDelivery).toBeUndefined();
  expect(f.execution.getExecution(next.id).inputs ?? []).toEqual([]);
});
describe('trusted material question facts through D and T', () => {
  function confirmationFile(taskId: string, assignmentId: string) {
    return {
      id: 'confirmed-code',
      taskId,
      assignmentId,
      name: 'confirmation.txt',
      mediaType: 'text/plain',
      text: 'The confirmed code is READY.',
    };
  }

  it('keeps a progress question nonblocking and completes it with one normal result', async () => {
    const f = await setup();
    const run = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
    await f.flow.processFacts();
    const issue = {
      id: 'material-code',
      kind: 'needs_input' as const,
      question: 'Which code?',
      sourceRefs: [],
      origin: 'worker_material' as const,
      blocking: false,
    };
    f.gateway.observations.set(run.id, {
      ...(await f.gateway.observe(run.id)),
      events: [
        {
          id: 'ask-progress',
          assignmentId: run.id,
          epoch: run.epoch,
          at: f.clock.now(),
          type: 'needs_input',
          issue,
        },
      ],
    });
    await f.execution.poll();
    await f.flow.processFacts();
    const question = f.tasks.decisions(f.task.id)[0]!;
    expect(question.workerIssue).toMatchObject({ id: issue.id, origin: 'worker_material', blocking: false });
    expect(f.tasks.get(f.task.id).status).toBe('running');
    f.gateway.observations.set(run.id, {
      ...(await f.gateway.observe(run.id)),
      state: 'result',
      report: {
        assignmentId: run.id,
        epoch: run.epoch,
        outcome: 'result',
        text: 'The confirmed code is READY.',
        artifacts: [confirmationFile(f.task.id, run.id)],
        handledInputIds: run.spec.inputs
          .filter((input) => input.role !== 'reference')
          .map((input) => input.id),
      },
    });
    await f.execution.poll();
    await f.flow.processFacts();
    expect(f.tasks.get(f.task.id).status).toBe('completed');
    expect(f.tasks.decisions(f.task.id)).toHaveLength(1);
    expect(f.tasks.decisions(f.task.id)[0]).toMatchObject({
      status: 'resolved',
      workerIssue: { resolvedByReportId: expect.any(String) },
    });
    expect(f.execution.listExecutions(f.task.id)).toHaveLength(1);
  });

  it('upgrades a nonblocking event at the paused boundary and resumes from an ordinary message', async () => {
    const f = await setup();
    const first = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
    await f.flow.processFacts();
    const issue = {
      id: 'material-code',
      kind: 'needs_input' as const,
      question: 'Which code?',
      sourceRefs: [],
      origin: 'worker_material' as const,
      blocking: false,
    };
    f.gateway.observations.set(first.id, {
      ...(await f.gateway.observe(first.id)),
      events: [
        {
          id: 'ask-progress',
          assignmentId: first.id,
          epoch: first.epoch,
          at: f.clock.now(),
          type: 'needs_input',
          issue,
        },
      ],
    });
    await f.execution.poll();
    await f.flow.processFacts();
    const questionId = f.tasks.decisions(f.task.id)[0]!.id;
    f.gateway.observations.set(first.id, {
      ...(await f.gateway.observe(first.id)),
      state: 'paused',
      report: {
        assignmentId: first.id,
        epoch: first.epoch,
        outcome: 'paused',
        text: issue.question,
        artifacts: [],
        issue: { ...issue, blocking: true },
      },
    });
    await f.execution.poll();
    await f.flow.processFacts();
    expect(f.tasks.get(f.task.id).status).toBe('waiting_input');
    expect(f.tasks.decisions(f.task.id)).toHaveLength(1);
    expect(f.tasks.decisions(f.task.id)[0]).toMatchObject({
      id: questionId,
      workerIssue: { blocking: true },
    });
    f.advance(1000);
    f.tasks.addInput(
      f.task.id,
      { id: 'owner', kind: 'owner', verified: true },
      'ordinary-answer',
      'The code is READY.',
    );
    const task = f.tasks.get(f.task.id);
    const resumed = (await f.flow.start(task.id, task.currentAssignmentId!))!;
    await f.flow.processFacts();
    expect(resumed.session?.opaqueRef).toBe(first.session?.opaqueRef);
    f.gateway.observations.set(resumed.id, {
      ...(await f.gateway.observe(resumed.id)),
      state: 'result',
      report: {
        assignmentId: resumed.id,
        epoch: resumed.epoch,
        outcome: 'result',
        text: 'Code READY is confirmed.',
        artifacts: [confirmationFile(task.id, resumed.id)],
        handledInputIds: resumed.spec.inputs
          .filter((input) => input.role !== 'reference')
          .map((input) => input.id),
      },
    });
    await f.execution.poll();
    await f.flow.processFacts();
    expect(f.tasks.get(task.id).status).toBe('completed');
    expect(f.tasks.decisions(task.id)[0]).toMatchObject({ id: questionId, status: 'resolved' });
    expect(f.execution.listExecutions(task.id)).toHaveLength(2);
  });

  it('resumes the original Session when a queued owner answer outlives the Assignment entering its material wait', async () => {
    const f = await setup();
    const first = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
    await f.flow.processFacts();
    const issue = {
      id: 'queued-material-code',
      kind: 'needs_input' as const,
      question: 'Which code?',
      sourceRefs: [],
      origin: 'worker_material' as const,
      blocking: false,
    };
    f.gateway.observations.set(first.id, {
      ...(await f.gateway.observe(first.id)),
      events: [
        {
          id: 'queued-question-progress',
          assignmentId: first.id,
          epoch: first.epoch,
          at: f.clock.now(),
          type: 'needs_input',
          issue,
        },
      ],
    });
    await f.execution.poll();
    await f.flow.processFacts();
    const question = f.tasks.decisions(f.task.id)[0]!;
    f.advance(1000);
    const answer = f.tasks.addInput(
      f.task.id,
      { id: 'owner', kind: 'owner', verified: true },
      'answer-before-pause',
      'The code is READY.',
    );
    expect(f.tasks.get(f.task.id).currentAssignmentId).toBe(first.id);
    expect(first.spec.inputs.some((input) => input.id === answer.id)).toBe(false);
    f.gateway.observations.set(first.id, {
      ...(await f.gateway.observe(first.id)),
      state: 'paused',
      report: {
        assignmentId: first.id,
        epoch: first.epoch,
        outcome: 'paused',
        text: issue.question,
        artifacts: [],
        issue: { ...issue, blocking: true },
      },
    });
    await f.execution.poll();
    await f.flow.processFacts();
    expect(f.tasks.get(f.task.id).status).toBe('waiting_input');
    expect(f.tasks.assignments(f.task.id)).toHaveLength(1);
    await f.flow.input(f.task.id, answer.id, first.id);
    const continued = f.tasks.get(f.task.id);
    expect(continued.status).toBe('queued');
    expect(continued.currentAssignmentId).not.toBe(first.id);
    expect(f.tasks.decisions(f.task.id).find((item) => item.id === question.id)?.status).toBe('pending');
    const resumed = (await f.flow.start(continued.id, continued.currentAssignmentId!))!;
    await f.flow.processFacts();
    expect(resumed.session?.opaqueRef).toBe(first.session?.opaqueRef);
    expect(resumed.spec.inputs.some((input) => input.id === answer.id)).toBe(true);
    expect(f.gateway.delivered).toEqual([]);
    f.gateway.observations.set(resumed.id, {
      ...(await f.gateway.observe(resumed.id)),
      state: 'result',
      report: {
        assignmentId: resumed.id,
        epoch: resumed.epoch,
        outcome: 'result',
        text: 'The code READY is confirmed.',
        artifacts: [confirmationFile(f.task.id, resumed.id)],
        handledInputIds: resumed.spec.inputs
          .filter((input) => input.role !== 'reference')
          .map((input) => input.id),
      },
    });
    await f.execution.poll();
    await f.flow.processFacts();
    expect(f.tasks.get(f.task.id).status).toBe('completed');
    expect(f.tasks.decisions(f.task.id).find((item) => item.id === question.id)?.status).toBe('resolved');
    expect(f.execution.listExecutions(f.task.id)).toHaveLength(2);
  });

  it('retains a card answer when the native inbox has closed before the Assignment is observed settled', async () => {
    const f = await setup();
    const first = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
    await f.flow.processFacts();
    const stop = vi.spyOn(f.gateway, 'requestStop');
    const issue = {
      id: 'closing-inbox-question',
      kind: 'needs_input' as const,
      question: 'Which code?',
      sourceRefs: [],
      origin: 'worker_material' as const,
      blocking: true,
    };
    const question = f.tasks.reportIssue({
      taskId: f.task.id,
      assignmentId: first.id,
      kind: issue.kind,
      question: issue.question,
      workerIssue: { id: issue.id, origin: issue.origin, blocking: issue.blocking },
    });
    f.tasks.resolveDecision(
      question.id,
      { id: 'owner', kind: 'owner', verified: true },
      { approved: true, response: 'The code is READY.' },
    );
    const answer = f.tasks
      .inputs(f.task.id)
      .find((input) => input.informationId === `decision:${question.id}`)!;
    const retained: ControlReceipt = {
      commandId: `input:${answer.id}`,
      assignmentId: first.id,
      stage: 'unsupported',
      scope: 'local_assignment',
      detail: 'Retain input for a new Assignment',
    };
    vi.spyOn(f.gateway, 'deliverInput')
      .mockResolvedValueOnce(retained)
      .mockImplementationOnce(async () => {
        f.gateway.observations.set(first.id, {
          ...(await f.gateway.observe(first.id)),
          state: 'paused',
          report: {
            assignmentId: first.id,
            epoch: first.epoch,
            outcome: 'paused',
            text: issue.question,
            artifacts: [],
            issue,
          },
        });
        return retained;
      });
    await expect(f.flow.input(f.task.id, answer.id, first.id)).rejects.toThrow('Awaiting natural settlement');
    expect(f.tasks.get(f.task.id)).toMatchObject({ status: 'running', currentAssignmentId: first.id });
    expect(f.tasks.assignments(f.task.id)).toHaveLength(1);
    expect(stop).not.toHaveBeenCalled();

    await f.flow.input(f.task.id, answer.id, first.id);
    await f.flow.processFacts();
    const continuation = f.tasks.get(f.task.id);
    expect(continuation.currentAssignmentId).toBe(first.id);
    const resumed = f.execution.getExecution(first.id);
    expect(resumed.session?.opaqueRef).toBe(first.session?.opaqueRef);
    expect(f.gateway.delivered.filter((input) => input.id === answer.id)).toHaveLength(1);
    expect(f.execution.listExecutions(f.task.id)).toHaveLength(1);
    expect(stop).not.toHaveBeenCalled();
    expect(f.tasks.decisions(f.task.id)).toEqual([
      expect.objectContaining({ id: question.id, status: 'resolved' }),
    ]);
  });

  it('accepts a ready after the Session consumes work received after an unobserved material question', async () => {
    const f = await setup();
    const run = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
    await f.flow.processFacts();
    const original = run.spec.inputs[0]!;
    const issue = {
      id: 'question-not-yet-observed',
      kind: 'needs_input' as const,
      question: 'Which code?',
      sourceRefs: [],
      origin: 'worker_material' as const,
      blocking: true,
      afterInputId: original.id,
    };
    const questionAt = f.clock.now();
    f.advance(1000);
    const answer = f.tasks.addInput(
      f.task.id,
      { id: 'owner', kind: 'owner', verified: true },
      'code-received-before-question-observed',
      'The code is READY.',
    );
    await f.flow.input(f.task.id, answer.id, run.id);
    f.gateway.observations.set(run.id, {
      ...(await f.gateway.observe(run.id)),
      state: 'result',
      events: [
        {
          id: 'native-material-question',
          assignmentId: run.id,
          epoch: run.epoch,
          type: 'needs_input',
          at: questionAt,
          issue,
        },
      ],
      report: {
        assignmentId: run.id,
        epoch: run.epoch,
        outcome: 'result',
        text: 'The code READY is confirmed.',
        artifacts: [confirmationFile(f.task.id, run.id)],
        handledInputIds: [original.id, answer.id],
      },
    });
    await f.execution.poll();
    await f.flow.processFacts();
    expect(f.tasks.get(f.task.id).status).toBe('completed');
    expect(f.tasks.decisions(f.task.id)[0]).toMatchObject({
      status: 'resolved',
      workerIssue: { afterInputId: original.id },
    });
    expect(f.execution.listExecutions(f.task.id)).toHaveLength(1);
  });

  it('does not restart the original request merely because its material question paused the Assignment', async () => {
    const f = await setup();
    const first = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
    await f.flow.processFacts();
    f.gateway.observations.set(first.id, {
      ...(await f.gateway.observe(first.id)),
      state: 'paused',
      report: {
        assignmentId: first.id,
        epoch: first.epoch,
        outcome: 'paused',
        text: 'Which code?',
        artifacts: [],
        issue: {
          id: 'still-missing-code',
          kind: 'needs_input',
          question: 'Which code?',
          sourceRefs: [],
          origin: 'worker_material',
          blocking: true,
        },
      },
    });
    await f.execution.poll();
    await f.flow.processFacts();
    await f.flow.input(f.task.id, first.spec.inputs[0]!.id, first.id);
    expect(f.tasks.get(f.task.id).status).toBe('waiting_input');
    expect(f.tasks.assignments(f.task.id)).toHaveLength(1);
    expect(f.execution.listExecutions(f.task.id)).toHaveLength(1);
    expect(f.gateway.starts).toHaveLength(1);
    expect(f.tasks.decisions(f.task.id)[0]?.status).toBe('pending');
  });

  it('delivers a card answer while the original Assignment is still handling a required material question', async () => {
    const f = await setup();
    const first = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
    await f.flow.processFacts();
    const stop = vi.spyOn(f.gateway, 'requestStop');
    const issue = {
      taskId: f.task.id,
      assignmentId: first.id,
      kind: 'needs_input' as const,
      question: 'Which code?',
      workerIssue: { id: 'required-code', origin: 'worker_material' as const, blocking: true },
    };
    const question = f.tasks.reportIssue(issue);
    const owner = { id: 'owner', kind: 'owner' as const, verified: true };
    expect(f.tasks.get(f.task.id).status).toBe('running');
    f.tasks.resolveDecision(question.id, owner, { approved: true, response: 'The code is READY.' });
    const answer = f.tasks
      .inputs(f.task.id)
      .find((input) => input.informationId === `decision:${question.id}`)!;
    await f.flow.input(f.task.id, answer.id, first.id);
    expect(f.tasks.get(f.task.id)).toMatchObject({
      status: 'running',
      currentAssignmentId: first.id,
    });
    expect(f.tasks.decisions(f.task.id).find((item) => item.id === question.id)?.status).toBe('resolved');
    expect(f.gateway.delivered).toEqual([
      expect.objectContaining({ id: answer.id, text: 'The code is READY.' }),
    ]);
    expect(stop).not.toHaveBeenCalled();
    expect(f.gateway.starts).toHaveLength(1);
  });

  it('recovers a known interrupted device execution while retaining its ordinary material question', async () => {
    const f = await setup();
    const first = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
    await f.flow.processFacts();
    const question = f.tasks.reportIssue({
      taskId: f.task.id,
      assignmentId: first.id,
      kind: 'needs_input',
      question: 'Which code?',
      workerIssue: { id: 'device-material-question', origin: 'worker_material', blocking: true },
    });
    f.tasks.executionFact({
      taskId: f.task.id,
      assignmentId: first.id,
      phase: 'waiting_device',
      text: 'Execution device disconnected.',
    });
    f.gateway.observations.set(first.id, { ...(await f.gateway.observe(first.id)), state: 'unknown' });
    await f.flow.recover();
    expect(f.tasks.get(f.task.id).status).toBe('waiting_device');
    expect(f.tasks.assignments(f.task.id)).toHaveLength(1);
    f.gateway.observations.set(first.id, {
      ...(await f.gateway.observe(first.id)),
      state: 'interrupted',
      report: {
        assignmentId: first.id,
        epoch: first.epoch,
        outcome: 'interrupted',
        text: 'Device returned and confirmed the original execution was interrupted.',
        artifacts: [],
      },
    });
    await f.flow.recover();
    const continued = f.tasks.get(f.task.id);
    expect(continued.status).toBe('queued');
    expect(continued.currentAssignmentId).not.toBe(first.id);
    expect(f.tasks.decisions(f.task.id).find((item) => item.id === question.id)?.status).toBe('pending');
    const resumed = (await f.flow.start(continued.id, continued.currentAssignmentId!))!;
    expect(resumed.session?.opaqueRef).toBe(first.session?.opaqueRef);
    expect(f.gateway.starts).toHaveLength(2);
  });

  it.each(['native_ui', 'needs_decision'] as const)(
    'does not let a queued owner message bypass a settled %s boundary',
    async (boundary) => {
      const f = await setup();
      const first = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
      await f.flow.processFacts();
      const beforeAuthorization = structuredClone(f.tasks.get(f.task.id).authorization);
      const answer = f.tasks.addInput(
        f.task.id,
        { id: 'owner', kind: 'owner', verified: true },
        'queued-before-real-boundary',
        'Here are additional financial figures.',
      );
      const issue = {
        id: 'real-boundary',
        kind: boundary === 'native_ui' ? ('needs_input' as const) : ('needs_decision' as const),
        question: 'A real native interaction or approval is required.',
        sourceRefs: [],
        ...(boundary === 'native_ui' ? { origin: 'native_ui' as const } : {}),
        blocking: true,
      };
      f.gateway.observations.set(first.id, {
        ...(await f.gateway.observe(first.id)),
        state: 'paused',
        report: {
          assignmentId: first.id,
          epoch: first.epoch,
          outcome: 'paused',
          text: issue.question,
          artifacts: [],
          issue,
        },
      });
      await f.execution.poll();
      await f.flow.processFacts();
      const waitingStatus = f.tasks.get(f.task.id).status;
      await f.flow.input(f.task.id, answer.id, first.id);
      expect(f.tasks.get(f.task.id).status).toBe(waitingStatus);
      expect(f.tasks.get(f.task.id).authorization).toEqual(beforeAuthorization);
      expect(f.tasks.decisions(f.task.id)[0]?.status).toBe('pending');
      expect(f.tasks.inputs(f.task.id).find((input) => input.id === answer.id)?.disposition).toBe('pending');
      expect(f.tasks.assignments(f.task.id)).toHaveLength(1);
      expect(f.execution.listExecutions(f.task.id)).toHaveLength(1);
      expect(f.gateway.delivered).toEqual([]);
    },
  );
});

describe('deterministic execution feedback independent of model suggestions', () => {
  it('explains repeated fact-application failure once, keeps other work moving and resolves only after application', async () => {
    const f = await setup();
    const run = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
    await f.flow.processFacts();
    const privateError = 'Cannot read https://private.invalid/key-secret C:\\private\\evidence.txt';
    const read = vi.spyOn(f.artifacts, 'bytes').mockRejectedValue(new Error(privateError));
    f.gateway.observations.set(run.id, {
      ...(await f.gateway.observe(run.id)),
      state: 'result',
      report: {
        assignmentId: run.id,
        epoch: run.epoch,
        outcome: 'result',
        handledInputIds: run.spec.inputs
          .filter((input) => input.role !== 'reference')
          .map((input) => input.id),
        text: 'Result awaiting evidence import',
        artifacts: [
          {
            id: 'worker-artifact',
            taskId: f.task.id,
            assignmentId: run.id,
            name: 'summary.md',
            text: 'Actual summary',
            mediaType: 'text/markdown',
          },
        ],
      },
    });
    await f.execution.poll();
    await f.flow.processFacts();
    await f.flow.processFacts();
    const failed = f.events.list().find((record) => record.state === 'pending' && record.fact.report)!;
    expect(failed.error).toBe(privateError);
    expect(f.tasks.get(f.task.id).status).toBe('running');
    expect(f.tasks.decisions(f.task.id)).toEqual([]);
    expect(f.gateway.starts).toHaveLength(1);
    expect(f.feedback.snapshot().notices).toMatchObject([
      {
        key: `execution-fact:${failed.fact.id}`,
        code: 'EXECUTION_FACT_APPLICATION_RETRYING',
        state: 'retrying',
        audience: 'both',
      },
    ]);
    expect(f.feedback.snapshot().incidents[0]?.occurrences).toBe(2);
    expect(JSON.stringify(f.feedback.snapshot())).not.toContain('key-secret');
    expect(JSON.stringify(f.feedback.snapshot())).not.toContain('evidence.txt');

    const other = f.tasks.create({
      principal: { id: 'owner', kind: 'owner', verified: true },
      informationId: 'unrelated-request',
      threadId: 'other-thread',
      text: 'Independent work',
      authorization: f.task.authorization,
    });
    const otherRun = (await f.flow.start(other.id, other.currentAssignmentId!))!;
    f.gateway.observations.set(otherRun.id, {
      ...(await f.gateway.observe(otherRun.id)),
      state: 'result',
      report: {
        assignmentId: otherRun.id,
        epoch: otherRun.epoch,
        outcome: 'result',
        handledInputIds: otherRun.spec.inputs.map((input) => input.id),
        text: 'Independent work complete',
        artifacts: [],
      },
    });
    await f.execution.poll();
    await f.flow.processFacts();
    expect(f.tasks.get(other.id).status).toBe('completed');
    expect(f.feedback.snapshot().notices).toHaveLength(1);
    expect(f.tasks.get(f.task.id).status).toBe('running');

    read.mockRestore();
    await f.flow.processFacts();
    expect(f.tasks.get(f.task.id).status).toBe('completed');
    expect(f.events.get(failed.id)?.state).toBe('processed');
    expect(f.events.get(failed.id)?.error).toBeUndefined();
    expect(f.feedback.snapshot().notices).toMatchObject([
      { state: 'retrying' },
      { key: `execution-fact:${failed.fact.id}`, state: 'resolved' },
    ]);
    expect(f.gateway.starts).toHaveLength(2);
  });

  it('closes an obsolete fact warning as historical without claiming application or reopening work', async () => {
    const f = await setup();
    const run = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
    await f.flow.processFacts();
    f.gateway.observations.set(run.id, {
      ...(await f.gateway.observe(run.id)),
      state: 'result',
      report: {
        assignmentId: run.id,
        epoch: run.epoch,
        outcome: 'result',
        text: 'Unverified old result',
        artifacts: [
          {
            id: 'missing',
            taskId: f.task.id,
            assignmentId: run.id,
            name: 'missing.txt',
            mediaType: 'text/plain',
          },
        ],
      },
    });
    await f.execution.poll();
    await f.flow.processFacts();
    const failed = f.events.list().find((record) => record.state === 'pending')!;
    const next = f.tasks.assign(f.task.id);
    f.events.save({
      id: 'normal-old-fact',
      state: 'pending',
      fact: { ...failed.fact, id: 'normal-old-fact', type: 'execution_started', report: undefined },
    });
    await f.flow.processFacts();
    expect(f.events.get(failed.id)?.state).toBe('processed');
    expect(f.events.get(failed.id)?.error).toBeUndefined();
    expect(f.events.get('normal-old-fact')?.state).toBe('processed');
    expect(f.tasks.get(f.task.id).currentAssignmentId).toBe(next.id);
    expect(f.tasks.get(f.task.id).result).toBeUndefined();
    expect(f.tasks.get(f.task.id).status).not.toBe('completed');
    expect(f.feedback.snapshot().notices).toHaveLength(2);
    expect(f.feedback.snapshot().notices[1]).toMatchObject({ state: 'resolved' });
    expect(f.feedback.snapshot().notices[1]?.message).toContain('保留为历史');
    expect(f.feedback.snapshot().notices[1]?.message).toContain('未据此恢复或完成任务');
    expect(f.gateway.starts).toHaveLength(1);
  });

  it('reports waiting for the selected device with a stable public signal and closes it after actual dispatch', async () => {
    const feedback = feedbackFixture();
    const f = await setup(undefined, feedback.sink);
    f.tasks.bindPlacement(f.task.id, f.task.currentAssignmentId!, 'pc');
    f.advance(20_000);
    f.execution.heartbeat('host', 'hostboot');
    for (let retry = 0; retry < 2; retry++)
      await expect(f.flow.start(f.task.id, f.task.currentAssignmentId!)).rejects.toThrow(
        'authorized execution device',
      );
    expect(feedback.reports).toHaveLength(2);
    expect(feedback.reports[0]).toEqual(feedback.reports[1]);
    expect(feedback.reports[0]).toMatchObject({
      key: `task:${f.task.id}:execution`,
      code: 'EXECUTION_DEVICE_UNAVAILABLE',
      state: 'waiting',
      audience: 'both',
    });
    expect(f.tasks.decisions(f.task.id)).toEqual([]);
    expect(f.gateway.starts).toHaveLength(0);
    expect(feedback.resolutions).toEqual([]);
    f.execution.heartbeat('pc', 'pcboot');
    await f.flow.start(f.task.id, f.task.currentAssignmentId!);
    await f.flow.processFacts();
    expect(f.tasks.get(f.task.id).status).toBe('running');
    expect(feedback.resolutions.some((entry) => entry.key === `task:${f.task.id}:execution`)).toBe(true);
  });

  it('reports Worker failure without leaking the raw exception and resolves after a new authorized run starts', async () => {
    const feedback = feedbackFixture(),
      f = await setup(undefined, feedback.sink);
    const run = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
    await f.flow.processFacts();
    feedback.resolutions.length = 0;
    const privateError = 'provider https://private.invalid/key-secret C:\\private\\record.txt failed';
    f.gateway.observations.set(run.id, {
      ...(await f.gateway.observe(run.id)),
      state: 'failed',
      report: {
        assignmentId: run.id,
        epoch: run.epoch,
        outcome: 'failed',
        text: 'Worker failed',
        artifacts: [],
        error: privateError,
      },
    });
    await f.execution.poll();
    await f.flow.processFacts();
    expect(f.tasks.get(f.task.id).status).toBe('failed');
    expect(f.tasks.get(f.task.id).error).toBe(privateError);
    expect(feedback.reports).toMatchObject([
      { code: 'WORKER_EXECUTION_FAILED', state: 'failed', audience: 'both' },
    ]);
    expect(JSON.stringify(feedback.reports)).not.toContain('key-secret');
    expect(JSON.stringify(feedback.reports)).not.toContain('record.txt');
    f.tasks.addInput(
      f.task.id,
      { id: 'owner', kind: 'owner', verified: true },
      'retry-source',
      'Use the confirmed progress and try again.',
    );
    await f.flow.start(f.task.id, f.tasks.get(f.task.id).currentAssignmentId!);
    await f.flow.processFacts();
    expect(feedback.resolutions.some((entry) => entry.key === `task:${f.task.id}:execution`)).toBe(true);
  });

  it('keeps stop uncertainty visible until the actual stop confirmation, without creating another approval', async () => {
    const feedback = feedbackFixture(),
      f = await setup(undefined, feedback.sink);
    await f.flow.start(f.task.id, f.task.currentAssignmentId!);
    await f.flow.processFacts();
    feedback.resolutions.length = 0;
    f.tasks.requestStop(f.task.id, { id: 'owner', kind: 'owner', verified: true });
    f.gateway.stage = 'accepted';
    await f.flow.stop(f.task.id, f.task.currentAssignmentId!);
    expect(f.tasks.get(f.task.id).status).toBe('cancel_requested');
    expect(feedback.reports.at(-1)).toMatchObject({ code: 'EXECUTION_STOP_UNCONFIRMED', state: 'waiting' });
    expect(feedback.resolutions).toEqual([]);
    expect(f.tasks.decisions(f.task.id)).toEqual([]);
    f.gateway.stage = 'confirmed';
    await f.flow.stop(f.task.id, f.task.currentAssignmentId!);
    expect(f.tasks.get(f.task.id).status).toBe('cancelled');
    expect(feedback.resolutions.some((entry) => entry.key === `task:${f.task.id}:execution`)).toBe(true);
  });

  it('reports an explicit reference delivery refusal but leaves ordinary passive context quiet', async () => {
    const feedback = feedbackFixture(),
      f = await setup(undefined, feedback.sink);
    const owner = { id: 'owner', kind: 'owner' as const, verified: true };
    const passive = f.tasks.addInput(f.task.id, owner, 'passive-ref', 'Reference context', {
      role: 'reference',
    });
    await f.flow.input(f.task.id, passive.id, f.task.currentAssignmentId!);
    expect(feedback.reports).toEqual([]);
    const active = f.tasks.addInput(f.task.id, owner, 'active-ref', 'Please understand this context now', {
      role: 'reference',
      deliveryIntent: { timing: 'followup', wake: true, reason: 'Explicit central wake' },
    });
    await f.flow.input(f.task.id, active.id, f.task.currentAssignmentId!);
    expect(feedback.reports.at(-1)?.code).toBe('REFERENCE_ASSIGNMENT_UNAVAILABLE');
    const run = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
    await f.flow.processFacts();
    f.gateway.inputFollowup = false;
    const refused = f.tasks.addInput(
      f.task.id,
      owner,
      'unsupported-ref',
      'Active reference to current worker',
      {
        role: 'reference',
        deliveryIntent: { timing: 'followup', wake: true, reason: 'Explicit central selection' },
      },
    );
    await f.flow.input(f.task.id, refused.id, run.id);
    expect(feedback.reports.at(-1)).toMatchObject({
      key: `input-delivery:${refused.id}`,
      code: 'INPUT_DELIVERY_UNAVAILABLE',
    });
    expect(f.tasks.decisions(f.task.id)).toEqual([]);
    expect(f.tasks.get(f.task.id).status).toBe('running');
    f.gateway.inputFollowup = true;
    await f.flow.input(f.task.id, refused.id, run.id);
    expect(feedback.resolutions.some((entry) => entry.key === `input-delivery:${refused.id}`)).toBe(true);
    expect(f.gateway.starts).toHaveLength(1);
  });

  it('reports lost observability without rewriting the last real running fact and closes only after an online observation succeeds', async () => {
    const feedback = feedbackFixture(),
      f = await setup(undefined, feedback.sink);
    f.tasks.bindPlacement(f.task.id, f.task.currentAssignmentId!, 'pc');
    const run = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
    await f.flow.processFacts();
    feedback.resolutions.length = 0;
    f.advance(20_000);
    f.execution.heartbeat('host', 'hostboot');
    await f.execution.poll();
    expect(f.execution.getExecution(run.id).state).toBe('running');
    expect(f.tasks.get(f.task.id).status).toBe('running');
    expect(feedback.reports.at(-1)?.code).toBe('EXECUTION_DEVICE_UNREACHABLE');
    expect(feedback.resolutions).toEqual([]);
    f.execution.heartbeat('pc', 'pcboot');
    const observe = f.gateway.observe.bind(f.gateway);
    f.gateway.observe = async () => {
      throw new Error('secret-provider-and-private-path');
    };
    await f.execution.poll();
    expect(feedback.reports.at(-1)?.code).toBe('EXECUTION_OBSERVATION_RETRYING');
    expect(feedback.resolutions).toEqual([]);
    expect(JSON.stringify(feedback.reports)).not.toContain('secret-provider');
    f.gateway.observe = observe;
    await f.execution.poll();
    expect(feedback.resolutions).toMatchObject([{ key: `execution-observation:${run.id}` }]);
    expect(f.execution.getExecution(run.id).state).toBe('running');
    expect(f.gateway.starts).toHaveLength(1);
  });

  it('publishes a sanitized startup retry and does not alarm on a superseded failure report', async () => {
    const feedback = feedbackFixture(),
      f = await setup(
        {
          initialRecall: async () => {
            throw new Error('https://private-provider.invalid/secret');
          },
        },
        feedback.sink,
      );
    await expect(f.flow.start(f.task.id, f.task.currentAssignmentId!)).rejects.toThrow('private-provider');
    expect(feedback.reports).toMatchObject([{ code: 'EXECUTION_START_RETRYING', state: 'retrying' }]);
    expect(JSON.stringify(feedback.reports)).not.toContain('private-provider');
    f.tasks.assign(f.task.id);
    f.tasks.executionFact({
      taskId: f.task.id,
      assignmentId: f.task.currentAssignmentId!,
      phase: 'failed',
      text: 'Late old failure',
    });
    expect(feedback.reports).toHaveLength(1);
    expect(f.tasks.get(f.task.id).status).toBe('queued');
  });

  it('distinguishes a known not-started failure from a running Worker without exposing configuration secrets', async () => {
    const feedback = feedbackFixture(),
      f = await setup(undefined, feedback.sink);
    f.gateway.start = async () => {
      throw Object.assign(new Error('private model profile /secret/path is unavailable'), {
        code: 'NOT_STARTED',
      });
    };
    const run = (await f.flow.start(f.task.id, f.task.currentAssignmentId!))!;
    expect(run.state).toBe('failed');
    expect(f.tasks.get(f.task.id).status).toBe('recoverable');
    expect(feedback.reports.at(-1)).toMatchObject({
      code: 'WORKER_START_FAILED',
      state: 'failed',
      assignmentId: run.id,
    });
    expect(JSON.stringify(feedback.reports)).not.toContain('/secret/path');
    expect(f.tasks.decisions(f.task.id)).toEqual([]);
  });
});

describe('Task / execution / memory application flow', () => {
  it('projects only historical Host requirements wrappers and preserves the source and the original row', async () => {
    const { tasks, flow, gateway, task } = await setup();
    const execution = (await flow.start(task.id, task.currentAssignmentId!))!;
    await flow.processFacts();
    const owner = { id: 'owner', kind: 'owner' as const, verified: true };
    const text =
      'The owner updated the goal or completion requirements: ' +
      JSON.stringify({
        goal: 'Private internal label',
        criteria: [{ id: 'short', description: 'One paragraph', kind: 'content', required: true }],
        response: 'Use the quoted dates.',
      });
    const historical = tasks.addInput(task.id, owner, `requirements:${task.id}:2`, text);
    await flow.input(task.id, historical.id, execution.id);
    const projected = gateway.delivered.find((input) => input.id === historical.id)!;
    expect(projected.informationId).toBe(historical.informationId);
    expect(projected.text).toContain('One paragraph');
    expect(projected.text).toContain('Use the quoted dates.');
    expect(projected.text).not.toContain('Private internal label');
    expect(tasks.inputs(task.id).find((input) => input.id === historical.id)?.text).toBe(text);
    const quoted = tasks.addInput(task.id, owner, 'a-quoted-message', text);
    await flow.input(task.id, quoted.id, execution.id);
    expect(gateway.delivered.find((input) => input.id === quoted.id)?.text).toBe(text);
  });
  it('reliably delivers reference to the current Assignment without work responsibility or a new Assignment', async () => {
    const { tasks, execution, flow, gateway, task } = await setup();
    const run = (await flow.start(task.id, task.currentAssignmentId!))!;
    await flow.processFacts();
    const input = tasks.addInput(
      task.id,
      { id: 'owner', kind: 'owner', verified: true },
      'ref-live',
      'A relevant service restarted',
      {
        role: 'reference',
        deliveryIntent: {
          timing: 'steer',
          wake: true,
          reason: 'Affects the current investigation',
          source: 'router',
        },
      },
    );
    await flow.input(task.id, input.id, run.id);
    expect(gateway.delivered).toEqual([
      expect.objectContaining({ id: input.id, role: 'reference', deliveryIntent: input.deliveryIntent }),
    ]);
    expect(tasks.pendingWork(task.id).map((value) => value.id)).not.toContain(input.id);
    expect(tasks.assignments(task.id)).toHaveLength(1);
    expect(execution.listExecutions(task.id)).toHaveLength(1);
    expect(tasks.get(task.id).status).toBe('running');
  });
  it('retains passive reference and forwards its non-waking intent without inventing native read evidence', async () => {
    const { tasks, flow, gateway, task } = await setup();
    const run = (await flow.start(task.id, task.currentAssignmentId!))!;
    await flow.processFacts();
    const input = tasks.addInput(
      task.id,
      { id: 'owner', kind: 'owner', verified: true },
      'passive',
      'Background only',
      { role: 'reference' },
    );
    await flow.input(task.id, input.id, run.id);
    expect(gateway.delivered[0]).toMatchObject({
      role: 'reference',
      deliveryIntent: { timing: 'passive', wake: false },
    });
    expect(tasks.inputs(task.id).find((value) => value.id === input.id)?.consumptionHistory).toBeUndefined();
    expect(tasks.assignments(task.id)).toHaveLength(1);
  });
  it('does not restart a settled Assignment for late reference, even with an explicit wake intent', async () => {
    const { tasks, execution, flow, gateway, task } = await setup();
    const run = (await flow.start(task.id, task.currentAssignmentId!))!;
    await flow.processFacts();
    const input = tasks.addInput(
      task.id,
      { id: 'owner', kind: 'owner', verified: true },
      'late-ref',
      'Late reference',
      {
        role: 'reference',
        deliveryIntent: { timing: 'followup', wake: true, reason: 'Reconsider if still active' },
      },
    );
    gateway.observations.set(run.id, { ...(await gateway.observe(run.id)), state: 'result' });
    await execution.poll();
    await flow.input(task.id, input.id, run.id);
    expect(gateway.delivered).toEqual([]);
    expect(tasks.assignments(task.id)).toHaveLength(1);
  });
  it('does not let delayed reference delivery bypass cancellation or an unresolved decision', async () => {
    for (const state of ['cancel_requested', 'waiting_decision'] as const) {
      const { tasks, flow, gateway, task, repos } = await setup();
      const run = (await flow.start(task.id, task.currentAssignmentId!))!;
      await flow.processFacts();
      const input = tasks.addInput(
        task.id,
        { id: 'owner', kind: 'owner', verified: true },
        state,
        'Reference',
        { role: 'reference' },
      );
      repos.tasks.save({ ...tasks.get(task.id), status: state });
      await flow.input(task.id, input.id, run.id);
      expect(gateway.delivered).toEqual([]);
      expect(tasks.get(task.id).status).toBe(state);
      expect(tasks.assignments(task.id)).toHaveLength(1);
    }
  });
  it('records unsupported timing without silently using steer or treating delivery as handled work', async () => {
    const { tasks, flow, gateway, task } = await setup();
    const run = (await flow.start(task.id, task.currentAssignmentId!))!;
    await flow.processFacts();
    gateway.inputFollowup = false;
    const input = tasks.addInput(
      task.id,
      { id: 'owner', kind: 'owner', verified: true },
      'unsupported',
      'Then summarize',
    );
    await flow.input(task.id, input.id, run.id);
    expect(gateway.delivered).toEqual([]);
    expect(tasks.get(task.id).status).toBe('waiting_decision');
    const saved = tasks.inputs(task.id).find((value) => value.id === input.id)!;
    expect(saved.disposition).toBe('pending');
    expect(saved.delivery).toBe('unconfirmed');
    expect(saved.deliveryHistory?.at(-1)?.detail).toContain('Unsupported input delivery mode: followup');
  });
  it('asks about a changed native profile before dispatch and keeps a rejected version waiting for its authorized configuration', async () => {
    const { tasks, execution, flow, gateway, task, repos, clock } = await setup();
    repos.tasks.save({
      ...task,
      preferredNodeId: 'host',
      authorization: {
        ...task.authorization,
        nativeAgent: { profileId: 'default', revision: '1', trust: 'trusted-native' },
      },
    });
    execution.heartbeat('host', 'boot', [{ id: 'default', revision: '2' }]);
    await flow.start(task.id, task.currentAssignmentId!);
    const question = tasks.decisions(task.id)[0]!;
    expect(question.requestedScope?.nativeAgent).toMatchObject({ profileId: 'default', revision: '2' });
    expect(tasks.get(task.id).status).toBe('waiting_decision');
    expect(gateway.starts).toHaveLength(0);
    tasks.resolveDecision(question.id, { id: 'owner', kind: 'owner', verified: true }, { approved: false });
    await flow.start(task.id, tasks.get(task.id).currentAssignmentId!);
    expect(tasks.decisions(task.id)).toHaveLength(1);
    expect(tasks.get(task.id).status).toBe('waiting_device');
    execution.heartbeat('host', 'boot', [{ id: 'default', revision: '1' }]);
    const restored = await flow.start(task.id, tasks.get(task.id).currentAssignmentId!);
    expect(restored?.spec.agentProfileRevision).toBe('1');
    expect(gateway.starts).toHaveLength(1);
    expect(execution.online('host')).toBe(true);
    expect(clock.now()).toBeTruthy();
  });
  it('dispatches an independent external Agent without filtering it by the local Pi profile', async () => {
    const { tasks, execution, flow, gateway, task, repos, clock } = await setup();
    repos.tasks.save({
      ...task,
      preferredHarness: 'external',
      preferredNodeId: 'peer:helper',
      authorization: {
        ...task.authorization,
        allowedNodes: ['peer:helper'],
        allowExternal: true,
        allowedPeers: ['helper'],
        nativeAgent: { profileId: 'personal', revision: '9', trust: 'trusted-native' },
      },
    });
    execution.registerNode({
      id: 'peer:helper',
      roles: ['harness'],
      resources: [],
      harnesses: ['external'],
      harnessCapabilities: { external: gateway.capabilities() },
      bootId: 'independent',
      presence: 'independent',
      lastSeenAt: clock.now(),
    });
    const assignment = tasks.assign(task.id, { harness: 'external', nodeId: 'peer:helper' });
    const dispatched = await flow.start(task.id, assignment.id);
    expect(dispatched?.placement).toMatchObject({ nodeId: 'peer:helper', harness: 'external' });
    expect(gateway.starts).toHaveLength(1);
  });
  it.each([undefined, 'native_ui'] as const)(
    'does not reopen a Router-managed %s question when its same-Assignment report arrives after an answer',
    async (origin) => {
      const { tasks, flow, execution, gateway, task } = await setup();
      const run = (await flow.start(task.id, task.currentAssignmentId!))!;
      const question = tasks.reportIssue({
        taskId: task.id,
        assignmentId: run.id,
        kind: 'needs_decision',
        question: 'Continue native extension?',
      });
      tasks.resolveDecision(question.id, { id: 'owner', kind: 'owner', verified: true }, { approved: false });
      const before = tasks.get(task.id);
      gateway.observations.set(run.id, {
        ...(await gateway.observe(run.id)),
        state: 'paused',
        report: {
          assignmentId: run.id,
          epoch: run.epoch,
          outcome: 'paused',
          text: question.question,
          artifacts: [],
          issue: {
            id: question.id,
            kind: 'needs_decision',
            question: question.question,
            sourceRefs: [],
            ...(origin ? { origin } : {}),
          },
        },
      });
      await execution.poll();
      await flow.processFacts();
      expect(tasks.decisions(task.id)).toHaveLength(1);
      expect(tasks.decisions(task.id)[0].status).toBe('rejected');
      expect(tasks.get(task.id).currentAssignmentId).toBe(before.currentAssignmentId);
      const previousInputs = tasks.inputs(task.id).length;
      tasks.recordExecutionReconciliation(
        task.id,
        { id: 'owner', kind: 'owner', verified: true },
        'native-evidence:call',
        'Owner inspected the original action',
      );
      expect(tasks.inputs(task.id)).toHaveLength(previousInputs + 1);
      expect(tasks.get(task.id).status).toBe(before.status);
      expect(tasks.get(task.id).currentAssignmentId).toBe(before.currentAssignmentId);
    },
  );
  it('closes missing information, resumes the same native Session, and independently verifies artifact evidence', async () => {
    const { tasks, execution, flow, gateway, task, events } = await setup();
    const first = await flow.start(task.id, task.currentAssignmentId!);
    expect(first).toBeDefined();
    await flow.processFacts();
    const issue = {
      id: 'question',
      kind: 'needs_input' as const,
      question: 'Please provide the source facts',
      sourceRefs: [],
    };
    gateway.observations.set(first!.id, {
      ...(await gateway.observe(first!.id)),
      state: 'paused',
      events: [
        {
          id: 'issue',
          assignmentId: first!.id,
          epoch: first!.epoch,
          at: new Date().toISOString(),
          type: 'needs_input',
          issue,
        },
      ],
      report: {
        assignmentId: first!.id,
        epoch: first!.epoch,
        outcome: 'paused',
        text: issue.question,
        artifacts: [],
        issue,
      },
    });
    await execution.poll();
    await flow.processFacts();
    expect(tasks.get(task.id).status).toBe('waiting_input');
    expect(tasks.decisions(task.id).filter((d) => d.status === 'pending')).toHaveLength(1);
    tasks.resolveDecision(
      tasks.decisions(task.id)[0]!.id,
      { id: 'owner', kind: 'owner', verified: true },
      { approved: true, response: 'Source facts: revenue is 42, team is 5.' },
    );
    const next = tasks.get(task.id);
    const resumed = await flow.start(task.id, next.currentAssignmentId!);
    expect(resumed!.taskId).toBe(first!.taskId);
    expect(resumed!.spec.session?.opaqueRef).toBe(first!.session?.opaqueRef);
    expect(resumed!.spec.recovery).toBeUndefined();
    expect(resumed!.spec.inputs.filter((i) => i.text.includes('revenue'))).toHaveLength(1);
    gateway.observations.set(resumed!.id, {
      ...(await gateway.observe(resumed!.id)),
      state: 'result',
      report: {
        assignmentId: resumed!.id,
        epoch: resumed!.epoch,
        outcome: 'result',
        handledInputIds: resumed!.spec.inputs
          .filter((input) => input.role !== 'reference')
          .map((input) => input.id),
        text: 'Summary is prepared from the provided facts',
        artifacts: [
          {
            id: 'native-artifact',
            taskId: task.id,
            assignmentId: resumed!.id,
            name: 'summary.md',
            text: 'Revenue: 42. Team: 5.',
            mediaType: 'text/markdown',
          },
        ],
      },
    });
    await execution.poll();
    await flow.processFacts();
    expect(tasks.get(task.id).status).toBe('completed');
    expect(tasks.get(task.id).result?.artifacts).toHaveLength(1);
    expect(events.list().every((event) => event.state === 'processed')).toBe(true);
  });
  it('retains an offline preferred device instead of silently executing on another node', async () => {
    const { tasks, execution, flow, gateway, task, advance } = await setup();
    tasks.bindPlacement(task.id, task.currentAssignmentId!, 'pc');
    advance(20_000);
    execution.heartbeat('host', 'hostboot');
    await expect(flow.start(task.id, task.currentAssignmentId!)).rejects.toThrow(
      'authorized execution device',
    );
    expect(gateway.starts).toHaveLength(0);
    expect(tasks.get(task.id).status).toBe('waiting_device');
    execution.heartbeat('pc', 'pcboot');
    const run = await flow.start(task.id, task.currentAssignmentId!);
    expect(run?.placement.nodeId).toBe('pc');
  });
  it('rechecks recalled versions and grants before Assignment creation', async () => {
    let calls = 0;
    const memory: ExecutionMemory = {
      initialRecall: async () => [
        { id: 'memory', version: ++calls, text: calls === 1 ? 'obsolete' : 'current', sourceRef: 'source' },
      ],
      validateFragments: (fragments) => fragments.every((f) => f.version === 2),
    };
    const { flow, gateway, task } = await setup(memory);
    await flow.start(task.id, task.currentAssignmentId!);
    expect(calls).toBe(2);
    expect(gateway.starts).toHaveLength(1);
    expect(gateway.starts[0]!.memory[0]!.text).toBe('current');
  });
  it('keeps the business Assignment unchanged until migration can confirm the prior execution stopped', async () => {
    const { tasks, execution, flow, gateway, task } = await setup();
    const first = await flow.start(task.id, task.currentAssignmentId!);
    await flow.processFacts();
    gateway.stage = 'accepted';
    const wait = await flow.migrate(task.id, { nodeId: 'pc' });
    await flow.processFacts();
    expect(wait.status).toBe('waiting_confirmation');
    expect(tasks.get(task.id).status).toBe('running');
    expect(tasks.get(task.id).currentAssignmentId).toBe(first!.id);
    expect(gateway.starts).toHaveLength(1);
    gateway.stage = 'confirmed';
    const moved = await flow.migrate(task.id, { nodeId: 'pc' });
    expect(moved.status).toBe('started');
    expect(moved.execution?.taskId).toBe(task.id);
    expect(moved.execution?.epoch).toBe(2);
    expect(moved.execution?.spec.session).toBeUndefined();
    expect(moved.execution?.spec.recovery?.inputs).toEqual(first!.spec.inputs);
    expect(moved.execution?.spec.recovery).not.toHaveProperty('goal');
    expect(execution.listExecutions(task.id)).toHaveLength(2);
  });
  it('dispatches the same Worker only after the original effects settle and the target has verified the workspace', async () => {
    let verified = false;
    const handoff = vi.fn(async () => ({ ready: verified, synchronized: true }));
    const { tasks, execution, flow, gateway, task } = await setup(undefined, undefined, {
      workspaceHandoff: (_prior, _target, checkOnly) =>
        checkOnly ? Promise.resolve({ ready: true, synchronized: true }) : handoff(),
      workspaceForTask: () => ({
        id: 'editorial-project',
        nodeId: verified ? 'pc' : 'host',
        rootPath: verified ? '/replica/editorial' : '/office/editorial',
        access: 'write',
        kind: 'registered',
        reason: '项目',
        sync: { revision: verified ? 3 : 1, epoch: verified ? 2 : 1 },
        replica: verified,
      }),
    });
    const first = (await flow.start(task.id, task.currentAssignmentId!))!;
    await flow.processFacts();
    gateway.effects = true;
    expect((await flow.migrate(task.id, { nodeId: 'pc' })).status).toBe('waiting_confirmation');
    expect(handoff).not.toHaveBeenCalled();
    gateway.effects = false;
    gateway.stage = 'accepted';
    expect((await flow.migrate(task.id, { nodeId: 'pc' })).status).toBe('waiting_confirmation');
    expect(handoff).not.toHaveBeenCalled();
    gateway.stage = 'confirmed';
    expect((await flow.migrate(task.id, { nodeId: 'pc' })).status).toBe('waiting_confirmation');
    expect(tasks.get(task.id).currentAssignmentId).toBe(first.id);
    expect(gateway.starts).toHaveLength(1);
    verified = true;
    await flow.recover();
    const executions = execution.listExecutions(task.id);
    expect(executions).toHaveLength(2);
    expect(executions.find((record) => record.id !== first.id)).toMatchObject({
      taskId: task.id,
      workerId: task.workerId,
      epoch: 2,
      placement: { nodeId: 'pc' },
      spec: {
        workspace: {
          id: 'editorial-project',
          nodeId: 'pc',
          rootPath: '/replica/editorial',
          sync: { revision: 3, epoch: 2 },
        },
      },
    });
  });
  it('keeps the source working while the requested destination is offline and resumes the move after its heartbeat', async () => {
    const { tasks, execution, flow, gateway, advance, task } = await setup();
    const first = (await flow.start(task.id, task.currentAssignmentId!))!;
    await flow.processFacts();
    advance(20000);
    execution.heartbeat('host', 'boot');
    expect((await flow.migrate(task.id, { nodeId: 'pc' })).status).toBe('waiting_device');
    expect(execution.getExecution(first.id)).toMatchObject({
      state: 'running',
      migrationTarget: { nodeId: 'pc' },
    });
    await flow.recover();
    expect(gateway.starts).toHaveLength(1);
    execution.heartbeat('pc', 'boot');
    await flow.recover();
    expect(gateway.starts.map((spec) => spec.placement.nodeId)).toEqual(['host', 'pc']);
    expect(tasks.get(task.id).workerId).toBe(task.workerId);
  });
  it('rejects a paused workspace before stopping the source worker', async () => {
    const { flow, gateway, execution, task } = await setup(undefined, undefined, {
      workspaceHandoff: async () => {
        throw new WorkspaceError('CONFLICT', '请先开启同步');
      },
    });
    const first = (await flow.start(task.id, task.currentAssignmentId!))!;
    const stop = vi.spyOn(gateway, 'requestStop');
    await expect(flow.migrate(task.id, { nodeId: 'pc' })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(stop).not.toHaveBeenCalled();
    expect(execution.getExecution(first.id).migrationTarget).toBeUndefined();
    expect(gateway.starts).toHaveLength(1);
  });
  it('resolves migration feedback only after an accepted remote Assignment actually starts', async () => {
    const { tasks, execution, flow, gateway, task, feedback, clock, events } = await setup();
    const first = (await flow.start(task.id, task.currentAssignmentId!))!;
    await flow.processFacts();
    gateway.stage = 'accepted';
    await flow.migrate(task.id, { nodeId: 'pc' });
    await flow.processFacts();
    const migration = () =>
      feedback.snapshot().incidents.find((item) => item.key === `task:${task.id}:migration`);
    expect(migration()?.state).toBe('waiting');
    expect(tasks.get(task.id).currentAssignmentId).toBe(first.id);
    // Polling the still-running old execution cannot confirm migration or clear its warning.
    await execution.poll();
    await flow.processFacts();
    expect(migration()?.state).toBe('waiting');
    expect(gateway.starts).toHaveLength(1);

    const start = gateway.start.bind(gateway);
    vi.spyOn(gateway, 'start').mockImplementation(async (spec) => {
      const receipt = await start(spec);
      gateway.observations.set(spec.assignmentId, {
        ...gateway.observations.get(spec.assignmentId)!,
        state: 'starting',
      });
      return { ...receipt, stage: 'accepted' };
    });
    gateway.stage = 'confirmed';
    const moved = await flow.migrate(task.id, { nodeId: 'pc' });
    expect(moved.execution?.epoch).toBe(2);
    expect(moved.execution?.state).toBe('starting');
    await flow.processFacts();
    expect(migration()?.state).toBe('waiting');

    const run = moved.execution!;
    events.save({ id: 'historical-queue-acceptance', state: 'pending', fact: {
      id: 'historical-queue-acceptance', type: 'execution_started', taskId: task.id, assignmentId: run.id,
      epoch: run.epoch, at: clock.now(),
    } });
    await flow.processFacts();
    expect(tasks.get(task.id).status).not.toBe('running');
    expect(tasks.inputs(task.id).some(input => input.delivery === 'queued')).toBe(true);
    expect(tasks.reportRecords(task.id).some(report => report.assignmentId === run.id && report.kind === 'started')).toBe(false);
    gateway.observations.set(run.id, {
      ...gateway.observations.get(run.id)!,
      state: 'running',
      events: [
        {
          id: 'remote-started',
          assignmentId: run.id,
          epoch: run.epoch,
          at: clock.now(),
          type: 'started',
        },
      ],
    });
    await execution.poll();
    await flow.processFacts();
    expect(tasks.get(task.id).currentAssignmentId).toBe(run.id);
    expect(tasks.get(task.id).status).toBe('running');
    expect(migration()?.state).toBe('resolved');
  });
  it('retains a failed artifact import as pending and never accepts an unverified result', async () => {
    const { tasks, execution, flow, gateway, task, events, feedback } = await setup();
    const run = (await flow.start(task.id, task.currentAssignmentId!))!;
    await flow.processFacts();
    gateway.observations.set(run.id, {
      ...(await gateway.observe(run.id)),
      state: 'result',
      report: {
        assignmentId: run.id,
        epoch: run.epoch,
        outcome: 'result',
        text: 'Claims success',
        artifacts: [
          {
            id: 'unknown',
            taskId: task.id,
            assignmentId: run.id,
            name: 'summary',
            mediaType: 'text/plain',
            locator: 'C:/arbitrary/untrusted/file',
          },
        ],
      },
    });
    await execution.poll();
    await flow.processFacts();
    expect(tasks.get(task.id).status).toBe('running');
    expect(
      events.list().some((event) => event.state === 'pending' && event.error?.includes('transferred')),
    ).toBe(true);
    expect(feedback.snapshot().notices).toMatchObject([
      { code: 'EXECUTION_FACT_APPLICATION_RETRYING', taskId: task.id, state: 'retrying' },
    ]);
  });
  it('automatically schedules a known interrupted execution but does not duplicate unknown work', async () => {
    const { tasks, execution, flow, gateway, task } = await setup();
    const run = (await flow.start(task.id, task.currentAssignmentId!))!;
    await flow.processFacts();
    gateway.observations.set(run.id, { ...(await gateway.observe(run.id)), state: 'unknown' });
    await execution.poll();
    tasks.needsRecovery(task.id, run.id, 'Disconnected');
    await flow.recover();
    expect(tasks.get(task.id).currentAssignmentId).toBe(run.id);
    expect(gateway.starts).toHaveLength(1);
    gateway.observations.set(run.id, {
      ...(await gateway.observe(run.id)),
      state: 'interrupted',
      report: {
        assignmentId: run.id,
        epoch: run.epoch,
        outcome: 'interrupted',
        text: 'Node process restarted',
        artifacts: [],
      },
    });
    await flow.recover();
    expect(tasks.get(task.id).currentAssignmentId).not.toBe(run.id);
    const next = tasks.get(task.id);
    await flow.start(task.id, next.currentAssignmentId!);
    expect(gateway.starts).toHaveLength(2);
    expect(gateway.starts[1]!.session).toEqual(run.session);
    expect(gateway.starts[1]!.recovery).toBeUndefined();
    expect(gateway.starts[1]!.inputs).toEqual([
      { ...run.spec.inputs[0], previousDelivery: { assignmentId: run.id } },
    ]);
  });
  it('does not reuse a completed external delegation Session for a new Assignment', async () => {
    const { tasks, execution, flow, gateway, task } = await setup();
    const first = (await flow.start(task.id, task.currentAssignmentId!))!;
    gateway.observations.set(first.id, {
      ...(await gateway.observe(first.id)),
      state: 'result',
      session: { ...first.session!, kind: 'external' },
    });
    await execution.poll();
    const next = tasks.assign(task.id);
    await flow.start(task.id, next.id);
    expect(gateway.starts[1]!.session).toBeUndefined();
    expect(gateway.starts[1]!.recovery?.inputs).toEqual(first.spec.inputs);
    expect(gateway.starts[1]!.recovery).not.toHaveProperty('goal');
  });
  it('retains independently captured source bytes and rejects a source from another execution device', async () => {
    const { tasks, execution, flow, gateway, task, events, sources, feedback } = await setup();
    const run = (await flow.start(task.id, task.currentAssignmentId!))!;
    await flow.processFacts();
    const text = 'Actual source: revenue 42';
    const contentHash = createHash('sha256').update(text).digest('hex');
    const report = {
      assignmentId: run.id,
      epoch: run.epoch,
      outcome: 'result' as const,
      handledInputIds: run.spec.inputs.filter((input) => input.role !== 'reference').map((input) => input.id),
      text: 'Based on the actual source, revenue is 42',
      artifacts: [
        {
          id: 'summary',
          taskId: task.id,
          assignmentId: run.id,
          name: 'summary.md',
          text: 'Revenue is 42',
          mediaType: 'text/markdown',
        },
      ],
      sources: [
        { id: 'controlled-read', resource: 'files:input/source.txt', nodeId: 'pc', text, contentHash },
      ],
    };
    gateway.observations.set(run.id, { ...(await gateway.observe(run.id)), state: 'result', report });
    await execution.poll();
    await flow.processFacts();
    expect(tasks.get(task.id).status).toBe('running');
    const pending = events.list().find((e) => e.state === 'pending' && e.fact.report)!;
    expect(pending.error).toContain('file execution scope');
    expect(feedback.snapshot().notices).toMatchObject([
      { key: `execution-fact:${pending.fact.id}`, state: 'retrying' },
    ]);
    events.save({
      ...pending,
      error: undefined,
      fact: { ...pending.fact, report: { ...report, sources: [{ ...report.sources[0]!, nodeId: 'host' }] } },
    });
    await flow.processFacts();
    expect(tasks.get(task.id).status).toBe('completed');
    expect(feedback.snapshot().notices.at(-1)).toMatchObject({
      key: `execution-fact:${pending.fact.id}`,
      state: 'resolved',
    });
    expect(
      sources.read(task.id, tasks.get(task.id).result!.evidenceRefs).map((source) => source.text),
    ).toEqual([text]);
  });
  it('verifies a bounded artifact evidence snapshot against the actual file prefix and its host-generated source description', async () => {
    const { tasks, execution, flow, gateway, task, events, sources, artifacts } = await setup();
    const prefix = '真实记录：春🌱、夏🌞、秋、冬。\n';
    const body = prefix.repeat(3000);
    const attachment = await artifacts.put(task.id, 'prior-assignment', '记录.txt', body);
    const resource = `artifact:${attachment.id}`;
    const suffix = `\n[Evidence snapshot excerpt. Full content was returned by the read tool. Source: ${resource}; full sha256: ${attachment.contentHash}; bytes: ${Buffer.byteLength(body)}.]`;
    const source = (text: string) => ({
      id: 'captured-evidence',
      nodeId: 'host',
      resource,
      text,
      contentHash: createHash('sha256').update(text).digest('hex'),
    });
    const run = (await flow.start(task.id, task.currentAssignmentId!))!;
    await flow.processFacts();
    const report = {
      assignmentId: run.id,
      epoch: run.epoch,
      outcome: 'result' as const,
      handledInputIds: run.spec.inputs.filter((input) => input.role !== 'reference').map((input) => input.id),
      text: 'Verified the historic record.',
      artifacts: [{
        id: 'worker-summary', taskId: task.id, assignmentId: run.id,
        name: 'summary.md', mediaType: 'text/markdown', text: 'A summary of the verified historic record.',
      }],
      sources: [source('虚构记录' + suffix)],
    };
    gateway.observations.set(run.id, { ...(await gateway.observe(run.id)), state: 'result', report });
    await execution.poll();
    await flow.processFacts();
    const pending = events.list().find((record) => record.state === 'pending' && record.fact.report)!;
    expect(pending.error).toContain('canonical content');
    const reapply = async (text: string) => {
      events.save({
        ...pending,
        error: undefined,
        fact: { ...pending.fact, report: { ...report, sources: [source(text)] } },
      });
      await flow.processFacts();
    };
    for (const fake of [
      prefix + suffix.replace(attachment.contentHash, '0'.repeat(64)),
      prefix + suffix.replace(String(Buffer.byteLength(body)), '99'),
      prefix + suffix.replace(resource, 'artifact:unrelated'),
      suffix,
      body + suffix,
    ]) {
      await reapply(fake);
      expect(events.get(pending.id)?.error).toContain('canonical content');
      expect(tasks.get(task.id).status).toBe('running');
    }
    const valid = prefix.repeat(100) + suffix;
    await reapply(valid);
    expect(events.get(pending.id)?.state).toBe('processed');
    expect(tasks.get(task.id).status).toBe('completed');
    expect(sources.read(task.id, tasks.get(task.id).result!.evidenceRefs)[0]!.text).toBe(valid);
  });
  it('uses a canonical prior-run artifact as independently verified source material after recovery', async () => {
    const { tasks, execution, flow, gateway, task, events, sources, artifacts } = await setup();
    const prior = await artifacts.put(task.id, 'previous-run', 'draft.md', 'Actual prior draft: revenue 42');
    const run = (await flow.start(task.id, task.currentAssignmentId!))!;
    await flow.processFacts();
    const source = {
      id: 'artifact-read',
      resource: `artifact:${prior.id}`,
      nodeId: 'host',
      text: 'Forged old draft',
      contentHash: createHash('sha256').update('Forged old draft').digest('hex'),
    };
    const report = {
      assignmentId: run.id,
      epoch: run.epoch,
      outcome: 'result' as const,
      handledInputIds: run.spec.inputs.filter((input) => input.role !== 'reference').map((input) => input.id),
      text: 'Revision from prior artifact',
      artifacts: [
        {
          id: 'revised',
          taskId: task.id,
          assignmentId: run.id,
          name: 'revised.md',
          mediaType: 'text/markdown',
          text: 'Revenue 42 summary',
        },
      ],
      sources: [source],
    };
    gateway.observations.set(run.id, { ...(await gateway.observe(run.id)), state: 'result', report });
    await execution.poll();
    await flow.processFacts();
    const pending = events.list().find((record) => record.state === 'pending' && record.fact.report)!;
    expect(pending.error).toContain('canonical content');
    expect(tasks.get(task.id).status).toBe('running');
    events.save({
      ...pending,
      error: undefined,
      fact: {
        ...pending.fact,
        report: {
          ...report,
          sources: [{ ...source, text: await artifacts.text(prior.id), contentHash: prior.contentHash }],
        },
      },
    });
    await flow.processFacts();
    expect(tasks.get(task.id).status).toBe('completed');
    expect(sources.read(task.id, tasks.get(task.id).result!.evidenceRefs)[0]!.text).toBe(
      'Actual prior draft: revenue 42',
    );
  });
});
