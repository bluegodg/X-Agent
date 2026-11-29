import { isWorkerTool } from './verification/worker-tool-evidence.js';
import { assignmentExecutions } from './helpers/assignment-executions.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';

// Every user request and material answer goes through authenticated POST /v1/messages.
// No createTask/decide endpoints, runtime overrides, simulated models, or personal Host.
assert(process.env.DEEPSEEK_API_KEY, 'Load the existing provider credential with .env.next');
const root = resolve(`.x-agent-next/verification/worker-simplification-real-${Date.now()}`);
const selectedCases = process.env.X_AGENT_SMOKE_CASES
  ? new Set(process.env.X_AGENT_SMOKE_CASES.split(',').filter(Boolean))
  : undefined;
await mkdir(root, { recursive: true });
await writeFile(join(root, 'script.ts.txt'), await readFile(new URL(import.meta.url), 'utf8'));
const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
async function sourcePaths(directory = 'src'): Promise<string[]> {
  const paths: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) paths.push(...(await sourcePaths(path)));
    else if (entry.isFile()) paths.push(path);
  }
  return paths;
}
const sources = await sourcePaths();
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
  purpose: 'Four scoped Worker and memory lifecycle simplifications',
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
  const memoryPrompts = rows.flatMap((row, line) => {
    if (row.message?.role !== 'user') return [];
    return (row.message.content ?? [])
      .filter((block: any) => block.type === 'text')
      .flatMap((block: any) => {
        try {
          const prompt = JSON.parse(block.text);
          return Array.isArray(prompt.memoryContextUpdates) && prompt.memoryContextUpdates.length
            ? [
                {
                  line: line + 1,
                  contextId: prompt.contextId,
                  memoryContextUpdates: prompt.memoryContextUpdates,
                },
              ]
            : [];
        } catch {
          return [];
        }
      });
  });
  // Only observable calls, receipts and routing request fields. Never export hidden reasoning.
  return {
    path,
    sha256: hash(text),
    lines: rows.length,
    calls,
    results,
    requests,
    usage,
    memoryPrompts,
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
    workerMode: 'default native-first Pi; managed jobs and subagents are not enabled',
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
      const value = await read();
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
    await work(
      {
        runtime,
        api,
        task,
        snap,
        send,
        wait,
        completed,
        directory,
      },
      c,
    );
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
      const ruleRoute = c.snapshot.routingEvents.find(
        (event: any) =>
          event.informationId === m.informationId &&
          event.kind === 'assigned' &&
          event.details?.deliveryIntent?.source === 'rule',
      );
      assert(
        turns.length ? turns.every((t: any) => t.state === 'completed' && t.nativeRef) : !!ruleRoute,
        'Each input needs an actual Router turn or an auditable reliable-idle central rule',
      );
      assert(requests.every((r: any) => r.sourceId === m.sourceId && r.text === m.text));
      return {
        informationId: m.informationId,
        turns: turns.map((t: any) => ({ id: t.id, key: t.key, sessionId: t.sessionId, text: t.text })),
        requests,
        ...(ruleRoute ? { ruleRoute } : {}),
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
      assert.equal(c.questionAfter.resolvedBy, view.task.workerId, 'T records the responsible Worker result');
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
  await scenario('nonblocking-question', async (f, c) => {
    c.directedNonblocking = true;
    const threadId = randomUUID();
    const marker = 'DRAFT_' + randomUUID().slice(0, 8);
    const id = await f.send(
      '请先询问主人本次代号，通过 report(state="progress", question=具体问题, blocking=false) 登记问题；这个提问不妨碍先准备草稿。' +
        '在我答复之前，继续用原生 write 写 outputs/draft.md，内容包含 ' +
        marker +
        '，再报告草稿已准备，随后结束本回合等我提供代号。收到代号后给一句包含代号和已确认的最终确认。' +
        '只允许在任务产物区写这个草稿，不运行命令、不联系外界、不读写长期记忆。',
      threadId,
    );
    const info = await f.wait('Question Task ownership', () => {
      const value = f.runtime.services.information.get(id);
      return value.taskId ? value : undefined;
    });
    c.taskId = info.taskId;
    const paused = await f.wait('Draft is written after asking and before owner answers', () => {
      const view = f.task(info.taskId);
      const q = view.decisions.find((d: any) => d.kind === 'needs_input' && d.status === 'pending');
      const artifact = view.artifacts.find((a: any) => /(?:^|[\\/])draft\.md$/.test(a.name));
      return q && artifact && assignmentExecutions(view).some((r: any) => r.state === 'paused')
        ? { view, q, artifact }
        : undefined;
    });
    c.beforeAnswer = paused;
    const actualArtifact = await f.runtime.api.artifact(paused.artifact.id);
    c.draftEvidence = {
      id: paused.artifact.id,
      text: actualArtifact.text,
      contentHash: hash(actualArtifact.text),
      bytes: Buffer.byteLength(actualArtifact.text),
    };
    assert(actualArtifact.text.includes(marker), 'Authorized draft must actually exist before the answer');
    assert.equal(c.draftEvidence.contentHash, paused.artifact.contentHash);
    const native = await auditNative(assignmentExecutions(paused.view)[0].session.opaqueRef, f.directory);
    const ask = native.calls.find(
      (call: any) =>
        isWorkerTool(call.name, 'report') && call.arguments.state === 'progress' && call.arguments.question,
    );
    const write = native.calls.find(
      (call: any) => call.name === 'write' && /(?:^|[\\/])outputs[\\/]draft\.md$/.test(call.arguments.path),
    );
    const asked = ask && native.results.find((r: any) => r.toolCallId === ask.id && !r.isError);
    const written = write && native.results.find((r: any) => r.toolCallId === write.id && !r.isError);
    assert(
      ask &&
        write &&
        native.calls.indexOf(write) > native.calls.indexOf(ask) &&
        asked &&
        written &&
        written.line > asked.line,
      'Question must not stop the subsequent draft tool, including calls batched in one model response',
    );
    const code = 'CODE_' + randomUUID().slice(0, 8);
    await f.send('本次代号是 ' + code + '。请给最终确认。', threadId, info.taskId);
    c.view = await f.completed(info.taskId);
    assert(c.view.task.result.text.includes(code));
    assert(!c.view.decisions.some((d: any) => d.status === 'pending'));
    c.workerNative = await auditNative(assignmentExecutions(c.view).at(-1).session.opaqueRef, f.directory);
    assert(!c.workerNative.calls.some((call: any) => isWorkerTool(call.name, 'resolve_input_question')));
    c.visibleTask = await f.api('/v1/tasks/' + info.taskId);
  });
  await scenario('evidence-budget', async (f, c) => {
    c.directedToolRoute = true;
    c.directedSharedEvidence =
      '18 authorized X-Agent material reads; the native tool receipts must contain all 18 file contents';
    const marker = 'FILES_' + randomUUID().slice(0, 8);
    const names = Array.from(
      { length: 18 },
      (_, index) => 'note-' + String(index + 1).padStart(2, '0') + '.txt',
    );
    const input = join(f.directory, 'input');
    await mkdir(input, { recursive: true });
    const contents = names.map((_name, index) => marker + ' item=' + (index + 1));
    for (const [index, name] of names.entries()) await writeFile(join(input, name), contents[index]!);
    const id = await f.send(
      '本次定向验证共享证据读取。请用 mcp__x_agent__get_resource 分别读取以下 18 份已授权的 X-Agent 材料：' +
        names.map((name) => 'files:inbox/' + name).join('、') +
        '。本次验证针对这个共享接口，请逐份读取。' +
        '读取后回复一句包含18份和文件中公共标记的确认。全部资料已授权，不需要询问或审批，' +
        '不写文件、不执行命令、不联系外界、不读写长期记忆。',
      randomUUID(),
    );
    const info = await f.wait('Evidence Task ownership', () => {
      const value = f.runtime.services.information.get(id);
      return value.taskId ? value : undefined;
    });
    c.view = await f.completed(info.taskId);
    c.workerNative = await auditNative(assignmentExecutions(c.view).at(-1).session.opaqueRef, f.directory);
    const reads = c.workerNative.calls.filter((call: any) => call.name === 'mcp__x_agent__get_resource');
    const successful = reads.filter((call: any) =>
      c.workerNative.results.some((r: any) => r.toolCallId === call.id && !r.isError),
    );
    for (const [index, name] of names.entries()) {
      const resource = 'files:inbox/' + name;
      const call = successful.find((item: any) => item.arguments.resource === resource);
      assert(call, 'Missing successful material read for ' + resource);
      const receipt = c.workerNative.results.find((item: any) => item.toolCallId === call.id);
      assert.equal(JSON.parse(receipt.text).text, contents[index], 'Actual material for ' + resource);
    }
    assert(c.view.task.result.text.includes(marker));
    assert.equal(c.view.decisions.length, 0, 'Evidence snapshot capacity must not create a decision');
    c.successfulSharedReads = successful.length;
    c.sourceCount = assignmentExecutions(c.view).at(-1).report?.sources?.length ?? 0;
    assert(c.sourceCount <= 16);
    c.visibleTask = await f.api('/v1/tasks/' + info.taskId);
  });
  await scenario('router-memory-correction', async (f, c) => {
    c.directedRouterRecall = true;
    c.verificationScope = {
      focus: 'Actual Router v1 recall, same-Session v2 presentation and Worker reuse of current memory',
      materialWait:
        'Recorded separately; missing report-based question registration is a model limitation, not a memory pass',
      independentQuestionCoverage:
        'question-resume retains its strict pending-question and resume assertions',
    };
    const key = 'preference.simplification-language';
    await f.api('/v1/memory', { key, text: '本次代号确认任务使用中文。', subjectId: c.ownerId });
    const threadId = randomUUID();
    const id = await f.send(
      '本次归属判断请先通过长期记忆读取 preference.simplification-language 的背景，再安排执行：' +
        '先询问主人本次代号，尚未得到代号时结束本回合等待。得到后按最新语言偏好回复一句包含代号的确认。' +
        '不读写文件、不运行命令、不联系外界；允许检索已授权的长期记忆，不新增记忆。',
      threadId,
    );
    const info = await f.wait('Memory Task ownership and actual initial Worker turn end', () => {
      const value = f.runtime.services.information.get(id);
      if (!value.taskId) return undefined;
      const view = f.task(value.taskId);
      const q = view.decisions.find((d: any) => d.kind === 'needs_input' && d.status === 'pending');
      const initialExecution = assignmentExecutions(view).at(-1);
      const materialWaitObserved = !!q && initialExecution?.state === 'paused';
      const normalQuestion =
        view.task.status === 'completed' &&
        initialExecution?.state === 'result' &&
        /代号|code|identifier/iu.test(view.task.result?.text ?? '') &&
        /[?？]/u.test(view.task.result?.text ?? '');
      return materialWaitObserved || normalQuestion
        ? { ...value, q, view, materialWaitObserved, normalQuestion }
        : undefined;
    });
    c.materialWaitObserved = info.materialWaitObserved;
    c.initialWorker = {
      taskStatus: info.view.task.status,
      execution: assignmentExecutions(info.view).at(-1),
      pendingQuestion: info.q,
      ordinaryQuestionInsteadOfRegisteredWait: !info.materialWaitObserved && info.normalQuestion,
    };
    if (!info.materialWaitObserved)
      c.materialQuestionLimitation = {
        observed: true,
        reason: 'Worker asked in its natural final answer but did not register a pending material question',
        impact:
          'Task was completed rather than waiting_input; this memory-only scenario does not claim that behavior passed',
      };
    const initialWorkerSession = assignmentExecutions(info.view).at(-1).session;
    assert(initialWorkerSession?.opaqueRef, 'Actual initial Worker Session is required');
    c.initialWorker.native = await auditNative(initialWorkerSession.opaqueRef, f.directory);
    // Having a memory-aware Worker does not imply the Router used that memory.
    // Prepare a real, explicitly directed Router turn through its existing
    // coordinator/recall interfaces, then bind only the recall it actually made.
    await f.wait('Existing Router turns settle before directed memory preparation', () => {
      const s = f.runtime.services.coordinator.snapshot();
      return s.turns.every((t: any) => !['running', 'queued'].includes(t.state)) &&
        !s.events.some(
          (e: any) => ['pending', 'running'].includes(e.state) && Date.parse(e.dueAt) <= Date.now(),
        )
        ? true
        : undefined;
    });
    const sessions = f.runtime.services.coordinator.snapshot().sessions;
    const session = sessions.find((s: any) => s.scopeKey === 'owner-main') ?? sessions[0];
    assert(session, 'Actual Router Session must already exist');
    const contextId = 'memory-probe-' + randomUUID();
    const actualDeliveries: string[] = [];
    c.routerMemoryPreparation = { mode: 'explicit real Router coordinator turn', contextId };
    const preparation = await f.runtime.services.coordinator.run({
      scopeKey: session.scopeKey,
      fingerprint: session.fingerprint,
      key: 'memory-preparation:' + contextId,
      kind: 'review',
      access: { contextId, principal: f.runtime.api.owner, audienceIds: [] },
      currentFingerprint: () => session.fingerprint,
      systemPrompt:
        '你是X-Agent中控R，正在为已有任务核对当前长期记忆背景。必须先调用本回合提供的recall_context读取实际事实，再简短概括读取到的语言偏好。不要猜测，不执行Worker任务，不请求主人批准，不更改任务或授权。',
      prompt: { taskId: info.taskId, query: key },
      tools: [
        {
          name: 'recall_context',
          description: '通过Q读取当前有效长期记忆并保存真实配发记录。',
          schema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
            additionalProperties: false,
          },
          execute: async (value: Record<string, unknown>) => {
            const recalled = await f.runtime.flows.memory.routerRecall({
              requesterId: c.agentId,
              contextId,
              authorization: f.task(info.taskId).task.authorization,
              query: String(value.query),
              purpose: 'Real Router context correction verification',
            });
            actualDeliveries.push(recalled.deliveryId);
            return recalled;
          },
        },
      ],
    });
    assert(actualDeliveries.length, 'Real Router must actually invoke recall_context');
    c.v1RouterNative = await auditNative(preparation.nativeRef, f.directory);
    assert(
      c.v1RouterNative.results.some((result: any) => {
        if (result.toolName !== 'recall_context' || result.isError) return false;
        const recalled = JSON.parse(result.text);
        return recalled.items?.some(
          (item: any) => item.key === key && item.ref.version === 1 && item.text.includes('中文'),
        );
      }),
      'v1 must actually reach the real Router as a successful tool result',
    );
    f.runtime.flows.memory.linkDecisionContext(info.taskId, actualDeliveries);
    info.delivery = f.snap().deliveries.find((d: any) => d.id === actualDeliveries[0]);
    assert(info.delivery?.refs?.length, 'Bound Router context must contain actual v1 memory');
    c.routerMemoryPreparation = { ...c.routerMemoryPreparation, preparation, actualDeliveries };
    c.beforeCorrection = info;
    await f.api('/v1/memory', {
      key,
      text: '本次代号确认任务改用英文，确认句应包含 confirmed。',
      subjectId: c.ownerId,
    });
    await f.wait('Ordinary correction becomes current without fencing or asking for context approval', () => {
      const s = f.snap();
      assert(
        !s.decisions.some((d: any) => d.taskId === info.taskId && d.kind === 'context_review'),
        'A routine memory correction must not require owner context approval',
      );
      assert(
        !f.task(info.taskId).task.executionContextFence,
        'An ordinary update must not fence Worker context',
      );
      assert(
        !s.deliveries.find((delivery: any) => delivery.id === info.delivery.id)?.contextRetiredAt,
        'An ordinary preference update must not retire the retained Router context',
      );
      return s.memory.facts.some((fact: any) => fact.key === key && fact.version === 2) ? true : undefined;
    });
    c.correctionProbe = {
      mode: 'explicit authenticated owner review to exercise next Router turn; not a claim of automatic idle wake',
    };
    const review = await f.api('/v1/coordinator/review', { taskId: info.taskId });
    c.correctionProbe.reviewEvent = await f.wait('Actual retained Router review completes', () => {
      const event = f.runtime.services.coordinator
        .snapshot()
        .events.find((entry: any) => entry.id === review.id);
      if (event?.state === 'failed') throw Error('Router correction probe failed: ' + event.error);
      return event?.state === 'completed' ? event : undefined;
    });
    const retained = f.runtime.services.coordinator
      .snapshot()
      .sessions.find((entry: any) => entry.id === session.id);
    assert.equal(
      retained?.generation,
      session.generation,
      'Ordinary correction must retain the Router generation',
    );
    assert.equal(
      retained?.nativeRef,
      preparation.nativeRef,
      'Ordinary correction must retain the native Router Session',
    );
    c.v2RouterNative = await auditNative(retained.nativeRef, f.directory);
    const actualV2Prompt = c.v2RouterNative.memoryPrompts.find((prompt: any) =>
      prompt.memoryContextUpdates.some(
        (item: any) => item.key === key && item.ref.version === 2 && /confirmed/.test(item.text),
      ),
    );
    assert(
      actualV2Prompt,
      'v2 must be present in the actual next Router user prompt, not merely recorded in Q',
    );
    c.correctionProbe.actualV2Prompt = actualV2Prompt;
    c.afterCorrection = {
      session: retained,
      task: f.task(info.taskId),
      oldDelivery: f.snap().deliveries.find((delivery: any) => delivery.id === info.delivery.id),
    };
    assert.equal(c.afterCorrection.task.task.goal, info.view.task.goal);
    assert(!c.afterCorrection.task.task.executionContextFence);
    assert(!c.afterCorrection.task.decisions.some((decision: any) => decision.kind === 'context_review'));
    const code = 'MEM_' + randomUUID().slice(0, 8);
    const answerId = await f.send('本次代号是 ' + code + '，请按最新语言偏好确认。', threadId, info.taskId);
    c.view = await f.wait('New answer actually handled and latest memory confirmation complete', () => {
      const answer = f.runtime.services.information.get(answerId);
      const view = f.task(info.taskId);
      const input = view.inputs.find((entry: any) => entry.informationId === answerId);
      return answer.taskId === info.taskId &&
        input?.disposition === 'handled' &&
        view.task.status === 'completed' &&
        view.task.result?.handledInputIds?.includes(input.id) &&
        view.task.result.text.includes(code)
        ? view
        : undefined;
    });
    c.answerInformation = f.runtime.services.information.get(answerId);
    assert.equal(c.view.task.id, info.taskId);
    assert.equal(assignmentExecutions(c.view).at(-1).session.opaqueRef, initialWorkerSession.opaqueRef);
    assert.equal(
      assignmentExecutions(c.view).at(-1).session.contextGeneration,
      initialWorkerSession.contextGeneration,
    );
    assert(c.view.task.result.text.includes(code));
    assert(/confirmed/i.test(c.view.task.result.text));
    assert(!c.view.decisions.some((d: any) => d.status === 'pending'));
    c.deliveries = f.snap().deliveries.filter((d: any) => d.taskId === info.taskId);
    assert(
      c.deliveries.some(
        (d: any) =>
          d.assignmentId === assignmentExecutions(c.view).at(-1).id &&
          d.refs.some((r: any) => r.version === 2),
      ),
    );
    c.workerNative = await auditNative(assignmentExecutions(c.view).at(-1).session.opaqueRef, f.directory);
    c.visibleTask = await f.api('/v1/tasks/' + info.taskId);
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
  evidence.expectedCases = selectedCases?.size ?? 6;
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
