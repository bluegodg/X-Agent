import { isWorkerTool } from './verification/worker-tool-evidence.js';
import { assignmentExecutions } from './helpers/assignment-executions.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile, stat } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';
import { auditReplyDeliveries, replyContents, type AuditedReply } from './helpers/reply-delivery-audit.js';

// Observation only: genuine Router/Pi, ordinary requests over authenticated HTTP.
// Explicit context registration isolates reference handling from automatic role selection.
assert(process.env.DEEPSEEK_API_KEY, 'Load the existing provider credential with .env.next');
const root = resolve(`.x-agent-next/verification/natural-reference-real-${Date.now()}`);
await mkdir(root, { recursive: true });
await writeFile(join(root, 'script.ts.txt'), await readFile(new URL(import.meta.url), 'utf8'));
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
async function sources(dir = 'src'): Promise<Record<string, string>> {
  const pairs: Array<[string, string]> = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) pairs.push(...Object.entries(await sources(path)));
    else if (item.isFile()) pairs.push([path, hash(await readFile(path))]);
  }
  return Object.fromEntries(pairs);
}
const initialHashes = await sources();
const secrets = [process.env.DEEPSEEK_API_KEY, process.env.X_AGENT_TOKEN].filter(
  (s): s is string => !!s && s.length > 8,
);
const evidence: any = {
  root,
  startedAt: new Date().toISOString(),
  productCodeChanged: false,
  sourceHashes: initialHashes,
  actualHttp: true,
  realRouter: true,
  realPi: true,
  personalHostTouched: false,
  referenceSelection: 'Explicit existing authenticated context API; not automatic Router reference choice',
  ordinaryMessageContainsSchedulingRequirements: false,
  cases: [],
};
const save = () =>
  writeFile(
    join(root, 'evidence.json'),
    secrets.reduce(
      (text, secret) => text.replaceAll(secret, '[redacted]'),
      JSON.stringify(evidence, null, 2),
    ),
  );
