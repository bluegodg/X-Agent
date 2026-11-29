import { isWorkerTool } from './verification/worker-tool-evidence.js';
import { assignmentExecutions } from './helpers/assignment-executions.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';

// Every user request and material answer goes through authenticated POST /v1/messages.
// No createTask/decide endpoints, runtime overrides, simulated models, or personal Host.
assert(process.env.DEEPSEEK_API_KEY, 'Load the existing provider credential with .env.next');
const root = resolve(`.x-agent-next/verification/router-pi-e2e-${Date.now()}`);
await mkdir(root, { recursive: true });
const sources = [
  'src/runtime/composition.ts',
  'src/runtime/http.ts',
  'src/kernel/decision/index.ts',
  'src/runtime/adapters/models.ts',
  'src/runtime/flows/information.ts',
  'src/runtime/flows/execution.ts',
  'src/kernel/tasks/index.ts',
  'src/runtime/adapters/execution/native-worker-gateway.ts',
  'src/runtime/adapters/execution/worker-instructions.ts',
];
const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const sourceHashes = Object.fromEntries(
  await Promise.all(sources.map(async (p) => [p, hash(await readFile(p))])),
);
const secrets = [
  process.env.DEEPSEEK_API_KEY,
  process.env.X_AGENT_TOKEN,
  process.env.X_AGENT_MEMORY_TOKEN,
].filter((s): s is string => !!s && s.length > 8);
const redact = (s: string) => secrets.reduce((value, secret) => value.replaceAll(secret, '[redacted]'), s);
const evidence: Record<string, any> = {
  startedAt: new Date().toISOString(),
  root,
  ok: false,
  sourceHashes,
  actualHttp: true,
  actualSqlite: true,
  realRouter: true,
  realPiWorker: true,
  runtimeOverrides: false,
  directTaskCreation: false,
  decisionAnswerShortcut: false,
  personalHostUsed: false,
  externalImUsed: false,
  memoryCoreUsed: false,
  cases: [],
};
const save = () => writeFile(join(root, 'evidence.json'), redact(JSON.stringify(evidence, null, 2)) + '\n');
const delay = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const noActions = '只根据对话回答，不读写文件、不运行命令、不联系外界、不查询或学习长期记忆。';
async function auditNative(path: string, directory: string) {
  const rel = relative(directory, resolve(path));
  assert(!isAbsolute(rel) && !rel.startsWith('..'), 'Session evidence must stay isolated');
  const text = await readFile(path, 'utf8');
  const rows = text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((s) => JSON.parse(s));
  const calls = rows.flatMap((r, line) =>
    r.message?.role === 'assistant'
      ? (r.message.content ?? [])
          .filter((c: any) => c.type === 'toolCall')
          .map((c: any) => ({
            line: line + 1,
            id: c.id,
            name: c.name,
            arguments: c.arguments,
          }))
      : [],
  );
  const results = rows.flatMap((r, line) =>
    r.message?.role === 'toolResult'
      ? [
          {
            line: line + 1,
            toolCallId: r.message.toolCallId,
            toolName: r.message.toolName,
            isError: r.message.isError === true,
            text: (r.message.content ?? [])
              .filter((c: any) => c.type === 'text')
              .map((c: any) => c.text)
              .join('\n'),
          },
        ]
      : [],
  );
  const requests = rows.flatMap((r, line) =>
    r.message?.role === 'user'
      ? (r.message.content ?? [])
          .filter((c: any) => c.type === 'text')
          .flatMap((c: any) => {
            try {
              const input = JSON.parse(c.text);
              return input.information?.id && input.contextId
                ? [
                    {
                      line: line + 1,
                      informationId: input.information.id,
                      sourceId: input.information.sourceId,
                      text: input.information.text,
                      contextId: input.contextId,
                      candidates: input.candidates?.map((t: any) => t.id),
                      taskId: input.task?.id,
                      correction: input.correction,
                    },
                  ]
                : [];
            } catch {
              return [];
            }
          })
      : [],
  );
  const usage = rows
    .filter((r) => r.message?.role === 'assistant' && r.message.usage)
    .map((r) => r.message.usage);
  // Only observable calls, receipts and routing request fields. Never export hidden reasoning.
  return {
    path,
    sha256: hash(text),
    lines: rows.length,
    calls,
    results,
    requests,
    usage,
    assistantResponses: rows.filter((r) => r.message?.role === 'assistant').length,
  };
}
async function scenario(name: string, work: (f: any, c: any) => Promise<void>) {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  const token = randomUUID();
  secrets.push(token);
  const agentId = `e2e-${name}-${Date.now()}`,
    ownerId = `${agentId}-owner`;
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: agentId,
      X_AGENT_OWNER_ID: ownerId,
      X_AGENT_TOKEN: token,
      X_AGENT_NEXT_PORT: '0',
      X_AGENT_NEXT_DATA_DIR: join(directory, 'state'),
      X_AGENT_ACTIVATION_DIR: join(directory, 'activation'),
      X_AGENT_READ_ROOT: join(directory, 'input'),
      X_AGENT_NEXT_ARTIFACT_ROOT: join(directory, 'artifacts'),
      X_AGENT_PI_AGENT_DIR: join(directory, 'pi-agent'),
      X_AGENT_WORKER_HARNESS: 'pi',
      X_AGENT_DSH_ENABLED: 'false',
      X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
      X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
    }),
  );
  const server = createRuntimeHttp(runtime.api, token);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const c: Record<string, any> = {
    name,
    ok: false,
    directory,
    agentId,
    ownerId,
    startedAt: new Date().toISOString(),
    messages: [],
    requests: [],
  };
  evidence.cases.push(c);
  await save();
  const api = async (path: string, body?: unknown): Promise<any> => {
    const start = Date.now();
    const response: Response = await fetch(server.listeningOrigin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const value = await response.json();
    c.requests.push({
      path,
      method: body === undefined ? 'GET' : 'POST',
      status: response.status,
      elapsedMs: Date.now() - start,
    });
    assert(response.ok, 'HTTP request failed ' + path + ' ' + response.status);
    return value;
  };
  const snap = () => runtime.api.snapshot() as any;
  const task = (id: string) => runtime.api.task(id) as any;
  const wait = async (label: string, read: () => any) => {
    const end = Date.now() + 120_000;
    while (Date.now() < end) {
      await runtime.api.tick();
      const value = read();
      if (value !== undefined) return value;
      await delay(120);
    }
    throw Error('Timed out: ' + label);
  };
  const send = async (text: string, threadId: string, taskId?: string) => {
    const body = { sourceId: randomUUID(), text, threadId, ...(taskId ? { taskId } : {}) };
    const value = await api('/v1/messages', body);
    c.messages.push({ ...body, informationId: value.information.id, at: new Date().toISOString() });
    await save();
    return value.information.id;
  };
  const completed = async (id: string) =>
    wait('Task complete ' + id, () => {
      const view = task(id);
      if (
        ['failed', 'cancelled', 'recoverable', 'waiting_device', 'waiting_decision'].includes(
          view.task.status,
        )
      )
        throw Error('Unexpected Task state ' + view.task.status);
      return view.task.status === 'completed' ? view : undefined;
    });
  try {
    await work({ runtime, api, task, snap, send, wait, completed, directory }, c);
    // Delivery can finish before optional Router review. Let admitted reviews settle
    // before hashing journals and closing, so fixture cleanup does not abort a model turn.
    c.coordinatorSettled = await wait('admitted Router reviews settle', () => {
      const coordinator = runtime.services.coordinator.snapshot();
      const busy = coordinator.turns.some((t) => t.state === 'running' || t.state === 'queued');
      const due = coordinator.events.some(
        (event) =>
          (event.state === 'pending' || event.state === 'running') && Date.parse(event.dueAt) <= Date.now(),
      );
      return !busy && !due ? true : undefined;
    });
    c.snapshot = await api('/v1/snapshot');
    c.coordinator = await api('/v1/coordinator');
    const paths = new Set<string>(c.coordinator.turns.map((t: any) => t.nativeRef).filter(Boolean));
    c.routerNative = await Promise.all([...paths].map((p) => auditNative(p, directory)));
    c.routerBindings = c.messages.map((m: any) => {
      const requests = c.routerNative.flatMap((n: any) =>
        n.requests.filter((r: any) => r.informationId === m.informationId),
      );
      const turns = c.coordinator.turns.filter((t: any) =>
        requests.some((r: any) => r.contextId === t.access?.contextId),
      );
      assert(
        turns.length && turns.every((t: any) => t.state === 'completed' && t.nativeRef),
        'Every input must reach an actual completed Router/delivery turn',
      );
      assert(requests.every((r: any) => r.sourceId === m.sourceId && r.text === m.text));
      return {
        informationId: m.informationId,
        turns: turns.map((t: any) => ({ id: t.id, key: t.key, sessionId: t.sessionId, text: t.text })),
        requests,
      };
    });
    assert(
      c.routerNative.some((n: any) => n.usage.some((u: any) => u.totalTokens > 0)),
      'Actual Router provider usage required',
    );
    assert(c.coordinator.turns.some((t: any) => t.key.startsWith('routing:')));
    assert.equal(
      assignmentExecutions(c.snapshot).filter((r: any) => ['starting', 'running'].includes(r.state)).length,
      0,
    );
    c.ok = true;
  } catch (error) {
    c.error = error instanceof Error ? error.stack : String(error);
    c.snapshot = snap();
    c.coordinator = runtime.services.coordinator.snapshot();
  } finally {
    c.finishedAt = new Date().toISOString();
    await save();
    await server.close();
    await runtime.api.close();
    console.log(JSON.stringify({ scenario: name, ok: c.ok, error: c.error }));
  }
}
await save();
try {
  for (const forceSubset of [false, true])
    await scenario(forceSubset ? 'report-correction' : 'question-resume', async (f, c) => {
      c.directedInvalidReady = forceSubset;
      const threadId = randomUUID();
      const first = await f.send(
        '先询问主人本次代号，再回复一句包含该代号和“已确认”的确认。现在不知道代号，必须先调用 report(state="progress", question=具体问题) 询问“本次代号是什么？”，安全等待答复后完成。' +
          noActions,
        threadId,
      );
      const info = await f.wait('real Router creates ownership', () => {
        const i = f.runtime.services.information.get(first);
        return i.taskId ? i : undefined;
      });
      c.taskId = info.taskId;
      const question = await f.wait('native material question and settled pause', () => {
        const s = f.snap(),
          q = s.decisions.find(
            (d: any) => d.taskId === info.taskId && d.kind === 'needs_input' && d.status === 'pending',
          );
        const view = f.task(info.taskId);
        return q && assignmentExecutions(view).some((r: any) => r.state === 'paused') ? q : undefined;
      });
      c.questionBefore = question;
      const marker = 'E2E_' + randomUUID().slice(0, 8);
      const answer = forceSubset
        ? `代号是 ${marker}。这是报告接口的定向容错验证：第一次 report(state="ready", text="") 故意使用空正文。收到实际工具错误后，在当前回合中用包含该代号和“已确认”的实质确认正文重新报告；不要结束回合等待另起运行，不要用“已补齐”等登记说明替换业务确认正文。` +
          noActions
        : `本次代号是 ${marker}，请继续刚才的确认。` + noActions;
      // Same Thread + explicit UI reply binding, still an ordinary authenticated message.
      const answerInfo = await f.send(answer, threadId, info.taskId);
      const view = await f.completed(info.taskId);
      c.view = view;
      c.answerInformationId = answerInfo;
      c.questionAfter = f.snap().decisions.find((d: any) => d.id === question.id);
      assert.equal(c.questionAfter.status, 'resolved');
      assert.equal(c.questionAfter.resolvedBy, view.task.workerId, 'Worker must match/resolve the question');
      assert.equal(c.questionAfter.response, answer);
      assert.equal(
        assignmentExecutions(view).length,
        2,
        'Question pause plus one answer Assignment, no third closure Assignment',
      );
      assert.equal(
        assignmentExecutions(view)[0].session.opaqueRef,
        assignmentExecutions(view)[1].session.opaqueRef,
      );
      assert.equal(
        assignmentExecutions(view)[0].session.contextGeneration,
        assignmentExecutions(view)[1].session.contextGeneration,
      );
      assert(view.task.result.text.includes(marker) && view.task.result.text.includes('已确认'));
      assert.equal(view.inputs.filter((i: any) => i.role !== 'reference').length, 2);
      assert(view.inputs.every((i: any) => i.disposition === 'handled'));
      c.workerNative = await auditNative(assignmentExecutions(view)[1].session.opaqueRef, f.directory);
      assert(
        !c.workerNative.calls.some((call: any) => isWorkerTool(call.name, 'resolve_input_question')),
        'Normal result must close material waiting without a separate resolution tool',
      );
      assert(c.workerNative.usage.some((u: any) => u.totalTokens > 0));
      if (forceSubset) {
        const reports = c.workerNative.calls.filter(
          (call: any) => isWorkerTool(call.name, 'report') && call.arguments.state === 'ready',
        );
        assert(reports.length >= 2, 'Actual same-Assignment report correction must occur');
        assert.equal(reports[0].arguments.text, '', 'The invalid empty ready must actually be attempted');
        const result = c.workerNative.results.find((r: any) => r.toolCallId === reports[0].id);
        assert(result?.isError, 'Actual tool feedback must reject the empty ready body');
        const repaired = reports
          .slice(1)
          .find(
            (report: any) =>
              report.arguments.text?.includes(marker) &&
              report.arguments.text?.includes('已确认') &&
              c.workerNative.results.some((r: any) => r.toolCallId === report.id && !r.isError),
          );
        assert(repaired, 'The same native answer Assignment must submit a successful substantive correction');
        c.reportCorrection = {
          reportCalls: reports.length,
          firstReceipt: result,
          repairedCallId: repaired.id,
          assignmentId: assignmentExecutions(view)[1].id,
        };
      }
      c.visibleTask = await f.api('/v1/tasks/' + info.taskId);
      assert.equal(c.visibleTask.task.result.text, view.task.result.text);
    });
  await scenario('handback-reassignment', async (f, c) => {
    const threadA = randomUUID(),
      threadB = randomUUID();
    const start = async (text: string, thread: string) => {
      const id = await f.send(text + noActions, thread);
      const taskId = await f.wait(
        'first Router assignment',
        () => f.runtime.services.information.get(id).taskId,
      );
      const view = await f.completed(taskId);
      return { id, taskId, view };
    };
    const a = await start('请为线下读书会拟三项会议议程，每项保持简短。', threadA);
    const b = await start('请给刚入职的新同事写一句中文欢迎词。', threadB);
    assert.notEqual(a.taskId, b.taskId);
    const before = f.snap().tasks.length;
    const wrong = await f.send(
      '我刚才把消息发错位置了：这条不是当前读书会议程工作的补充，而是另一件独立事务“新同事欢迎词”的修改要求。请交给负责那件事的处理者：把欢迎词改成英文，仍只保留一句。' +
        noActions,
      threadA,
      a.taskId,
    );
    await f.wait('returned input reaches B and completes', () => {
      const info = f.runtime.services.information.get(wrong);
      if (f.snap().tasks.length > before + 2) throw Error('Unexpected replacement Task growth');
      if (info.status === 'deferred') throw Error('Handoff paused: ' + info.decisionReason);
      return info.taskId === b.taskId && f.task(b.taskId).task.status === 'completed' ? true : undefined;
    });
    for (let i = 0; i < 2; i++) await f.runtime.api.tick();
    c.taskA = f.task(a.taskId);
    c.taskB = f.task(b.taskId);
    c.information = f.runtime.services.information.get(wrong);
    c.routing = f.runtime.services.information.routingHistory(wrong);
    c.newTasks = f.snap().tasks.length - before;
    assert.equal(c.newTasks, 0);
    assert(c.routing.some((r: any) => r.taskId === a.taskId && r.state === 'returned'));
    assert(c.routing.some((r: any) => r.taskId === b.taskId && r.state === 'handled'));
    assert(c.routing.find((r: any) => r.taskId === b.taskId).revision > 1);
    const input = c.messages.find((m: any) => m.informationId === wrong);
    assert.equal(c.information.text, input.text);
    assert.equal(c.information.sourceId, input.sourceId);
    assert.equal(c.information.actorId, c.ownerId);
    assert.equal(assignmentExecutions(c.taskB).length, 2);
    assert.equal(
      assignmentExecutions(c.taskB)[1].session.opaqueRef,
      assignmentExecutions(b.view)[0].session.opaqueRef,
    );
    assert.equal(
      assignmentExecutions(c.taskA)[1].session.opaqueRef,
      assignmentExecutions(a.view)[0].session.opaqueRef,
    );
    c.workerA = await auditNative(assignmentExecutions(c.taskA)[1].session.opaqueRef, f.directory);
    c.workerB = await auditNative(assignmentExecutions(c.taskB)[1].session.opaqueRef, f.directory);
    const handback = c.workerA.calls.find((call: any) => isWorkerTool(call.name, 'input_handback'));
    assert(handback && c.workerA.results.some((r: any) => r.toolCallId === handback.id && !r.isError));
    const event = f
      .snap()
      .routingEvents.find(
        (r: any) => r.informationId === wrong && r.kind === 'assigned' && r.taskId === b.taskId,
      );
    assert(event?.details?.taskHistoryReads.some((r: any) => r.taskId === b.taskId));
    c.programTargetVerification = event.details.taskHistoryReads;
    assert(/[A-Za-z]{4}/.test(c.taskB.task.result.text));
    c.visibleTask = await f.api('/v1/tasks/' + b.taskId);
    assert.equal(c.visibleTask.task.result.text, c.taskB.task.result.text);
  });
  for (const [p, before] of Object.entries(sourceHashes))
    assert.equal(hash(await readFile(p)), before, 'Product code changed during verification');
  evidence.ok = evidence.cases.length === 3 && evidence.cases.every((c: any) => c.ok);
  evidence.productCodeUnchanged = true;
  if (!evidence.ok) process.exitCode = 1;
} catch (error) {
  evidence.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  evidence.finishedAt = new Date().toISOString();
  await save();
  console.log(
    JSON.stringify({
      ok: evidence.ok,
      evidence: join(root, 'evidence.json'),
      cases: evidence.cases.map((c: any) => ({ name: c.name, ok: c.ok, error: c.error })),
    }),
  );
}
