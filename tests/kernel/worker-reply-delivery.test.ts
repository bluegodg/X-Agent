import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PiHarness } from '../../src/adapters/harness/pi.js';
import type { WorkerReport, WorkerStart } from '../../src/adapters/harness/types.js';
import { createRuntime, type RuntimeOverrides } from '../../src/runtime/composition.js';
import { ArtifactStore } from '../../src/runtime/adapters/artifacts.js';
import { CommunicationFlow } from '../../src/runtime/flows/communication.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import type {
  ExecutionReport,
  AssignmentExecutionSpec,
  WorkerBridge,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';
import type { Task, TaskResult } from '../../src/kernel/tasks/index.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture({ nativePi = false, criteria, coordination }: {
  nativePi?: boolean; criteria?: Task['criteria']; coordination?: RuntimeOverrides['coordination'];
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'x-agent-reply-delivery-'));
  cleanup.push(async () => {
    const target = await realpath(directory),
      root = await realpath(tmpdir());
    const rel = relative(root, target);
    if (isAbsolute(rel) || rel.startsWith('..') || !rel.startsWith('x-agent-reply-delivery-'))
      throw Error('Unsafe reply delivery cleanup');
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const observations = new Map<string, WorkerObservation>();
  const specs: AssignmentExecutionSpec[] = [];
  let bridge: WorkerBridge;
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
      const session = spec.session ?? {
        kind: 'native' as const,
        harness: 'pi',
        nodeId: 'host',
        opaqueRef: `native-test-session:${spec.assignmentId}`,
        contextGeneration: 1,
      };
      observations.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'running',
        session,
        events: [],
        observedAt: new Date().toISOString(),
      });
      return {
        commandId: spec.assignmentId,
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
        session,
      };
    },
    observe: async (id) => observations.get(id)!,
    deliverInput: async (id, _placement, input) => ({
      commandId: input.id,
      assignmentId: id,
      stage: 'delivered',
      scope: 'local_assignment',
    }),
    requestStop: async (id) => ({
      commandId: id,
      assignmentId: id,
      stage: 'confirmed',
      scope: 'local_assignment',
    }),
    detach: async (id) => ({ commandId: id, assignmentId: id, stage: 'confirmed', scope: 'local_tracking' }),
  };
  const config = runtimeConfig({
    X_AGENT_ID: `reply-${randomUUID()}`,
    X_AGENT_OWNER_ID: 'owner',
    X_AGENT_TOKEN: 'isolated-reply-owner-token',
    X_AGENT_NEXT_DATA_DIR: join(directory, 'state'),
    X_AGENT_ACTIVATION_DIR: join(directory, 'activation'),
    X_AGENT_READ_ROOT: join(directory, 'input'),
  });
  const make = () =>
    createRuntime(config, {
      worker: nativePi
        ? undefined
        : (hostBridge) => {
            bridge = hostBridge;
            return gateway;
          },
      decision: { decide: async () => ({ action: 'new', reason: 'Controlled business test' }) },
      reviewReply: async input => input.text,
      coordination,
    });
  let runtime = await make();
  cleanup.push(() => runtime.api.close());
  const tick = async () => {
    for (let i = 0; i < 5; i++) await runtime.api.tick();
  };
  const task = runtime.api.createTask({
    sourceId: 'initial',
    text: 'Write a Chinese meeting notice',
    criteria,
  }) as Task;
  await tick();
  const report = (
    replyId: string,
    text: string,
    inputIds: string[],
    dispatch = specs.at(-1)!,
  ): ExecutionReport => ({
    replyId,
    assignmentId: dispatch.assignmentId,
    epoch: dispatch.epoch,
    outcome: 'result',
    text,
    handledInputIds: inputIds,
    artifacts: [],
  });
  const emit = async (value: ExecutionReport) => {
    const observation = observations.get(value.assignmentId)!;
    observations.set(value.assignmentId, {
      ...observation,
      events: [
        ...observation.events,
        {
          id: `reply:${value.replyId}`,
          type: 'reply',
          assignmentId: value.assignmentId,
          epoch: value.epoch,
          at: new Date().toISOString(),
          report: value,
        },
      ],
    });
    await tick();
  };
  const settle = async (value: ExecutionReport) => {
    observations.set(value.assignmentId, {
      ...observations.get(value.assignmentId)!,
      state: 'result',
      report: value,
    });
    await tick();
  };
  return {
    get bridge() {
      return bridge;
    },
    get runtime() {
      return runtime;
    },
    task,
    get spec() {
      return specs[0] ?? runtime.services.execution.listExecutions(task.id)[0]!.spec;
    },
    specs,
    gateway,
    report,
    emit,
    settle,
    tick,
    observations,
    restart: async () => {
      await runtime.api.close();
      runtime = await make();
    },
  };
}

