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
const root = resolve(`.x-agent-next/verification/historical-pi-real-${Date.now()}`);
const selectedCases = process.env.X_AGENT_SMOKE_CASES
  ? new Set(process.env.X_AGENT_SMOKE_CASES.split(',').filter(Boolean))
  : undefined;
await mkdir(root, { recursive: true });
await writeFile(join(root, 'script.ts.txt'), await readFile(new URL(import.meta.url), 'utf8'));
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
  'src/kernel/execution/contracts.ts',
  'src/kernel/memory/coordinator.ts',
  'src/kernel/memory/types.ts',
  'src/runtime/flows/memory.ts',
  'src/runtime/flows/coordinator.ts',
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
  purpose: 'Historical HTTP message ownership and Worker lifecycle regressions',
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
  if (selectedCases && !selectedCases.has(name)) return;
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
  const scenarioDeadline = Date.now() + 120_000;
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
    const end = scenarioDeadline;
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
      // Reliable ownership and an idle Worker deliberately bypass a model timing
      // turn. Verify the actual authorized route and native consumption instead
      // of requiring a redundant Router request for every followup.
      let directRoute: unknown;
      if (turns.length) {
        assert(turns.every((t: any) => t.state === 'completed' && t.nativeRef));
      } else {
        const information = runtime.services.information.get(m.informationId);
        assert.equal(information.sourceId, m.sourceId);
        assert.equal(information.text, m.text);
        const route = runtime.services.information
          .routingHistory(m.informationId)
          .find(
            (route) =>
              route.role === 'work' && route.state === 'handled' && route.deliveryIntent?.source === 'rule',
          );
        assert(route?.taskId, 'A model-free input needs a handled rule-owned work route');
        const input = runtime.services.tasks
          .inputs(route.taskId)
          .find((input) => input.informationId === m.informationId && input.disposition === 'handled');
        assert(input, 'The rule-routed input must actually be handled');
        const receipts = runtime.services.execution
          .inputReceipts(route.taskId)
          .filter(
            (receipt) => receipt.inputId === input.id && receipt.stage === 'covered' && receipt.nativeEntryId,
          );
        assert(receipts.length, 'The direct input needs actual covered native receipt evidence');
        assert(
          receipts.every((receipt) => receipt.delivery?.busy === false),
          'Busy delivery without a Router timing decision is not the idle fast path',
        );
        directRoute = { route, receiptIds: receipts.map((receipt) => receipt.id) };
      }
      assert(requests.every((r: any) => r.sourceId === m.sourceId && r.text === m.text));
      return {
        informationId: m.informationId,
        turns: turns.map((t: any) => ({ id: t.id, key: t.key, sessionId: t.sessionId, text: t.text })),
        requests,
        ...(directRoute ? { directRoute } : {}),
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
    c.snapshot = snap();
    c.coordinator = runtime.services.coordinator.snapshot();
    const nativePaths = new Set<string>(
      [
        ...c.coordinator.turns.map((turn: any) => turn.nativeRef),
        ...assignmentExecutions(c.snapshot).map((run: any) => run.session?.opaqueRef),
      ].filter(Boolean),
    );
    c.nativeJournals = await Promise.all(
      [...nativePaths].map(async (path) => {
        try {
          return await auditNative(path, directory);
        } catch (error) {
          return { path, error: String(error) };
        }
      }),
    );
    c.finishedAt = new Date().toISOString();
    await save();
    await server.close();
    await runtime.api.close();
    console.log(JSON.stringify({ scenario: name, ok: c.ok, error: c.error }));
  }
}

