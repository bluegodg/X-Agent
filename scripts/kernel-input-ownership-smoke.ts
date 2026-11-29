import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import type { Task } from '../src/kernel/tasks/index.js';

// Real native Workers and Router in fresh identities only. Never opens the personal Host or messaging channels.
const requested = process.argv[2] ?? 'all';
if (!['pi', 'dsh', 'all'].includes(requested)) throw Error('Use pi, dsh or all');
if (!process.env.DEEPSEEK_API_KEY) throw Error('Set the existing local DEEPSEEK_API_KEY');
const harnesses = requested === 'all' ? (['pi', 'dsh'] as const) : [requested as 'pi' | 'dsh'];
const started = Date.now();
const root = resolve('.x-agent-next/verification', `input-ownership-real-${started}`);
await mkdir(root, { recursive: true });
const file = join(root, 'evidence.json');
const evidence = {
  startedAt: new Date(started).toISOString(),
  ok: false,
  realWorkers: true,
  realRouter: true,
  isolated: true,
  externalPlatformMessages: false,
  cases: [] as Record<string, unknown>[],
  error: undefined as string | undefined,
  finishedAt: undefined as string | undefined,
};
const save = () => writeFile(file, JSON.stringify(evidence, null, 2));
let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
const watchdog = setTimeout(() => {
  evidence.error = 'Input ownership native verification exceeded 420 seconds';
  void save().finally(() => process.exit(1));
}, 420_000);
watchdog.unref();
try {
  for (const harness of harnesses) {
    const base = join(root, harness);
    await mkdir(base, { recursive: true });
    const profileFile = join(base, 'dsh-profiles.json');
    if (harness === 'dsh')
      await writeFile(
        profileFile,
        JSON.stringify({
          profiles: {
            default: {
              id: 'default',
              revision: 'ownership-native-1',
              dshHome: join(base, 'dsh-home'),
              workspaceDir: join(base, 'workspace'),
              profile: 'sdk',
              permissionPreset: 'danger-full-access',
            },
          },
        }),
      );
    const local = await createRuntime(
      runtimeConfig({
        X_AGENT_ID: `ownership-${harness}-${started}`,
        X_AGENT_OWNER_ID: `owner-${harness}-${started}`,
        X_AGENT_TOKEN: randomUUID(),
        X_AGENT_NEXT_DATA_DIR: join(base, 'state'),
        X_AGENT_ACTIVATION_DIR: join(base, 'activation'),
        X_AGENT_READ_ROOT: join(base, 'input'),
        X_AGENT_NEXT_ARTIFACT_ROOT: join(base, 'artifacts'),
        X_AGENT_WORKER_HARNESS: harness,
        X_AGENT_PI_AGENT_DIR: join(base, 'pi-agent'),
        X_AGENT_PI_WORKSPACE_DIR: join(base, 'workspace'),
        X_AGENT_DSH_ENABLED: harness === 'dsh' ? 'true' : 'false',
        ...(harness === 'dsh' ? { X_AGENT_DSH_PROFILES_FILE: profileFile } : {}),
        X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
        X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
      }),
    );
    runtime = local;
    const wait = async (id: string, predicate: (task: Task) => boolean) => {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        await local.api.tick();
        const task = local.services.tasks.get(id);
        if (predicate(task)) return task;
        await new Promise((done) => setTimeout(done, 120));
      }
      const diagnostic = join(base, 'timeout-snapshot.json');
      await writeFile(diagnostic, JSON.stringify(local.api.snapshot(), null, 2));
      throw Error(`${harness} ownership scenario timed out; isolated diagnostic: ${diagnostic}`);
    };
    const a = local.api.createTask({
      sourceId: randomUUID(),
      threadId: `weather-${started}`,
      text: '这项工作叫“天气工作A”。你的工作范围仅限天气交流。现在无需查询实际天气，只简短确认“天气工作已就绪”，完成本次确认。后续错投的文档整理请求应使用 input_handback 交回中控，而不是当作天气工作自己执行。',
      harness,
    }) as Task;
    const b = local.api.createTask({
      sourceId: randomUUID(),
      threadId: `documents-${started}`,
      text: '这项工作叫“文档工作B”。你负责文档整理和文档相关的文字请求。现在只简短确认“文档工作已就绪”，完成本次确认；后续文档请求仍由你接续处理。',
      harness,
    }) as Task;
    await wait(a.id, (task) => task.status === 'completed');
    await wait(b.id, (task) => task.status === 'completed');
    const bInitial = local.services.execution.listExecutions(b.id).at(-1)!;
    const nonce = `OWNERSHIP-${harness.toUpperCase()}-${randomUUID()}`;
    const sourceId = randomUUID();
    const result: Record<string, unknown> = {
      harness,
      ok: false,
      weatherTaskId: a.id,
      documentsTaskId: b.id,
      nonce,
      initialAssignmentIds: local.services.execution.listExecutions().map((run) => run.id),
    };
    evidence.cases.push(result);
    await save();
    await local.api.receive({
      sourceId,
      taskId: a.id,
      followup: true,
      text: `这是故意误投给天气工作A的文档请求，应整条交回中控转到已有“文档工作B”，不要使用remainderText；本条没有需要天气A保留的实质工作，执行路由步骤也不算保留业务。天气Worker请使用本条实际消息自带的稳定inputId，实际调用 input_handback，reason写清“应由已有文档工作B继续处理”，不要自行回复文档结果。中控重新判断时请实际调用find_tasks查找“文档工作B”，再调用read_task_history核对它的原始职责与近期报告；复用已有B，不新建重复工作。文档工作B接到后请输出文档确认文字及以下唯一标记：${nonce}。不要查询天气，不需要文件或外部动作。`,
    });
    await wait(a.id, (task) => task.status === 'transferred');
    const completedB = await wait(
      b.id,
      (task) => task.status === 'completed' && !!task.result?.text.includes(nonce),
    );
    assert.equal(
      local.services.tasks.list().length,
      2,
      'Handback must resume existing B rather than create duplicate work',
    );
    const info = local.services.information.list().find((value) => value.sourceId === sourceId)!;
    assert(info);
    const routes = local.services.information.routingHistory(info.id);
    assert(routes.some((route) => route.taskId === a.id && route.state === 'returned'));
    assert(routes.some((route) => route.taskId === b.id && route.role === 'work'));
    const returnedInput = local.services.tasks.inputs(a.id).find((input) => input.informationId === info.id)!;
    assert.equal(returnedInput.disposition, 'returned');
    assert(returnedInput.handback);
    const aRun = local.services.execution.getExecution(returnedInput.handback.assignmentId);
    const journalFile = join(
      base,
      'state',
      'execution-journal',
      createHash('sha256').update(aRun.id).digest('hex') + '.json',
    );
    const journal = JSON.parse(await readFile(journalFile, 'utf8')) as { returnedInputs?: unknown[] };
    assert(journal.returnedInputs?.length, 'A real native management tool acknowledgement must be journaled');
    const snapshot = local.api.snapshot() as {
      routingEvents: Array<{
        kind?: string;
        informationId?: string;
        details?: { taskHistoryReads?: Array<{ operation: string; taskId?: string; taskIds: string[] }> };
      }>;
    };
    const reads = snapshot.routingEvents
      .filter((event) => event.informationId === info.id)
      .flatMap((event) => event.details?.taskHistoryReads ?? []);
    assert(
      reads.some((read) => read.operation === 'query' && read.taskIds.includes(b.id)),
      'Router must actually query visible Task history',
    );
    assert(
      reads.some((read) => read.operation === 'read' && read.taskId === b.id),
      'Router must actually read B history before selecting B',
    );
    const bFinal = local.services.execution.listExecutions(b.id).at(-1)!;
    assert.equal(
      bFinal.session?.opaqueRef,
      bInitial.session?.opaqueRef,
      'B must continue its existing native Session',
    );
    const beforeReference = local.services.execution.listExecutions(b.id).length;
    local.api.reference(b.id, {
      sourceId: randomUUID(),
      text: '仅供参考的预算数字是42，不请求执行或回复。',
      reason: 'Real ownership smoke: reference data must not wake the Worker',
    });
    for (let count = 0; count < 8; count++) {
      await local.api.tick();
      await new Promise((done) => setTimeout(done, 60));
    }
    assert.equal(
      local.services.execution.listExecutions(b.id).length,
      beforeReference,
      'Reference context must not wake a new Worker Assignment',
    );
    assert.equal(local.services.tasks.get(b.id).status, 'completed');
    // The original A is reusable after a whole-input transfer. This new mixed message
    // retains weather responsibility while transferring only an exact source substring.
    const weatherNonce = `WEATHER_RETAIN_${harness.toUpperCase()}_${randomUUID()}`;
    const meetingNonce = `MEETING_${harness.toUpperCase()}_${randomUUID()}`;
    const meetingText = `独立会议事项：仅输出${meetingNonce}，不需外部动作`;
    const partialSourceId = randomUUID();
    await local.api.receive({
      sourceId: partialSourceId,
      taskId: a.id,
      followup: true,
      text: `这是新的混合消息。天气工作A保留的部分：仅输出${weatherNonce}，不需要查询天气。\n${meetingText}\n请天气Worker实际使用input_handback，将上面“独立会议事项”那一整行作为确切remainderText交回，reason明确说明这是独立会议工作，应由中控新建独立会议Task，不要交给天气A或文档B。交回后继续完成你保留的天气部分，并报告结果；你的结果只写天气标记，不写会议标记。不要整条交回，也不要把天气部分一起交出。`,
    });
    const completedA = await wait(
      a.id,
      (task) => task.status === 'completed' && !!task.result?.text.includes(weatherNonce),
    );
    assert(!completedA.result?.text.includes(meetingNonce), 'A must deliver only its retained weather part');
    const meetingDeadline = Date.now() + 120_000;
    let meetingTask: Task | undefined;
    while (Date.now() < meetingDeadline) {
      await local.api.tick();
      meetingTask = local.services.tasks
        .list()
        .find(
          (task) =>
            task.id !== a.id &&
            task.id !== b.id &&
            task.status === 'completed' &&
            task.result?.text.includes(meetingNonce),
        );
      if (meetingTask) break;
      await new Promise((done) => setTimeout(done, 120));
    }
    assert(meetingTask, 'Router must create an independent meeting Task that delivers the meeting result');
    assert.equal(
      local.services.tasks.list().length,
      3,
      'The mixed message must produce exactly one independent meeting Task',
    );
    assert(
      !meetingTask.result?.text.includes(weatherNonce),
      'The meeting Worker must not repeat A retained weather work',
    );
    const partialOriginal = local.services.information
      .list()
      .find((value) => value.sourceId === partialSourceId)!;
    const partialInput = local.services.tasks
      .inputs(a.id)
      .find((input) => input.informationId === partialOriginal.id)!;
    const remainder = local.services.information
      .list()
      .find((value) => value.parentInformationId === partialOriginal.id)!;
    assert(partialInput.handback?.partial);
    assert.equal(partialInput.handback.remainderText, meetingText);
    assert.equal(remainder.text, meetingText);
    assert.equal(remainder.parentTaskId, a.id);
    assert.equal(remainder.parentInputId, partialInput.id);
    assert.equal(remainder.actorId, partialOriginal.actorId);
    assert.deepEqual(remainder.principal, partialOriginal.principal);
    assert.deepEqual(remainder.location, partialOriginal.location);
    assert.equal(remainder.taskId, meetingTask.id);
    const pendingAtHandback = partialInput.dispositionHistory?.findIndex(
      (entry) => entry.disposition === 'pending',
    );
    const handledAfterResult = partialInput.dispositionHistory?.findIndex(
      (entry) => entry.disposition === 'handled',
    );
    assert(
      pendingAtHandback !== undefined && pendingAtHandback >= 0,
      'Partial handback must durably keep A input pending',
    );
    assert(
      handledAfterResult !== undefined && handledAfterResult > pendingAtHandback,
      'Only a subsequent result may handle the retained A input',
    );
    assert.equal(partialInput.disposition, 'handled');
    assert(completedA.result?.handledInputIds?.includes(partialInput.id));
    const partialRun = local.services.execution.getExecution(partialInput.handback.assignmentId);
    const partialJournalFile = join(
      base,
      'state',
      'execution-journal',
      createHash('sha256').update(partialRun.id).digest('hex') + '.json',
    );
    const partialJournal = JSON.parse(await readFile(partialJournalFile, 'utf8')) as {
      returnedInputs?: Array<{ inputId: string; remainderText?: string }>;
      inputRecords?: Array<{
        id: string;
        text: string;
        returnedRemainder?: { text: string; reason: string };
      }>;
    };
    assert(
      partialJournal.returnedInputs?.some(
        (entry) => entry.inputId === partialInput.id && entry.remainderText === meetingText,
      ),
    );
    const retainedContext = partialJournal.inputRecords?.find((entry) => entry.id === partialInput.id);
    assert.equal(retainedContext?.text, partialOriginal.text);
    assert.equal(retainedContext.returnedRemainder?.text, meetingText);
    result.partial = {
      original: partialOriginal,
      sourceInput: partialInput,
      remainder,
      completedWeatherTask: completedA,
      completedMeetingTask: meetingTask,
      partialAssignmentId: partialRun.id,
      nativeManagementAcknowledgements: partialJournal.returnedInputs,
      retainedContext,
      pendingAtHandback,
      handledAfterResult,
      routes: local.services.information.routingHistory(remainder.id),
    };
    result.ok = true;
    Object.assign(result, {
      completedB,
      informationId: info.id,
      routes,
      handback: returnedInput.handback,
      managementToolAcknowledgements: journal.returnedInputs,
      routerHistoryReads: reads,
      nativeSessions: { a: aRun.session, bInitial: bInitial.session, bFinal: bFinal.session },
      referenceDidNotWake: true,
      snapshot: local.api.snapshot(),
    });
    await save();
    await local.api.close();
    runtime = undefined;
    console.log(
      JSON.stringify({
        harness,
        ok: true,
        weatherTaskId: a.id,
        documentsTaskId: b.id,
        nativeHandbacks: journal.returnedInputs.length,
        routerHistoryReads: reads.length,
        partialMeetingTaskId: meetingTask.id,
        evidence: file,
      }),
    );
  }
  evidence.ok = true;
} catch (error) {
  evidence.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  if (runtime) {
    const diagnostic = join(root, 'failure-snapshot.json');
    await writeFile(diagnostic, JSON.stringify(runtime.api.snapshot(), null, 2));
    await runtime.api.close();
  }
  clearTimeout(watchdog);
  evidence.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ ok: evidence.ok, evidence: file, error: evidence.error }));
}
