import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import type { Information } from '../src/kernel/information/types.js';
import type { Task } from '../src/kernel/tasks/index.js';
import type { CommunicationMessage } from '../src/communication/index.js';
import { routingStepSettled } from './helpers/routing-settlement.js';

// Real F/R/T/D and native Pi models. No runtime overrides, personal Host, files or remote actions.
// node --env-file=.env.next --import tsx scripts/kernel-rich-routing-smoke.ts
assert(process.env.DEEPSEEK_API_KEY, 'Load the existing model credential from .env.next');
const requested = process.argv[2] ?? 'base';
assert(['base', 'explicit-reassignment'].includes(requested), 'Use base or explicit-reassignment');
const started = Date.now();
const root = resolve('.x-agent-next/verification/flow-matrix-20261115/real-routing');
const runRoot = join(root, `run-${started}`);
const identity = `routing-matrix-${started}`;
const ownerId = `routing-owner-${started}`;
const token = randomUUID(),
  peerToken = randomUUID();
await mkdir(runRoot, { recursive: true });
const file = join(runRoot, 'evidence.json');
const secrets = [
  token,
  peerToken,
  process.env.DEEPSEEK_API_KEY,
  process.env.X_AGENT_TOKEN,
  process.env.X_AGENT_MEMORY_TOKEN,
].filter((value): value is string => !!value && value.length > 8);
const redact = (value: string) =>
  secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), value);
