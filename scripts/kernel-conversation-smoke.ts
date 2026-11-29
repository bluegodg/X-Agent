import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import type { AcceptanceAssessment, Task } from '../src/kernel/tasks/index.js';

// Production Router and native Worker, with Worker-owned verification and delivery. No mocked
// outputs or live user/Peer/MemoryCore data enter this isolated verification.
const requested = process.argv[2] ?? 'all';
if (!['pi', 'dsh', 'all'].includes(requested)) throw new Error('Use pi, dsh or all');
if (!process.env.DEEPSEEK_API_KEY) throw new Error('Set an existing local DEEPSEEK_API_KEY');
const harnesses = requested === 'all' ? (['pi', 'dsh'] as const) : [requested as 'pi' | 'dsh'];
const started = Date.now();
const root = resolve('.x-agent-next/verification', `worker-conversation-real-${started}`);
await mkdir(root, { recursive: true });
const evidencePath = join(root, 'evidence.json');
const evidence: Record<string, unknown> = {
  startedAt: new Date(started).toISOString(),
  root,
  ok: false,
  realModel: true,
  realRouter: true,
  nativeHarnesses: [...harnesses],
  isolated: true,
  externalPlatformMessages: false,
  cases: [],
};
const save = () => writeFile(evidencePath, JSON.stringify(evidence, null, 2));
await save();
let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
const watchdog = setTimeout(() => {
  evidence.error = 'Conversation verification exceeded 300 seconds';
  void save().finally(() => process.exit(1));
}, 300_000);
watchdog.unref();
try {
  for (const harness of harnesses) {
    const caseRoot = join(root, harness);
    const inputDir = join(caseRoot, 'input');
    await mkdir(inputDir, { recursive: true });
    const config = runtimeConfig({
      X_AGENT_ID: `conversation-${harness}-${started}`,
      X_AGENT_OWNER_ID: `conversation-owner-${harness}-${started}`,
      X_AGENT_TOKEN: `isolated-conversation-${randomUUID()}`,
      X_AGENT_NEXT_DATA_DIR: join(caseRoot, 'state'),
      X_AGENT_ACTIVATION_DIR: join(caseRoot, 'activation'),
      X_AGENT_READ_ROOT: inputDir,
      X_AGENT_NEXT_ARTIFACT_ROOT: join(caseRoot, 'artifacts'),
      X_AGENT_WORKER_HARNESS: harness,
      X_AGENT_DSH_ENABLED: harness === 'dsh' ? 'true' : 'false',
      X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
      X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
    });
    runtime = await createRuntime(config);
    const local = runtime;
    const outcome: Record<string, unknown> = { harness, ok: false, turns: [] };
    (evidence.cases as unknown[]).push(outcome);
    const nonce = `CONVERSATION_${randomUUID().replaceAll('-', '')}`;
    const first = (await local.api.receive({ sourceId: randomUUID(), text: '你好' })) as {
      information: { id: string };
    };
    const settled = async (minimumEpoch: number, taskId?: string): Promise<Task> => {
      const deadline = Date.now() + 75_000;
      while (Date.now() < deadline) {
        await local.api.tick();
        const task = taskId ? local.services.tasks.get(taskId) : local.services.tasks.list().at(-1);
        if (task && task.assignmentEpoch >= minimumEpoch) {
          if (task.status === 'completed') return task;
          if (
            ['failed', 'waiting_input', 'waiting_decision', 'cancelled', 'recoverable'].includes(task.status)
          )
            throw new Error(
              `Unexpected conversational state: ${task.status}; ${JSON.stringify(local.api.task(task.id))}`,
            );
        }
        await new Promise<void>((done) => setTimeout(done, 150));
      }
      throw new Error(`Conversation ${harness} did not settle: ${JSON.stringify(local.api.snapshot())}`);
    };
    let task = await settled(1);
    outcome.taskId = task.id;
    outcome.firstInformationId = first.information.id;
    const record = (label: string, current: Task) => {
      const run = local.services.execution.listExecutions(current.id).at(-1)!;
      const view = local.api.task(current.id) as {
        assessments: AcceptanceAssessment[];
        deliveredResults: Array<{ assignmentId: string; completionSource: string }>;
      };
      assert.equal(run.placement.harness, harness);
      assert.equal(run.report?.outcome, 'result');
      assert.equal(current.result?.artifacts.length, 0, 'A greeting must not require a synthetic file');
      assert(current.result!.text.trim());
      assert.equal(view.assessments.length, 0, 'No independent acceptance model or synthetic pass record');
      assert.equal(current.completionSource, 'worker');
      assert(current.completedAt);
      assert(
        view.deliveredResults.some(
          (item) => item.assignmentId === run.id && item.completionSource === 'worker',
        ),
      );
      assert.equal(current.repairCount, 0, 'No automatic acceptance repair loop');
      const turn = {
        label,
        taskId: current.id,
        assignmentId: run.id,
        epoch: run.epoch,
        session: run.session,
        text: current.result!.text,
        inputReceipts: local.services.execution
          .inputReceipts(current.id)
          .filter((item) => item.assignmentId === run.id),
        assessments: view.assessments,
        completionSource: current.completionSource,
        deliveredResults: view.deliveredResults,
      };
      (outcome.turns as unknown[]).push(turn);
      return run;
    };
    const firstRun = record('plain greeting', task);
    assert(firstRun.session);
    await local.api.receive({
      sourceId: randomUUID(),
      taskId: task.id,
      followup: true,
      text: '你运行在哪里？',
    });
    task = await settled(task.assignmentEpoch + 1, task.id);
    const locationRun = record('exact original follow-up: where do you run', task);
    assert.equal(locationRun.session?.opaqueRef, firstRun.session.opaqueRef);
    assert.equal(
      local.services.execution.listExecutions(task.id).length,
      2,
      'Two messages must not create an acceptance repair Assignment',
    );
    assert.equal(local.services.tasks.inputs(task.id).length, 2, 'No hidden revise instruction');
    assert.equal(task.criteria.length, 0, 'Router must not invent a greeting acceptance criterion');
    await local.api.receive({
      sourceId: randomUUID(),
      taskId: task.id,
      followup: true,
      text: `这次对话的标记是 ${nonce}。请原样复述这个标记，保持简短。`,
    });
    task = await settled(task.assignmentEpoch + 1, task.id);
    const secondRun = record('new message with unique context', task);
    assert(task.result!.text.includes(nonce));
    assert.equal(secondRun.session?.opaqueRef, firstRun.session.opaqueRef);
    await local.api.receive({
      sourceId: randomUUID(),
      taskId: task.id,
      followup: true,
      text: '我刚才告诉你的对话标记是什么？请只复述它，不要读写文件。',
    });
    task = await settled(task.assignmentEpoch + 1, task.id);
    const thirdRun = record('follow-up uses retained native context', task);
    assert(task.result!.text.includes(nonce), 'The current Worker must answer from retained conversation');
    assert.notEqual(task.result!.text, (outcome.turns as Array<{ text: string }>)[0]!.text);
    assert.equal(thirdRun.session?.opaqueRef, firstRun.session.opaqueRef);
    assert.equal(local.services.tasks.list().length, 1, 'Follow-up must remain in the original Task');
    assert.equal(
      local.services.execution.listExecutions(task.id).length,
      4,
      'Only the four requested conversational turns run',
    );
    assert.equal(local.services.tasks.inputs(task.id).length, 4);
    assert(
      local.services.execution
        .inputReceipts(task.id)
        .some((item) => item.assignmentId === thirdRun.id && item.stage === 'covered'),
    );
    outcome.ok = true;
    await save();
    await runtime.api.close();
    runtime = undefined;
  }
  evidence.ok = true;
} catch (error) {
  evidence.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  await runtime?.api.close();
  clearTimeout(watchdog);
  evidence.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ ok: evidence.ok, evidence: evidencePath, error: evidence.error }));
}
