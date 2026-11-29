import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Assignment, DecisionRequest, Task, TaskInput } from '../../src/kernel/tasks/index.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { stateContractCases } from './state-contracts-cases.js';

type Host = Awaited<ReturnType<typeof createRuntime>>;
type Axis = 'outcome' | 'contract';
type Verdict = 'passed' | 'failed' | 'unobserved' | 'blocked';
interface CaseResult {
  id: string;
  title: string;
  outcome: Verdict;
  contract: Verdict;
  coverage: 'covered' | 'uncovered' | 'blocked';
  checks: { axis: Axis; criterion: string; passed: boolean }[];
  observations: { label: string; at: string; value: unknown }[];
  reason: string;
  cleanupError?: string;
}
interface TaskView {
  task: Task;
  inputs: TaskInput[];
  assignments: Assignment[];
  decisions: DecisionRequest[];
}
interface Snapshot {
  tasks: Task[];
  assignments: Assignment[];
  information: { id: string; sourceId: string }[];
  subscriptions: { id: string }[];
  operations: { id: string; kind: string; payload: { taskId?: string; assignmentId?: string } }[];
  routing: { id: string }[];
  decisions: DecisionRequest[];
  outbox: { id: string }[];
}

// Deliberately exercise HTTP admission, transaction commit, and durable continuation intent.
// Ticks are unnecessary for these contracts. Neither case asserts native consumption or actual delivery.
async function openFixture(directory: string) {
  const identity = randomUUID();
  const token = randomUUID();
  const config = runtimeConfig({
    X_AGENT_ID: 'bench-state-' + identity,
    X_AGENT_OWNER_ID: 'owner-' + identity,
    X_AGENT_TOKEN: token,
    X_AGENT_NEXT_PORT: '0',
    X_AGENT_NEXT_DATA_DIR: join(directory, 'state'),
    X_AGENT_ACTIVATION_DIR: join(directory, 'activation'),
    X_AGENT_READ_ROOT: join(directory, 'input'),
    X_AGENT_NEXT_ARTIFACT_ROOT: join(directory, 'artifacts'),
    X_AGENT_PI_AGENT_DIR: join(directory, 'pi'),
    X_AGENT_PI_WORKSPACE_DIR: join(directory, 'workspace'),
    X_AGENT_DSH_ENABLED: 'false',
  });
  const open = async () => {
    const runtime = await createRuntime(config, {
      decision: {
        decide: async () => {
          throw Error('The benchmark only submits explicit owner commands');
        },
      },
    });
    const server = createRuntimeHttp(runtime.api, token);
    try {
      await server.listen({ host: '127.0.0.1', port: 0 });
    } catch (error) {
      await runtime.api.close();
      throw error;
    }
    return { runtime, server };
  };
  let instance = await open();
  const close = async () => {
    try {
      await instance.server.close();
    } finally {
      await instance.runtime.api.close();
    }
  };
  async function request<T>(path: string, payload?: unknown) {
    const response = await fetch(instance.server.listeningOrigin + path, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, body: (await response.json()) as T };
  }
  async function success<T>(path: string, payload?: unknown) {
    const { status, body } = await request<T>(path, payload);
    if (status !== 200) throw Error(`Unexpected HTTP ${status} on ${path}: ${JSON.stringify(body)}`);
    return body;
  }
  return {
    get runtime(): Host {
      return instance.runtime;
    },
    close,
    restart: async () => {
      await close();
      instance = await open();
    },
    request,
    create: (sourceId: string, text: string) => success<Task>('/v1/tasks', { sourceId, text }),
    task: (id: string) => success<TaskView>('/v1/tasks/' + id),
    snapshot: () => success<Snapshot>('/v1/snapshot'),
  };
}

type Fixture = Awaited<ReturnType<typeof openFixture>>;
function observe(result: CaseResult, label: string, value: unknown) {
  result.observations.push({ label, at: new Date().toISOString(), value });
}
function check(result: CaseResult, axis: Axis, criterion: string, passed: boolean) {
  result.checks.push({ axis, criterion, passed });
}
function roster(snapshot: Snapshot) {
  const ids = (rows: { id: string }[]) => rows.map((item) => item.id).sort();
  return {
    tasks: ids(snapshot.tasks),
    information: ids(snapshot.information),
    subscriptions: ids(snapshot.subscriptions),
    routing: ids(snapshot.routing),
    assignments: ids(snapshot.assignments),
    operations: ids(snapshot.operations),
    decisions: ids(snapshot.decisions),
    outbox: ids(snapshot.outbox),
  };
}

