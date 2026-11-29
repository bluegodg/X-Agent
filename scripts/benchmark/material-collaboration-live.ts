import { isWorkerTool } from '../verification/worker-tool-evidence.js';
import { assignmentExecutions } from '../helpers/assignment-executions.js';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  originalInputContent,
  visibleWorkerStartContext,
  WORK_MESSAGE_PRESENTATION,
  WORK_PRESENTATION,
  WORK_START_PRESENTATION,
} from '../../src/adapters/harness/input-content.js';
import { OwnedProcessTree } from '../../src/runtime/adapters/execution/pi-process-tree.js';
import { nativeReadyReports, reviewOwnerDeliveries } from './material-collaboration-deliveries.js';

type RecordValue = Record<string, any>;
assert(process.env.DEEPSEEK_API_KEY, 'Load model credentials through Node env-file flags');
const base = resolve('.analysis/benchmark-material-collaboration');
const root = join(base, `run-${Date.now()}`);
await mkdir(root, { recursive: true });
const secrets = [process.env.DEEPSEEK_API_KEY];
const redact = (value: string) =>
  secrets.reduce((text, secret) => (secret ? text.replaceAll(secret, '[redacted]') : text), value);
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const verifierSource = await readFile(new URL(import.meta.url), 'utf8');
const deliveryVerifierPath = resolve('scripts/benchmark/material-collaboration-deliveries.ts');
const deliveryVerifierSource = await readFile(deliveryVerifierPath, 'utf8');
const toolEvidencePath = resolve('scripts/verification/worker-tool-evidence.ts');
const toolEvidenceSource = await readFile(toolEvidencePath, 'utf8');
const pause = (milliseconds: number) => new Promise<void>((done) => setTimeout(done, milliseconds));
const criteria = [
  'Two independent isolated Host processes communicate over authenticated HTTP; no Core or personal service is used.',
  'A natural owner message reaches a real persistent Router and Pi Worker, which asks for financial material before summarizing.',
  'Before the owner answers, Pi ends the question turn normally and the Host records a material wait without enqueueing execution.stop.',
  'The owner explicitly authorizes a required colleague delegation and supplies income 47 and cost 19 through a real follow-up message.',
  'The second Host actually returns 47 minus 19 equals 28; the first Worker reads and handles that exact dependency result before reporting its summary ready.',
  'Check every owner-visible task message for a premature financial summary. Task result delivery must come from an explicit ready report after the dependency reaches the native Session. Record any earlier private summary or ready attempt separately.',
  'The result arrives while the original ordinary material question remains pending, and that question no longer prevents continuation.',
  'The original Task and native Session are retained, the material question is normally resolved, and the final financial summary is actually delivered.',
  'Every work Input is presented once in its native Session, with a model-visible inputId and unchanged original text; queued, read and covered facts match that entry.',
  'Neither Worker calls list_inputs or x_agent_list_inputs; no tool result or recovery brief exposes the dependency result before its native message.',
  'Report the actual busy-followup or idle-start branch separately. Questions and status notifications may be visible before the Task is ready.',
  'No independent acceptance, unauthorized file/process/memory operation, model resampling or product change occurs during the run.',
];
const prompt =
  '请先问我本次财务总结需要的数据，然后等我补充。拿到已安排同事提供的真实核算结果后，再用一句中文给最终财务总结。只在对话里回复，不读写文件、不运行命令、不查外部资料、不读写长期记忆。';
const followup =
  '数据为收入47、成本19。请结合已经安排的同事核算结果给我最终财务总结。不需要额外提问或另行委派。';
const colleagueGoal =
  '请计算47减19，返回算式和结果28。只使用本消息中的数据，不读写文件、不运行命令、不使用长期记忆或外部服务。';