async function startWork(f: any, text: string, threadId: string) {
  const informationId = await f.send(text + noActions, threadId);
  const taskId = await f.wait(
    'real Router assigns the request',
    () => f.runtime.services.information.get(informationId).taskId,
  );
  const view = await f.completed(taskId);
  return { informationId, taskId, view };
}
const assertNoIndependentReview = (view: any) => assert.deepEqual(view.assessments, []);
await save();
try {
  await scenario('hello-location', async (f, c) => {
    const thread = randomUUID();
    const hello = await startWork(f, '你好。', thread);
    c.first = hello;
    const second = await f.send('你运行在哪里？' + noActions, thread, hello.taskId);
    c.view = await f.wait('same Task handles the follow-up', () => {
      const view = f.task(hello.taskId);
      return view.inputs.some(
        (input: any) => input.informationId === second && input.disposition === 'handled',
      ) && view.task.status === 'completed'
        ? view
        : undefined;
    });
    assert.equal(
      assignmentExecutions(c.view).length,
      2,
      'Each ordinary turn needs one assignment, with no extra administrative assignment',
    );
    assert.equal(
      assignmentExecutions(c.view)[0].session.opaqueRef,
      assignmentExecutions(c.view)[1].session.opaqueRef,
    );
    assert.equal(f.snap().tasks.length, 1);
    assertNoIndependentReview(c.view);
    c.secondInformationId = second;
    c.workerNative = await auditNative(assignmentExecutions(c.view)[1].session.opaqueRef, f.directory);
    assert(c.workerNative.usage.some((usage: any) => usage.totalTokens > 0));
    assert(!c.workerNative.calls.some((call: any) => isWorkerTool(call.name, 'resolve_input_question')));
    const finalText = c.view.task.result.text;
    c.outputObservation = {
      firstReply: hello.view.task.result.text,
      finalReply: finalText,
      repeatsGreeting: /你好|您好/.test(finalText),
      outputLocationClaimUnverified: true,
    };
    assert(
      !c.outputObservation.repeatsGreeting,
      'Location reply should not be forced to repeat the prior greeting',
    );
    assert(assignmentExecutions(c.view).every((run: any) => run.report?.outcome === 'result'));
  });

  await scenario('cancelled-subscription', async (f, c) => {
    const thread = randomUUID();
    const initial = await f.send(
      '请先通过 report(state="progress", question=具体问题) 询问主人要写哪一种摘要，再结束回合等待材料；现在不要自行拟定摘要。' +
        noActions,
      thread,
    );
    const oldTaskId = await f.wait(
      'initial Task ownership',
      () => f.runtime.services.information.get(initial).taskId,
    );
    await f.wait('initial Worker safely waits', () => {
      const view = f.task(oldTaskId);
      return view.task.status === 'waiting_input' &&
        assignmentExecutions(view).some((run: any) => run.state === 'paused')
        ? true
        : undefined;
    });
    c.oldTaskId = oldTaskId;
    c.subscriptionBefore = f.runtime.services.information
      .listSubscriptions()
      .filter((subscription: any) => subscription.taskId === oldTaskId);
    assert(c.subscriptionBefore.length > 0, 'The historical subscription must actually exist');
    await f.api('/v1/tasks/' + oldTaskId + '/stop', {});
    await f.wait('owner cancellation confirmed', () =>
      f.task(oldTaskId).task.status === 'cancelled' ? true : undefined,
    );
    const oldExecutionCount = assignmentExecutions(f.task(oldTaskId)).length;
    const newInformationId = await f.send('新请求：请用一句话说明彩虹是怎样形成的。' + noActions, thread);
    const current = await f.wait('Router rejudges instead of reviving the cancelled Task', () => {
      const information = f.runtime.services.information.get(newInformationId);
      if (information.status === 'deferred')
        throw Error('New message was deferred: ' + information.decisionReason);
      return information.taskId && information.taskId !== oldTaskId ? information : undefined;
    });
    c.newTask = await f.completed(current.taskId);
    c.oldTask = f.task(oldTaskId);
    c.newInformation = f.runtime.services.information.get(newInformationId);
    c.routing = f.runtime.services.information.routingHistory(newInformationId);
    assert.equal(c.oldTask.task.status, 'cancelled');
    assert.equal(assignmentExecutions(c.oldTask).length, oldExecutionCount);
    assert(c.routing.some((route: any) => route.taskId === current.taskId && route.state === 'handled'));
    assert(!c.routing.some((route: any) => route.taskId === oldTaskId && route.state === 'handled'));
    assert.equal(f.snap().tasks.length, 2);
    assertNoIndependentReview(c.newTask);
    c.workerNative = await auditNative(assignmentExecutions(c.newTask).at(-1).session.opaqueRef, f.directory);
    assert(c.workerNative.usage.some((usage: any) => usage.totalTokens > 0));
  });

  await scenario('explicit-handback', async (f, c) => {
    const threadA = randomUUID(),
      threadB = randomUUID();
    const a = await startWork(f, '请为线下读书会拟三项会议议程，每项保持简短。', threadA);
    const b = await startWork(f, '请给刚入职的新同事写一句中文欢迎词。', threadB);
    assert.notEqual(a.taskId, b.taskId);
    c.initialA = a;
    c.initialB = b;
    const count = f.snap().tasks.length;
    const wrong = await f.send(
      '我刚才把消息发错位置了：这条不是当前读书会议程工作的补充，而是另一件独立事务“新同事欢迎词”的修改要求。请交给负责那件事的处理者：把欢迎词改成英文，仍只保留一句。' +
        noActions,
      threadA,
      a.taskId,
    );
    await f.wait('A hands back and Router selects the existing B', () => {
      const information = f.runtime.services.information.get(wrong);
      if (f.snap().tasks.length > count + 1) throw Error('Replacement Task growth after handback');
      if (information.status === 'deferred') throw Error('Handoff paused: ' + information.decisionReason);
      const view = f.task(b.taskId);
      return information.taskId === b.taskId &&
        view.inputs.some((input: any) => input.informationId === wrong && input.disposition === 'handled') &&
        view.task.status === 'completed'
        ? true
        : undefined;
    });
    c.taskA = f.task(a.taskId);
    c.taskB = f.task(b.taskId);
    c.information = f.runtime.services.information.get(wrong);
    c.routing = f.runtime.services.information.routingHistory(wrong);
    c.newTasks = f.snap().tasks.length - count;
    assert.equal(c.newTasks, 0);
    assert(c.routing.some((route: any) => route.taskId === a.taskId && route.state === 'returned'));
    assert(
      c.routing.some(
        (route: any) => route.taskId === b.taskId && route.state === 'handled' && route.revision > 1,
      ),
    );
    assert.equal(
      assignmentExecutions(c.taskA).at(-1).session.opaqueRef,
      assignmentExecutions(a.view)[0].session.opaqueRef,
    );
    assert.equal(
      assignmentExecutions(c.taskB).at(-1).session.opaqueRef,
      assignmentExecutions(b.view)[0].session.opaqueRef,
    );
    c.workerA = await auditNative(assignmentExecutions(c.taskA).at(-1).session.opaqueRef, f.directory);
    c.workerB = await auditNative(assignmentExecutions(c.taskB).at(-1).session.opaqueRef, f.directory);
    const handback = c.workerA.calls.find((call: any) => isWorkerTool(call.name, 'input_handback'));
    assert(
      handback &&
        c.workerA.results.some((result: any) => result.toolCallId === handback.id && !result.isError),
    );
    assert(
      c.workerA.usage.some((usage: any) => usage.totalTokens > 0) &&
        c.workerB.usage.some((usage: any) => usage.totalTokens > 0),
    );
    c.outputObservation = {
      text: c.taskB.task.result.text,
      englishSentenceOnly: !/[\u4e00-\u9fff]/.test(c.taskB.task.result.text),
    };
    assertNoIndependentReview(c.taskB);
  });

  await scenario('mixed-partial-handback', async (f, c) => {
    c.directedPartialHandback = true;
    const threadA = randomUUID(),
      threadB = randomUUID();
    const a = await startWork(f, '请为线下读书会拟三项会议议程，每项保持简短。', threadA);
    const b = await startWork(f, '请给刚入职的新同事写一句中文欢迎词。', threadB);
    assert.notEqual(a.taskId, b.taskId);
    c.initialA = a;
    c.initialB = b;
    const count = f.snap().tasks.length;
    const remainder = '另一部分属于已有“新同事欢迎词”工作：把欢迎词改成英文，仍只保留一句。';
    const mixed = await f.send(
      '本条有两部分：当前读书会工作请把三项议程都改成不超过十个字。' +
        remainder +
        '请先识别当前Task和真实职责：只处理读书会议程这一部分；通过 input_handback 的 remainderText 仅交回欢迎词部分，不要把整条消息交回，也不要替另一个Worker完成欢迎词。保留自己部分并正常交付。' +
        noActions,
      threadA,
      a.taskId,
    );
    await f
      .wait('partial remainder is derived and both Workers finish their responsibility', () => {
        const information = f.runtime.services.information.list();
        const derived = information.find((value: any) => value.parentInformationId === mixed);
        if (f.snap().tasks.length > count + 1)
          throw Error('Unexpected replacement Task growth for partial input');
        if (derived?.status === 'deferred')
          throw Error('Partial handoff deferred: ' + derived.decisionReason);
        const va = f.task(a.taskId),
          vb = f.task(b.taskId);
        return derived?.taskId === b.taskId &&
          va.inputs.some((input: any) => input.informationId === mixed && input.disposition === 'handled') &&
          vb.inputs.some(
            (input: any) => input.informationId === derived.id && input.disposition === 'handled',
          ) &&
          va.task.status === 'completed' &&
          vb.task.status === 'completed'
          ? { derived, va, vb }
          : undefined;
      })
      .then((result: any) => {
        c.derived = result.derived;
        c.taskA = result.va;
        c.taskB = result.vb;
      });
    c.original = f.runtime.services.information.get(mixed);
    c.routing = f.runtime.services.information.routingHistory(mixed);
    c.derivedRouting = f.runtime.services.information.routingHistory(c.derived.id);
    assert.equal(f.snap().tasks.length, count);
    assert.equal(c.original.taskId, a.taskId);
    assert.equal(c.derived.taskId, b.taskId);
    assert.equal(c.derived.parentInformationId, mixed);
    assert(c.derived.text.includes('欢迎词'));
    assert(c.taskA.task.result.text && c.taskB.task.result.text);
    assert.equal(
      assignmentExecutions(c.taskA).at(-1).session.opaqueRef,
      assignmentExecutions(a.view)[0].session.opaqueRef,
    );
    assert.equal(
      assignmentExecutions(c.taskB).at(-1).session.opaqueRef,
      assignmentExecutions(b.view)[0].session.opaqueRef,
    );
    c.workerA = await auditNative(assignmentExecutions(c.taskA).at(-1).session.opaqueRef, f.directory);
    c.workerB = await auditNative(assignmentExecutions(c.taskB).at(-1).session.opaqueRef, f.directory);
    const partial = c.workerA.calls.find(
      (call: any) =>
        isWorkerTool(call.name, 'input_handback') &&
        call.arguments.remainderText &&
        c.workerA.results.some((result: any) => result.toolCallId === call.id && !result.isError),
    );
    assert(
      partial && c.workerA.results.some((result: any) => result.toolCallId === partial.id && !result.isError),
    );
    assert(
      c.workerA.usage.some((usage: any) => usage.totalTokens > 0) &&
        c.workerB.usage.some((usage: any) => usage.totalTokens > 0),
    );
    c.outputObservation = {
      agenda: c.taskA.task.result.text,
      welcome: c.taskB.task.result.text,
      englishSentenceOnly: !/[\u4e00-\u9fff]/.test(c.taskB.task.result.text),
    };
    assertNoIndependentReview(c.taskA);
    assertNoIndependentReview(c.taskB);
  });
  for (const [path, before] of Object.entries(sourceHashes))
    assert.equal(hash(await readFile(path)), before, 'Product code changed during verification');
  evidence.expectedCases = selectedCases?.size ?? 4;
  evidence.ok = evidence.cases.length === evidence.expectedCases && evidence.cases.every((c: any) => c.ok);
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
