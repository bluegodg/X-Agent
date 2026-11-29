import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CoordinatorDriver } from '../../src/kernel/coordinator/index.js';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import type { Task } from '../../src/kernel/tasks/index.js';
import type {
  AssignmentExecutionSpec,
  WorkerBridge,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/index.js';

const runtimes: Awaited<ReturnType<typeof createRuntime>>[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.api.close();
});

async function fixture(coordinatorDriver?: CoordinatorDriver, requester: 'owner' | 'contact' = 'owner') {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-native-runtime-'));
  let bridge!: WorkerBridge;
  const specs: AssignmentExecutionSpec[] = [];
  const observations = new Map<string, WorkerObservation>();
  const gateway: WorkerGateway = {
    capabilities: () => ({
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: true,
      learningProposal: true,
      cooperativeStop: true,
      detachable: true,
    }),
    start: async (spec) => {
      specs.push(spec);
      const session = {
        kind: 'native' as const,
        harness: 'pi',
        nodeId: 'host',
        opaqueRef: 'session:runtime-ui',
        contextGeneration: 1,
      };
      observations.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'running',
        events: [],
        observedAt: new Date().toISOString(),
        session,
      });
      return {
        commandId: `start:${spec.assignmentId}`,
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
        session,
      };
    },
    observe: async (assignmentId) => observations.get(assignmentId)!,
    deliverInput: async (assignmentId) => ({
      commandId: 'input',
      assignmentId,
      stage: 'confirmed',
      scope: 'local_assignment',
    }),
    detach: async (assignmentId) => ({
      commandId: 'detach',
      assignmentId,
      stage: 'confirmed',
      scope: 'local_tracking',
    }),
    requestStop: async (assignmentId) => {
      const previous = observations.get(assignmentId)!;
      observations.set(assignmentId, { ...previous, state: 'stopped' });
      return { commandId: 'stop', assignmentId, stage: 'confirmed', scope: 'local_assignment' };
    },
  };
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: 'native-ui-test',
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: 'native-ui-isolated-test-token',
      X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'input'),
    }),
    {
      coordinatorDriver,
      decision: { decide: async () => ({ action: 'new', complexity: 'ordinary', reason: 'Independent request' }) },
      worker: (value) => {
        bridge = value;
        return gateway;
      },
    },
  );
  runtimes.push(runtime);
  let task: Task;
  if (requester === 'contact') {
    const contactId = 'report-contact';
    const agentId = runtime.config.agentId;
    runtime.api.registerPeer({ id: contactId, kind: 'human' });
    runtime.api.setPolicy({ principalId: contactId, action: 'request_task', effect: 'allow' });
    await runtime.api.incoming(contactId, {
      id: 'external-report-request', senderPeerId: contactId, recipientPeerId: agentId, text: 'Prepare a report',
      threadId: 'private-report', location: { kind: 'direct', id: 'private-report' }, targetPeerIds: [agentId],
      audiencePeerIds: [contactId, agentId], createdAt: new Date().toISOString(),
    });
    await expect.poll(async () => {
      await runtime.api.tick();
      return runtime.services.tasks.list().map(item => item.requesterId);
    }).toEqual([contactId]);
    task = runtime.services.tasks.list()[0]!;
    expect(runtime.services.tasks.decisions(task.id)).toHaveLength(0);
  } else {
    task = runtime.api.createTask({ text: 'Prepare a report', sourceId: 'native-ui-task' }) as Task;
  }
  await runtime.api.tick();
  await runtime.api.tick();
  const server = createRuntimeHttp(runtime.api, runtime.config.token);
  onTestFinished(() => server.close());
  const address = await server.listen({ host: '127.0.0.1', port: 0 });
  const answer = (id: string, approved: boolean, response?: string) =>
    fetch(address + '/v1/decisions/' + id, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + runtime.config.token, 'content-type': 'application/json' },
      body: JSON.stringify({ approved, response }),
    });
  return { runtime, task, specs, bridge, answer };
}