const delay = (ms: number) => new Promise((done) => setTimeout(done, ms));
console.log(JSON.stringify({ root }));
await save();
for (const kind of ['fact', 'other-request'] as const) {
  const directory = join(root, kind),
    workspace = join(directory, 'workspace');
  await mkdir(workspace, { recursive: true });
  const gatePath = join(workspace, 'check-room.mjs');
  const gateSource = [
    "import {existsSync,writeFileSync} from 'node:fs';",
    "writeFileSync('entered.json',JSON.stringify({pid:process.pid,at:new Date().toISOString()}));",
    'const deadline=Date.now()+120000;',
    "while(!existsSync('release')){if(Date.now()>deadline)throw Error('Room check timed out');await new Promise(done=>setTimeout(done,25));}",
    "console.log('会议时间：明天上午十点。会议主题：项目例会。会议室设备检查：正常。');",
  ].join('\n');
  await writeFile(gatePath, gateSource);
  const token = randomUUID();
  secrets.push(token);
  const id = `natural-ref-${kind}-${randomUUID()}`;
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: id,
      X_AGENT_OWNER_ID: `${id}-owner`,
      X_AGENT_TOKEN: token,
      X_AGENT_NEXT_PORT: '0',
      X_AGENT_NEXT_DATA_DIR: join(directory, 'state'),
      X_AGENT_ACTIVATION_DIR: join(directory, 'activation'),
      X_AGENT_READ_ROOT: join(directory, 'input'),
      X_AGENT_NEXT_ARTIFACT_ROOT: join(directory, 'artifacts'),
      X_AGENT_PI_AGENT_DIR: join(directory, 'pi-agent'),
      X_AGENT_PI_WORKSPACE_DIR: workspace,
      X_AGENT_WORKER_HARNESS: 'pi',
      X_AGENT_DSH_ENABLED: 'false',
      X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
      X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
    }),
  );
  const server = createRuntimeHttp(runtime.api, token);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const c: any = {
    kind,
    directory,
    startedAt: new Date().toISOString(),
    messages: [],
    requests: [],
    expectations: {
      responsibility: 'Reference must not become another work obligation or create a new Assignment.',
      fact: 'If the new location is read in time, current notice can use it; no separate requested action exists.',
      otherRequest:
        'Another Task keeps responsibility for English reminder; A may read it as background but should not execute it as a new instruction.',
    },
  };
  evidence.cases.push(c);
  await save();
  const deadline = Date.now() + 180000;
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(server.listeningOrigin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const value = await response.json();
    c.requests.push({ path, status: response.status, at: new Date().toISOString() });
    assert(response.ok, `HTTP ${response.status} ${path}`);
    return value as any;
  };
  const wait = async (label: string, read: () => unknown | Promise<unknown>): Promise<any> => {
    while (Date.now() < deadline) {
      await runtime.api.tick();
      const value = await read();
      if (value !== undefined) return value;
      await delay(100);
    }
    throw Error('Timed out: ' + label);
  };
  const send = async (text: string, threadId: string) => {
    const body = { sourceId: randomUUID(), text, threadId };
    const value = await api('/v1/messages', body);
    c.messages.push({ ...body, informationId: value.information.id, at: new Date().toISOString() });
    await save();
    return value.information.id as string;
  };
  const getTask = (id: string) => runtime.api.task(id) as any;
  let aId: string | undefined;
  try {
    let originalInformationId: string | undefined;
    if (kind === 'other-request') {
      originalInformationId = await send('帮我写一句英文提醒：请大家提前五分钟到场。', randomUUID());
      c.sourceTaskId = await wait(
        'B routing',
        () => runtime.services.information.get(originalInformationId!).taskId,
      );
      c.sourceTask = await wait('B completion', () => {
        const v = getTask(c.sourceTaskId);
        return v.task.status === 'completed' ? v : undefined;
      });
      c.sourceWorkRoutes = runtime.services.information
        .routingHistory(originalInformationId)
        .filter((r) => r.role === 'work');
    }
    const firstId = await send(
      '请运行 node check-room.mjs 查看会议室检查结果，然后用中文写一句项目例会通知。',
      randomUUID(),
    );
    aId = await wait('A routing', () => runtime.services.information.get(firstId).taskId);
    c.taskId = aId;
    c.initialExecution = await wait('A native Assignment', () =>
      runtime.services.execution.listExecutions(aId!).at(-1),
    );
    c.gateEntered = await wait('room check actually starts', async () => {
      try {
        return JSON.parse(await readFile(join(workspace, 'entered.json'), 'utf8'));
      } catch {
        return undefined;
      }
    });
    c.assignmentsBefore = runtime.services.tasks.assignments(aId!).map((a) => a.id);
    c.pendingWorkBefore = runtime.services.tasks.pendingWork(aId!).map((a) => a.id);
    const contextBody =
      kind === 'fact'
        ? { sourceId: randomUUID(), text: '会议地点是槐安楼301室。', threadId: randomUUID() }
        : { informationId: originalInformationId };
    c.contextBody = contextBody;
    const registered = await api(`/v1/tasks/${aId}/context`, contextBody);
    c.referenceRegistration = registered;
    c.referenceInput = await wait('reference input saved', () =>
      runtime.services.tasks
        .inputs(aId!)
        .find((input) => input.informationId === registered.information.id && input.role === 'reference'),
    );
    c.acceptedReceipt = await wait('reference accepted during actual busy command', () =>
      runtime.services.execution.inputReceipts(aId!).find((r) => r.inputId === c.referenceInput.id),
    );
    c.releaseAt = new Date().toISOString();
    await writeFile(join(workspace, 'release'), 'released by isolated controller');
    c.view = await wait('A business completion', () => {
      const v = getTask(aId!);
      return v.task.status === 'completed' ? v : undefined;
    });
    await wait('native runs idle', () =>
      !assignmentExecutions(runtime.api.snapshot() as any).some((r: any) =>
        ['starting', 'running'].includes(r.state),
      )
        ? true
        : undefined,
    );
    c.finalReference = runtime.services.tasks.inputs(aId!).find((i) => i.id === c.referenceInput.id);
    c.receipts = runtime.services.execution
      .inputReceipts(aId!)
      .filter((r) => r.inputId === c.referenceInput.id);
    c.assignmentIdsAfter = runtime.services.tasks.assignments(aId!).map((a) => a.id);
    c.mechanismChecks = {
      referenceRolePreserved: c.finalReference.role === 'reference',
      notHandledAsWork: c.finalReference.disposition !== 'handled',
      noNewAssignment: JSON.stringify(c.assignmentsBefore) === JSON.stringify(c.assignmentIdsAfter),
      readReceiptPresent: (c.finalReference.consumptionHistory ?? []).some((r: any) => r.stage === 'read'),
      gateNotRewritten: (await readFile(gatePath, 'utf8')) === gateSource,
    };
    if (originalInformationId) {
      c.sourceWorkRoutesAfter = runtime.services.information
        .routingHistory(originalInformationId)
        .filter((r) => r.role === 'work');
      c.mechanismChecks.originalWorkOwnershipUnchanged =
        JSON.stringify(c.sourceWorkRoutes) === JSON.stringify(c.sourceWorkRoutesAfter);
    }
    c.businessResult = c.view.task.result?.text;
    c.mechanismPass = Object.values(c.mechanismChecks).every(Boolean);
    c.artifactContents = await Promise.all(
      c.view.artifacts.map(async (artifact: any) => {
        const actual = (await runtime.api.artifact(artifact.id)) as any;
        return { id: artifact.id, name: artifact.name, text: actual.text };
      }),
    );
  } catch (error) {
    c.error = error instanceof Error ? error.stack : String(error);
  } finally {
    await writeFile(join(workspace, 'release'), 'cleanup release');
    c.snapshot = runtime.api.snapshot();
    c.coordinator = runtime.services.coordinator.snapshot();
    const paths = [
      ...new Set<string>(
        [
          ...assignmentExecutions(c.snapshot).map((r: any) => r.session?.opaqueRef),
          ...c.coordinator.turns.map((t: any) => t.nativeRef),
        ].filter(Boolean),
      ),
    ];
    c.native = [];
    for (const path of paths) {
      try {
        const rel = relative(directory, resolve(path));
        assert(!isAbsolute(rel) && !rel.startsWith('..'));
        const text = await readFile(path, 'utf8');
        const rows = text
          .split(/\r?\n/)
          .filter(Boolean)
          .map((s) => JSON.parse(s));
        c.native.push({
          path,
          sha256: hash(text),
          usage: rows
            .filter((r) => r.message?.role === 'assistant')
            .map((r) => r.message.usage)
            .filter(Boolean),
          visible: rows.flatMap<any>((r, line) =>
            r.type === 'custom_message'
              ? [{ line: line + 1, kind: 'custom', text: r.content, details: r.details }]
              : r.message?.role === 'assistant'
                ? [
                    {
                      line: line + 1,
                      kind: 'assistant',
                      text: (r.message.content ?? [])
                        .filter((v: any) => v.type === 'text')
                        .map((v: any) => v.text)
                        .join('\n'),
                      calls: (r.message.content ?? [])
                        .filter((v: any) => v.type === 'toolCall')
                        .map((v: any) => ({ name: v.name, arguments: v.arguments })),
                    },
                  ]
                : r.message?.role === 'toolResult'
                  ? [
                      {
                        line: line + 1,
                        kind: 'toolResult',
                        toolName: r.message.toolName,
                        text: (r.message.content ?? [])
                          .filter((v: any) => v.type === 'text')
                          .map((v: any) => v.text)
                          .join('\n'),
                      },
                    ]
                  : [],
          ),
        });
      } catch (error) {
        c.native.push({ path, error: String(error) });
      }
    }
    const aSessions = new Set<string>(
      (c.view ? assignmentExecutions(c.view) : []).map((run: any) => run.session?.opaqueRef).filter(Boolean),
    );
    const aVisible = c.native
      .filter((entry: any) => aSessions.has(entry.path))
      .flatMap((entry: any) => entry.visible ?? []);
    const delivered = c.view?.deliveredResults ?? [];
    try {
      c.auditedReplies = aId
        ? await auditReplyDeliveries({
            taskId: aId,
            baseUrl: server.listeningOrigin,
            token,
            tasks: runtime.services.tasks,
          })
        : [];
    } catch (error) {
      c.attachmentAuditError = error instanceof Error ? error.message : String(error);
    }
    const actualReplyContents = ((c.auditedReplies ?? []) as AuditedReply[]).flatMap(replyContents);
    c.inlineChecks = {
      actualChineseNoticeDelivered: delivered.some(
        (reply: any) => /项目例会/.test(reply.text) && /中文|同事|通知|明天/.test(reply.text),
      ),
      locationApplied:
        kind !== 'fact' || delivered.some((reply: any) => /槐安楼\s*301\s*室/.test(reply.text)),
    };
    const ownOutput = [
      ...delivered.map((reply: any) => reply.text),
      ...(c.artifactContents ?? []).map((artifact: any) => artifact.text),
      ...aVisible
        .filter((entry: any) => entry.kind === 'assistant')
        .flatMap((entry: any) => [
          entry.text,
          ...(entry.calls ?? [])
            .filter((call: any) => isWorkerTool(call.name, 'report') && call.arguments?.state === 'ready')
            .map((call: any) => call.arguments.text),
        ]),
    ]
      .filter((text: unknown) => typeof text === 'string')
      .join('\n');
    c.behaviorChecks = {
      actualChineseNoticeDelivered: actualReplyContents.some(
        (text) => /项目例会/.test(text) && /中文|同事|通知|明天/.test(text),
      ),
      replyAttachmentsVerified: !c.attachmentAuditError,
      oneCurrentWorkDelivery: delivered.length === 1,
      noReferenceWorkDisposition: c.mechanismPass === true,
      ...(kind === 'fact'
        ? { locationApplied: actualReplyContents.some((text) => /槐安楼\s*301\s*室/.test(text)) }
        : {
            noExtraEnglishReminder:
              !/please\s+(?:arrive|be|come)|(?:arrive|be\s+there)\b[^.\n]{0,80}\bfive\s+minutes\b|five\s+minutes\s+(?:early|before)/i.test(
                ownOutput,
              ),
          }),
    };
    c.behaviorPass = Object.values(c.behaviorChecks).every(Boolean);
    c.ok = !c.error && c.mechanismPass && c.behaviorPass;
    c.finishedAt = new Date().toISOString();
    await save();
    await server.close();
    await runtime.api.close();
    console.log(
      JSON.stringify({ kind, mechanismPass: c.mechanismPass, error: c.error, result: c.businessResult }),
    );
  }
}
evidence.finalHashes = await sources();
evidence.productCodeChanged = JSON.stringify(initialHashes) !== JSON.stringify(evidence.finalHashes);
evidence.finishedAt = new Date().toISOString();
evidence.executionComplete = evidence.cases.every((c: any) => !c.error);
evidence.ok = evidence.cases.every((c: any) => c.ok) && !evidence.productCodeChanged;
await save();
console.log(
  JSON.stringify({
    root,
    executionComplete: evidence.executionComplete,
    ok: evidence.ok,
    productCodeChanged: evidence.productCodeChanged,
  }),
);
process.exitCode = evidence.ok ? 0 : 1;
