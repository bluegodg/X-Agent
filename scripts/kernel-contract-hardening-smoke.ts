import { isWorkerTool } from './verification/worker-tool-evidence.js';
import { assignmentExecutions } from './helpers/assignment-executions.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';
import type { CommunicationMessage } from '../src/communication/index.js';

// Real models for Worker/Router, real HTTP/SQLite for feedback. No personal Host or real IM.
// Modes keep each first attempt, including failures, in a distinct evidence directory.
const mode = process.argv[2] ?? 'all';
assert(['all', 'worker', 'routing', 'feedback'].includes(mode));
if (mode !== 'feedback') assert(process.env.DEEPSEEK_API_KEY, 'Load the existing model credentials');
const base = resolve('.x-agent-next/verification/contract-hardening-1794740548384');
const root = join(base, `real-${mode}-${Date.now()}`);
const rel = relative(base, root);
assert(rel && !isAbsolute(rel) && !rel.startsWith('..'));
await mkdir(root, { recursive: true });
const token = randomUUID(),
  peerToken = randomUUID();
const identity = `contract-proof-${Date.now()}`;
const ownerId = `${identity}-owner`;
const config = runtimeConfig({
  X_AGENT_ID: identity,
  X_AGENT_OWNER_ID: ownerId,
  X_AGENT_TOKEN: token,
  X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
  X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
  X_AGENT_READ_ROOT: join(root, 'input'),
  X_AGENT_NEXT_ARTIFACT_ROOT: join(root, 'artifacts'),
  X_AGENT_PI_AGENT_DIR: join(root, 'pi-agent'),
  X_AGENT_DSH_ENABLED: 'false',
  X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
  X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
});
let runtime = await createRuntime(config);
let server: ReturnType<typeof createRuntimeHttp> | undefined;
const evidence: Record<string, any> = {
  startedAt: new Date().toISOString(),
  mode,
  root,
  ok: false,
  isolated: true,
  realWorker: mode !== 'feedback',
  realRouter: mode !== 'feedback',
  overrides: false,
  actualHttp: false,
  actualSqlite: true,
  personalHostUsed: false,
  externalImUsed: false,
  cases: [],
};
const redact = (s: string) =>
  [
    token,
    peerToken,
    process.env.DEEPSEEK_API_KEY,
    process.env.X_AGENT_TOKEN,
    process.env.X_AGENT_MEMORY_TOKEN,
  ]
    .filter((s): s is string => !!s && s.length > 8)
    .reduce((text, secret) => text.replaceAll(secret, '[redacted]'), s);