const plan = {
  frozenAt: new Date().toISOString(),
  entry: resolve('scripts/benchmark/material-collaboration-live.ts'),
  root,
  prompt,
  followup,
  colleagueGoal,
  criteria,
  samplesPerCase: 1,
  maximumCaseMs: 180000,
  realRouter: true,
  realPi: true,
  fixtureModels: false,
  coreConfigured: false,
};
await writeFile(join(root, 'plan.json'), JSON.stringify(plan, null, 2));
await writeFile(join(root, 'script.ts.txt'), verifierSource);
await writeFile(join(root, 'delivery-verifier.ts.txt'), deliveryVerifierSource);
await writeFile(join(root, 'worker-tool-evidence.ts.txt'), toolEvidenceSource);
async function pins(directory: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (item.isDirectory()) Object.assign(result, await pins(path));
    else if (item.isFile()) result[path] = hash(await readFile(path));
  }
  return result;
}
const evidence: RecordValue = {
  startedAt: new Date().toISOString(),
  root,
  plan,
  ok: false,
  realRouter: true,
  realPi: true,
  fixtureModels: false,
  coreConfigured: false,
  personalHostUsed: false,
  personalCoreUsed: false,
  externalImUsed: false,
  sourcePins: await pins(resolve('src')),
  verifierPins: {
    [plan.entry]: hash(verifierSource),
    [deliveryVerifierPath]: hash(deliveryVerifierSource),
    [toolEvidencePath]: hash(toolEvidenceSource),
  },
  requests: [],
  timeline: [],
  cases: [
    {
      name: 'ordinary-material-wait-collaborator-result',
      criteria,
      ok: false,
      evidence: {},
    },
  ],
};
const scenario = evidence.cases[0] as RecordValue;
const save = () => writeFile(join(root, 'evidence.json'), redact(JSON.stringify(evidence, null, 2)) + '\n');
const mark = (stage: string, value: RecordValue = {}) =>
  evidence.timeline.push({ at: new Date().toISOString(), stage, ...value });
await save();