describe('historical artifact reads through the composed Worker bridge', () => {
  async function priorArtifact() {
    const host = await fixture();
    const { services, api } = host.runtime;
    await api.learn({ key: 'report-language', text: 'Reports use Chinese' });
    const [fragment] = await host.bridge.requestMemory(host.spec, 'report-language', 'Prepare the notice');
    expect(fragment?.text).toBe('Reports use Chinese');
    const memoryRef = { id: fragment!.id, version: fragment!.version };
    const input = services.tasks.inputs(host.task.id)[0]!;
    const ready = host.report('notice-ready', 'Notice prepared', [input.id]);
    const text = '中文会议通知';
    ready.artifacts = [
      {
        id: 'worker-notice',
        taskId: host.task.id,
        assignmentId: host.spec.assignmentId,
        name: 'notice.md',
        mediaType: 'text/markdown',
        text,
        contentHash: createHash('sha256').update(text).digest('hex'),
      },
    ];
    await host.settle({ ...ready, readyReported: true });
    const artifact = services.tasks.submittedResult(host.task.id, host.spec.assignmentId, ready.replyId)!
      .artifacts[0]!;

    // Start the reader with an empty context, so only a successful artifact read can supply this memory.
    const assignment = services.tasks.assign(host.task.id);
    const reader: AssignmentExecutionSpec = {
      ...host.spec,
      assignmentId: assignment.id,
      epoch: assignment.epoch,
      memory: [],
      session: undefined,
    };
    await services.execution.start(reader);
    const runRefs = () => services.execution.getExecution(reader.assignmentId).memoryRefs ?? [];
    const deliveries = () =>
      services.memory.coordinator
        .deliveries()
        .filter(
          (delivery) =>
            delivery.assignmentId === reader.assignmentId && delivery.query === `artifact:${artifact.id}`,
        );
    expect(await host.bridge.checkActive!(reader)).toBe(true);
    expect(runRefs()).toEqual([]);
    expect(deliveries()).toEqual([]);
    return {
      host,
      reader,
      artifact,
      text,
      memoryRef,
      sourceDeliveryId: fragment!.deliveryId,
      runRefs,
      deliveries,
    };
  }

  it('returns verified file contents and records their source memory against the reading Assignment', async () => {
    const { host, reader, artifact, text, memoryRef, sourceDeliveryId, runRefs, deliveries } =
      await priorArtifact();
    await expect(host.bridge.readArtifact!(reader, artifact.id)).resolves.toEqual({
      id: artifact.id,
      name: 'notice.md',
      text,
    });
    expect(deliveries()).toEqual([
      expect.objectContaining({
        status: 'delivered',
        reusedFrom: sourceDeliveryId,
        sessionId: host.runtime.services.execution.sessionForAssignment(reader.assignmentId)!.id,
        refs: [expect.objectContaining(memoryRef)],
        evidence: [expect.objectContaining({ status: 'delivered', evidenceRef: `artifact:${artifact.id}` })],
      }),
    ]);
    expect(runRefs()).toEqual([expect.objectContaining(memoryRef)]);
  });

  it.each(['assignment change', 'memory withdrawal'] as const)(
    'withholds body and delivery after %s during the file read',
    async (change) => {
      const { host, reader, artifact, text, memoryRef, runRefs, deliveries } = await priorArtifact();
      const { tasks, memory } = host.runtime.services;
      const readFile = ArtifactStore.prototype.text;
      const fileRead = vi.spyOn(ArtifactStore.prototype, 'text').mockImplementationOnce(async function (
        this: ArtifactStore,
        id,
      ) {
        const body = await readFile.call(this, id);
        expect(body).toBe(text);
        expect(deliveries().map((item) => item.status)).toEqual(['prepared']);
        if (change === 'assignment change') {
          tasks.assign(host.task.id);
          expect(await host.bridge.checkActive!(reader)).toBe(false);
          expect(memory.knowledge.referenceUsable(memoryRef)).toBe(true);
        } else {
          // Persist the withdrawal before the Host processes invalidations, isolating the version check.
          memory.knowledge.forget('report-language', host.runtime.api.owner);
          expect(await host.bridge.checkActive!(reader)).toBe(true);
          expect(memory.knowledge.referenceUsable(memoryRef)).toBe(false);
        }
        return body;
      });
      try {
        await expect(host.bridge.readArtifact!(reader, artifact.id)).rejects.toThrow(
          'Artifact context changed before delivery',
        );
        await expect(host.bridge.readArtifact!(reader, artifact.id)).rejects.toThrow(
          change === 'assignment change'
            ? 'stale execution binding'
            : 'withdrawn or corrected memory context',
        );
        expect(fileRead).toHaveBeenCalledOnce();
        expect(deliveries()).toEqual([expect.objectContaining({ status: 'prepared', evidence: [] })]);
        expect(runRefs()).toEqual([]);
      } finally {
        fileRead.mockRestore();
      }
    },
  );
});

