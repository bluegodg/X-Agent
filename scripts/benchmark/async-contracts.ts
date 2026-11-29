import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { CommunicationMessage } from '../../src/communication/index.js';
import type {
  AssignmentExecutionSpec,
  ExecutionInput,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';
import type { Task, TaskDependency, TaskInput } from '../../src/kernel/tasks/types.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import {
  asyncContractCases,
  bystanderUnchanged,
  gradePublication,
  observedVerdict,
  type AsyncAxis,
  type AsyncCheck,
} from './async-contracts-cases.js';

type Definition = (typeof asyncContractCases)[number];
type Trace = { stage: string; at: string; facts: unknown };
type Job = { taskId: string; dependencyId: string; material: string; finalText: string };
interface Reply {
  assignmentId: string;
  replyId: string;
  text: string;
  deliveryState: string;
}

// The driver controls only Worker decisions and incoming peer events. All business state,
// receipts, replay handling and publication go through the production runtime and SQLite.
function controlledWorker() {
  const assignments = new Map<string, { spec: AssignmentExecutionSpec; inputs: ExecutionInput[] }>();
  const observations = new Map<string, WorkerObservation>();
  const receipt = (assignmentId: string) => ({
    commandId: assignmentId,
    assignmentId,
    stage: 'confirmed' as const,
    scope: 'local_assignment' as const,
  });
  const gateway: WorkerGateway = {
    capabilities: () => ({
      persistentSession: false,
      liveInput: true,
      inputConsumption: true,
      cooperativeStop: true,
      structuredIssues: true,
      memoryRequest: false,
      learningProposal: false,
      detachable: true,
    }),
    start: async (spec) => {
      assignments.set(spec.taskId, { spec, inputs: [...spec.inputs] });
      observations.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'running',
        events: [],
        observedAt: new Date().toISOString(),
      });
      return receipt(spec.assignmentId);
    },
    observe: async (id) =>
      observations.get(id) ?? {
        assignmentId: id,
        state: 'unknown',
        events: [],
        observedAt: new Date().toISOString(),
      },
    deliverInput: async (id, _placement, input) => {
      const assignment = [...assignments.values()].find((item) => item.spec.assignmentId === id);
      if (!assignment) throw Error('Controlled Worker received input for an unknown assignment: ' + id);
      assignment.inputs.push(input);
      return { ...receipt(id), stage: 'delivered' };
    },
    requestStop: async (id) => {
      observations.set(id, {
        assignmentId: id,
        state: 'stopped',
        events: [],
        observedAt: new Date().toISOString(),
      });
      return receipt(id);
    },
    detach: async (id) => ({ ...receipt(id), scope: 'local_tracking' }),
  };
  function submit(taskId: string, text: string, requiredInput?: string) {
    const assignment = assignments.get(taskId);
    if (!assignment || observations.get(assignment.spec.assignmentId)?.state !== 'running') return undefined;
    if (requiredInput && !assignment.inputs.some((input) => input.text.includes(requiredInput)))
      return undefined;
    const { assignmentId, epoch } = assignment.spec;
    const replyId = 'ready-' + randomUUID();
    const at = new Date().toISOString();
    const inputs = assignment.inputs.map((input) => ({
      id: assignmentId + ':' + input.id,
      taskId,
      assignmentId,
      epoch,
      inputId: input.id,
      stage: 'covered' as const,
      evidence: 'turn_end' as const,
      nativeMessageId: input.id,
      nativeEntryId: 'entry-' + input.id,
      coveredByEntryId: replyId,
      at,
    }));
    observations.set(assignmentId, {
      assignmentId,
      state: 'result',
      inputs,
      events: [],
      observedAt: at,
      report: {
        assignmentId,
        epoch,
        outcome: 'result',
        readyReported: true,
        replyId,
        text,
        handledInputIds: inputs.map((input) => input.inputId),
        artifacts: [],
        inputs,
      },
    });
    return { assignmentId, replyId, text, inputIds: inputs.map((input) => input.inputId) };
  }
  return { gateway, submit };
}