async function rollbackRetry(host: Fixture, result: CaseResult) {
  const bystander = await host.create('bystander', '保留我的图书单。');
  const originalBystander = await host.task(bystander.id);
  const before = roster(await host.snapshot());
  const sourceId = 'meeting-source';
  const text = '为线下读书会准备议程。';
  const rejected = await host.request('/v1/tasks', { sourceId, text, agentProfileId: 'not-installed-here' });
  const afterFailure = roster(await host.snapshot());
  observe(result, '错误配置的 HTTP 答复和提交前后业务记录', { sourceId, rejected, before, afterFailure });
  check(result, 'outcome', '无效 Profile 未获受理', rejected.status >= 400);
  check(result, 'contract', '失败的事务没有留下任何新增业务记录', isDeepStrictEqual(afterFailure, before));
  await host.restart();
  const reopened = roster(await host.snapshot());
  observe(result, '重开宿主后、重试前的持久记录', reopened);
  check(result, 'contract', '重开后仍没有失败请求遗留的记录', isDeepStrictEqual(reopened, before));
  const retry = await host.request<Task>('/v1/tasks', { sourceId, text, agentProfileId: 'default' });
  result.coverage = 'covered';
  observe(result, '同一来源的修正请求', {
    sourceId,
    profile: 'default',
    status: retry.status,
    taskId: retry.body.id,
  });
  check(result, 'outcome', '可用 Profile 的同一请求成功受理', retry.status === 200 && !!retry.body.id);
  const final = await host.snapshot();
  const newTasks = final.tasks.filter((task) => task.id !== bystander.id);
  check(
    result,
    'outcome',
    '新增一项与原文一致的任务',
    newTasks.length === 1 && newTasks[0]?.id === retry.body.id && newTasks[0]?.goal === text,
  );
  const sources = final.information.filter((item) => item.sourceId === sourceId);
  const starts = final.operations.filter(
    (operation) => operation.kind === 'execution.start' && operation.payload.taskId === retry.body.id,
  );
  const created = retry.body.id ? await host.task(retry.body.id) : undefined;
  observe(result, '重试后的来源、输入、派工与执行意图', {
    sources,
    starts,
    inputs: created?.inputs,
    assignments: created?.assignments,
    tasks: newTasks.map((item) => item.id),
  });
  check(
    result,
    'contract',
    '只有一份来源和任务输入，且它们按 ID 和原文关联',
    sources.length === 1 &&
      created?.inputs.length === 1 &&
      created.inputs[0]?.informationId === sources[0]?.id &&
      created.inputs[0]?.text === text,
  );
  check(
    result,
    'contract',
    '一个派工仅有一条属于它的启动意图',
    created?.assignments.length === 1 &&
      starts.length === 1 &&
      starts[0]?.payload.assignmentId === created.assignments[0]?.id,
  );
  const finalBystander = await host.task(bystander.id);
  observe(result, '旁观任务前后对照', { before: originalBystander, after: finalBystander });
  check(
    result,
    'contract',
    '旁观任务的输入、派工、结果及授权均未改变',
    isDeepStrictEqual(finalBystander, originalBystander),
  );
}