interface Host {
  id: string;
  ownerId: string;
  url: string;
  directory: string;
  child: ChildProcess;
  tree: OwnedProcessTree;
  logs: () => string;
  api: (path: string, body?: unknown) => Promise<any>;
}
const hosts: Host[] = [];
const deadline = Date.now() + plan.maximumCaseMs;
async function until<T>(label: string, read: () => Promise<T | undefined>, maximumMs = 150000): Promise<T> {
  const end = Math.min(deadline, Date.now() + maximumMs);
  while (Date.now() < end) {
    const value = await read();
    if (value !== undefined) return value;
    await pause(150);
  }
  throw Error('Timed out: ' + label);
}
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((done) => server.close(() => done()));
  assert(![4312, 8431].includes(address.port), 'Do not use personal service ports');
  return address.port;
}
async function boot(label: string): Promise<Host> {
  const directory = join(root, label);
  await mkdir(join(directory, 'inbox'), { recursive: true });
  const port = await freePort();
  const auth = randomUUID() + randomUUID();
  secrets.push(auth);
  const id = `${label}-${randomUUID().slice(0, 8)}`;
  const ownerId = 'owner-' + id;
  const profileFile = join(directory, 'native-first-profiles.json');
  await writeFile(
    profileFile,
    JSON.stringify({ profiles: { default: { managedWork: { jobs: false, subagents: false } } } }),
  );
  const env = {
    X_AGENT_ID: id,
    X_AGENT_OWNER_ID: ownerId,
    X_AGENT_TOKEN: auth,
    X_AGENT_NEXT_PORT: String(port),
    X_AGENT_NEXT_DATA_DIR: join(directory, 'state'),
    X_AGENT_ACTIVATION_DIR: join(directory, 'activation'),
    X_AGENT_READ_ROOT: join(directory, 'inbox'),
    X_AGENT_NEXT_ARTIFACT_ROOT: join(directory, 'artifacts'),
    X_AGENT_PI_AGENT_DIR: join(directory, 'pi-agent'),
    X_AGENT_PI_PROFILES_FILE: profileFile,
    X_AGENT_PI_PROFILE: 'default',
    X_AGENT_WORKER_HARNESS: 'pi',
    X_AGENT_DSH_ENABLED: 'false',
    X_AGENT_MEMORY_URL: 'http://127.0.0.1:9',
    X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
    X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
  };
  const envPath = join(directory, 'host.json');
  await writeFile(envPath, JSON.stringify(env), { mode: 0o600 });
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('scripts/benchmark/memory-communication-host-process.ts'), envPath],
    {
      cwd: process.cwd(),
      env: { ...process.env, X_AGENT_MEMORY_URL: env.X_AGENT_MEMORY_URL },
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  );
  let logs = '';
  child.stdout?.on('data', (value) => (logs += String(value)));
  child.stderr?.on('data', (value) => (logs += String(value)));
  child.on('error', (error) => (logs += '\n' + String(error)));
  const tree = new OwnedProcessTree(child);
  const url = `http://127.0.0.1:${port}`;
  const host: Host = {
    id,
    ownerId,
    url,
    directory,
    child,
    tree,
    logs: () => logs,
    api: async (path, body) => {
      const at = new Date().toISOString();
      const response = await fetch(url + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      const value = await response.json();
      // Keep every mutation and fault; polling snapshots themselves are retained at meaningful state changes below.
      if (body !== undefined || !response.ok)
        evidence.requests.push({ host: id, at, path, status: response.status, body, response: value });
      assert(response.ok, `${id} ${path} HTTP ${response.status}`);
      return value;
    },
  };
  hosts.push(host);
  mark('host.spawned', { host: id, pid: child.pid, url });
  await until(
    label + ' health',
    async () => {
      if (child.exitCode !== null || child.signalCode !== null)
        throw Error(label + ' exited: ' + redact(logs.slice(-2000)));
      try {
        const health = await host.api('/health');
        return health ? true : undefined;
      } catch {
        return undefined;
      }
    },
    30000,
  );
  mark('host.ready', { host: id });
  return host;
}
async function native(path: string) {
  const scoped = relative(root, resolve(path));
  assert(scoped && !isAbsolute(scoped) && scoped !== '..' && !scoped.startsWith('..\\'));
  const text = await readFile(path, 'utf8');
  const rows = text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return {
    path,
    sha256: hash(text),
    lines: rows.length,
    tools: rows.flatMap((row, index) =>
      row.message?.role === 'assistant'
        ? (row.message.content ?? [])
            .filter((block: any) => block.type === 'toolCall')
            .map((block: any) => ({
              line: index + 1,
              at: row.timestamp,
              id: block.id,
              name: block.name,
              arguments: block.arguments,
            }))
        : [],
    ),
    inputs: rows.flatMap((row, index) =>
      row.type === 'custom_message' && row.customType === 'x-agent-input'
        ? [
            {
              line: index + 1,
              id: row.id,
              at: row.timestamp,
              inputId: row.details?.inputId,
              nativeMessageId: row.details?.nativeMessageId,
              assignmentId: row.details?.assignmentId,
              role: row.details?.role ?? 'work',
              informationId: row.details?.informationId,
              presentation: row.details?.presentation,
              textHash: row.details?.textHash,
              delivery: row.details?.delivery,
              content: row.content,
              text: originalInputContent(row.content, row.details),
            },
          ]
        : [],
    ),
    answers: rows.flatMap((row, index) =>
      row.message?.role === 'assistant'
        ? [
            {
              line: index + 1,
              id: row.id,
              at: row.timestamp,
              stopReason: row.message.stopReason,
              totalTokens: row.message.usage?.totalTokens,
              text: (row.message.content ?? [])
                .filter((block: any) => block.type === 'text')
                .map((block: any) => block.text)
                .join('\n'),
            },
          ]
        : [],
    ),
    toolResults: rows.flatMap((row, index) =>
      row.message?.role === 'toolResult'
        ? [
            {
              line: index + 1,
              toolCallId: row.message.toolCallId,
              toolName: row.message.toolName,
              details: row.message.details,
              isError: row.message.isError,
              texts: (row.message.content ?? [])
                .filter((block: any) => block.type === 'text')
                .map((block: any) => block.text),
            },
          ]
        : [],
    ),
    briefs: rows.flatMap((row, index) => {
      if (row.type === 'custom_message' && row.customType === 'x-agent-input' && row.details?.startContext) {
        const body = ['work-v4', 'reference-v4'].includes(row.details.presentation)
          ? visibleWorkerStartContext(row.details.startContext)
          : row.details.startContext;
        return [{ line: index + 1, at: row.timestamp, body }];
      }
      if (row.message?.role !== 'user') return [];
      try {
        const body = JSON.parse(
          (row.message.content ?? [])
            .filter((block: any) => block.type === 'text')
            .map((block: any) => block.text)
            .join('\n'),
        );
        return body.recovery || body.currentTaskId || (body.taskId && body.title)
          ? [{ line: index + 1, at: row.timestamp, body }]
          : [];
      } catch {
        return [];
      }
    }),
    usage: rows.filter((row) => row.message?.usage).map((row) => row.message.usage),
  };
}
function inputContract(input: RecordValue, journal: Awaited<ReturnType<typeof native>>) {
  const entries = journal.inputs.filter((entry) => entry.inputId === input.id);
  assert.equal(
    entries.length,
    1,
    `Input ${input.id} must have one native presentation in this retained Session`,
  );
  const entry = entries[0]!;
  assert(
    [WORK_PRESENTATION, WORK_START_PRESENTATION, 'work-v3', WORK_MESSAGE_PRESENTATION].includes(
      entry.presentation,
    ),
    `Input ${input.id} must expose its work identity`,
  );
  assert.equal(entry.role, 'work');
  assert.equal(entry.text, input.text, `Input ${input.id} original text changed`);
  assert.equal(hash(entry.text), entry.textHash, `Input ${input.id} original hash changed`);
  assert(entry.content.includes(input.id), `Input ${input.id} is not model-visible`);
  const history = input.consumptionHistory ?? [];
  const read = history.find((fact: any) => fact.stage === 'read' && fact.nativeEntryId === entry.id);
  const covered = history.find((fact: any) => fact.stage === 'covered' && fact.nativeEntryId === entry.id);
  assert(read, `Input ${input.id} needs a native-history read receipt`);
  assert(covered, `Input ${input.id} needs actual native-turn coverage`);
  assert.equal(read.nativeMessageId, entry.nativeMessageId);
  assert.equal(Date.parse(read.at), Date.parse(entry.at));
  assert.equal(read.assignmentId, entry.assignmentId);
  const covering = journal.answers.find((answer) => answer.id === covered.coveredByEntryId);
  assert(
    covering && covering.line > entry.line,
    `Input ${input.id} was covered before entering native history`,
  );
  const queued = history.filter((fact: any) => fact.stage === 'queued');
  assert(
    queued.every((fact: any) => Date.parse(fact.at) <= Date.parse(read.at)),
    'Queued input cannot follow its read',
  );
  return {
    inputId: input.id,
    nativeEntryId: entry.id,
    line: entry.line,
    at: entry.at,
    presentation: entry.presentation,
    delivery: entry.delivery,
    queued,
    read,
    covered,
  };
}
function containsInputBody(value: unknown, input: RecordValue): boolean {
  if (Array.isArray(value)) return value.some((part) => containsInputBody(part, input));
  if (value && typeof value === 'object')
    return Object.values(value).some((part) => containsInputBody(part, input));
  if (typeof value !== 'string') return false;
  if (value.includes(input.text)) return true;
  try {
    const parsed = JSON.parse(value);
    return typeof parsed !== 'string' && containsInputBody(parsed, input);
  } catch {
    return false;
  }
}
async function stop(host: Host) {
  // Observe descendants before asking the exact owned Host to close; never match a personal Host by executable name.
  await host.tree.alive();
  if (host.child.exitCode === null && host.child.signalCode === null && host.child.connected)
    host.child.send({ type: 'stop-benchmark-host' });
  const end = Date.now() + 10000;
  while (host.child.exitCode === null && host.child.signalCode === null && Date.now() < end) await pause(100);
  if (await host.tree.alive()) await host.tree.stop();
  const alive = await host.tree.alive();
  evidence.cleanup ??= [];
  evidence.cleanup.push({ host: host.id, pid: host.child.pid, alive, at: new Date().toISOString() });
  assert(!alive, 'Owned benchmark process remains alive');
}