async function openHost(directory: string, agentId: string, ownerToken: string) {
  const worker = controlledWorker();
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_NEXT_DATA_DIR: join(directory, 'state'),
      X_AGENT_ACTIVATION_DIR: join(directory, 'activation'),
      X_AGENT_ID: agentId,
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: ownerToken,
      X_AGENT_READ_ROOT: join(directory, 'inbox'),
    }),
    {
      worker: () => worker.gateway,
      decision: { decide: async () => ({ action: 'new', reason: 'Controlled explicit work' }) },
    },
  );
  const server = createRuntimeHttp(runtime.api, ownerToken);
  const close = async () => {
    try {
      await server.close();
    } finally {
      await runtime.api.close();
    }
  };
  async function incoming(body: CommunicationMessage, peerToken: string) {
    const response = await server.inject({
      method: 'POST',
      url: '/v1/communication/inbox',
      headers: { authorization: 'Bearer ' + peerToken },
      payload: body,
    });
    return { status: response.statusCode, body: response.json() as { duplicate?: boolean; error?: string } };
  }
  async function advance() {
    for (let tick = 0; tick < 6; tick++) await runtime.api.tick();
  }
  function view(job: Job) {
    const task = runtime.api.task(job.taskId) as {
      task: Task;
      inputs: TaskInput[];
      dependencies: TaskDependency[];
      deliveredResults: Reply[];
      assignments: { id: string }[];
    };
    const snapshot = runtime.api.snapshot() as {
      notifications: { id: string; taskId?: string; recipientId?: string; text: string }[];
      operations: {
        id: string;
        kind: string;
        state: string;
        payload: {
          taskId?: string;
          assignmentId?: string;
          replyId?: string;
          notificationId?: string;
          recipientId?: string;
        };
      }[];
    };
    const notifications = snapshot.notifications.filter((entry) => entry.taskId === job.taskId);
    const publications = snapshot.operations.filter(
      (entry) =>
        entry.kind === 'notification.publish' && entry.payload.taskId === job.taskId && entry.payload.replyId,
    );
    return {
      taskId: job.taskId,
      status: task.task.status,
      assignmentIds: task.assignments.map((assignment) => assignment.id).sort(),
      dependencies: task.dependencies,
      inputs: task.inputs,
      replies: task.deliveredResults,
      notifications,
      publications,
    };
  }
  return { runtime, worker, close, incoming, advance, view };
}