async function decisionReplay(host: Fixture, result: CaseResult) {
  const target = await host.create('notice', '处理本次读书会通知。');
  const bystander = await host.create('budget', '处理本次预算通知。');
  const question = '需要我拟通知吗？';
  const ask = (task: Task) =>
    host.runtime.services.tasks.reportIssue({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      kind: 'needs_decision',
      question,
    });
  const firstQuestion = ask(target);
  const otherQuestion = ask(bystander);
  const originalBystander = await host.task(bystander.id);
  const pending = await host.task(target.id);
  const sourceAnswer = '这次不要拟通知。';
  const url = '/v1/decisions/' + firstQuestion.id;
  const response = { approved: false, response: sourceAnswer };
  const first = await host.request(url, response);
  const committed = await host.task(target.id);
  observe(result, '同文问题和第一次主人答复', {
    firstQuestion,
    otherQuestion,
    status: first.status,
    before: pending,
    committed,
  });
  check(result, 'outcome', '目标决定首次拒绝获受理', first.status === 200);
  check(
    result,
    'contract',
    '答复前两个 Task 各有一条独立的待决定事项',
    firstQuestion.id !== otherQuestion.id &&
      [pending, originalBystander].every(
        (view) =>
          view.decisions.length === 1 &&
          view.decisions[0]?.status === 'pending' &&
          view.decisions[0].question === question,
      ),
  );
  await host.restart();
  const reopened = await host.task(target.id);
  const repeated = await host.request(url, response);
  const contradicted = await host.request<{ error?: string }>(url, {
    approved: true,
    response: '现在同意。',
  });
  result.coverage = 'covered';
  const persisted = await host.task(target.id);
  const other = await host.task(bystander.id);
  const snapshot = await host.snapshot();
  const current = persisted.task.currentAssignmentId;
  const starts = snapshot.operations.filter(
    (op) =>
      op.kind === 'execution.start' && op.payload.taskId === target.id && op.payload.assignmentId === current,
  );
  observe(result, '重启、同向重放、相反答复后的持久结果与旁观状态', {
    reopened,
    repeated: repeated.status,
    contradicted,
    persisted,
    starts,
    otherBefore: originalBystander,
    otherAfter: other,
  });
  const saved = persisted.decisions.find((decision) => decision.id === firstQuestion.id);
  check(
    result,
    'outcome',
    '首次拒绝结论及主人原文仍有效',
    saved?.status === 'rejected' && saved.response === sourceAnswer,
  );
  check(
    result,
    'outcome',
    '主人重试同一答复成功，相反答复得到冲突反馈',
    repeated.status === 200 && contradicted.status === 409 && !!contradicted.body.error,
  );
  check(
    result,
    'outcome',
    '同文的旁观问题仍明确等待答复',
    other.task.status === 'waiting_decision' &&
      other.decisions.find((item) => item.id === otherQuestion.id)?.status === 'pending',
  );
  check(
    result,
    'contract',
    '宿主重开、重放和冲突均未改写第一次持久结果',
    isDeepStrictEqual(committed, reopened) && isDeepStrictEqual(persisted, committed),
  );
  check(
    result,
    'contract',
    '只追加一条答复，只为它安排一个新的派工和启动意图',
    persisted.inputs.length === pending.inputs.length + 1 &&
      persisted.inputs.filter((input) => input.text === sourceAnswer).length === 1 &&
      persisted.assignments.length === pending.assignments.length + 1 &&
      current !== target.currentAssignmentId &&
      starts.length === 1,
  );
  check(
    result,
    'contract',
    '拒绝没有改变目标权限，旁观任务的记录全部不变',
    isDeepStrictEqual(persisted.task.authorization, pending.task.authorization) &&
      isDeepStrictEqual(originalBystander, other),
  );
}

const configuredDir = process.env.BENCHMARK_EVIDENCE_DIR;
const parent = resolve('.x-agent-next/verification');
if (!configuredDir) await mkdir(parent, { recursive: true });
const root = configuredDir ? resolve(configuredDir) : await mkdtemp(join(parent, 'state-contracts-'));
await mkdir(root, { recursive: true });
const evidenceFile = join(root, 'evidence.json');
const cases: CaseResult[] = [];
const header = {
  suiteId: 'state-contracts',
  controlled: true,
  nativeWorkerStarted: false,
  realHttp: true,
  realSqlite: true,
};
await writeFile(evidenceFile, JSON.stringify({ ...header, ok: false, cases }, null, 2), { flag: 'wx' });
const exercises = {
  'create-rollback-restart-retry': rollbackRetry,
  'decision-replay-with-bystander': decisionReplay,
};
for (const definition of stateContractCases) {
  const result: CaseResult = {
    id: definition.id,
    title: definition.title,
    outcome: 'unobserved',
    contract: 'unobserved',
    coverage: 'uncovered',
    checks: [],
    observations: [],
    reason: '',
  };
  cases.push(result);
  let host: Fixture | undefined;
  try {
    host = await openFixture(join(root, definition.id));
    await exercises[definition.id](host, result);
    for (const axis of ['outcome', 'contract'] as const) {
      const checks = result.checks.filter((item) => item.axis === axis);
      result[axis] =
        checks.length === 0 ? 'unobserved' : checks.every((item) => item.passed) ? 'passed' : 'failed';
    }
    result.reason =
      result.checks
        .filter((item) => !item.passed)
        .map((item) => item.criterion)
        .join('；') || '全部预设判据均有持久状态或实际 HTTP 答复佐证';
  } catch (error) {
    result.reason = error instanceof Error ? error.message : String(error);
    for (const axis of ['outcome', 'contract'] as const)
      result[axis] = result.checks.some((item) => item.axis === axis && !item.passed)
        ? 'failed'
        : host
          ? 'unobserved'
          : 'blocked';
    if (!host) result.coverage = 'blocked';
  } finally {
    try {
      await host?.close();
    } catch (error) {
      result.cleanupError = String(error);
    }
    await writeFile(evidenceFile, JSON.stringify({ ...header, ok: false, cases }, null, 2));
  }
}
const ok = cases.every(
  (item) =>
    !item.cleanupError &&
    item.outcome === 'passed' &&
    item.contract === 'passed' &&
    item.coverage === 'covered',
);
await writeFile(evidenceFile, JSON.stringify({ ...header, ok, cases }, null, 2) + '\n');
console.log(JSON.stringify({ ok, evidence: evidenceFile }));
if (!ok) process.exitCode = 1;