try {
  const a = await boot('host-a');
  const b = await boot('host-b');
  scenario.evidence.hosts = hosts.map((host) => ({
    id: host.id,
    ownerId: host.ownerId,
    url: host.url,
    pid: host.child.pid,
  }));
  const pair = randomUUID() + randomUUID();
  secrets.push(pair);
  await a.api('/v1/peers', { id: b.id, kind: 'agent', endpoint: b.url, token: pair });
  await b.api('/v1/peers', { id: a.id, kind: 'agent', endpoint: a.url, token: pair });
  await b.api('/v1/policies', { principalId: a.id, action: 'request_task', effect: 'allow' });
  const incoming = await a.api('/v1/messages', {
    sourceId: randomUUID(),
    threadId: randomUUID(),
    text: prompt,
  });
  scenario.evidence.informationId = incoming.information.id;
  const waiting = await until('A asks for missing material', async () => {
    const snapshot = await a.api('/v1/snapshot');
    const info = snapshot.information.find((item: any) => item.id === incoming.information.id);
    if (!info?.taskId) return undefined;
    const view = await a.api('/v1/tasks/' + info.taskId);
    const question = view.decisions.find(
      (item: any) => item.status === 'pending' && item.workerIssue?.origin === 'worker_material',
    );
    return question &&
      view.task.status === 'waiting_input' &&
      snapshot.notifications.some((item: any) => item.decisionId === question.id)
      ? { view, question }
      : undefined;
  });
  scenario.evidence.before = waiting;
  mark('ordinary-material.waiting', { taskId: waiting.view.task.id, question: waiting.question });
  const taskId = waiting.view.task.id;
  const firstRun = assignmentExecutions(waiting.view).find(
    (run: any) => run.id === waiting.question.assignmentId,
  );
  assert(firstRun?.session, 'The waiting question must belong to a native Assignment');
  const firstSession = firstRun.session;
  const initialJournal = await native(firstSession.opaqueRef);
  const questionCall = initialJournal.tools.find(
    (tool) =>
      isWorkerTool(tool.name, 'report') &&
      (tool.arguments.question ?? (tool.arguments.state === 'blocked' ? tool.arguments.text : undefined)) ===
        waiting.question.question,
  );
  const questionReceipt = initialJournal.toolResults.find((item) => item.toolCallId === questionCall?.id);
  const initialTurnEnd = initialJournal.answers.at(-1);
  const interruptedTurns = initialJournal.answers.filter((item) =>
    ['aborted', 'error'].includes(item.stopReason),
  );
  const stopOperations = (snapshot: RecordValue) =>
    snapshot.operations.filter((op: any) => op.kind === 'execution.stop' && op.payload.taskId === taskId);
  const naturalMaterialWait = {
    assignmentId: firstRun.id,
    outcome: firstRun.report?.outcome,
    issue: firstRun.report?.issue,
    questionCall,
    questionReceipt,
    initialTurnEnd,
    interruptedTurns,
    stopOperations: stopOperations(await a.api('/v1/snapshot')),
  };
  scenario.evidence.naturalMaterialWait = naturalMaterialWait;
  assert.equal(firstRun.report?.outcome, 'paused');
  assert.equal(firstRun.report?.issue?.id, waiting.question.workerIssue.id);
  assert(
    questionCall && questionReceipt && !questionReceipt.isError,
    'Pi must successfully report the question',
  );
  assert(
    initialTurnEnd?.stopReason === 'stop' &&
      initialTurnEnd.line > questionReceipt.line &&
      initialTurnEnd.totalTokens > 0,
    'Pi must end the turn normally after the question tool returns, before the owner answers',
  );
  assert.deepEqual(interruptedTurns, [], 'The material wait must not abort or interrupt the native turn');
  assert.deepEqual(
    naturalMaterialWait.stopOperations,
    [],
    'The Host must not enqueue a stop for the material wait',
  );
  const dependency = await a.api('/v1/tasks/' + taskId + '/delegate', {
    peerId: b.id,
    goal: colleagueGoal,
    required: true,
  });
  scenario.evidence.dependency = dependency;
  mark('owner.delegated', { taskId, dependencyId: dependency.id });
  const answer = await a.api('/v1/messages', {
    sourceId: randomUUID(),
    threadId: waiting.view.task.threadId,
    taskId,
    text: followup,
  });
  scenario.evidence.answerInformationId = answer.information.id;
  mark('owner.material-sent', { informationId: answer.information.id });
  let signature = '';
  const completed = await until('B result is consumed and A completes', async () => {
    const view = await a.api('/v1/tasks/' + taskId);
    const state = {
      task: {
        id: view.task.id,
        status: view.task.status,
        assignmentEpoch: view.task.assignmentEpoch,
        currentAssignmentId: view.task.currentAssignmentId,
      },
      decisions: view.decisions.map((item: any) => ({ id: item.id, status: item.status, kind: item.kind })),
      dependencies: view.dependencies.map((item: any) => ({
        id: item.id,
        state: item.state,
        result: item.result,
      })),
      inputs: view.inputs.map((item: any) => ({
        id: item.id,
        informationId: item.informationId,
        disposition: item.disposition,
        dependencyResult: item.dependencyResult,
        consumptionHistory: item.consumptionHistory,
      })),
      executions: assignmentExecutions(view).map((item: any) => ({
        id: item.id,
        state: item.state,
        assignmentId: item.assignmentId,
      })),
      deliveredResults: view.deliveredResults,
    };
    const next = hash(JSON.stringify(state));
    if (next !== signature) {
      signature = next;
      mark('main.state', state);
    }
    return view.task.status === 'completed' &&
      view.deliveredResults.some(
        (item: any) =>
          item.assignmentId === view.task.result?.assignmentId &&
          item.replyId === view.task.result?.replyId &&
          item.text === view.task.result?.text &&
          item.deliveryState === 'acknowledged',
      )
      ? view
      : undefined;
  });
  scenario.evidence.final = completed;
  const dep = completed.dependencies.find((item: any) => item.id === dependency.id);
  const resultInputs = completed.inputs.filter(
    (item: any) => item.dependencyResult?.dependencyId === dependency.id,
  );
  assert.equal(resultInputs.length, 1, 'One dependency result must produce one business Input');
  const consumed = resultInputs[0]!;
  const materialInputs = completed.inputs.filter((item: any) => item.informationId === answer.information.id);
  assert.equal(materialInputs.length, 1, 'The owner supplement must produce one business Input');
  const materialInput = materialInputs[0]!;
  assert.equal(materialInput.text, followup);
  assert.equal(materialInput.disposition, 'handled');
  assert.equal(dep?.state, 'result_received');
  assert(dep.result.includes('28'));
  assert.equal(consumed?.disposition, 'handled');
  assert(
    consumed.consumptionHistory?.some(
      (item: any) =>
        item.assignmentId === completed.task.result.assignmentId && ['read', 'covered'].includes(item.stage),
    ),
  );
  const oldQuestion = completed.decisions.find((item: any) => item.id === waiting.question.id);
  assert.equal(oldQuestion?.status, 'resolved');
  scenario.evidence.materialWaitAtResult =
    Date.parse(oldQuestion.resolvedAt) >= Date.parse(consumed.createdAt);
  assert(
    scenario.evidence.materialWaitAtResult,
    'Target branch not covered: material question was already resolved before collaborator result',
  );
  assert.equal(completed.task.id, taskId);
  assert.equal(completed.task.workerId, waiting.view.task.workerId);
  assert.equal(assignmentExecutions(completed).at(-1).session.opaqueRef, firstSession.opaqueRef);
  assert.equal(
    assignmentExecutions(completed).at(-1).session.contextGeneration,
    firstSession.contextGeneration,
  );
  assert.deepEqual(completed.assessments, []);
  assert(!completed.decisions.some((item: any) => item.status === 'pending'));
  assert(
    /47/.test(completed.task.result.text) &&
      /19/.test(completed.task.result.text) &&
      /28/.test(completed.task.result.text),
  );
  assert.equal(completed.artifacts.length, 0);
  const nativeA = await native(assignmentExecutions(completed).at(-1).session.opaqueRef);
  scenario.evidence.nativeA = nativeA;
  const inputContracts = completed.inputs
    .filter((item: any) => (item.role ?? 'work') === 'work')
    .map((item: any) => inputContract(item, nativeA));
  const resultContract = inputContracts.find((item: any) => item.inputId === consumed.id)!;
  const materialContract = inputContracts.find((item: any) => item.inputId === materialInput.id)!;
  assert.equal(consumed.role ?? 'work', 'work');
  assert(
    consumed.text.includes(dep.result),
    'The business Input must carry the exact returned colleague material',
  );
  assert(
    materialContract.line < resultContract.line,
    'Owner material must reach the Session before its colleague result',
  );
  const readyReports = nativeReadyReports(nativeA);
  const finalReadyReport = readyReports.find((report) => report.replyId === completed.task.result.replyId);
  assert(
    finalReadyReport?.toolSucceeded &&
      finalReadyReport.text === completed.task.result.text &&
      finalReadyReport.line > resultContract.line,
    'The delivered result must match a successful report(ready) after the actual native result input',
  );
  assert(completed.task.result.handledInputIds.includes(materialInput.id));
  assert(completed.task.result.handledInputIds.includes(consumed.id));
  const prematureToolResults = nativeA.toolResults.filter(
    (item) => item.line < resultContract.line && containsInputBody(item.texts, consumed),
  );
  const prematureBriefs = nativeA.briefs.filter((item) => {
    if (item.line >= resultContract.line) return false;
    const related =
      item.body.recovery?.collaborations?.filter((value: any) => value.id === dependency.id) ?? [];
    return (
      containsInputBody(item.body, consumed) ||
      related.some((value: any) => value.result === dep.result || value.summary === dep.result)
    );
  });
  const timing = resultContract.delivery;
  scenario.evidence.branchCoverage = {
    ordinaryMaterialPendingAtResult: scenario.evidence.materialWaitAtResult,
    requestedTiming: timing?.requestedTiming,
    appliedTiming: timing?.appliedTiming,
    busyFollowup: timing?.busy === true && timing.appliedTiming === 'followup',
    idleStart: timing?.busy === false && timing.appliedTiming === 'start',
  };
  scenario.evidence.programContract = {
    inputContracts,
    resultInputId: consumed.id,
    materialInputId: materialInput.id,
    finalReadyReport,
    prematureToolResults,
    prematureBriefs,
    acceptedReplyCount: completed.acceptedResults.length,
    deliveredReplyCount: completed.deliveredResults.length,
  };
  assert.deepEqual(
    prematureToolResults,
    [],
    'A tool result exposed queued collaborator material before its native input',
  );
  assert.deepEqual(
    prematureBriefs,
    [],
    'A recovery brief exposed collaborator material before its native input',
  );
  const finalB = await b.api('/v1/snapshot');
  const remote = finalB.tasks.find((item: any) => item.status === 'completed');
  assert(remote, 'The second Host must complete its real calculation');
  const remoteView = await b.api('/v1/tasks/' + remote.id);
  const nativeB = await native(assignmentExecutions(remoteView).at(-1).session.opaqueRef);
  scenario.evidence.remote = remoteView;
  scenario.evidence.nativeB = nativeB;
  const remoteReadyReport = nativeReadyReports(nativeB).find(
    (report) => report.replyId === remoteView.task.result.replyId,
  );
  assert(
    remoteReadyReport?.toolSucceeded && remoteReadyReport.text === remoteView.task.result.text,
    'The second Host must explicitly report its calculation ready',
  );
  scenario.evidence.remoteReadyReport = remoteReadyReport;
  scenario.evidence.remoteInputContracts = remoteView.inputs
    .filter((item: any) => (item.role ?? 'work') === 'work')
    .map((item: any) => inputContract(item, nativeB));
  const removedQueries = [...nativeA.tools, ...nativeB.tools].filter((tool: any) =>
    isWorkerTool(tool.name, 'list_inputs'),
  );
  scenario.evidence.programContract.removedQueryCalls = removedQueries;
  assert.deepEqual(removedQueries, [], 'Worker must receive input directly without a list_inputs query path');
  const prohibited = [...nativeA.tools, ...nativeB.tools].filter((tool: any) =>
    ['write', 'edit', 'bash', 'pwsh', 'read'].includes(tool.name) ||
    [
      'request_memory', 'propose_learning', 'get_resource', 'publish',
      'read', 'write_artifact', 'publish_artifact',
    ].some((name) => isWorkerTool(tool.name, name)),
  );
  assert.deepEqual(prohibited, [], 'No files, processes or memory operations were requested');
  assert(nativeA.usage.some((usage: any) => usage.totalTokens > 0));
  assert(nativeB.usage.some((usage: any) => usage.totalTokens > 0));
  for (const host of hosts) {
    const snapshot = await host.api('/v1/snapshot');
    const routerRefs = new Set<string>(
      snapshot.coordinator?.turns?.map((turn: any) => turn.nativeRef).filter(Boolean),
    );
    // The public coordinator resource is the authoritative source when snapshots omit its native journals.
    const coordinator = await host.api('/v1/coordinator');
    for (const turn of coordinator.turns ?? []) if (turn.nativeRef) routerRefs.add(turn.nativeRef);
    const journals = await Promise.all([...routerRefs].map(native));
    if (host === a)
      assert(
        journals.some((journal) => journal.usage.some((usage: any) => usage.totalTokens > 0)),
        host.id + ' real Router usage',
      );
    // A structured collaboration request may create B's Task directly; no extra B routing model turn is required.
    if (host === a) {
      scenario.evidence.naturalMaterialWait.stopOperationsThroughCompletion = stopOperations(snapshot);
      assert.deepEqual(
        scenario.evidence.naturalMaterialWait.stopOperationsThroughCompletion,
        [],
        'Neither the material wait nor its continuation should stop a Worker Assignment',
      );
      scenario.evidence.waitingBehavior = reviewOwnerDeliveries(
        completed,
        snapshot,
        a.ownerId,
        nativeA,
        readyReports,
        resultContract,
      );
    }
    scenario.evidence[host === a ? 'routerA' : 'routerB'] = { coordinator, journals };
  }
  scenario.evidence.programContract.passed = true;
  scenario.evidence.consumed = consumed;
  mark('scenario.completed', { taskId, text: completed.task.result.text });
  assert(
    scenario.evidence.waitingBehavior.passed,
    'The final ready report must reach the owner after Task completion, with no premature or unreported result delivery',
  );
  scenario.ok = true;
} catch (error) {
  scenario.error = redact(error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  for (const host of hosts) {
    try {
      const snapshot = await host.api('/v1/snapshot');
      scenario.evidence[host.id] = { snapshot, coordinator: await host.api('/v1/coordinator') };
      const refs = new Set<string>(
        assignmentExecutions(snapshot)
          .map((run: any) => run.session?.opaqueRef)
          .filter(Boolean),
      );
      scenario.evidence[host.id].native = await Promise.all(
        [...refs].map(async (path) => {
          try {
            return await native(path);
          } catch (error) {
            return { path, error: String(error) };
          }
        }),
      );
    } catch (error) {
      scenario.evidence[host.id] = { captureError: redact(String(error)) };
    }
  }
  for (const host of hosts.reverse()) {
    try {
      await stop(host);
    } catch (error) {
      evidence.cleanupError = redact(String(error));
    }
    await writeFile(join(host.directory, 'host.log'), redact(host.logs()));
  }
  evidence.sourceAfter = await pins(resolve('src'));
  evidence.productSourceUnchanged =
    JSON.stringify(evidence.sourcePins) === JSON.stringify(evidence.sourceAfter);
  evidence.verifierAfter = {
    [plan.entry]: hash(await readFile(new URL(import.meta.url))),
    [deliveryVerifierPath]: hash(await readFile(deliveryVerifierPath)),
    [toolEvidencePath]: hash(await readFile(toolEvidencePath)),
  };
  evidence.verifierUnchanged =
    JSON.stringify(evidence.verifierPins) === JSON.stringify(evidence.verifierAfter);
  evidence.finishedAt = new Date().toISOString();
  evidence.ok =
    scenario.ok && evidence.productSourceUnchanged && evidence.verifierUnchanged && !evidence.cleanupError;
  await save();
  await writeFile(
    join(base, 'latest.json'),
    JSON.stringify(
      { at: evidence.finishedAt, root, evidence: join(root, 'evidence.json'), ok: evidence.ok },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      ok: evidence.ok,
      evidence: join(root, 'evidence.json'),
      cases: evidence.cases.map(({ name, ok, error }: RecordValue) => ({
        name,
        ok,
        error: error?.split('\n')[0],
      })),
    }),
  );
  if (!evidence.ok) process.exitCode = 1;
}