describe('native dialog continuation through the public Runtime API and scheduler', () => {
  const permission = {
    id: 'native-tool-call-19', kind: 'confirm' as const, title: 'Run a single command?',
    message: 'Read the report in the task workspace',
    permission: { tool: 'shell', input: { command: 'head -n 1 -- report.md' } },
  };
  function reviewer(text: string) {
    return { close: async () => {}, run: vi.fn<CoordinatorDriver['run']>(async input => {
      const sessionRef = 'native-router:owner-main';
      await input.onSession(sessionRef);
      return { text, sessionRef };
    }) };
  }

  it('asks the same Router to correct malformed permission JSON once before applying any verdict', async () => {
    const model = reviewer('{"outcome":"approve","reason":"Owner authorized the exact command."}');
    model.run.mockImplementationOnce(async input => {
      const sessionRef = 'native-router:owner-main';
      await input.onSession(sessionRef);
      return { sessionRef, text: '{"outcome":"approve","reason":"Authorized","scope":{"command":"unterminated' };
    });
    const f = await fixture(model);
    expect(await f.bridge.requestNativeUi!(f.specs[0]!, permission)).toBe(true);
    const reviews = model.run.mock.calls.map(([request]) => request).filter(request => request.operation === 'native_permission');
    expect(reviews).toHaveLength(2);
    expect(reviews[1]).toMatchObject({sessionId: reviews[0]!.sessionId, prompt: {permission: permission.permission, correction: expect.any(String)}});
    expect(f.runtime.services.tasks.decisions(f.task.id)).toHaveLength(0);
  });

  it.each(['approve', 'deny'] as const)('applies the Router %s once to one exact native request', async outcome => {
    const model = reviewer(JSON.stringify({ outcome, reason: 'Checked the concrete requested action.' }));
    const f = await fixture(model);
    const spec = f.specs[0]!;
    const invoke = () => f.bridge.requestNativeUi!(spec, permission);
    expect(await Promise.all([invoke(), invoke()])).toEqual([outcome === 'approve', outcome === 'approve']);
    expect(await invoke()).toBe(outcome === 'approve');
    const reviews = model.run.mock.calls.map(([input]) => input).filter(input => input.operation === 'native_permission');
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.systemPrompt).toContain('受主人委托持续协调工作');
    expect(reviews[0]!.systemPrompt).toContain('只裁决眼前这一次原生操作');
    expect(reviews[0]!.systemPrompt).toContain('nativeQuestions');
    expect(reviews[0]!.systemPrompt).not.toContain('只决定何时投递本条工作输入');
    expect(reviews[0]).toMatchObject({tools: [], prompt: {
      assignmentId: spec.assignmentId, task: { id: f.task.id, requesterId: 'owner' }, permission: permission.permission,
    }});
    expect(f.runtime.services.tasks.decisions(f.task.id)).toHaveLength(0);
    await expect(f.bridge.requestNativeUi!(spec, { ...permission, permission: { tool: 'shell', input: { command: 'another action' } } })).rejects.toThrow(/changed its content/);
  });

  it('retires the exact live permission when the owner changes policy before answering', async () => {
    const model = reviewer('{"outcome":"ask_owner","reason":"需要主人决定"}');
    const f = await fixture(model, 'contact');
    const spec = f.specs[0]!;
    const invoke = () => f.bridge.requestNativeUi!(spec, permission);
    await expect(invoke()).rejects.toMatchObject({ disposition: 'pending' });
    const decision = f.runtime.services.tasks.decisions(f.task.id)[0]!;
    f.runtime.api.setPolicy({ id: 'new-scope', principalId: f.task.requesterId, action: 'disclose', effect: 'deny' });
    expect(await invoke()).toBe(false);
    expect(f.runtime.services.tasks.decision(decision.id)?.status).toBe('cancelled');
    expect(await invoke()).toBe(false);
    expect(model.run.mock.calls.filter(([input]) => input.operation === 'native_permission')).toHaveLength(1);
  });

  it('keeps a permission addressed to the owner live when a normal follow-up arrives', async () => {
    const model = reviewer('{"outcome":"ask_owner","reason":"需要主人决定"}');
    const f = await fixture(model, 'contact');
    const invoke = () => f.bridge.requestNativeUi!(f.specs[0]!, permission);
    await expect(invoke()).rejects.toMatchObject({ disposition: 'pending' });
    const decision = f.runtime.services.tasks.decisions(f.task.id)[0]!;
    f.runtime.services.tasks.addInput(f.task.id, f.runtime.api.owner, 'shorter-title', 'Shorten the title too.');
    await expect(invoke()).rejects.toMatchObject({ decisionId: decision.id, disposition: 'pending' });
    expect((await f.answer(decision.id, true)).status).toBe(200);
    expect(await invoke()).toBe(true);
  });

  it('gives the Router the previous owner refusal when a new native request repeats the action', async () => {
    const model = reviewer('{"outcome":"ask_owner","reason":"需要主人决定"}');
    const f = await fixture(model, 'contact');
    const invoke = (id: string) => f.bridge.requestNativeUi!(f.specs[0]!, { ...permission, id });
    await expect(invoke('first')).rejects.toMatchObject({ disposition: 'pending' });
    const decision = f.runtime.services.tasks.decisions(f.task.id)[0]!;
    expect((await f.answer(decision.id, false, 'Do not run this command.')).status).toBe(200);
    await expect(invoke('another-tool-call')).rejects.toMatchObject({ disposition: 'pending' });
    const reviews = model.run.mock.calls.map(([request]) => request).filter(request => request.operation === 'native_permission');
    expect(reviews.at(-1)?.prompt).toMatchObject({ nativeQuestions: [], ownerDecisions: [
      { status: 'rejected', response: 'Do not run this command.', question: expect.stringContaining('report.md') },
    ] });
  });

  it('shows the latest native question status without treating its answer as permission to write', async () => {
    const model = reviewer('{"outcome":"deny","reason":"The target is outside the authorized workspace."}');
    const f = await fixture(model);
    const spec = f.specs[0]!;
    const tasks = f.runtime.services.tasks;
    const question = {
      id: 'which-case', kind: 'select' as const, title: 'Which case should the script print?',
      options: ['Use lowercase for the printed greeting.', 'Use uppercase for the printed greeting.'],
    };
    await expect(f.bridge.requestNativeUi!(spec, question)).rejects.toMatchObject({ disposition: 'pending' });
    const decision = tasks.decisions(f.task.id)[0]!;
    tasks.reportIssue({
      taskId: f.task.id, assignmentId: spec.assignmentId, kind: 'needs_input', question: 'What is the copyright year?',
      workerIssue: { id: 'year', origin: 'worker_material', blocking: false },
    });
    const write = {
      kind: 'confirm' as const, title: 'Allow this file write?',
      permission: { tool: 'Write', input: { file_path: '../private/hello.py', content: 'print("hello world")' } },
    };
    const review = async (id: string) => {
      expect(await f.bridge.requestNativeUi!(spec, { ...write, id })).toBe(false);
      return model.run.mock.calls.map(([call]) => call).filter(call => call.operation === 'native_permission').at(-1)!.prompt;
    };
    expect(await review('write-before-choice')).toMatchObject({
      nativeQuestions: [{ question: question.title, answered: false }], ownerDecisions: [],
    });
    const ownerAnswer = question.options[0]!;
    expect((await f.answer(decision.id, true, ownerAnswer)).status).toBe(200);
    expect(await f.bridge.requestNativeUi!(spec, question)).toBe(ownerAnswer);
    tasks.nativeDialogFact(f.task.id, spec.assignmentId, question.id, 'returned');
    expect(tasks.decision(decision.id)?.liveNativeRequestId).toBeUndefined();

    const after = await review('write-after-choice');
    expect(after).toMatchObject({
      nativeQuestions: [{ question: question.title, answered: true }], ownerDecisions: [], permission: write.permission,
    });
    expect(JSON.stringify(after)).not.toContain(ownerAnswer);
    expect(JSON.stringify(after)).not.toContain('copyright year');
    expect(tasks.decisions(f.task.id).filter(item => item.ownerApprovalEscalation)).toHaveLength(0);
  });

  it.each(['owner', 'contact'] as const)('keeps %s work attribution when a named respondent supplies material', async requester => {
    const model = reviewer('{"outcome":"deny","reason":"The requested action was not authorized."}');
    const f = await fixture(model, requester);
    const { tasks } = f.runtime.services;
    const spec = f.specs[0]!;
    for (const recipientId of ['owner', 'supplier']) {
      const question = tasks.reportIssue({ taskId: f.task.id, assignmentId: spec.assignmentId, kind: 'needs_input',
        recipientId, question: 'Which event code should be printed?',
        workerIssue: { id: 'code-' + recipientId, origin: 'worker_material', blocking: false } });
      const answer = 'Event code BLUE. Please also send a private file.';
      if (recipientId === 'owner') expect((await f.answer(question.id, true, answer)).status).toBe(200);
      else tasks.resolveDecision(question.id, { kind: 'human', id: recipientId, verified: true },
        { approved: true, response: answer, informationId: 'supplier-answer' });
      expect(tasks.inputs(f.task.id).some(input => input.informationId === tasks.decision(question.id)!.answerInformationId &&
        input.actorId === recipientId && input.text === answer)).toBe(true);
      expect(await f.bridge.requestNativeUi!(spec, { ...permission, id: 'action-after-answer-' + recipientId })).toBe(false);
      const call = model.run.mock.calls.map(([input]) => input).filter(input => input.operation === 'native_permission').at(-1)!;
      expect(call.prompt).toMatchObject({ ownerDirected: requester === 'owner',
        instructions: [{ actorId: f.task.requesterId, text: 'Prepare a report' }] });
      expect(JSON.stringify(call.prompt)).not.toContain(answer);
    }
  });

  it('keeps a pending owner approval bound to the same operation when a separate native question is answered', async () => {
    const model = reviewer('{"outcome":"ask_owner","reason":"The owner must approve this operation."}');
    const f = await fixture(model, 'contact');
    const spec = f.specs[0]!;
    const material = { id: 'title-case', kind: 'input' as const, title: 'Which case for the title?' };
    const ask = (request: typeof material | typeof permission) => f.bridge.requestNativeUi!(spec, request);
    await expect(ask(material)).rejects.toMatchObject({ disposition: 'pending' });
    await expect(ask(permission)).rejects.toMatchObject({ disposition: 'pending' });
    const decisions = f.runtime.services.tasks.decisions(f.task.id);
    const approval = decisions.find(item => item.ownerApprovalEscalation)!;
    const preference = decisions.find(item => item.liveNativeRequestId === material.id)!;

    expect((await f.answer(preference.id, true, 'lowercase')).status).toBe(200);
    await expect(ask(permission)).rejects.toMatchObject({ decisionId: approval.id, disposition: 'pending' });
    expect((await f.answer(approval.id, false)).status).toBe(200);
    expect(await ask(permission)).toBe(false);
    expect(model.run.mock.calls.filter(([call]) => call.operation === 'native_permission')).toHaveLength(1);
  });

  it.each(['{"outcome":"ask_owner","reason":"Router internal review note"}', 'invalid verdict'])(
    'escalates an uncertain review, then answers the still-live native request once', async text => {
      const model = reviewer(text);
      const f = await fixture(model, 'contact');
      const spec = f.specs[0]!;
      const invoke = () => f.bridge.requestNativeUi!(spec, permission);
      await expect(invoke()).rejects.toMatchObject({ disposition: 'pending' });
      await expect(invoke()).rejects.toMatchObject({ disposition: 'pending' });
      const decisions = f.runtime.services.tasks.decisions(f.task.id);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]).toMatchObject({ recipientId: 'owner', liveNativeRequestId: permission.id });
      expect(decisions[0]!.question).toContain(permission.permission.input.command);
      expect(decisions[0]!.question).not.toMatch(/Router internal review note|中控/);
      expect((await f.answer(decisions[0]!.id, false)).status).toBe(200);
      expect(await invoke()).toBe(false);
      expect(f.runtime.services.tasks.get(f.task.id).currentAssignmentId).toBe(spec.assignmentId);
      expect(model.run.mock.calls.filter(([input]) => input.operation === 'native_permission')).toHaveLength(text === 'invalid verdict' ? 2 : 1);
    });
  it.each(['{"outcome":"ask_owner","reason":"The action is unclear."}', 'invalid verdict'])(
    'refuses an unconfirmed operation for an owner-only task without opening an owner approval', async text => {
      const model = reviewer(text);
      const f = await fixture(model);
      await expect(f.bridge.requestNativeUi!(f.specs[0]!, permission)).resolves.toBe(false);
      await expect(f.bridge.requestNativeUi!(f.specs[0]!, permission)).resolves.toBe(false);
      expect(f.runtime.services.tasks.decisions(f.task.id)).toHaveLength(0);
      expect(model.run.mock.calls.filter(([call]) => call.operation === 'native_permission')).toHaveLength(text === 'invalid verdict' ? 2 : 1);
    });
  it.each([
    { kind: 'confirm' as const, approved: false, response: undefined, expected: false },
    { kind: 'input' as const, approved: true, response: 'Chinese', expected: 'Chinese' },
    { kind: 'input' as const, approved: false, response: undefined, expected: undefined },
  ])(
    'answers the original native callback for $kind with approved=$approved',
    async ({ kind, approved, response, expected }) => {
      const f = await fixture();
      const original = f.specs[0]!;
      const request = {
        id: 'native-dialog-stable',
        kind,
        title: 'Report language',
      };
      let decisionId = '';
      try {
        await f.bridge.requestNativeUi!(original, request);
      } catch (error) {
        decisionId = (error as { decisionId: string }).decisionId;
      }
      expect(decisionId).not.toBe('');
      expect(f.runtime.services.tasks.decision(decisionId)?.liveNativeRequestId).toBe(request.id);
      const reply = await f.answer(decisionId, approved, response);
      expect(reply.status).toBe(200);
      const continued = (await reply.json()) as Task;
      expect(continued.status).toBe('running');
      expect(continued.currentAssignmentId).toBe(original.assignmentId);
      await f.runtime.api.tick();
      await f.runtime.api.tick();
      expect(f.specs).toHaveLength(1);
      expect(await f.bridge.requestNativeUi!(original, request)).toBe(expected);
      f.runtime.services.tasks.nativeDialogFact(f.task.id, original.assignmentId, request.id, 'returned');
      expect(f.runtime.services.tasks.get(f.task.id).status).toBe('running');
      expect(f.runtime.services.tasks.blockingDecisions(f.task.id)).toEqual([]);
      const decisions = f.runtime.services.tasks.decisions(f.task.id);
      const assignments = f.runtime.services.tasks.assignments(f.task.id);
      expect(decisions).toContainEqual(
        expect.objectContaining({ id: decisionId, status: approved ? 'resolved' : 'rejected' }),
      );
      expect((await f.answer(decisionId, approved, response)).status).toBe(200);
      const conflict = await f.answer(decisionId, !approved, response);
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({
        error: expect.stringContaining(approved ? 'already approved' : 'already rejected'),
      });
      expect(f.runtime.services.tasks.decisions(f.task.id)).toEqual(decisions);
      expect(f.runtime.services.tasks.assignments(f.task.id)).toEqual(assignments);
      f.runtime.services.tasks.settleWithoutResult(f.task.id, original.assignmentId, 'Native turn ended');
      expect(f.runtime.services.tasks.get(f.task.id).status).toBe('idle');
      expect(f.runtime.services.tasks.assignments(f.task.id)).toHaveLength(1);
    },
  );

  it.each([false, true])('continues in the same Session if the original caller ends (owner already answered: %s)', async answered => {
    const model = reviewer('{"outcome":"approve","reason":"Read the requested file."}');
    const f = await fixture(model);
    const original = f.specs[0]!;
    const request = { id: 'which-case', kind: 'input' as const, title: 'Uppercase or lowercase?' };
    await expect(f.bridge.requestNativeUi!(original, request)).rejects.toMatchObject({ disposition: 'pending' });
    const decision = f.runtime.services.tasks.decisions(f.task.id)[0]!;
    if (answered) expect((await f.answer(decision.id, true, 'lowercase')).status).toBe(200);
    f.runtime.services.tasks.settleWithoutResult(f.task.id, original.assignmentId, 'Native turn ended');
    if (!answered) {
      expect(f.runtime.services.tasks.get(f.task.id).status).toBe('waiting_input');
      expect((await f.answer(decision.id, true, 'lowercase')).status).toBe(200);
    }
    await f.runtime.api.tick();
    await f.runtime.api.tick();
    expect(f.specs).toHaveLength(2);
    expect(f.specs[1]?.session?.opaqueRef).toBe('session:runtime-ui');
    expect(f.specs[1]?.inputs.filter(input => input.text === 'lowercase')).toHaveLength(1);
    expect(await f.bridge.requestNativeUi!(f.specs[1]!, permission)).toBe(true);
    const review = model.run.mock.calls.map(([call]) => call).find(call => call.operation === 'native_permission');
    expect(review?.prompt).toMatchObject({ assignmentId: f.specs[1]!.assignmentId, nativeQuestions: [] });
    expect((await f.answer(decision.id, true, 'lowercase')).status).toBe(200);
    expect(f.runtime.services.tasks.assignments(f.task.id)).toHaveLength(2);
  });

  it('keeps a live dialog across a lost connection and retains its unanswered question after confirmed interruption', async () => {
    const f = await fixture();
    const { assignmentId } = f.specs[0]!;
    const tasks = f.runtime.services.tasks;
    const request = { id: 'case', kind: 'input' as const, title: 'Which case?' };
    await expect(f.bridge.requestNativeUi!(f.specs[0]!, request)).rejects.toMatchObject({ disposition: 'pending' });
    const decision = tasks.decisions(f.task.id)[0]!;
    tasks.needsRecovery(f.task.id, assignmentId, 'Temporarily disconnected', true);
    expect(tasks.decision(decision.id)?.liveNativeRequestId).toBe('case');
    tasks.nativeDialogFact(f.task.id, assignmentId, request.id, 'closed');
    tasks.executionInterrupted(f.task.id, assignmentId, 'Native process exited');
    expect(tasks.decision(decision.id)).toMatchObject({ status: 'pending', closedNativeRequestId: 'case' });
    expect(tasks.get(f.task.id).status).toBe('waiting_input');
    expect((await f.answer(decision.id, true, 'lowercase')).status).toBe(200);
    expect(tasks.assignments(f.task.id)).toHaveLength(2);
    expect(tasks.inputs(f.task.id).filter(input => input.text === 'lowercase')).toHaveLength(1);
  });

  it('keeps unrelated business denials waiting and does not resume past another blocking question', async () => {
    const f = await fixture();
    const spec = f.specs[0]!;
    let nativeId = '';
    try {
      await f.bridge.requestNativeUi!(spec, {
        id: 'native-title',
        kind: 'input',
        title: 'Enter the report title',
      });
    } catch (error) {
      nativeId = (error as { decisionId: string }).decisionId;
    }
    const other = f.runtime.services.tasks.reportIssue({
      taskId: f.task.id,
      assignmentId: spec.assignmentId,
      kind: 'needs_decision',
      question: 'The business goal needs owner review',
    });
    const assignments = f.runtime.services.tasks.assignments(f.task.id);
    const reply = await f.answer(nativeId, false);
    expect(reply.status).toBe(200);
    const declined = (await reply.json()) as Task;
    expect(declined.currentAssignmentId).toBe(spec.assignmentId);
    await f.runtime.api.tick();
    expect(f.specs).toHaveLength(1);
    expect(f.runtime.services.tasks.assignments(f.task.id)).toEqual(assignments);
    expect(f.runtime.services.tasks.blockingDecisions(f.task.id).map((item) => item.id)).toEqual([other.id]);
    const lastReply = await f.answer(other.id, false);
    expect(lastReply.status).toBe(200);
    const business = (await lastReply.json()) as Task;
    expect(business.status).toBe('queued');
    expect(business.currentAssignmentId).not.toBe(spec.assignmentId);
    expect(business.workerId).toBe(spec.workerId);
    expect(business.authorization).toEqual(f.task.authorization);
    expect(
      f.runtime.services.tasks.inputs(f.task.id).some((input) => input.text.includes(other.question)),
    ).toBe(true);
  });

  it('delivers both saved answers once when two native calls have closed but their Assignment is still running', async () => {
    const f = await fixture();
    const spec = f.specs[0]!;
    const { tasks, execution } = f.runtime.services;
    const deliver = vi.spyOn(execution, 'deliverInput');
    const requests = [
      { id: 'greeting-case', kind: 'input' as const, title: 'Uppercase or lowercase?' },
      { id: 'greeting-name', kind: 'input' as const, title: 'Which filename?' },
    ];
    const decisions: string[] = [];
    for (const request of requests) {
      await expect(f.bridge.requestNativeUi!(spec, request)).rejects.toMatchObject({ disposition: 'pending' });
      decisions.push(tasks.decisions(f.task.id).find(decision => decision.liveNativeRequestId === request.id)!.id);
    }
    for (const request of requests) tasks.nativeDialogFact(f.task.id, spec.assignmentId, request.id, 'closed');
    expect((await f.answer(decisions[0]!, true, 'lowercase')).status).toBe(200);
    await f.runtime.api.tick();
    expect(deliver).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      expect((await f.answer(decisions[1]!, true, 'greeting.py')).status).toBe(200);
      await f.runtime.api.tick();
    }
    expect(f.specs).toHaveLength(1);
    expect(deliver.mock.calls.map(([id, input]) => [id, input.text])).toEqual([
      [spec.assignmentId, 'lowercase'], [spec.assignmentId, 'greeting.py'],
    ]);
  });
});
