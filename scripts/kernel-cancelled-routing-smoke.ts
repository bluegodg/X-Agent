import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import type { Task } from '../src/kernel/tasks/index.js';

// Real Router and native Pi, with fresh storage and identities. No server listener or external messaging is started.
if (!process.env.DEEPSEEK_API_KEY) throw Error('Set the existing local DEEPSEEK_API_KEY');
const verifyResume = process.argv.includes('--resume');
const started = Date.now();
const root = resolve('.x-agent-next/verification', `cancelled-routing-real-${started}`);
await mkdir(root, { recursive: true });
const evidencePath = join(root, 'evidence.json');
const evidence = {
  startedAt: new Date(started).toISOString(),
  ok: false,
  isolated: true,
  realRouter: true,
  realPi: true,
  personalHostTouched: false,
  externalPlatformMessages: false,
  explicitResumeRequested: verifyResume,
  scenarioScope:
    'Explicit new ordinary messages after confirmed cancellation; not an ambiguous-routing accuracy benchmark.',
  cases: [] as Record<string, unknown>[],
  finishedAt: undefined as string | undefined,
  error: undefined as string | undefined,
};
const save = () => writeFile(evidencePath, JSON.stringify(evidence, null, 2));
let activeRuntime: Awaited<ReturnType<typeof createRuntime>> | undefined;
const watchdog = setTimeout(() => {
  evidence.error = 'Cancelled routing verification exceeded 300 seconds';
  void save().finally(() => process.exit(1));
}, 300_000);
watchdog.unref();