describe('required attachments at Task completion', () => {
  const criteria: Task['criteria'] = [
    {
      id: 'notice-file',
      kind: 'artifact',
      required: true,
      description: 'Return a downloadable meeting notice.',
    },
  ];

  function withNotice(report: ExecutionReport, taskId: string): ExecutionReport {
    return {
      ...report,
      readyReported: true,
      artifacts: [
        {
          id: 'edge-' + report.replyId,
          taskId,
          assignmentId: report.assignmentId,
          name: 'notice.md',
          mediaType: 'text/markdown',
          text: 'Meeting notice for ' + taskId,
        },
      ],
    };
  }

  function delivered(host: Awaited<ReturnType<typeof fixture>>, taskId: string) {
    return (
      host.runtime.api.task(taskId) as {
        deliveredResults: (TaskResult & { deliveryState: string })[];
      }
    ).deliveredResults.filter((reply) => reply.deliveryState === 'acknowledged');
  }

  it('verifies the earlier file reply, its workbench publication and its actual bytes before completing the agenda', async () => {
    const host = await fixture({ coordination: async input => ({
      summary: '核对交付', actions: [],
      agendaActions: (input as { event: { kind: string } }).event.kind === 'agenda_fact'
        ? [{ kind: 'complete', goalId: 'paper', text: '附件已交', reason: '按主人要求', expected: '可下载', evidence: ['goal:paper'] }] : [],
    }) });
    const { api, services, flows } = host.runtime;
    const taskId = host.task.id;
    api.agenda.putGoal('paper', { kind: 'goal', title: '两阶段通知', success: '主人取得最终通知',
      delivery: { files: ['notice.md'] }, taskIds: [taskId], allowWork: true, communication: 'private' });
    const input = services.tasks.inputs(taskId)[0]!;
    const later = services.tasks.addInput(taskId, api.owner, 'extra', '另发一份说明');
    const first = withNotice(host.report('earlier-file', '原通知', [input.id]), taskId);
    const second = withNotice(host.report('later-file', '说明', [later.id]), taskId);
    second.artifacts[0]!.name = 'other.md';
    const wait = { kind: 'task_result' as const, id: 'hold-original-notice' };
    const notify = CommunicationFlow.prototype.notification;
    const delay = vi.spyOn(CommunicationFlow.prototype, 'notification').mockImplementation(function (this: CommunicationFlow, ...args) {
      return args[7] === first.replyId ? Promise.resolve({ state: 'waiting', waitingFor: wait }) : notify.apply(this, args);
    });
    const check = async (eventKey: string) => {
      services.coordinator.enqueue({ kind: 'agenda_fact', eventKey, goalId: 'paper' });
      for (let round = 0; round < 12 && services.coordinator.pending().length; round++) {
        flows.coordinator.kick();
        await flows.coordinator.drain();
      }
    };
    try {
      await host.emit(first);
      await host.settle(second);
      await check('only-sibling-published');
      expect(services.tasks.get(taskId).status).toBe('completed');
      expect(flows.communication.publishedOwnerArtifacts(taskId).map(file => file.replyId)).toEqual(['later-file']);
      expect(services.agenda.goal('paper')?.status).toBe('active');
      expect(services.agenda.steps().at(-1)?.status).toBe('superseded');
    } finally {
      delay.mockRestore();
    }
    const file = services.tasks.submittedResult(taskId, first.assignmentId, first.replyId)!.artifacts[0]!;
    const original = await readFile(file.location);
    await writeFile(file.location, Buffer.alloc(original.length));
    services.operations.wake(wait);
    await host.tick();
    await check('file-corrupt');
    expect(flows.communication.publishedOwnerArtifacts(taskId)).toHaveLength(2);
    expect(services.agenda.goal('paper')?.status).toBe('active');
    await writeFile(file.location, original);
    await check('file-restored');
    expect(services.agenda.goal('paper')?.status).toBe('completed');
    expect(services.agenda.steps().find(step => step.kind === 'complete' && step.status === 'applied')?.deliveredArtifacts)
      .toEqual([{ taskId, assignmentId: first.assignmentId, replyId: first.replyId, artifactId: file.id, name: file.name, contentHash: file.contentHash }]);
  });

  it('requires every named file and accepts independently delivered files from earlier replies', async () => {
    const host = await fixture({ criteria: ['notice.md', 'appendix.md'].map(artifactName => ({
      id: artifactName, kind: 'artifact', required: true, description: '必交附件 ' + artifactName, artifactName,
    })) });
    const { tasks } = host.runtime.services;
    const taskId = host.task.id;
    const [input] = tasks.inputs(taskId);
    await host.settle(withNotice(host.report('notice-only', '先交正文', [input!.id]), taskId));
    expect(tasks.get(taskId).status).toBe('idle');
    const supplement = tasks.addInput(taskId, host.runtime.api.owner, 'appendix', '补交附录');
    await host.tick();
    const appendix = withNotice(host.report('appendix', '附录', [supplement.id]), taskId);
    appendix.artifacts[0]!.name = 'appendix.md';
    await host.settle(appendix);
    expect(tasks.get(taskId).status).toBe('completed');
    expect(host.runtime.flows.communication.publishedOwnerArtifacts(taskId).map(file => [file.replyId, file.name]))
      .toEqual([['notice-only', 'notice.md'], ['appendix', 'appendix.md']]);
  });

  it('keeps a text-only ready idle even if another Task has already delivered an attachment', async () => {
    const host = await fixture({ criteria });
    const { api, services } = host.runtime;
    const other = api.createTask({ sourceId: 'another-task', text: 'Prepare an unrelated file.' }) as Task;
    await host.tick();
    const dispatch = host.specs.find((item) => item.taskId === other.id)!;
    const otherInput = services.tasks.inputs(other.id)[0]!;
    await host.settle(
      withNotice(host.report('other-file', 'Unrelated notice', [otherInput.id], dispatch), other.id),
    );
    const otherAttachment = delivered(host, other.id)[0]!.artifacts[0]!;
    expect(await api.artifact(otherAttachment.id)).toMatchObject({ text: 'Meeting notice for ' + other.id });

    const original = services.tasks.inputs(host.task.id)[0]!;
    await host.settle({
      ...host.report('missing-file', 'The notice is ready in notice.md.', [original.id], host.spec),
      readyReported: true,
    });
    expect(services.tasks.get(host.task.id)).toMatchObject({ status: 'idle', error: expect.any(String) });
  });

  it.each(['text first', 'file first', 'file held for joint delivery'] as const)(
    'checks the final ready against current and earlier attachments while preserving staged replies: %s',
    async (order) => {
      const host = await fixture({ criteria });
      const { api, services } = host.runtime;
      const taskId = host.task.id;
      const original = services.tasks.inputs(taskId)[0]!;
      const next = services.tasks.addInput(taskId, api.owner, 'followup', 'Add a second version.', {
        resultDelivery: order === 'file held for joint delivery' ? 'together' : 'independent',
      });
      const first = host.report('first', 'First version', [original.id]);
      await host.emit(
        order === 'text first' ? { ...first, readyReported: true } : withNotice(first, taskId),
      );
      expect(services.tasks.get(taskId).status).not.toBe('completed');
      expect(delivered(host, taskId).map((reply) => reply.replyId)).toEqual(
        order === 'file held for joint delivery' ? [] : ['first'],
      );

      const second = host.report('second', 'Second version', [next.id]);
      expect(second.assignmentId).toBe(first.assignmentId);
      await host.settle(
        order === 'text first' ? withNotice(second, taskId) : { ...second, readyReported: true },
      );
      expect(services.tasks.get(taskId).status).toBe('completed');
      const replies = delivered(host, taskId);
      expect(replies.map((reply) => reply.replyId)).toEqual(['first', 'second']);
      expect(replies.map((reply) => reply.artifacts.length)).toEqual(
        order === 'text first' ? [0, 1] : [1, 0],
      );
      const attachment = replies.flatMap((reply) => reply.artifacts)[0]!;
      expect(await api.artifact(attachment.id)).toMatchObject({ text: 'Meeting notice for ' + taskId });
    },
  );

  it('only counts an independently published attachment once it reaches the owner', async () => {
    const host = await fixture({ criteria });
    const { api, services } = host.runtime;
    const taskId = host.task.id;
    const initial = services.tasks.inputs(taskId)[0]!;
    const second = services.tasks.addInput(taskId, api.owner, 'followup', 'Add a second version.');
    const first = withNotice(host.report('file', 'Original notice', [initial.id]), taskId);
    const wait = { kind: 'task_result' as const, id: 'delayed-first-notice' };
    const publish = CommunicationFlow.prototype.notification;
    const transport = vi.spyOn(CommunicationFlow.prototype, 'notification').mockImplementation(function (
      this: CommunicationFlow,
      ...args
    ) {
      return args[7] === first.replyId
        ? Promise.resolve({ state: 'waiting', waitingFor: wait })
        : publish.apply(this, args);
    });
    try {
      await host.emit(first);
      await host.settle({ ...host.report('closing', 'Second version', [second.id]), readyReported: true });
      expect(delivered(host, taskId).some((reply) => reply.replyId === first.replyId)).toBe(false);
      expect(services.tasks.get(taskId).status).toBe('idle');
    } finally {
      transport.mockRestore();
    }
    expect(services.operations.wake(wait)).toBe(1);
    await host.tick();
    expect(services.tasks.get(taskId).status).toBe('completed');
    const attachment = delivered(host, taskId).find((reply) => reply.replyId === first.replyId)!
      .artifacts[0]!;
    expect(await api.artifact(attachment.id)).toMatchObject({ text: 'Meeting notice for ' + taskId });
  });

  it('ignores a held attachment from superseded requirements that never reached the owner', async () => {
    const host = await fixture({ criteria });
    const { api, services } = host.runtime;
    const taskId = host.task.id;
    const original = services.tasks.inputs(taskId)[0]!;
    services.tasks.addInput(taskId, api.owner, 'later', 'Send both versions together.', {
      resultDelivery: 'together',
    });
    await host.settle(withNotice(host.report('old-file', 'Superseded version', [original.id]), taskId));
    expect(delivered(host, taskId)).toEqual([]);
    api.updateRequirements(taskId, { criteria, response: 'Prepare the corrected notice file for tomorrow.' });
    await host.tick();
    const pending = services.tasks.pendingWork(taskId);
    expect(pending.length).toBeGreaterThan(0);
    await host.settle({
      ...host.report(
        'last',
        'Notice corrected.',
        pending.map((input) => input.id),
      ),
      readyReported: true,
    });
    expect(delivered(host, taskId).some((reply) => reply.replyId === 'old-file')).toBe(false);
    expect(services.tasks.get(taskId).status).toBe('idle');
  });
});