const evidence = {
  startedAt: new Date(started).toISOString(),
  root: runRoot,
  ok: false,
  realRouter: true,
  realWorker: true,
  overrides: false,
  harness: 'pi',
  requested,
  isolated: true,
  personalHostUsed: false,
  externalPlatformUsed: false,
  loopbackTransportOnly: true,
  provider: process.env.X_AGENT_PROVIDER ?? 'deepseek',
  model: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
  scope:
    'Natural message routing and ownership; no actual remote tests, filesystem actions, or personal memories',
  cases: [] as Array<Record<string, any>>,
  runtimeErrors: [] as Array<{ at: string; error: string }>,
  limitation:
    'Semantic expectations are observations, not guaranteed by the framework. Native usage may be cumulative within a reused Session.',
  finishedAt: undefined as string | undefined,
  error: undefined as string | undefined,
  totals: undefined as unknown,
};
const save = async () => {
  await writeFile(file, redact(JSON.stringify(evidence, null, 2)));
  await writeFile(
    join(root, 'latest.json'),
    JSON.stringify({ evidence: file, startedAt: evidence.startedAt }, null, 2),
  );
};
await save();
const received: Array<{ message: CommunicationMessage; at: string }> = [];
const endpoint = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.headers.authorization !== 'Bearer ' + peerToken) {
    response.writeHead(403);
    response.end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const message = JSON.parse(Buffer.concat(chunks).toString()) as CommunicationMessage;
  received.push({ message, at: new Date().toISOString() });
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ messageId: message.id, status: 'received', duplicate: false }));
});
await new Promise<void>((done) => endpoint.listen(0, '127.0.0.1', done));
const address = endpoint.address();
assert(address && typeof address !== 'string');
let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const deadline = Date.now() + 15 * 60_000;
try {
  runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: identity,
      X_AGENT_OWNER_ID: ownerId,
      X_AGENT_TOKEN: token,
      X_AGENT_NEXT_DATA_DIR: join(runRoot, 'state'),
      X_AGENT_ACTIVATION_DIR: join(runRoot, 'activation'),
      X_AGENT_READ_ROOT: join(runRoot, 'input'),
      X_AGENT_NEXT_ARTIFACT_ROOT: join(runRoot, 'artifacts'),
      X_AGENT_PI_AGENT_DIR: join(runRoot, 'pi-agent'),
      X_AGENT_WORKER_HARNESS: 'pi',
      X_AGENT_DSH_ENABLED: 'false',
      X_AGENT_CONCURRENCY: '2',
      X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
      X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
    }),
  );
  const local = runtime;
  const tick = async () => {
    if (Date.now() > deadline) throw Error('The isolated real routing matrix exceeded 15 minutes');
    try {
      await local.api.tick();
    } catch (error) {
      evidence.runtimeErrors.push({ at: new Date().toISOString(), error: redact(String(error)) });
      await save();
      throw error;
    }
  };
  async function until<T>(label: string, read: () => T | undefined, timeout = 90_000): Promise<T> {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      await tick();
      const value = read();
      if (value !== undefined) return value;
      await pause(120);
    }
    throw Error('Timed out: ' + label);
  }
  const scopedIds = (id: string) => {
    const ids = new Set([id]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const info of local.services.information.list())
        if (info.parentInformationId && ids.has(info.parentInformationId) && !ids.has(info.id)) {
          ids.add(info.id);
          changed = true;
        }
    }
    return ids;
  };
  const messageFacts = (id: string) => {
    const ids = scopedIds(id);
    const information = local.services.information.list().filter((info) => ids.has(info.id));
    const routing = local.services.information
      .routingHistory()
      .filter((route) => ids.has(route.informationId));
    const taskIds = new Set(routing.map((route) => route.taskId));
    for (const info of information) if (info.taskId) taskIds.add(info.taskId);
    const tasks = [...taskIds].map((taskId) => local.api.task(taskId) as { task: Task });
    return { information, routing, tasks };
  };
  async function settle(infoId: string) {
    await until('information and derived work settle ' + infoId, () => {
      const facts = messageFacts(infoId);
      return routingStepSettled(
        infoId,
        facts,
        () => local.services.operations.list(),
        (taskId, assignmentId, replyId) =>
          local.services.tasks.submittedResult(taskId, assignmentId, replyId),
      )
        ? facts
        : undefined;
    });
    // Task completion and durable delivery are separate; give the already queued control lane its turn.
    await tick();
    await tick();
    return messageFacts(infoId);
  }
  const thread = (label: string) => `${identity}:${label}`;
  const noActions = '只根据对话回答，不读写文件、不运行命令、不联系外界、不查询或学习长期记忆。';
  async function send(
    outcome: Record<string, any>,
    label: string,
    text: string,
    threadId: string,
    extras: { taskId?: string; followup?: boolean } = {},
  ) {
    const sourceId = `${identity}:${outcome.id}:${label}:${randomUUID()}`;
    const received = (await local.api.receive({ sourceId, text, threadId, ...extras })) as {
      information: Information;
    };
    const step = {
      label,
      text,
      sourceId,
      informationId: received.information.id,
      at: new Date().toISOString(),
      facts: undefined as unknown,
    };
    outcome.steps.push(step);
    await save();
    step.facts = await settle(received.information.id);
    await save();
    return received.information.id;
  }
  const bound = (infoId: string) => {
    const info = local.services.information.list().find((value) => value.id === infoId);
    assert(info?.taskId, 'Information did not acquire a primary Task');
    return local.services.tasks.get(info.taskId);
  };
  const complete = (task: Task) =>
    assert.equal(task.status, 'completed', 'Expected work to complete with a real Worker result');
  async function scenario(id: string, goal: string, work: (outcome: Record<string, any>) => Promise<void>) {
    if ((requested === 'base') === (id === 'explicit-reassignment')) return;
    const outcome: Record<string, any> = {
      id,
      goal,
      ok: false,
      steps: [],
      startedAt: new Date().toISOString(),
    };
    evidence.cases.push(outcome);
    await save();
    try {
      await work(outcome);
      outcome.ok = true;
    } catch (error) {
      outcome.error = redact(error instanceof Error ? (error.stack ?? error.message) : String(error));
    }
    outcome.finishedAt = new Date().toISOString();
    outcome.coordinator = local.services.coordinator.snapshot();
    outcome.totalTaskCountAtEnd = local.services.tasks.list().length;
    await writeFile(
      join(runRoot, `${id}-snapshot.json`),
      redact(JSON.stringify(local.api.snapshot(), null, 2)),
    );
    await save();
    console.log(
      JSON.stringify({
        scenario: id,
        ok: outcome.ok,
        taskCount: outcome.totalTaskCountAtEnd,
        error: outcome.error,
      }),
    );
  }
  await scenario(
    'related-followup',
    'Same Thread, closely related changes continue the existing Task',
    async (outcome) => {
      const a = await send(
        outcome,
        'outline',
        '我准备明天下午做项目周报。先给一个包含进展、风险、下一步的极简提纲。' + noActions,
        thread('weekly'),
      );
      const first = bound(a);
      complete(first);
      const b = await send(
        outcome,
        'revise',
        '把刚才的提纲改成两部分：本周进展和下周安排，每部分一句说明。' + noActions,
        thread('weekly'),
      );
      const second = bound(b);
      complete(second);
      assert.equal(second.id, first.id, 'A related follow-up unexpectedly moved to another Task');
      outcome.taskId = first.id;
      outcome.sessions = local.services.execution
        .listExecutions(first.id)
        .map((run) => ({ assignmentId: run.id, session: run.session, usage: run.report?.usage }));
    },
  );
  await scenario(
    'unrelated-handback',
    'Same Thread, unrelated work is handed back and assigned elsewhere',
    async (outcome) => {
      const a = await send(
        outcome,
        'seed',
        '请给一位刚开始学法语的成年人列3个练习发音的方法，保持简短。' + noActions,
        thread('french'),
      );
      const first = bound(a);
      complete(first);
      const b = await send(
        outcome,
        'unrelated',
        '换一个完全不同的话题：请给初中生解释雨后为什么有时出现彩虹，写三句话。' + noActions,
        thread('french'),
      );
      const second = bound(b);
      complete(second);
      const routes = local.services.information.routingHistory(b);
      assert(
        routes.some((route) => route.taskId === first.id && route.state === 'returned'),
        'The original Worker did not hand back unrelated work',
      );
      assert.notEqual(second.id, first.id, 'Unrelated work did not receive another primary Task');
      outcome.originalTaskId = first.id;
      outcome.taskId = second.id;
    },
  );
  await scenario(
    'failure-context-continuation',
    'A reported failure gains diagnostic evidence and changes the requested draft',
    async (outcome) => {
      const a = await send(
        outcome,
        'failure-report',
        '演练信息：某自动化接口测试返回HTTP 401。请先列出已知事实和两个需要排查的方向，不要假装已定位原因或已重测。' +
          noActions,
        thread('diagnostic'),
      );
      const first = bound(a);
      complete(first);
      const b = await send(
        outcome,
        'new-evidence',
        '补充同一问题的线索：手动请求携带有效token能返回200，自动测试却没有Authorization请求头。现在请根据这些线索解释最可能原因，并给出重测步骤；改成一段发给同事的说明草稿，不实际发送或执行。' +
          noActions,
        thread('diagnostic'),
      );
      const second = bound(b);
      complete(second);
      assert.equal(second.id, first.id, 'Related diagnostic evidence did not continue the original Task');
      assert(
        second.result?.text.includes('Authorization') || second.result?.text.includes('请求头'),
        'The diagnostic response did not mention the supplied missing header evidence',
      );
      outcome.taskId = first.id;
      outcome.actualRemoteTestExecuted = false;
    },
  );
  await scenario(
    'partial-handback',
    'One mixed message retains relevant work and transfers its independent remainder',
    async (outcome) => {
      const a = await send(
        outcome,
        'plant-care',
        '我第一次在室内养绿萝。请列三条最重要的日常养护注意事项。' + noActions,
        thread('plant'),
      );
      const first = bound(a);
      complete(first);
      const b = await send(
        outcome,
        'mixed',
        '把刚才绿萝养护建议的第一条改成适合朝北房间的光照说明。另外有一件独立的事：请写一份西红柿炒蛋的简短做法。' +
          noActions,
        thread('plant'),
      );
      const facts = messageFacts(b);
      const children = facts.information.filter((info) => info.parentInformationId === b);
      const handbacks = (local.api.task(first.id) as any).inputs.filter(
        (input: any) => input.informationId === b && input.handback?.partial,
      );
      assert(handbacks.length > 0, 'The Worker did not report partial handback for the mixed message');
      assert(children.length > 0, 'No derived Information preserves the independent remainder');
      assert(
        children.every((info) => info.parentTaskId === first.id),
        'Partial handback lost its parent Task lineage',
      );
      assert(
        children.some((info) => info.taskId && info.taskId !== first.id),
        'The independent remainder did not acquire another Task',
      );
      complete(local.services.tasks.get(first.id));
      for (const info of children) if (info.taskId) complete(local.services.tasks.get(info.taskId));
      outcome.taskId = first.id;
      outcome.derivedInformationIds = children.map((info) => info.id);
    },
  );
  await scenario(
    'cross-source-explicit',
    'Authenticated COM and owner Web inputs in different Threads explicitly share a Task',
    async (outcome) => {
      local.api.registerPeer({
        id: ownerId,
        kind: 'human',
        token: peerToken,
        endpoint: `http://127.0.0.1:${address.port}`,
      });
      const message: CommunicationMessage = {
        id: randomUUID(),
        senderPeerId: ownerId,
        recipientPeerId: identity,
        text: '请为自行车通勤列3条雨天安全提醒，简短即可。' + noActions,
        threadId: thread('bike-com'),
        location: { kind: 'direct', id: thread('owner-channel') },
        targetPeerIds: [identity],
        audiencePeerIds: [ownerId, identity],
        createdAt: new Date().toISOString(),
      };
      await local.api.incoming(ownerId, message);
      const info = await until('authenticated COM Information', () =>
        local.services.information.list().find((item) => item.sourceId === message.id),
      );
      outcome.steps.push({
        label: 'com-source',
        sourceId: message.id,
        informationId: info.id,
        text: message.text,
      });
      await settle(info.id);
      const first = bound(info.id);
      complete(first);
      const next = await send(
        outcome,
        'web-explicit-link',
        '补充这份通勤提醒：路线夜间照明较差，请把照明和反光装备的提醒放在第一条。' + noActions,
        thread('bike-web'),
        { taskId: first.id, followup: true },
      );
      const second = bound(next);
      complete(second);
      const info2 = local.services.information.get(next);
      assert.equal(second.id, first.id);
      assert.notEqual(info.threadId, info2.threadId);
      assert.notEqual(info.sourceRef.kind, info2.sourceRef.kind);
      outcome.taskId = first.id;
      outcome.transportEvidence = received.filter((item) => item.message.correlationId === first.id);
      assert(
        outcome.transportEvidence.length > 0,
        'The original verified COM result did not reach the actual loopback transport',
      );
      outcome.steps[0].facts = messageFacts(info.id);
    },
  );
  await scenario(
    'cancelled-subscription',
    'A cancelled Task does not absorb new work from its old Thread',
    async (outcome) => {
      const text =
        '请帮我比较三种家庭局域网布局：单路由、Mesh和有线AP。分十点详细展开各自优缺点，先从适用范围讲起。' +
        noActions;
      const received = (await local.api.receive({
        sourceId: randomUUID(),
        text,
        threadId: thread('cancel'),
      })) as { information: Information };
      outcome.steps.push({ label: 'before-cancel', informationId: received.information.id, text });
      const running = await until('first native Worker starts before cancellation', () => {
        const info = local.services.information.list().find((value) => value.id === received.information.id);
        if (!info?.taskId) return undefined;
        const task = local.services.tasks.get(info.taskId);
        if (task.status === 'completed')
          throw Error('The Worker finished before this cancellation sample; no cancellation claim is made');
        return task.currentAssignmentId && task.status === 'running' ? task : undefined;
      });
      local.api.stop(running.id);
      const cancelled = await until('confirmed Task cancellation', () => {
        const task = local.services.tasks.get(running.id);
        return task.status === 'cancelled' ? task : undefined;
      });
      const priorInputs = local.services.tasks.inputs(cancelled.id).length;
      const b = await send(
        outcome,
        'after-cancel',
        '前面的网络布局工作已经停止。现在有一件新的事：请用两句话解释什么是HTTP缓存。' + noActions,
        thread('cancel'),
      );
      const next = bound(b);
      complete(next);
      assert.notEqual(next.id, cancelled.id, 'An old cancelled subscription absorbed new work');
      assert.equal(local.services.tasks.get(cancelled.id).status, 'cancelled');
      assert.equal(
        local.services.tasks.inputs(cancelled.id).length,
        priorInputs,
        'Cancelled Task accepted another work input',
      );
      outcome.taskId = next.id;
      outcome.cancelledTaskId = cancelled.id;
      outcome.steps[0].facts = messageFacts(received.information.id);
    },
  );
  await scenario(
    'explicit-reassignment',
    'A clearly misaddressed request and an explicitly split mixed request return to their existing responsible Tasks',
    async (outcome) => {
      const a = await send(
        outcome,
        'book-club',
        '请为线下读书会拟三项会议议程，每项保持简短。' + noActions,
        thread('book-club'),
      );
      const taskA = bound(a);
      complete(taskA);
      const b = await send(
        outcome,
        'welcome',
        '请给刚入职的新同事写一句中文欢迎词。' + noActions,
        thread('welcome'),
      );
      const taskB = bound(b);
      complete(taskB);
      assert.notEqual(
        taskA.id,
        taskB.id,
        'The two independently introduced responsibilities were merged before the sample',
      );
      const wrong = await send(
        outcome,
        'explicit-misaddress',
        '我刚才把消息发错位置了：这条不是当前读书会议程工作的补充，而是另一件独立事务“新同事欢迎词”的修改要求。请交给负责那件事的处理者：把欢迎词改成英文，仍只保留一句。' +
          noActions,
        thread('book-club'),
        { taskId: taskA.id, followup: true },
      );
      const wrongFacts = messageFacts(wrong);
      const fullHandback = wrongFacts.routing.some(
        (route) => route.taskId === taskA.id && route.state === 'returned',
      );
      const selectedExistingTask = bound(wrong).id === taskB.id;
      // New natural sample; no prior failed prompt or evidence is replaced.
      const mixed = await send(
        outcome,
        'explicit-split',
        '欢迎词仍保留英文，但语气再正式一点。另外，下面这部分属于另一件“读书会议程”工作，并不是欢迎词要求，请交给负责读书会的人处理：把读书会议程的第二项改为自由讨论。' +
          noActions,
        thread('welcome'),
        { taskId: taskB.id, followup: true },
      );
      const mixedFacts = messageFacts(mixed);
      const partial = (local.api.task(taskB.id) as any).inputs.find(
        (input: any) => input.informationId === mixed && input.handback?.partial,
      );
      const children = mixedFacts.information.filter((info) => info.parentInformationId === mixed);
      outcome.taskIds = [taskA.id, taskB.id];
      outcome.branchObservations = {
        fullHandback,
        selectedExistingTask,
        partialHandback: !!partial,
        derivedInformationIds: children.map((info) => info.id),
        partialReturnedToExistingTask: children.some((info) => info.taskId === taskA.id),
      };
      assert(
        fullHandback,
        'Even the explicit misaddressed request was handled locally instead of being returned',
      );
      assert(selectedExistingTask, 'Returned work did not reach its named existing responsibility');
      assert(partial, 'The explicitly split request did not produce partial handback');
      assert(
        children.some((info) => info.taskId === taskA.id),
        'The split remainder did not reach its named existing Task',
      );
    },
  );
  const snapshot = local.api.snapshot() as any;
  const sessions = new Set<string>();
  for (const run of local.services.execution.listExecutions())
    if (run.session?.opaqueRef) sessions.add(run.session.opaqueRef);
  for (const session of local.services.coordinator.snapshot().sessions)
    if (session.nativeRef) sessions.add(session.nativeRef);
  const nativeSessionEvidence = [];
  for (const path of sessions) {
    const rel = relative(runRoot, resolve(path));
    if (rel.startsWith('..') || isAbsolute(rel)) {
      nativeSessionEvidence.push({ path, inspected: false, reason: 'Outside isolated evidence root' });
      continue;
    }
    try {
      const content = await readFile(path, 'utf8');
      const lines = content.split(/\r?\n/).filter(Boolean);
      const entries = lines.map((line) => JSON.parse(line));
      const assistant = entries.filter(
        (entry) => entry.type === 'message' && entry.message?.role === 'assistant',
      );
      nativeSessionEvidence.push({
        path,
        inspected: true,
        lines: lines.length,
        assistantMessages: assistant.length,
        sha256: createHash('sha256').update(content).digest('hex'),
        usage: assistant.map((entry) => entry.message.usage).filter(Boolean),
      });
    } catch (error) {
      nativeSessionEvidence.push({ path, inspected: false, error: redact(String(error)) });
    }
  }
  evidence.totals = {
    taskCount: local.services.tasks.list().length,
    executionCount: local.services.execution.listExecutions().length,
    inputCount: snapshot.inputs?.length,
    coordinatorTurns: local.services.coordinator.snapshot().turns.length,
    nativeSessionEvidence,
    actualLoopbackDeliveries: received.length,
    allTasks: local.services.tasks.list().map((task) => ({
      id: task.id,
      status: task.status,
      goal: task.goal,
      inputCount: local.services.tasks.inputs(task.id).length,
      executionCount: local.services.execution.listExecutions(task.id).length,
      repairCount: task.repairCount,
      result: task.result?.text,
    })),
    operations: local.services.operations.list().map((operation) => ({
      id: operation.id,
      kind: operation.kind,
      state: operation.state,
      attempts: operation.attempts,
      lastError: operation.lastError,
    })),
    coordinator: local.services.coordinator.snapshot(),
  };
  await writeFile(join(runRoot, 'final-snapshot.json'), redact(JSON.stringify(snapshot, null, 2)));
  evidence.ok =
    evidence.cases.length === (requested === 'base' ? 6 : 1) &&
    evidence.cases.every((item) => item.ok) &&
    !evidence.runtimeErrors.length;
  if (!evidence.ok) process.exitCode = 1;
} catch (error) {
  evidence.error = redact(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
} finally {
  await runtime?.api.close();
  await new Promise<void>((done) => endpoint.close(() => done()));
  evidence.finishedAt = new Date().toISOString();
  await save();
  console.log(
    JSON.stringify({
      ok: evidence.ok,
      evidence: file,
      cases: evidence.cases.map((item) => ({ id: item.id, ok: item.ok })),
      error: evidence.error,
    }),
  );
}