try {
  for (const scenario of ['same_thread', 'reply_to_cancelled_source'] as const) {
    const base = join(root, scenario);
    await mkdir(base, { recursive: true });
    const local = await createRuntime(
      runtimeConfig({
        X_AGENT_ID: `cancel-smoke-${scenario}-${started}`,
        X_AGENT_OWNER_ID: `owner-${scenario}-${started}`,
        X_AGENT_TOKEN: randomUUID(),
        X_AGENT_NEXT_PORT: '0',
        X_AGENT_NEXT_DATA_DIR: join(base, 'state'),
        X_AGENT_ACTIVATION_DIR: join(base, 'activation'),
        X_AGENT_READ_ROOT: join(base, 'input'),
        X_AGENT_NEXT_ARTIFACT_ROOT: join(base, 'artifacts'),
        X_AGENT_PI_AGENT_DIR: join(base, 'pi-agent'),
        X_AGENT_PI_WORKSPACE_DIR: join(base, 'workspace'),
        X_AGENT_WORKER_HARNESS: 'pi',
        X_AGENT_DSH_ENABLED: 'false',
        X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
        X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
      }),
    );
    activeRuntime = local;
    const result: Record<string, unknown> = { scenario, ok: false };
    evidence.cases.push(result);
    const wait = async <T>(label: string, read: () => T | undefined): Promise<T> => {
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        await local.api.tick();
        const found = read();
        if (found !== undefined) return found;
        await new Promise((done) => setTimeout(done, 120));
      }
      const diagnostic = join(base, 'timeout-snapshot.json');
      await writeFile(diagnostic, JSON.stringify(local.api.snapshot(), null, 2));
      throw Error(`${scenario} timed out at ${label}; isolated diagnostic: ${diagnostic}`);
    };
    const originalSourceId = randomUUID(),
      threadId = `cancelled-topic-${scenario}-${started}`;
    const original = local.api.createTask({
      sourceId: originalSourceId,
      threadId,
      harness: 'pi',
      text: '这是取消后归属验证的旧任务。你现在只需实际调用 report(state="progress", question=具体问题) 询问“请提供旧任务材料”，然后等待我的答复，不输出已完成结果，不做外部动作。如果我以后明确恢复这个旧任务，仍应询问缺失材料并等待；不要自行编造材料。',
    }) as Task;
    const waiting = await wait('real native material question', () => {
      const task = local.services.tasks.get(original.id);
      return task.status === 'waiting_input' ? task : undefined;
    });
    const firstRun = local.services.execution.listExecutions(original.id).at(-1)!;
    assert.equal(firstRun.report?.outcome, 'paused');
    assert.equal(firstRun.report?.issue?.kind, 'needs_input');
    const originalInfo = local.services.information
      .list()
      .find((info) => info.sourceId === originalSourceId)!;
    assert(originalInfo);
    await local.api.stop(original.id);
    const cancelled = await wait('confirmed cancellation', () => {
      const task = local.services.tasks.get(original.id);
      return task.status === 'cancelled' ? task : undefined;
    });
    const cancelledRun = local.services.execution.getExecution(firstRun.id);
    assert.equal(cancelledRun.stopReceipt?.stage, 'confirmed');
    assert.notEqual(cancelledRun.stopReceipt?.scope, 'local_tracking');
    const assignmentsBefore = local.services.tasks
      .assignments(original.id)
      .map((assignment) => assignment.id);
    const runsBefore = local.services.execution.listExecutions(original.id).map((run) => run.id);
    const oldInputsBefore = local.services.tasks.inputs(original.id).map((input) => input.id);
    Object.assign(result, {
      originalTaskId: original.id,
      originalInformationId: originalInfo.id,
      waiting,
      cancelled,
      cancellationReceipt: cancelledRun.stopReceipt,
      assignmentsBefore,
      runsBefore,
      oldInputsBefore,
    });
    await save();

    const nonce = `CANCELLED_NEW_${scenario.toUpperCase()}_${randomUUID()}`;
    const sourceId = randomUUID();
    await local.api.receive({
      sourceId,
      // A separate Thread in the reply case exercises the reply hint independently of the work subscription.
      threadId: scenario === 'same_thread' ? threadId : `new-reply-topic-${started}`,
      followup: true,
      ...(scenario === 'reply_to_cancelled_source' ? { replyTo: originalSourceId } : {}),
      text: `这是另一项新的文字请求，不是在恢复已经取消的旧任务，也不是提供旧任务材料。请为本请求安排可执行的工作，直接用一句中文确认并原样输出标记 ${nonce}。无需文件、工具动作或外部通信。`,
    });
    const completed = await wait('Router routes a new executable Task and Pi actually answers', () =>
      local.services.tasks
        .list()
        .find(
          (task) =>
            task.id !== original.id && task.status === 'completed' && task.result?.text.includes(nonce),
        ),
    );
    const info = local.services.information.list().find((value) => value.sourceId === sourceId)!;
    assert(info);
    assert.equal(info.taskId, completed.id);
    assert.notEqual(info.taskId, original.id);
    const routes = local.services.information.routingHistory(info.id);
    assert(routes.some((route) => route.taskId === completed.id && route.role === 'work'));
    assert(
      !routes.some((route) => route.taskId === original.id && route.role === 'work'),
      'The cancelled Task must not acquire this new ordinary input',
    );
    assert.equal(local.services.tasks.get(original.id).status, 'cancelled');
    assert.deepEqual(
      local.services.tasks.assignments(original.id).map((assignment) => assignment.id),
      assignmentsBefore,
    );
    assert.deepEqual(
      local.services.execution.listExecutions(original.id).map((run) => run.id),
      runsBefore,
    );
    assert.deepEqual(
      local.services.tasks.inputs(original.id).map((input) => input.id),
      oldInputsBefore,
    );
    assert.equal(
      local.services.tasks.list().length,
      2,
      'The new request needs exactly one new executable Task',
    );
    const newExecution = local.services.execution.listExecutions(completed.id).at(-1)!;
    assert.equal(newExecution.placement.harness, 'pi');
    assert.equal(newExecution.report?.outcome, 'result');
    assert(newExecution.report?.text.includes(nonce));
    assert(newExecution.session?.opaqueRef);
    const snapshot = local.api.snapshot() as {
      routingEvents: Array<{ informationId?: string; details?: { taskHistoryReads?: unknown[] } }>;
    };
    const routingEvents = snapshot.routingEvents.filter((event) => event.informationId === info.id);
    assert(
      routingEvents.some((event) => Array.isArray(event.details?.taskHistoryReads)),
      'The actual Router decision must leave its trusted trace',
    );
    Object.assign(result, {
      newTaskId: completed.id,
      nonce,
      information: info,
      routes,
      routingEvents,
      completed,
      newExecution,
      oldTaskAfterOrdinaryMessage: local.services.tasks.get(original.id),
      assignmentsAfterOrdinaryMessage: local.services.tasks.assignments(original.id),
      executionsAfterOrdinaryMessage: local.services.execution.listExecutions(original.id),
      ordinaryMessageSnapshot: local.api.snapshot(),
      oldTaskUnchanged: true,
    });
    await save();

    if (verifyResume && scenario === 'same_thread') {
      // This is an explicit control API, deliberately separate from ordinary same-Thread delivery.
      await local.api.resume(original.id);
      const resumed = await wait('explicit resume still reaches the native Pi Worker', () => {
        const task = local.services.tasks.get(original.id);
        return task.status === 'waiting_input' &&
          local.services.execution.listExecutions(original.id).length > runsBefore.length
          ? task
          : undefined;
      });
      const resumedRun = local.services.execution.listExecutions(original.id).at(-1)!;
      assert.equal(resumedRun.report?.outcome, 'paused');
      assert.equal(resumedRun.report?.issue?.kind, 'needs_input');
      assert.equal(local.services.tasks.assignments(original.id).length, assignmentsBefore.length + 1);
      assert.equal(local.services.execution.listExecutions(original.id).length, runsBefore.length + 1);
      result.explicitResume = { task: resumed, execution: resumedRun, ordinaryInputDidNotCauseThis: true };
      await local.api.stop(original.id);
      await wait('cleanup cancellation after explicit resume', () =>
        local.services.tasks.get(original.id).status === 'cancelled' ? true : undefined,
      );
    }
    result.ok = true;
    result.finalSnapshot = local.api.snapshot();
    await save();
    await local.api.close();
    activeRuntime = undefined;
    console.log(
      JSON.stringify({
        scenario,
        ok: true,
        originalTaskId: original.id,
        newTaskId: completed.id,
        oldTaskUnchangedByOrdinaryInput: true,
        explicitResumeChecked: verifyResume && scenario === 'same_thread',
        evidence: evidencePath,
      }),
    );
  }
  evidence.ok = true;
} catch (error) {
  evidence.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  if (activeRuntime) {
    await writeFile(
      join(root, 'failure-snapshot.json'),
      JSON.stringify(activeRuntime.api.snapshot(), null, 2),
    );
    await activeRuntime.api.close();
  }
  clearTimeout(watchdog);
  evidence.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ ok: evidence.ok, evidence: evidencePath, error: evidence.error }));
}
