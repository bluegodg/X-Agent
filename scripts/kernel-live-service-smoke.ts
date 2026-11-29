import { assignmentExecutions } from './helpers/assignment-executions.js';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { Task, DecisionRequest } from '../src/kernel/tasks/index.js';
import type { AssignmentExecution, InputConsumptionReceipt } from '../src/kernel/execution/contracts.js';
import type { Information } from '../src/kernel/information/index.js';

// Explicitly authorized live owner tests. No Runtime overrides, simulated Worker, or hidden task deletion.
const endpoint = `http://127.0.0.1:${process.env.X_AGENT_NEXT_PORT ?? 4312}`;
const token = process.env.X_AGENT_TOKEN;
assert(token && token.length >= 16, 'The existing local owner credential is required');
const proofBase = resolve('.x-agent-next/verification');
const root = process.argv[2] ? resolve(process.argv[2]) : join(proofBase, `live-service-${Date.now()}`);
const proofRelative = relative(proofBase, root);
assert(
  proofRelative && !isAbsolute(proofRelative) && !proofRelative.startsWith('..'),
  'Use a live proof inside the verification directory',
);
await mkdir(root, { recursive: true });
const evidenceFile = join(root, 'evidence.json');
const previous = process.argv[2] ? JSON.parse(await readFile(evidenceFile, 'utf8')) : undefined;
if (previous)
  await writeFile(join(root, 'first-attempt-failed.json'), JSON.stringify(previous, null, 2) + '\n', {
    flag: 'wx',
  }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  });
type Snapshot = {
  tasks: Task[];
  assignments: Array<{ execution?: AssignmentExecution }>;
  information: Information[];
  decisions: DecisionRequest[];
  inputReceipts: InputConsumptionReceipt[];
  notifications: Array<{ taskId: string; text: string; businessQuestionId?: string }>;
  feedback: { incidents: Array<{ taskId?: string; code: string; state: string }> };
};
const cases: Array<Record<string, unknown>> = previous?.cases ?? [];
const requests: Array<{ method: string; path: string; status: number; elapsedMs: number }> =
  previous?.requests ?? [];
const evidence: Record<string, unknown> = {
  startedAt: previous?.startedAt ?? new Date().toISOString(),
  before: previous?.before,
  initialVerificationError: previous?.error,
  root,
  endpoint,
  ok: false,
  realService: true,
  realRouter: true,
  realWorkerModels: true,
  realMemoryCore: true,
  controlledWorker: false,
  externalPlatformMessages: false,
  testRecordsRetained: true,
  cases,
  requests,
};
const save = () => writeFile(evidenceFile, JSON.stringify(evidence, null, 2) + '\n');
async function api<T>(
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
): Promise<T> {
  const start = Date.now();
  const response = await fetch(endpoint + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  requests.push({ method, path, status: response.status, elapsedMs: Date.now() - start });
  const result = await response.json();
  assert(response.ok, `Live API ${method} ${path} returned ${response.status}`);
  return result as T;
}
const snapshot = () => api<Snapshot>('/v1/snapshot');
const delay = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
async function until<T>(label: string, read: () => Promise<T | undefined>, timeout = 120_000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await read();
    if (result !== undefined) return result;
    await delay(350);
  }
  throw new Error(`Live verification timed out: ${label}`);
}
async function completed(taskId: string, afterEpoch = 0): Promise<Task> {
  let last = '';
  return until('Worker result ' + taskId, async () => {
    const state = await snapshot(),
      task = state.tasks.find((item) => item.id === taskId);
    if (!task || task.assignmentEpoch <= afterEpoch) return undefined;
    if (task.status !== last) {
      last = task.status;
      console.log(JSON.stringify({ taskId, status: last, epoch: task.assignmentEpoch }));
    }
    if (['failed', 'cancelled', 'recoverable', 'waiting_device', 'waiting_decision'].includes(task.status))
      throw new Error(`Live Task ${taskId} entered ${task.status}`);
    return task.status === 'completed' ? task : undefined;
  });
}
async function recordResult(item: Record<string, unknown>, task: Task) {
  const state = await snapshot();
  const run = assignmentExecutions(state).find((value) => value.id === task.result?.assignmentId);
  const actualResult = task.result;
  assert(run && actualResult && actualResult.text.trim(), 'A real Worker result is required');
  const nativeSession = run.session;
  assert(nativeSession?.kind === 'native', 'A real native Session locator is required');
  assert.equal(task.completionSource, 'worker');
  const result = {
    taskId: task.id,

    harness: run.placement.harness,
    assignmentId: run.id,
    epoch: run.epoch,
    session: run.session,
    status: task.status,
    text: actualResult.text,
    usage: run.report?.usage,
    receipts: state.inputReceipts.filter(
      (receipt) => receipt.taskId === task.id && receipt.assignmentId === run.id,
    ),
    sameSessionCoveredInputs: state.inputReceipts.filter(
      (receipt) =>
        receipt.taskId === task.id &&
        receipt.stage === 'covered' &&
        receipt.session?.opaqueRef === nativeSession.opaqueRef &&
        receipt.session?.harness === nativeSession.harness &&
        receipt.session?.nodeId === nativeSession.nodeId &&
        receipt.session?.contextGeneration === nativeSession.contextGeneration &&
        actualResult.handledInputIds?.includes(receipt.inputId),
    ),
  };
  assert(
    actualResult.handledInputIds?.length &&
      actualResult.handledInputIds.every((id) =>
        result.sameSessionCoveredInputs.some((receipt) => receipt.inputId === id),
      ),
    'Every handled input requires actual covered evidence in the same native Session, including retained history',
  );
  (item.turns as unknown[]).push(result);
  item.taskId = task.id;
  item.expectedReplyContains = actualResult.text;
  await save();
  console.log(
    JSON.stringify({
      phase: item.name,
      harness: result.harness,
      reply: actualResult.text,
      usage: result.usage,
    }),
  );
  return run;
}