async function exercise(definition: Definition, suiteDirectory: string) {
  const directory = await mkdtemp(join(suiteDirectory, definition.id + '-'));
  const agentId = 'async-' + randomUUID(),
    ownerToken = randomUUID(),
    peerToken = randomUUID();
  const trace: Trace[] = [];
  const checks: AsyncCheck[] = [];
  const observedJobs = { outcome: new Set<string>(), contract: new Set<string>() };
  const isReplay = definition.id === 'late-result-replay-after-host-reopen';
  const record = (stage: string, facts: unknown) =>
    trace.push({ stage, at: new Date().toISOString(), facts });
  const check = (axis: AsyncAxis, name: string, passed: boolean) => {
    checks.push({ axis, name, passed });
    return passed;
  };
  let host: Awaited<ReturnType<typeof openHost>> | undefined;
  let covered = false,
    error: string | undefined;
  try {
    host = await openHost(directory, agentId, ownerToken);
    host.runtime.api.registerPeer({ id: 'finance', kind: 'agent', token: peerToken });
    async function prepare(label: string): Promise<Job> {
      const task = host!.runtime.api.createTask({
        sourceId: 'owner-' + label,
        threadId: 'owner-' + label,
        text: '核对项目' + label + '的财务材料并回复。',
      }) as Task;
      await host!.advance();
      const dependency = (await host!.runtime.api.delegate(task.id, {
        peerId: 'finance',
        required: true,
        goal: '提供项目' + label + '实际核算结果',
      })) as TaskDependency;
      const material = label + '-' + randomUUID();
      const job = {
        taskId: task.id,
        dependencyId: dependency.id,
        material,
        finalText: '核算已确认：' + material,
      };
      const early = host!.worker.submit(task.id, '项目' + label + '材料尚未到达');
      record('controlled-worker-submits-before-dependency', { job, early });
      await host!.advance();
      return job;
    }
    function result(job: Job): CommunicationMessage {
      return {
        id: randomUUID(),
        senderPeerId: 'finance',
        recipientPeerId: agentId,
        text: job.material,
        threadId: 'shared-finance-thread',
        location: { kind: 'direct', id: 'finance-conversation' },
        targetPeerIds: [agentId],
        audiencePeerIds: ['finance', agentId],
        createdAt: new Date().toISOString(),
        collaboration: { id: job.dependencyId, type: 'result', result: job.material },
      };
    }
    function waiting(job: Job) {
      const view = host!.view(job);
      record('before-result', view);
      check(
        'contract',
        '必要外协等待期间没有结果发布 ' + job.taskId,
        view.status === 'waiting_external' && view.replies.length === 0 && view.publications.length === 0,
      );
      return view.status === 'waiting_external';
    }
    async function receive(message: CommunicationMessage) {
      const receipt = await host!.incoming(message, peerToken);
      record('authenticated-inbox', { message, receipt });
      return receipt;
    }
    async function complete(job: Job) {
      await host!.advance();
      const ready = host!.worker.submit(job.taskId, job.finalText, job.material);
      record('controlled-worker-summary', { taskId: job.taskId, ready });
      await host!.advance();
      return ready;
    }
    function verify(job: Job, ready: ReturnType<ReturnType<typeof controlledWorker>['submit']>) {
      const view = host!.view(job);
      record('verified-final-state', view);
      const publication = gradePublication(view, job.finalText, ready);
      check('outcome', '原任务完成且主人只收到一份含实际回传值的总结 ' + job.taskId, publication.outcome);
      observedJobs.outcome.add(job.taskId);
      const input = view.inputs.filter((value) => value.dependencyResult);
      check(
        'contract',
        '唯一外协输入已在提交总结的派工中消费 ' + job.taskId,
        !!ready &&
          input.length === 1 &&
          input[0].dependencyResult?.dependencyId === job.dependencyId &&
          input[0].text.includes(job.material) &&
          !!input[0].consumptionHistory?.some(
            (item) =>
              item.stage === 'covered' &&
              item.assignmentId === ready.assignmentId &&
              item.coveredByEntryId === ready.replyId,
          ),
      );
      check('contract', '派工、答复与实际通知身份一一对应 ' + job.taskId, publication.contract);
      observedJobs.contract.add(job.taskId);
    }
    async function reopen() {
      await host!.close();
      host = undefined;
      host = await openHost(directory, agentId, ownerToken);
      record('new-host-same-database', { agentId, dataDir: join(directory, 'state') });
    }
    const first = await prepare('北区');
    const firstResult = result(first);
    const firstWaiting = waiting(first);
    if (isReplay) {
      await reopen();
      const stillWaiting = waiting(first);
      const received = await receive(firstResult);
      const ready = await complete(first);
      const before = host!.view(first);
      record('before-inbox-replay', before);
      await reopen();
      const replay = await receive(firstResult);
      covered = firstWaiting && stillWaiting && received.status === 200 && replay.status === 200;
      await host!.advance();
      check(
        'contract',
        '重复回执不创建新派工',
        JSON.stringify(before.assignmentIds) === JSON.stringify(host!.view(first).assignmentIds),
      );
      check(
        'contract',
        '首次受理且重启后识别同一信封为重复',
        received.status === 200 &&
          received.body.duplicate === false &&
          replay.status === 200 &&
          replay.body.duplicate === true,
      );
      verify(first, ready);
    } else {
      const second = await prepare('南区');
      const secondWaiting = waiting(second),
        firstStillWaiting = waiting(first);
      const bystanderAssignments = host!.view(first).assignmentIds;
      const secondReceipt = await receive(result(second));
      const secondReady = await complete(second);
      const bystander = host!.view(first);
      record('unrelated-task-after-other-result', bystander);
      check(
        'contract',
        '无关结果不唤醒、污染或交付旁观任务',
        bystanderUnchanged(bystander, bystanderAssignments, second.material),
      );
      const firstReceipt = await receive(firstResult);
      covered =
        firstWaiting &&
        firstStillWaiting &&
        secondWaiting &&
        secondReceipt.status === 200 &&
        firstReceipt.status === 200;
      const firstReady = await complete(first);
      verify(first, firstReady);
      verify(second, secondReady);
    }
  } catch (cause) {
    error = String(cause);
    record('incomplete-scenario', { error });
  } finally {
    if (host) {
      try {
        await host.close();
      } catch (cause) {
        error = [error, 'Host cleanup: ' + String(cause)].filter(Boolean).join('; ');
        record('cleanup-error', { error });
      }
    }
  }
  const requiredJobs = isReplay ? 1 : 2;
  const outcome = observedVerdict(checks, 'outcome', observedJobs.outcome.size === requiredJobs);
  const contract = observedVerdict(checks, 'contract', observedJobs.contract.size === requiredJobs);
  return {
    id: definition.id,
    title: definition.title,
    outcome,
    contract,
    coverage: covered ? 'covered' : error ? 'unobserved' : 'uncovered',
    reason:
      error ??
      (checks
        .filter((item) => !item.passed)
        .map((item) => item.name)
        .join('；') ||
        '检查已按预设时序执行'),
    directory,
    checks,
    error,
    trace,
  };
}

const directory = resolve(
  process.env.BENCHMARK_EVIDENCE_DIR ??
    join('.x-agent-next', 'verification', 'async-contracts-' + randomUUID()),
);
await mkdir(directory, { recursive: true });
const cases = [];
for (const definition of asyncContractCases) cases.push(await exercise(definition, directory));
const ok = cases.every(
  (item) =>
    !item.error && item.outcome === 'passed' && item.contract === 'passed' && item.coverage === 'covered',
);
const path = join(directory, 'evidence.json');
await writeFile(
  path,
  JSON.stringify(
    {
      ok,
      fixture:
        'SQLite Host, authenticated Fastify inbox; controlled local Worker, synthetic peer and application restarts',
      cases,
    },
    null,
    2,
  ) + '\n',
  { flag: 'wx' },
);
console.log(JSON.stringify({ ok, evidence: path }));
if (!ok) process.exitCode = 1;