describe('ready reports through execution, task management and reliable delivery', () => {
  it('dispatches each independent followup once when the earlier ready arrives before either input receipt', async () => {
    const launches: Array<{ request: WorkerStart; finish: () => void }> = [];
    const queued: string[] = [];
    const harness = vi.spyOn(PiHarness.prototype, 'start').mockImplementation(async (request) => {
      const sessionRef = request.sessionRef ?? 'notice-session';
      let settle!: (value: WorkerReport) => void;
      const completion = new Promise<WorkerReport>((resolve) => {
        settle = resolve;
      });
      launches.push({
        request,
        finish: () => settle({ status: 'completed', sessionRef, text: '' }),
      });
      return {
        sessionRef,
        completion,
        addInput: async () => ({ delivery: 'queued' as const }),
        deliverInput: async (input) => {
          queued.push(input.id);
          return {
            id: 'queued:' + input.id, inputId: input.id, taskId: request.taskId,
            assignmentId: request.assignmentId, sessionRef, stage: 'queued' as const,
            nativeMessageId: 'message:' + input.id, at: new Date().toISOString(),
          };
        },
        stop: async () => settle({ status: 'stopped', sessionRef, text: '' }),
        dispose: () => {},
      };
    });
    try {
      const host = await fixture({ nativePi: true });
      const { services, api, flows } = host.runtime;
      const taskId = host.task.id;
      await vi.waitFor(
        async () => {
          await host.tick();
          expect(launches).toHaveLength(1);
        },
        { timeout: 5000 },
      );
      const original = services.tasks.inputs(taskId)[0]!;
      const timing = {
        role: 'work' as const,
        resultDelivery: 'independent' as const,
        deliveryIntent: { timing: 'followup' as const, wake: true, reason: 'Independent translation' },
      };
      const english = services.tasks.addInput(
        taskId,
        api.owner,
        'english',
        'Write the English copy.',
        timing,
      );
      const german = services.tasks.addInput(taskId, api.owner, 'german', 'Write the German copy.', timing);
      const replies = ['中文版', 'English notice', 'Deutsche Mitteilung'];
      const delivered = () => (api.task(taskId) as { deliveredResults: TaskResult[] }).deliveredResults;
      for (const [index, expected] of [original, english, german].entries()) {
        const { request, finish } = launches[0]!;
        if (index) expect(queued).toContain(expected.id);
        expect(
          request.initialInputs?.filter((input) => input.role !== 'reference').map((input) => input.id),
        ).toEqual([original.id]);
        await request.onInputReceipt?.({
          id: 'read:' + expected.id,
          inputId: expected.id,
          taskId,
          assignmentId: request.assignmentId,
          sessionRef: 'notice-session',
          stage: 'read',
          nativeMessageId: 'message:' + expected.id,
          nativeEntryId: 'entry:' + expected.id,
          evidence: 'native_history',
          at: new Date().toISOString(),
        });
        const submit = request.tools!.find((tool) => tool.name === 'report')!;
        expect(
          await submit.execute({ state: 'ready', text: replies[index] }, undefined, {
            toolCallId: 'reply:' + index,
          }),
        ).toEqual({ recorded: true });
        // Import ready through the real execution inbox before the Host advances pending input commands.
        await services.execution.poll();
        await flows.execution.processFacts();
        expect(services.tasks.get(taskId).assignmentEpoch).toBe(1);
        if (!index) {
          for (const item of services.tasks.inputs(taskId).filter((input) => input.id !== original.id))
            expect(item.consumptionHistory ?? []).toHaveLength(0);
        }
        if (index === replies.length - 1) finish();
        await vi.waitFor(
          async () => {
            await host.tick();
            expect(delivered().map((reply) => reply.text)).toEqual(replies.slice(0, index + 1));
          },
          { timeout: 5000 },
        );
      }
      expect(services.tasks.get(taskId).status).toBe('completed');
      const assignments = services.tasks.assignments(taskId);
      expect(launches).toHaveLength(1);
      expect(queued).toEqual([english.id, german.id]);
      expect(assignments.map((item) => item.epoch)).toEqual([1]);
      expect(delivered().map((reply) => reply.assignmentId)).toEqual(replies.map(() => assignments[0]!.id));
      expect(delivered().map((reply) => reply.replyId)).toEqual(['reply:0', 'reply:1', 'reply:2']);
      await host.tick();
      expect(
        (api.snapshot() as { notifications: Array<{ taskId?: string; text: string }> }).notifications
          .filter((message) => message.taskId === taskId)
          .map((message) => message.text),
      ).toEqual(replies);
    } finally {
      harness.mockRestore();
    }
  }, 20_000);
  it('waits for the sealed dispatch to release its Session without stopping it, then starts the English followup', async () => {
    const host = await fixture();
    const stop = vi.spyOn(host.gateway, 'requestStop');
    const { api, services } = host.runtime;
    const taskId = host.task.id;
    const first = services.tasks.inputs(taskId)[0]!;
    const chinese = { ...host.report('chinese', '明天下午开会。', [first.id]), readyReported: true as const };
    await host.emit(chinese); // Durable ready event while the controlled native loop still reports running.
    await api.receive({
      taskId,
      threadId: host.task.threadId,
      sourceId: 'translation',
      text: '请再给我一份英文版。',
    });
    await host.tick();
    const [sealed, next] = services.tasks.assignments(taskId);
    expect(sealed).toMatchObject({ id: host.spec.assignmentId, state: 'closed', readyReplyId: 'chinese' });
    expect(next).toMatchObject({ epoch: sealed!.epoch + 1, state: 'active', workerId: sealed!.workerId });
    const start = () =>
      services.operations
        .list()
        .find((op) => op.kind === 'execution.start' && op.payload.assignmentId === next!.id);
    expect(start()).toMatchObject({
      state: 'waiting',
      waitingFor: { kind: 'assignment_settlement', id: sealed!.id },
      attempts: 0,
    });
    expect(host.specs.map((spec) => spec.assignmentId)).toEqual([sealed!.id]);
    expect(stop).not.toHaveBeenCalled();
    await host.tick();
    expect(start()?.state).toBe('waiting');
    await host.settle(chinese);
    expect(stop).not.toHaveBeenCalled();
    expect(start()?.state).toBe('acknowledged');
    expect(host.specs.map((spec) => spec.assignmentId)).toEqual([sealed!.id, next!.id]);
    expect(host.specs[1]!.session?.opaqueRef).toBe(
      host.observations.get(host.spec.assignmentId)!.session!.opaqueRef,
    );
    const englishInput = services.tasks.pendingWork(taskId)[0]!;
    expect(host.specs[1]!.inputs).toContainEqual(
      expect.objectContaining({ id: englishInput.id, text: '请再给我一份英文版。' }),
    );
    expect(services.tasks.pendingWork(taskId).map((input) => input.id)).toEqual([englishInput.id]);
    await host.settle({
      ...host.report('english', 'Meeting tomorrow afternoon.', [englishInput.id]),
      readyReported: true,
    });
    expect(services.tasks.get(taskId).status).toBe('completed');
    expect(
      (api.task(taskId) as { deliveredResults: TaskResult[] }).deliveredResults.map((entry) => entry.replyId),
    ).toEqual(['chinese', 'english']);
  });
  it.each(['together', 'cancel'] as const)(
    'rechecks a queued ready before owner notification after %s',
    async (change) => {
      const host = await fixture();
      const { tasks } = host.runtime.services;
      const { api } = host.runtime;
      const taskId = host.task.id;
      const [source] = tasks.inputs(taskId);
      const first = {
        replyId: 'notice-zh',
        assignmentId: host.spec.assignmentId,

        handledInputIds: [source!.id],
        text: '中文会议通知',
        evidenceRefs: [],
        artifacts: [],
      };
      // Drive the interval between the durable publish intent and the first owner-visible notification.
      tasks.recordReadyReply(taskId, first);
      const notices = () =>
        (api.snapshot() as { notifications: { taskId: string; text: string }[] }).notifications
          .filter((notice) => notice.taskId === taskId)
          .map((notice) => notice.text);
      if (change === 'cancel') tasks.requestStop(taskId, api.owner);
      else
        tasks.addInput(taskId, api.owner, 'translate', '英文也写好再一起给我', {
          resultDelivery: 'together',
        });
      await host.tick();
      expect(notices()).not.toContain(first.text);
      if (change === 'cancel') {
        expect((api.task(taskId) as any).deliveredResults[0].deliveryState).toBe('superseded');
        return;
      }
      const extra = tasks.inputs(taskId).find((input) => input.informationId === 'translate')!;
      await host.settle({
        ...host.report(first.replyId, first.text, first.handledInputIds, host.spec),
        readyReported: true,
      });
      const last = host.report('notice-en', 'English meeting notice', [extra.id]);
      expect(last.assignmentId).not.toBe(first.assignmentId);
      await host.settle({ ...last, readyReported: true });
      expect(tasks.get(taskId).status).toBe('completed');
      expect(notices()).toEqual([first.text, last.text]);
    },
  );

  it('ignores a plain native reply event and delivers the ready report with its artifact exactly once', async () => {
    const f = await fixture();
    const firstId = f.runtime.services.tasks.inputs(f.task.id)[0]!.id;
    const chinese = f.report('native-chinese', '中文会议通知：明天下午三点，B会议室。', [firstId]);
    const chineseBody = '明天下午三点，B会议室。';
    chinese.artifacts = [
      {
        id: 'edge-chinese',
        taskId: f.task.id,
        assignmentId: f.spec.assignmentId,
        name: 'notice-zh.md',
        mediaType: 'text/markdown',
        text: chineseBody,
        contentHash: createHash('sha256').update(chineseBody).digest('hex'),
      },
    ];
    await f.emit(chinese);
    expect(f.runtime.services.tasks.get(f.task.id).status).toBe('running');
    expect(f.runtime.services.tasks.assignments(f.task.id)[0]!.state).toBe('active');
    expect(f.runtime.services.tasks.pendingWork(f.task.id).map((input) => input.id)).toEqual([firstId]);
    expect((f.runtime.api.task(f.task.id) as any).deliveredResults).toEqual([]);
    const second = f.runtime.services.tasks.addInput(
      f.task.id,
      f.runtime.api.owner,
      'english',
      'Give me the English version',
    );
    const english = f.report('native-english', 'Meeting tomorrow at 3 PM in Room B.', [second.id]);
    const englishBody = 'Tomorrow at 3 PM in Room B.';
    english.artifacts = [
      {
        id: 'edge-english',
        taskId: f.task.id,
        assignmentId: f.spec.assignmentId,
        name: 'notice-en.md',
        mediaType: 'text/markdown',
        text: englishBody,
        contentHash: createHash('sha256').update(englishBody).digest('hex'),
      },
    ];
    await f.settle({ ...english, readyReported: true, handledInputIds: [firstId, second.id] });
    const view = f.runtime.api.task(f.task.id) as any;
    expect(view.deliveredResults.map((value: any) => value.text)).toEqual([english.text]);
    expect(view.deliveredResults[0].artifacts.map((artifact: any) => artifact.name)).toEqual([
      'notice-en.md',
    ]);
    const englishArtifactId = view.deliveredResults[0].artifacts[0].id;
    expect(((await f.runtime.api.artifact(englishArtifactId)) as any).text).toBe(englishBody);
    expect(view.deliveredResults[0].evidenceRefs.some((ref: any) => ref.id === second.informationId)).toBe(
      true,
    );
    expect(
      (f.runtime.api.snapshot() as any).notifications
        .filter((n: any) => n.taskId === f.task.id)
        .map((n: any) => n.text),
    ).toEqual([english.text]);
    expect(f.runtime.services.execution.listExecutions(f.task.id)).toHaveLength(1);
    expect(f.runtime.services.tasks.get(f.task.id).status).toBe('completed');
    await f.restart();
    await f.tick();
    expect((f.runtime.api.task(f.task.id) as any).deliveredResults).toHaveLength(1);
    expect(
      (f.runtime.api.snapshot() as any).notifications.filter((n: any) => n.taskId === f.task.id),
    ).toHaveLength(1);
  });

  it('keeps repeated ready results idempotent and rejects a conflicting Assignment result', async () => {
    const f = await fixture();
    const firstId = f.runtime.services.tasks.inputs(f.task.id)[0]!.id;
    const answer: ExecutionReport = {
      ...f.report('sealed', 'One substantive answer.', [firstId]),
      readyReported: true,
    };
    await f.settle(answer);
    await f.settle(answer);
    const saved = f.runtime.services.tasks.submittedResult(f.task.id, f.spec.assignmentId, answer.replyId)!;
    await f.runtime.services.tasks.submitResult(f.task.id, saved);
    expect((f.runtime.api.task(f.task.id) as any).deliveredResults).toHaveLength(1);
    await expect(
      f.runtime.services.tasks.submitResult(f.task.id, {
        ...saved,
        replyId: answer.replyId!,
        text: 'A different answer under the same identity',
      }),
    ).rejects.toThrow('conflicts');
  });

  it('retries the first ready artifact before delivering the English reply on the same Assignment', async () => {
    const f = await fixture();
    const first = f.runtime.services.tasks.inputs(f.task.id)[0]!;
    const second = f.runtime.services.tasks.addInput(
      f.task.id,
      f.runtime.api.owner,
      'english',
      '再给我一份英文版。',
    );
    const chinese: ExecutionReport = { ...f.report('zh', '中文版', [first.id]), readyReported: true };
    const attach = (reply: ExecutionReport) => {
      reply.artifacts = [
        {
          id: 'edge-' + reply.replyId,
          taskId: f.task.id,
          assignmentId: reply.assignmentId,
          name: 'notice.md',
          mediaType: 'text/plain',
          text: reply.text,
          contentHash: createHash('sha256').update(reply.text).digest('hex'),
        },
      ];
    };
    attach(chinese);
    const put = ArtifactStore.prototype.put;
    const unavailable = vi.spyOn(ArtifactStore.prototype, 'put').mockImplementation(function (
      this: ArtifactStore,
      ...args
    ) {
      if (args[3] === chinese.text) return Promise.reject(new Error('Temporary attachment transfer failure'));
      return put.apply(this, args);
    });
    try {
      await f.emit(chinese);
      expect((f.runtime.api.task(f.task.id) as any).deliveredResults).toEqual([]);
      expect(f.runtime.services.tasks.get(f.task.id).status).not.toBe('completed');
      expect(f.runtime.services.tasks.get(f.task.id).currentAssignmentId).toBe(chinese.assignmentId);
    } finally {
      unavailable.mockRestore();
    }
    await f.tick();
    const english: ExecutionReport = {
      ...f.report('en', 'English version', [second.id]),
      readyReported: true,
    };
    expect(english.assignmentId).toBe(chinese.assignmentId);
    attach(english);
    await f.emit(english);
    await f.settle(english);
    const delivered = () =>
      (f.runtime.api.task(f.task.id) as any).deliveredResults as {
        text: string;
        replyId: string;
        artifacts: { id: string }[];
        evidenceRefs: { id: string }[];
      }[];
    expect(delivered().map((reply) => reply.replyId)).toEqual(['zh', 'en']);
    for (const [index, reply] of delivered().entries()) {
      expect(reply.artifacts).toHaveLength(1);
      expect(((await f.runtime.api.artifact(reply.artifacts[0]!.id)) as { text: string }).text).toBe(
        [chinese, english][index]!.text,
      );
      expect(reply.evidenceRefs.map((ref) => ref.id)).toContain([first, second][index]!.informationId);
      expect(reply.evidenceRefs.map((ref) => ref.id)).not.toContain([second, first][index]!.informationId);
    }
    await f.restart();
    await f.tick();
    expect(delivered().map((reply) => reply.replyId)).toEqual(['zh', 'en']);
  });

  it('imports an already received ready before recovery replaces an interrupted Assignment', async () => {
    const f = await fixture();
    const { tasks } = f.runtime.services;
    const input = tasks.inputs(f.task.id)[0]!;
    const first = f.report('stored-on-node', '中文版', [input.id]);
    first.readyReported = true;
    first.artifacts = [
      {
        id: 'edge-first',
        name: 'notice.md',
        assignmentId: f.spec.assignmentId,
        taskId: f.task.id,
        text: first.text,
        mediaType: 'text/plain',
      },
    ];
    const unavailable = vi
      .spyOn(ArtifactStore.prototype, 'put')
      .mockRejectedValue(new Error('Temporarily unavailable'));
    try {
      await f.emit(first);
      tasks.addInput(f.task.id, f.runtime.api.owner, 'second', '请继续做英文版。');
      tasks.needsRecovery(f.task.id, f.spec.assignmentId, 'Execution node disconnected');
      const observation = f.observations.get(f.spec.assignmentId)!;
      f.observations.set(f.spec.assignmentId, {
        ...observation,
        state: 'interrupted',
        report: {
          assignmentId: f.spec.assignmentId,
          epoch: f.spec.epoch,
          outcome: 'interrupted',
          text: 'Execution node reconnected',
          artifacts: [],
        },
      });
      await f.tick();
      expect(tasks.get(f.task.id).currentAssignmentId).toBe(f.spec.assignmentId);
    } finally {
      unavailable.mockRestore();
    }
    await f.tick();
    expect(tasks.get(f.task.id).currentAssignmentId).not.toBe(f.spec.assignmentId);
    expect(tasks.submittedResult(f.task.id, f.spec.assignmentId, first.replyId)).toMatchObject({
      text: first.text,
    });
    expect(
      (f.runtime.api.task(f.task.id) as any).deliveredResults.map((reply: TaskResult) => reply.replyId),
    ).toEqual([first.replyId]);
  });

  it('records late cancellation, context and approval facts without delivering or marking work handled', async () => {
    for (const guard of ['cancel', 'fence', 'approval'] as const) {
      const f = await fixture();
      const firstId = f.runtime.services.tasks.inputs(f.task.id)[0]!.id;
      if (guard === 'cancel') f.runtime.services.tasks.requestStop(f.task.id, f.runtime.api.owner);
      else if (guard === 'fence')
        f.runtime.services.tasks.fenceExecutionContext(
          f.task.id,
          f.spec.assignmentId,

          'Changed authorization',
        );
      else
        f.runtime.services.tasks.reportIssue({
          taskId: f.task.id,
          assignmentId: f.spec.assignmentId,
          kind: 'needs_decision',
          question: 'Approve access?',
        });
      await f.settle({
        ...f.report(guard, 'This must not be published as an authorized answer.', [firstId]),
        readyReported: true,
      });
      expect((f.runtime.api.task(f.task.id) as any).deliveredResults).toHaveLength(0);
      expect(f.runtime.services.tasks.inputs(f.task.id)[0]!.disposition ?? 'pending').toBe('pending');
    }
  });

  it('withholds an explicit ready report while required external work is pending', async () => {
    const f = await fixture();
    const input = f.runtime.services.tasks.inputs(f.task.id)[0]!;
    f.runtime.services.tasks.delegateRequest(f.task.id, f.runtime.api.owner, {
      peerId: 'finance',
      goal: 'Verify the financial evidence',
      required: true,
    });
    await f.settle({
      ...f.report('premature', 'This result still needs finance evidence.', [input.id]),
      readyReported: true,
    });
    expect((f.runtime.api.task(f.task.id) as any).deliveredResults).toHaveLength(0);
    expect(f.runtime.services.tasks.get(f.task.id).status).toBe('waiting_external');
    expect(f.runtime.services.tasks.dependencies(f.task.id)[0]).toMatchObject({
      required: true,
      state: 'requested',
    });
  });

  it('does not promote context-only or explicit progress into completed work', async () => {
    const f = await fixture();
    const reference = f.runtime.services.tasks.addInput(
      f.task.id,
      f.runtime.api.owner,
      'context',
      'Background material',
      { role: 'reference' },
    );
    await f.emit(f.report('context-only', 'An accidental reference acknowledgement.', [reference.id]));
    expect((f.runtime.api.task(f.task.id) as any).deliveredResults).toHaveLength(0);
    expect(
      f.runtime.services.tasks.inputs(f.task.id).find((input) => input.id === reference.id)!.disposition ??
        'pending',
    ).toBe('pending');
    f.observations.set(f.spec.assignmentId, {
      ...f.observations.get(f.spec.assignmentId)!,
      state: 'result',
      report: { ...f.report('progress', 'The first preparation step is done.', []), progressOnly: true },
    });
    await f.tick();
    expect(f.runtime.services.tasks.get(f.task.id).status).toBe('idle');
    expect(f.runtime.services.tasks.inputs(f.task.id)[0]!.disposition ?? 'pending').toBe('pending');
    expect((f.runtime.api.task(f.task.id) as any).deliveredResults).toHaveLength(0);
  });

  it('retains unsubmitted native text privately across restart and resumes only on new work', async () => {
    const host = await fixture();
    const body = '欢迎加入项目，期待与你合作。';
    const value = {
      ...host.report('unsubmitted', 'Worker went idle without a ready report.', []),
      progressOnly: true,
      unsubmittedText: body,
    };
    await host.settle(value);
    await host.restart();
    await host.tick();
    const { tasks, execution } = host.runtime.services;
    const task = tasks.get(host.task.id);
    expect(task.status).toBe('idle');
    expect(task.result).toBeUndefined();
    expect(task.confirmedProgress).not.toContain(body);
    expect(tasks.decisions(task.id)).toEqual([]);
    expect(tasks.reportRecords(task.id).filter((record) => record.kind === 'idle')).toEqual([
      expect.objectContaining({
        assignmentId: host.spec.assignmentId,

        stale: false,
        payload: { text: body },
      }),
    ]);
    expect((host.runtime.api.task(task.id) as any).deliveredResults).toEqual([]);
    expect(
      (host.runtime.api.snapshot() as any).notifications.filter((item: any) => item.taskId === task.id),
    ).toEqual([]);
    expect(execution.listExecutions(task.id)).toHaveLength(1);
    tasks.addInput(task.id, host.runtime.api.owner, 'new-owner-request', '请改得简短一些。');
    await host.tick();
    expect(tasks.get(task.id).status).toBe('running');
    expect(execution.listExecutions(task.id)).toHaveLength(2);
  });
});