await save();
console.log(JSON.stringify({ evidenceFile, endpoint, mode: 'actual personal service and provider calls' }));
try {
  evidence.health = await api('/health');
  const before = await snapshot();
  evidence.before ??= { tasks: before.tasks.length, executions: assignmentExecutions(before).length };
  if (!cases.some((item) => item.name === 'live_router_pi_conversation' && item.ok === true)) {
    const conversation: Record<string, unknown> = {
      name: 'live_router_pi_conversation',
      ok: false,
      turns: [],
    };
    cases.push(conversation);
    const threadId = 'live-verification-' + randomUUID();
    const first = await api<{ information: Information }>('/v1/messages', {
      sourceId: 'live-greeting-' + randomUUID(),
      threadId,
      text: '你好',
    });
    conversation.informationIds = [first.information.id];
    const taskId = await until(
      'Router attribution',
      async () => (await snapshot()).information.find((item) => item.id === first.information.id)?.taskId,
    );
    conversation.taskId = taskId;
    let task = await completed(taskId);
    const firstRun = await recordResult(conversation, task);
    const marker = 'LIVE_CONTEXT_' + randomUUID().replaceAll('-', '').slice(0, 16);
    for (const text of [
      '你运行在哪里？请基于能确认的信息简要回答，不确定的地方直说，不要执行外部动作。',
      `当前对话的临时验证码是 ${marker}。只在本会话中使用，不写长期记忆、不读写文件。请原样复述它。`,
      '刚才的临时验证码是什么？只复述验证码，不读写文件，不查询长期记忆。',
    ]) {
      const oldEpoch = task.assignmentEpoch;
      const input = await api<{ information: Information }>('/v1/messages', {
        sourceId: 'live-followup-' + randomUUID(),
        threadId,
        text,
      });
      (conversation.informationIds as string[]).push(input.information.id);
      task = await completed(taskId, oldEpoch);
      const run = await recordResult(conversation, task);
      assert.equal(
        run.session?.opaqueRef,
        firstRun.session?.opaqueRef,
        'Normal follow-ups should retain the native Session',
      );
    }
    assert(task.result!.text.includes(marker), 'The real Worker must retain the conversation marker');
    assert.equal(task.repairCount, 0, 'No independent acceptance repair loop should run');
    conversation.ok = true;
    await save();
  }

  for (const harness of ['pi', 'dsh'] as const) {
    const prior = cases.find((item) => item.name === `live_${harness}_question_and_resume`);
    if (prior?.ok) continue;
    if (prior?.taskId) {
      const state = await snapshot(),
        final = state.tasks.find((item) => item.id === prior.taskId);
      const questionId = (prior.question as { id?: string } | undefined)?.id;
      const answered = state.decisions.find((item) => item.id === questionId);
      assert(
        final?.status === 'completed' && answered?.status === 'resolved' && answered.response,
        'Resume only a genuinely completed and answered live case',
      );
      const run = await recordResult(prior, final);
      assert.equal(run.placement.harness, harness);
      assert(final.result?.text.includes(answered.response));
      prior.observedExecutionCount = assignmentExecutions(state).filter(
        (item) => item.taskId === final.id,
      ).length;
      prior.observation =
        'Additional closure run retained as an observed behavior, not hidden or counted as another user request.';
      prior.ok = true;
      await save();
      continue;
    }
    const item: Record<string, unknown> = {
      name: `live_${harness}_question_and_resume`,
      harness,
      ok: false,
      turns: [],
    };
    cases.push(item);
    const task = await api<Task>('/v1/tasks', {
      sourceId: `live-${harness}-question-` + randomUUID(),
      threadId: 'live-question-' + randomUUID(),
      harness,
      agentProfileId: 'default',
      nodeId: 'host',
      text: `【真实验证·${harness}】任务是先向主人确认本次测试代号，再回复一句包含该代号的确认。你现在不知道代号，必须先使用实际可用的材料问题报告入口（mcp__x_agent__report，state="progress"、question=具体问题）询问“本次测试代号是什么？”，安全等待我答复后再完成。不要猜代号，不读写文件，不联系外界，不写长期记忆。`,
    });
    item.taskId = task.id;
    await save();
    const question = await until('native report ' + harness, async () => {
      const state = await snapshot(),
        current = state.tasks.find((value) => value.id === task.id)!;
      if (['failed', 'cancelled', 'recoverable'].includes(current.status))
        throw new Error(`${harness} report entered ${current.status}`);
      return state.decisions.find(
        (value) => value.taskId === task.id && value.kind === 'needs_input' && value.status === 'pending',
      );
    });
    const paused = await snapshot();
    item.question = {
      id: question.id,
      kind: question.kind,
      text: question.question,
      assignmentId: question.assignmentId,
    };
    item.beforeAnswer = {
      taskState: paused.tasks.find((value) => value.id === task.id)?.status,
      executionStates: assignmentExecutions(paused)
        .filter((value) => value.taskId === task.id)
        .map((value) => ({
          id: value.id,
          state: value.state,
          report: value.report?.outcome,
          usage: value.report?.usage,
        })),
    };
    const answer = `${harness.toUpperCase()}_LIVE_` + randomUUID().slice(0, 8);
    await api('/v1/decisions/' + question.id, { approved: true, response: answer });
    const final = await completed(task.id);
    const run = await recordResult(item, final);
    assert.equal(run.placement.harness, harness);
    assert(final.result?.text.includes(answer), 'The actual reply must incorporate the supplied answer');
    const after = await snapshot();
    assert.equal(after.decisions.find((value) => value.id === question.id)?.status, 'resolved');
    assert(!after.decisions.some((value) => value.taskId === task.id && value.status === 'pending'));
    item.ok = true;
    await save();
  }

  const after = await snapshot();
  const owned = new Set(cases.map((item) => item.taskId));
  evidence.after = {
    tasks: after.tasks.length,
    executions: assignmentExecutions(after).length,
    testTasks: after.tasks
      .filter((item) => owned.has(item.id))
      .map((item) => ({ id: item.id, status: item.status, repairCount: item.repairCount })),
    relatedFeedback: after.feedback.incidents.filter((item) => item.taskId && owned.has(item.taskId)),
    handbacks: after.information.filter((item) => item.parentTaskId && owned.has(item.parentTaskId)),
  };
  const coordinator = await api<{
    turns: Array<{ id: string; state: string; kind: string; nativeRef?: string; createdAt: string }>;
  }>('/v1/coordinator');
  const db = new DatabaseSync(
    join(resolve(process.env.X_AGENT_NEXT_DATA_DIR ?? '.x-agent-next'), 'kernel.sqlite'),
    { readOnly: true },
  );
  try {
    const turns = coordinator.turns.filter(
      (turn) => turn.kind === 'routing' && turn.createdAt >= String(evidence.startedAt),
    );
    const usage = db
      .prepare("SELECT payload FROM metadata WHERE id LIKE 'usage:%'")
      .all()
      .map((row) => JSON.parse(String(row.payload)).value);
    evidence.router = {
      turns,
      usage: usage.filter((entry) => turns.some((turn) => turn.id === entry.turnId)),
    };
    assert(
      turns.length >= 4 && turns.every((turn) => turn.state === 'completed' && turn.nativeRef),
      'Persistent Router turns must have real completed sessions',
    );
    assert(
      usage.some(
        (entry) => turns.some((turn) => turn.id === entry.turnId) && entry.usage?.modelResponses > 0,
      ),
      'Real Router provider usage must be recorded',
    );
  } finally {
    db.close();
  }
  evidence.sourceHashes = await Promise.all(
    ['src/runtime/main.ts', 'src/runtime/composition.ts', 'scripts/kernel-live-service-smoke.ts'].map(
      async (file) => ({
        file,
        sha256: createHash('sha256')
          .update(await readFile(resolve(file)))
          .digest('hex'),
      }),
    ),
  );
  evidence.ok = true;
} catch (error) {
  evidence.error = error instanceof Error ? error.message : String(error);
  const state = await snapshot().catch(() => undefined);
  const owned = new Set(cases.map((item) => item.taskId));
  if (state)
    evidence.failureState = {
      tasks: state.tasks.filter((item) => owned.has(item.id)),
      executions: assignmentExecutions(state).filter((item) => owned.has(item.taskId)),
      decisions: state.decisions.filter((item) => owned.has(item.taskId)),
      feedback: state.feedback.incidents.filter((item) => item.taskId && owned.has(item.taskId)),
    };
  process.exitCode = 1;
} finally {
  evidence.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ ok: evidence.ok, error: evidence.error, evidenceFile }));
}