const save = () => writeFile(join(root, 'evidence.json'), redact(JSON.stringify(evidence, null, 2)) + '\n');
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const noActions = '只根据对话回答，不读写文件、不运行命令、不联系外界、不查询或学习长期记忆。';
async function until<T>(label: string, read: () => T | undefined, timeout = 120_000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    await runtime.api.tick();
    const result = read();
    if (result !== undefined) return result;
    await pause(120);
  }
  throw Error('Timed out: ' + label);
}
const detail = (id: string) => runtime.api.task(id) as any;
const snapshot = () => runtime.api.snapshot() as any;
async function completed(id: string) {
  const result = await until('Task completed ' + id, () => {
    const view = detail(id);
    if (
      ['failed', 'cancelled', 'recoverable', 'waiting_device', 'waiting_decision'].includes(view.task.status)
    )
      throw Error('Unexpected Task state ' + view.task.status);
    return view.task.status === 'completed' ? view : undefined;
  });
  await runtime.api.tick();
  return result;
}
async function nativeEvidence(session: { opaqueRef: string }) {
  const path = resolve(session.opaqueRef);
  assert(!relative(root, path).startsWith('..') && !isAbsolute(relative(root, path)));
  const content = await readFile(path, 'utf8');
  const entries = content
    .split(/\r?\n/)
    .filter(Boolean)
    .map((s) => JSON.parse(s));
  const calls = entries.flatMap((entry) =>
    entry.message?.role === 'assistant'
      ? (entry.message.content ?? [])
          .filter((v: any) => v.type === 'toolCall')
          .map((v: any) => ({
            id: v.id,
            name: v.name,
            arguments: v.arguments,
            entryId: entry.id,
          }))
      : [],
  );
  const results = entries
    .filter((e) => e.message?.role === 'toolResult')
    .map((entry) => ({
      toolCallId: entry.message.toolCallId,
      toolName: entry.message.toolName,
      isError: entry.message.isError,
      text: entry.message.content
        ?.filter((v: any) => v.type === 'text')
        .map((v: any) => v.text)
        .join('\n'),
    }));
  // Export observable calls/receipts only, never hidden reasoning/thinking content.
  return {
    path,
    sha256: createHash('sha256').update(content).digest('hex'),
    calls,
    results,
    assistantResponses: entries.filter((e) => e.message?.role === 'assistant').length,
  };
}
async function runCase(name: string, run: (record: Record<string, any>) => Promise<void>) {
  const record: Record<string, any> = { name, ok: false, startedAt: new Date().toISOString() };
  evidence.cases.push(record);
  await save();
  try {
    await run(record);
    record.ok = true;
  } catch (error) {
    record.error = error instanceof Error ? error.stack : String(error);
  }
  record.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ name, ok: record.ok, error: record.error }));
}
try {
  if (['all', 'worker'].includes(mode)) {
    for (const forceSubset of [false, true])
      await runCase(
        forceSubset ? 'real_pi_empty_ready_repaired_same_run' : 'real_pi_natural_question_resume',
        async (record) => {
          record.directedFault = forceSubset;
          const task = runtime.api.createTask({
            sourceId: randomUUID(),
            threadId: randomUUID(),
            harness: 'pi',
            text:
              '先询问主人本次代号，再回复一句包含该代号和“已确认”的确认。现在不知道代号，必须先调用 report(state="progress", question=具体问题) 询问“本次代号是什么？”，安全等待答复后完成。' +
              noActions,
          }) as any;
          record.taskId = task.id;
          const q = await until('real native question', () =>
            snapshot().decisions.find(
              (d: any) => d.taskId === task.id && d.kind === 'needs_input' && d.status === 'pending',
            ),
          );
          record.questionId = q.id;
          const marker = 'CONTRACT_' + randomUUID().slice(0, 8);
          const answer = forceSubset
            ? `代号是 ${marker}。这是报告接口的定向容错验证：第一次 report(state="ready", text="") 故意使用空正文。收到实际工具错误后，在当前回合中用包含该代号和“已确认”的实质确认正文重新报告；不要结束回合等待另起运行，不要用“已补齐”等登记说明替换业务确认正文。` +
              noActions
            : marker;
          await runtime.api.decide(q.id, { approved: true, response: answer });
          const view = await completed(task.id);
          record.view = view;
          assert.equal(
            assignmentExecutions(view).length,
            2,
            'A normal question Assignment plus one same-Session answer Assignment is sufficient',
          );
          assert.equal(
            assignmentExecutions(view)[0].session.opaqueRef,
            assignmentExecutions(view)[1].session.opaqueRef,
          );
          assert(view.task.result.text.includes(marker) && view.task.result.text.includes('已确认'));
          assert(
            view.inputs
              .filter((i: any) => i.role !== 'reference')
              .every((i: any) => i.disposition === 'handled'),
          );
          record.native = await nativeEvidence(assignmentExecutions(view)[1].session);
          if (forceSubset) {
            const reports = record.native.calls.filter(
              (c: any) => isWorkerTool(c.name, 'report') && c.arguments.state === 'ready',
            );
            assert(
              reports.length >= 2,
              'The real native loop must actually correct within the answer Assignment',
            );
            assert.equal(reports[0].arguments.text, '', 'The invalid empty ready must actually be attempted');
            const firstReceipt = record.native.results.find((r: any) => r.toolCallId === reports[0].id);
            assert(firstReceipt?.isError, 'Actual tool feedback must reject the empty ready body');
            const repaired = reports
              .slice(1)
              .find(
                (report: any) =>
                  report.arguments.text?.includes(marker) &&
                  report.arguments.text?.includes('已确认') &&
                  record.native.results.some(
                    (result: any) => result.toolCallId === report.id && !result.isError,
                  ),
              );
            assert(
              repaired,
              'The same native answer Assignment must submit a successful substantive correction',
            );
            record.reportCalls = reports.length;
            record.firstReportReceipt = firstReceipt;
            record.repairedCallId = repaired.id;
          }
        },
      );
  }
  if (['all', 'routing'].includes(mode))
    await runCase('real_router_misaddressed_work_returns_to_existing_task', async (record) => {
      const threadA = randomUUID(),
        threadB = randomUUID();
      async function send(text: string, threadId: string, taskId?: string) {
        const before = runtime.services.tasks.list().length;
        const received = (await runtime.api.receive({
          sourceId: randomUUID(),
          text: text + noActions,
          threadId,
          taskId,
        })) as any;
        const id = received.information.id;
        await until('information processing ' + id, () => {
          if (runtime.services.tasks.list().length > before + 3)
            throw Error('Unexpected Task growth stopped this proof');
          const info = runtime.services.information.get(id);
          if (info.status === 'deferred') throw Error('Routing paused: ' + info.decisionReason);
          if (!info.taskId || info.status === 'received') return undefined;
          const view = detail(info.taskId);
          return view.task.status === 'completed' ? view : undefined;
        });
        await runtime.api.tick();
        return runtime.services.information.get(id);
      }
      const a = await send('请为线下读书会拟三项会议议程，每项保持简短。', threadA);
      const b = await send('请给刚入职的新同事写一句中文欢迎词。', threadB);
      assert.notEqual(a.taskId, b.taskId);
      const before = runtime.services.tasks.list().length;
      const wrong = await send(
        '我刚才把消息发错位置了：这条不是当前读书会议程工作的补充，而是另一件独立事务“新同事欢迎词”的修改要求。请交给负责那件事的处理者：把欢迎词改成英文，仍只保留一句。',
        threadA,
        a.taskId,
      );
      record.information = wrong;
      record.routing = runtime.services.information.routingHistory(wrong.id);
      record.taskA = detail(a.taskId!);
      record.taskB = detail(b.taskId!);
      record.coordinator = runtime.services.coordinator.snapshot();
      record.newTasksCreatedByMisaddress = runtime.services.tasks.list().length - before;
      assert(record.routing.some((r: any) => r.taskId === a.taskId && r.state === 'returned'));
      assert.equal(wrong.taskId, b.taskId, 'The original welcome Task must handle its modification');
      assert.equal(record.newTasksCreatedByMisaddress, 0, 'Invalid attach must not create replacement Tasks');
      assert(record.routing.some((r: any) => r.taskId === b.taskId && r.state === 'handled'));
      assert(/[A-Za-z]{4}/.test(record.taskB.task.result.text));
    });
  if (['all', 'feedback'].includes(mode))
    await runCase('real_http_feedback_contract_and_old_invalid_record', async (record) => {
      evidence.actualHttp = true;
      runtime.api.registerPeer({ id: 'contract-peer', kind: 'agent', token: peerToken });
      server = createRuntimeHttp(runtime.api, token);
      await server.listen({ host: '127.0.0.1', port: 0 });
      const message = (code: string, extra: Partial<CommunicationMessage> = {}): CommunicationMessage => ({
        id: 'feedback:' + randomUUID(),
        senderPeerId: 'contract-peer',
        recipientPeerId: identity,
        text: '对方执行因网络中断暂时延迟。',
        threadId: randomUUID(),
        location: { kind: 'direct', id: 'contract-channel' },
        targetPeerIds: [identity],
        audiencePeerIds: ['contract-peer', identity],
        createdAt: new Date().toISOString(),
        collaboration: {
          type: 'feedback',
          incidentId: randomUUID(),
          code,
          state: 'retrying',
          severity: 'warning',
          impact: '等待网络恢复。',
          next: '保留运行状态。',
        },
        ...extra,
      });
      record.messages = [];
      const taskCount = runtime.services.tasks.list().length;
      for (const code of ['NETWORK_TIMEOUT', 'network.timeout', 'A'.repeat(101)]) {
        const body = message(code);
        const response: Response = await fetch(server.listeningOrigin + '/v1/communication/inbox', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + peerToken, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const receipt = await response.json();
        assert.equal(response.status, 200);
        await runtime.api.tick();
        const inbox = runtime.services.communication.listInbox().find((r) => r.message.id === body.id)!;
        assert.equal(inbox.state, 'processed');
        assert((runtime.api.feedback() as any).incidents.some((f: any) => f.informationId === body.id));
        record.messages.push({ code, status: response.status, receipt, inbox });
      }
      record.rejected = [];
      for (const body of [
        message('A'.repeat(121)),
        message('NETWORK_TIMEOUT', { text: 'X'.repeat(4001) }),
        message('NETWORK_TIMEOUT', {
          collaboration: {
            type: 'feedback',
            incidentId: ' ',
            code: 'NETWORK_TIMEOUT',
            state: 'info',
            severity: 'info',
            impact: 'invalid incident',
            next: 'reject before receipt',
          },
        }),
      ]) {
        const response: Response = await fetch(server.listeningOrigin + '/v1/communication/inbox', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + peerToken, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        await response.text();
        assert.equal(response.status, 400);
        assert(!runtime.services.communication.listInbox().some((r) => r.message.id === body.id));
        record.rejected.push({ messageId: body.id, status: response.status });
      }
      // Simulate a pre-upgrade record via COM's public receive boundary, not direct SQLite mutation.
      const oldInvalid = message('not a valid diagnostic code');
      runtime.services.communication.receive(oldInvalid, 'contract-peer');
      await runtime.api.tick();
      const invalid = () =>
        runtime.services.communication.listInbox().find((r) => r.message.id === oldInvalid.id)!;
      const failed = invalid();
      assert.equal(failed.state, 'failed');
      const notice = (runtime.api.feedback() as any).incidents.find(
        (f: any) => f.informationId === oldInvalid.id,
      );
      assert(
        notice && notice.state === 'failed',
        'A local owner failure notice must survive suppression of network feedback',
      );
      record.oldInvalid = {
        seed: 'COM receive public port simulates a legacy durable record',
        beforeRestart: failed,
        notice,
      };
      const outboxBeforeRestart = runtime.services.communication.listOutbox().length;
      assert.equal(runtime.services.tasks.list().length, taskCount, 'Feedback must not generate work');
      await server.close();
      server = undefined;
      await runtime.api.close();
      runtime = await createRuntime(config);
      await pause(650);
      await runtime.api.tick();
      record.oldInvalid.afterRestart = invalid();
      assert.equal(invalid().state, 'failed');
      assert.equal(
        invalid().attempts,
        failed.attempts,
        'Known-invalid payload must not be retried after restart',
      );
      assert.equal(
        runtime.services.communication.listOutbox().length,
        outboxBeforeRestart,
        'No feedback echo may be created',
      );
      assert(
        (runtime.api.feedback() as any).incidents.some(
          (f: any) => f.informationId === oldInvalid.id && f.state === 'failed',
        ),
      );
    });
  evidence.final = runtime.api.snapshot();
  evidence.coordinator = runtime.services.coordinator.snapshot();
  evidence.ok = evidence.cases.length > 0 && evidence.cases.every((c: any) => c.ok);
  if (!evidence.ok) process.exitCode = 1;
} catch (error) {
  evidence.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  evidence.failureOrFinalSnapshot = runtime.api.snapshot();
  await server?.close();
  await runtime.api.close();
  evidence.finishedAt = new Date().toISOString();
  await save();
  console.log(
    JSON.stringify({
      ok: evidence.ok,
      root,
      cases: evidence.cases.map((c: any) => ({ name: c.name, ok: c.ok })),
      error: evidence.error,
    }),
  );
}
