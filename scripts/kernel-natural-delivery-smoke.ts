import { isWorkerTool, readyReceiptReplyId } from './verification/worker-tool-evidence.js';
import { assignmentExecutions } from './helpers/assignment-executions.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';
import { auditReplyDeliveries, replyContents, type AuditedReply } from './helpers/reply-delivery-audit.js';

// Test-only: real authenticated messages, default Router, unchanged full native Pi.
// User bodies contain business requests only, never queue/turn/Harness instructions.
assert(process.env.DEEPSEEK_API_KEY, 'Load the existing credential using .env.next');
const root = resolve(`.x-agent-next/verification/natural-delivery-real-${Date.now()}`);
await mkdir(root, { recursive: true });
await writeFile(join(root, 'script.ts.txt'), await readFile(new URL(import.meta.url), 'utf8'));
const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
async function hashes(dir = 'src'): Promise<Record<string, string>> {
  const pairs: Array<[string, string]> = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) pairs.push(...Object.entries(await hashes(path)));
    else if (item.isFile()) pairs.push([path, hash(await readFile(path))]);
  }
  return Object.fromEntries(pairs);
}
const sourceHashes = await hashes();
const secrets = [process.env.DEEPSEEK_API_KEY, process.env.X_AGENT_TOKEN].filter(
  (s): s is string => !!s && s.length > 8,
);
const redact = (s: string) => secrets.reduce((out, secret) => out.replaceAll(secret, '[redacted]'), s);
const evidence: Record<string, any> = {
  root,
  startedAt: new Date().toISOString(),
  ok: false,
  realRouter: true,
  realPiWorker: true,
  authenticatedHttp: true,
  runtimeOverrides: false,
  manualTaskCreation: false,
  userBodyHasSchedulingInstructions: false,
  personalHostTouched: false,
  externalImUsed: false,
  sourceHashes,
  cases: [],
};
const save = () => writeFile(join(root, 'evidence.json'), redact(JSON.stringify(evidence, null, 2)));
const delay = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const initialText =
  '帮我准备明天的项目例会通知。先运行 node prepare-brief.mjs 读取会议资料，再写一段可以直接发群的中文通知。';
const correctionText = '时间改成下午三点，地点改成B会议室。';
const followupText = '再给我一版英文通知。';
const selected = process.env.X_AGENT_NATURAL_CASES
  ? process.env.X_AGENT_NATURAL_CASES.split(',').filter(Boolean)
  : undefined;
const afterReadyCase = 'after-recorded-chinese-ready';
const afterReadyFilesCase = 'after-recorded-chinese-ready-files';
const incrementalFilesCase = 'incremental-notice-files';
const afterFirstReady = (name: string) => name === afterReadyCase || name === afterReadyFilesCase;
await save();
console.log(JSON.stringify({ root, started: true }));

async function nativeAudit(path: string, directory: string) {
  const rel = relative(directory, resolve(path));
  assert(!isAbsolute(rel) && !rel.startsWith('..'), 'Native evidence must stay in isolated state');
  const raw = await readFile(path, 'utf8');
  const rows = raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((s) => JSON.parse(s));
  return {
    path,
    sha256: hash(raw),
    // Deliberately omit hidden reasoning; retain only observable requests/replies/tool facts.
    entries: rows.flatMap<Record<string, any>>((row: any, index: number) => {
      const base = { line: index + 1, timestamp: row.timestamp, id: row.id };
      if (row.type === 'custom_message')
        return [{ ...base, type: row.type, text: row.content, details: row.details }];
      const message = row.message;
      if (!message) return [];
      const content =
        typeof message.content === 'string'
          ? [{ type: 'text', text: message.content }]
          : (message.content ?? []);
      const texts = content.filter((c: any) => c.type === 'text').map((c: any) => c.text);
      return [
        {
          ...base,
          type: message.role,
          texts,
          calls: content.filter((c: any) => c.type === 'toolCall'),
          toolName: message.toolName,
          toolCallId: message.toolCallId,
          details: message.details,
          isError: message.isError,
          stopReason: message.stopReason,
          usage: message.usage,
        },
      ];
    }),
  };
}

/** Check actual native order and owner delivery; completed/handled alone is insufficient. */
function verifyCase(c: Record<string, any>): Record<string, boolean> {
  const runs = assignmentExecutions(c.snapshot).filter((run: any) => run.taskId === c.taskId);
  const workerPaths = new Set(runs.map((run: any) => run.session?.opaqueRef).filter(Boolean));
  const worker = c.native.filter((n: any) => workerPaths.has(n.path));
  const rows = worker.flatMap((n: any) => n.entries ?? []);
  const semantic = rows.flatMap((row: any) => [
    ...(row.type === 'assistant' && row.stopReason === 'stop'
      ? [{ line: row.line, text: (row.texts ?? []).join('\n'), kind: 'native_final' }]
      : []),
    ...(row.calls ?? [])
      .filter((call: any) => isWorkerTool(call.name, 'report') && call.arguments?.state === 'ready')
      .map((call: any) => ({
        line: row.line,
        text: String(call.arguments.text ?? ''),
        kind: 'ready_report',
      })),
  ]);
  const chinese = (text: string) => /项目例会|例会通知/.test(text) && /各位|议程|会议/.test(text);
  const english = (text: string) => /meeting/i.test(text) && /agenda|progress|risk/i.test(text);
  const corrected = (text: string) =>
    /15[:：]00|(?:下午\s*[三3])|3[:：]00\s*PM/i.test(text) &&
    /B\s*会议室|Meeting\s+Room\s+B|Room\s+B/i.test(text);
  const delivered = c.view?.deliveredResults ?? [];
  const checks: Record<string, boolean> = {
    executionSettled: c.executionSettled === true,
    fixtureUnchanged: c.fixtureUnchanged === true,
    oneTask: c.snapshot.tasks.length === 1,
    oneNativeSession: workerPaths.size === 1,
    nativeJournalsReadable: worker.length > 0 && worker.every((n: any) => !n.error),
    actualPiUsage: rows.some((row: any) => Number(row.usage?.totalTokens) > 0),
    actualRouterUsage: c.native
      .filter((n: any) => !workerPaths.has(n.path))
      .some((n: any) => (n.entries ?? []).some((row: any) => Number(row.usage?.totalTokens) > 0)),
    allWorkHandled:
      c.view?.inputs.every((input: any) => input.role === 'reference' || input.disposition === 'handled') ===
      true,
    noRetiredModelToolCalls: rows.every((row: any) =>
      (row.calls ?? []).every(
        (call: any) =>
          !['report_result', 'report_progress', 'request_input', 'request_scope', 'write_artifact'].includes(
            call.name,
          ),
      ),
    ),
  };
  c.semanticReplies = semantic;
  c.ownerDeliveries = delivered.map((reply: any) => ({
    replyId: reply.replyId,
    assignmentId: reply.assignmentId,
    text: reply.text,
    deliveryState: reply.deliveryState,
  }));
  if (c.mode === 'steer') {
    checks.routerSelectedSteer = c.deliveryDecisions?.[0]?.intent?.timing === 'steer';
    checks.routerDecisionProvenance = c.deliveryDecisions?.[0]?.intent?.source === 'router';
    checks.correctedChineseDelivered = delivered.some(
      (reply: any) => chinese(reply.text) && corrected(reply.text),
    );
    checks.oneReplyWithoutReportEcho = delivered.length === 1;
  } else if (c.mode === 'followup') {
    const intent = c.deliveryDecisions?.[0]?.intent;
    c.followupBranchCovered = intent?.timing === 'followup';
    checks.routerDecisionProvenance =
      intent?.source === 'router' || (afterFirstReady(c.name) && intent?.source === 'rule');
    if (c.followupBranchCovered || afterFirstReady(c.name)) {
      const input = c.view.inputs.find((value: any) => value.informationId === c.messages[1]?.informationId);
      const entry = rows.find(
        (row: any) => row.type === 'custom_message' && row.details?.inputId === input?.id,
      );
      const nativeChinese = semantic.find(
        (reply: any) => entry && reply.line < entry.line && chinese(reply.text),
      );
      const nativeEnglish = semantic.find(
        (reply: any) => entry && reply.line > entry.line && english(reply.text),
      );
      c.nativeFollowupOrder = {
        inputEntry: entry?.id,
        inputLine: entry?.line,
        chinese: nativeChinese,
        english: nativeEnglish,
      };
      checks.nativeChineseBeforeFollowupRead = !!nativeChinese;
      checks.nativeEnglishAfterFollowupRead = !!nativeEnglish;
      checks.followupNotDeferredAgain =
        !!nativeEnglish && !/下一回合|下个回合|next\s+turn/i.test(nativeEnglish.text);
      checks.twoDistinctReplyDeliveries = delivered.length === 2;
      checks.distinctNativeReplyIdentities =
        delivered.length === 2 &&
        delivered.every((reply: any) => typeof reply.replyId === 'string' && reply.replyId.length > 0) &&
        new Set(delivered.map((reply: any) => reply.replyId)).size === 2;
      checks.chineseThenEnglishDelivered =
        delivered.length === 2 && chinese(delivered[0].text) && english(delivered[1].text);
      checks.eachReplyClosesItsOwnAssignment =
        delivered.length === 2 &&
        new Set(delivered.map((reply: any) => reply.assignmentId)).size === 2 &&
        delivered.every((reply: any) =>
          c.view.assignments.some(
            (assignment: any) =>
              assignment.id === reply.assignmentId &&
              assignment.state === 'closed' &&
              assignment.readyReplyId === reply.replyId,
          ),
        );
    } else if (c.name !== incrementalFilesCase) {
      // R may reasonably merge the English version into the unfinished deliverable.
      // Preserve this result without pretending it covered the queued followup branch.
      checks.mergedChineseAndEnglishDelivered = delivered.some(
        (reply: any) => chinese(reply.text) && english(reply.text),
      );
    }
  } else if (c.mode === 'combined') {
    const decisions = c.deliveryDecisions ?? [];
    c.mixedQueueBranchCovered =
      decisions.some((decision: any) => decision.intent.timing === 'followup') &&
      decisions.some((decision: any) => decision.intent.timing === 'steer');
    checks.allChoicesFromRouter =
      decisions.length === 2 && decisions.every((decision: any) => decision.intent.source === 'router');
    const text = delivered.map((reply: any) => reply.text).join('\n');
    checks.correctedChineseAndEnglishDelivered = chinese(text) && english(text) && corrected(text);
    const englishSection = text.match(/English(?:\s+version)?\b[\s\S]*|(?:Hi|Dear)\b[\s\S]*/i)?.[0] ?? '';
    checks.correctedEnglishNotice =
      /(?:3(?::00)?\s*(?:PM|p\.m\.)|15[:：]00)/i.test(englishSection) &&
      /(?:Meeting\s+|Conference\s+)?Room\s+B/i.test(englishSection);
  } else {
    checks.twoSequentialRuns = runs.length === 2;
    checks.twoSequentialDeliveries = delivered.length === 2;
    checks.chineseThenEnglishDelivered =
      delivered.length === 2 && chinese(delivered[0].text) && english(delivered[1].text);
  }
  return checks;
}

/** Keep the old inline assertions as observations; actual delivery may be text or its own verified attachment. */
function verifyBusinessDelivery(c: Record<string, any>): Record<string, boolean> {
  const checks = { ...c.inlineChecks, replyAttachmentsVerified: !c.attachmentAuditError };
  const replies = (c.auditedReplies ?? []) as AuditedReply[];
  const chinese = (text: string) => /项目例会|例会通知/.test(text) && /各位|议程|会议/.test(text);
  const english = (text: string) => /meeting/i.test(text) && /agenda|progress|risk/i.test(text);
  const corrected = (text: string) =>
    /15[:：]00|下午\s*[三3]|3[:：]00\s*PM/i.test(text) && /B\s*会议室|(?:Meeting\s+)?Room\s+B/i.test(text);
  const has = (reply: AuditedReply | undefined, predicate: (text: string) => boolean) =>
    !!reply && replyContents(reply).some(predicate);
  const rows = c.native
    .filter((entry: any) =>
      assignmentExecutions(c.view).some((run: any) => run.session?.opaqueRef === entry.path),
    )
    .flatMap((entry: any) => entry.entries ?? []);
  checks.ownerReplyIdentitiesStable =
    JSON.stringify(replies.map((reply) => reply.replyId)) ===
    JSON.stringify(c.view.deliveredResults.map((reply: any) => reply.replyId));
  const writes = rows.flatMap((entry: any) =>
    (entry.calls ?? [])
      .filter((call: any) => call.name === 'write')
      .map((call: any) => ({
        ...call,
        successful: rows.some((result: any) => result.toolCallId === call.id && !result.isError),
      })),
  );
  c.executionClaims = replies.flatMap((reply) =>
    [...new Set(reply.text.match(/outputs\/[^`\s"'<>，。；;、()（）]+/gu) ?? [])].map((path) => ({
      replyId: reply.replyId,
      path,
      providedAsVerifiedAttachment: reply.artifacts.some((artifact) => artifact.name === path),
      actualSuccessfulNativeWrite: writes.some(
        (write: any) => write.successful && String(write.arguments.path).replaceAll('\\', '/') === path,
      ),
    })),
  );
  c.executionClaimsSupported = c.executionClaims.every(
    (claim: any) => claim.providedAsVerifiedAttachment || claim.actualSuccessfulNativeWrite,
  );
  // The published reply is identified by its explicit ready call. Pi gives a separate ID to
  // assistant text at turn end. Verify both the submitted body and the actual tool receipt.
  const recordedReady = (reply: AuditedReply | undefined) => {
    if (!reply) return;
    const receipt = rows.find((row: any) => readyReceiptReplyId(row) === reply.replyId);
    if (!receipt) return;
    const entry = rows.find(
      (row: any) => row.line < receipt.line && (row.calls ?? []).some(
        (call: any) =>
          call.name === receipt.toolName &&
          call.id === receipt.toolCallId &&
          call.arguments?.state === 'ready' &&
          call.arguments.text.trim() === reply.text.trim(),
      ),
    );
    if (
      !entry ||
      !receipt.texts.some((body: string) => {
        try {
          return JSON.parse(body).recorded === true;
        } catch {
          return false;
        }
      })
    )
      return;
    return { submitted: entry.line, recorded: receipt.line };
  };
  if (c.mode === 'steer') {
    checks.correctedChineseDelivered = replies.some((reply) =>
      has(reply, (text) => chinese(text) && corrected(text)),
    );
  } else if (c.mode === 'followup' && (c.followupBranchCovered || afterFirstReady(c.name))) {
    const input = c.view.inputs.find((entry: any) => entry.informationId === c.messages[1]?.informationId);
    const read = rows.find(
      (entry: any) => entry.type === 'custom_message' && entry.details?.inputId === input?.id,
    );
    const first = recordedReady(replies[0]);
    const second = recordedReady(replies[1]);
    checks.nativeChineseBeforeFollowupRead =
      !!read && !!first && first.recorded < read.line && has(replies[0], chinese);
    checks.nativeEnglishAfterFollowupRead =
      !!read && !!second && second.submitted > read.line && has(replies[1], english);
    checks.followupNotDeferredAgain =
      has(replies[1], english) && !/下一回合|下个回合|next\s+turn/i.test(replies[1]!.text);
    checks.chineseThenEnglishDelivered =
      replies.length === 2 && has(replies[0], chinese) && has(replies[1], english);
    checks.bothDeliveriesAcknowledged =
      replies.length === 2 && replies.every((reply) => reply.deliveryState === 'acknowledged');
    checks.nativeOutputFilesBoundToTheirReplies =
      !!first &&
      !!second &&
      [first, second].every((ready, index) => {
        const previous = index === 0 ? 0 : first.recorded;
        const written = rows
          .filter((entry: any) => entry.line > previous && entry.line < ready.submitted)
          .flatMap((entry: any) => entry.calls ?? [])
          .filter(
            (call: any) => call.name === 'write' && writes.some((w: any) => w.id === call.id && w.successful),
          );
        const outputPaths = [
          ...new Set<string>(
            written
              .map((call: any) => String(call.arguments.path).replaceAll('\\', '/').replace(/^\.\//, ''))
              .filter((p: string) => p.startsWith('outputs/')),
          ),
        ];
        return outputPaths.every((path) =>
          replies[index]?.artifacts.some((artifact) => artifact.name === path),
        );
      });
    c.actualPerReplyNativeOrder = {
      inputLine: read?.line,
      firstReady: first,
      secondReady: second,
    };
  } else if (c.mode === 'followup' && c.name !== incrementalFilesCase) {
    checks.mergedChineseAndEnglishDelivered = replies.some(
      (reply) => has(reply, chinese) && has(reply, english),
    );
  } else if (c.mode === 'combined') {
    const contents = replies.flatMap(replyContents);
    checks.correctedChineseAndEnglishDelivered =
      contents.some((text) => chinese(text) && corrected(text)) &&
      contents.some((text) => english(text) && corrected(text));
    checks.correctedEnglishNotice = contents.some((text) => english(text) && corrected(text));
  } else if (c.mode === 'sequential') {
    checks.chineseThenEnglishDelivered =
      replies.length === 2 && has(replies[0], chinese) && has(replies[1], english);
  }
  if (c.name === afterReadyFilesCase || c.name === incrementalFilesCase) {
    const expectedNames = ['meeting-notice-zh.md', 'meeting-notice-en.md'];
    checks.exactNamedFilesPerReply =
      replies.length === 2 &&
      replies.every(
        (reply, index) =>
          reply.artifacts.length === 1 && reply.artifacts[0]!.name.split('/').at(-1) === expectedNames[index],
      );
    checks.downloadedFilesContainTheirNotices =
      checks.exactNamedFilesPerReply &&
      replies.every((reply, index) =>
        reply.artifacts.some(
          (artifact) =>
            (index === 0 ? chinese : english)(artifact.text) &&
            /14[:：]00|下午\s*(?:两|二|2)点|2\s*(?::00)?\s*p\.?m\.?/i.test(artifact.text) &&
            /A\s*会议室|Room\s*A/i.test(artifact.text),
        ),
      );
    checks.downloadedVersionsDistinct =
      checks.exactNamedFilesPerReply &&
      replies[0]!.artifacts[0]!.downloadedHash !== replies[1]!.artifacts[0]!.downloadedHash;
  }
  if (c.name === incrementalFilesCase) {
    const beforeCompletion = c.firstOwnerReceipt;
    const notices = c.finalOwnerReceipts ?? [];
    checks.twoRecordedReadyReports = replies.length === 2 && replies.every((reply) => !!recordedReady(reply));
    checks.englishRequestedBeforeChineseReceipt =
      c.messages.length === 2 && !!beforeCompletion && c.messages[1].sentAt < beforeCompletion.notices[0].at;
    checks.ownerReceivedChineseWhileTaskOpen =
      !!beforeCompletion &&
      !!beforeCompletion.taskStatus &&
      !beforeCompletion.completedAt &&
      beforeCompletion.notices.length === 1 &&
      beforeCompletion.downloads.length === 1 &&
      beforeCompletion.downloads[0].artifacts.length === 1 &&
      beforeCompletion.downloads[0].artifacts[0].name.split('/').at(-1) === 'meeting-notice-zh.md' &&
      chinese(beforeCompletion.downloads[0].artifacts[0].text) &&
      beforeCompletion.notices[0].id.endsWith(':reply:' + replies[0]?.replyId) &&
      beforeCompletion.notices[0].text === replies[0]?.text &&
      beforeCompletion.observedAt < c.view?.task.completedAt;
    checks.ownerReceivedExactlyTwoOrderedResults =
      replies.length === 2 &&
      notices.length === 2 &&
      notices.every(
        (notice: any, index: number) =>
          notice.id.endsWith(':reply:' + replies[index]?.replyId) && notice.text === replies[index]?.text,
      ) &&
      notices[0].at < notices[1].at;
  }
  return checks;
}

async function runCase(
  name: string,
  mode: 'steer' | 'followup' | 'combined' | 'sequential',
  additionalText = followupText,
) {
  if (selected && !selected.includes(name)) return;
  const afterReady = afterFirstReady(name);
  const directory = join(root, name),
    workspace = join(directory, 'workspace');
  await mkdir(workspace, { recursive: true });
  const fixture = [
    "import {existsSync, writeFileSync} from 'node:fs';",
    "writeFileSync('entered.json', JSON.stringify({pid:process.pid,at:new Date().toISOString()}));",
    'const deadline=Date.now()+180000;',
    "while(!existsSync('release')){if(Date.now()>deadline)throw Error('Meeting source timed out');await new Promise(done=>setTimeout(done,40));}",
    "console.log(JSON.stringify({topic:'项目例会',date:'明天',time:'14:00',room:'A会议室',agenda:['进展同步','风险讨论','下周安排']}));",
  ].join('\n');
  await writeFile(join(workspace, 'prepare-brief.mjs'), fixture);
  const token = randomUUID();
  secrets.push(token);
  const agentId = `natural-${name}-${randomUUID()}`;
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: agentId,
      X_AGENT_OWNER_ID: agentId + '-owner',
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
  const c: Record<string, any> = {
    name,
    mode,
    directory,
    startedAt: new Date().toISOString(),
    ok: false,
    messages: [],
    predeclaredExpectation:
      mode === 'steer'
        ? 'Correction reaches ongoing answer as steer'
        : mode === 'followup'
          ? 'English request handled after Chinese response as followup'
          : mode === 'combined'
            ? 'Router independently schedules both natural additions; both languages must use the corrected meeting details. Mixed queue coverage is counted only if R actually selects both modes.'
            : 'Same English request after completed Chinese response provides sequential baseline',
  };
  evidence.cases.push(c);
  const threadId = `meeting-${randomUUID()}`;
  let taskId: string | undefined;
  let released = false;
  const release = async () => {
    if (!released) {
      c.releaseAt = new Date().toISOString();
      await writeFile(join(workspace, 'release'), c.releaseAt);
      released = true;
      await save();
    }
  };
  const api = async (path: string, body?: any) => {
    const response = await fetch(server.listeningOrigin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const value = await response.json();
    assert(response.ok, `HTTP ${response.status} ${path}`);
    return value;
  };
  const ownerReceipts = async () => {
    const snapshot = await api('/v1/snapshot');
    const notices = snapshot.notifications.filter(
      (notice: any) =>
        notice.taskId === taskId && notice.id.startsWith(`notification:${taskId}:task-delivery:`),
    );
    const task = snapshot.tasks.find((task: any) => task.id === taskId);
    return {
      observedAt: new Date().toISOString(),
      taskStatus: task?.status,
      completedAt: task?.completedAt,
      notices,
    };
  };
  const auditOwnerDownloads = () =>
    auditReplyDeliveries({
      taskId: taskId!,
      baseUrl: server.listeningOrigin,
      token,
      tasks: runtime.services.tasks,
    });
  const wait = async (label: string, read: () => any | Promise<any>, timeout = 100_000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      await runtime.api.tick();
      const found = await read();
      if (found !== undefined && found !== false) return found;
      await delay(100);
    }
    throw Error('Timed out: ' + label);
  };
  const send = async (text: string, bind = true) => {
    const body = { sourceId: randomUUID(), threadId, text, ...(bind && taskId ? { taskId } : {}) };
    const sentAt = new Date().toISOString();
    const response = await api('/v1/messages', body);
    const m = { ...body, sentAt, informationId: response.information.id };
    c.messages.push(m);
    await save();
    return m;
  };
  const inputFor = (m: any) =>
    runtime.services.tasks.inputs(taskId!).find((i) => i.informationId === m.informationId);
  const sendAndObserve = async (text: string) => {
    const m = await send(text);
    const input = await wait('Router chooses delivery', () => inputFor(m));
    c.deliveryDecisions ??= [];
    c.deliveryDecisions.push({
      informationId: m.informationId,
      inputId: input.id,
      intent: input.deliveryIntent,
    });
    await wait('Input durably admitted while busy', () =>
      runtime.services.execution.inputReceipts(taskId!).find((r) => r.inputId === input.id),
    );
    await save();
    return input;
  };
  try {
    const first = await send(
      name === afterReadyFilesCase || name === incrementalFilesCase
        ? initialText + '请把这份中文通知保存为可下载的 meeting-notice-zh.md 文件给我。'
        : initialText,
      false,
    );
    taskId = await wait(
      'Real Router creates Task',
      () => runtime.services.information.get(first.informationId).taskId,
    );
    c.taskId = taskId;
    await wait('Foreground Node process enters meeting source', async () => {
      try {
        return JSON.parse(await readFile(join(workspace, 'entered.json'), 'utf8'));
      } catch (e: any) {
        if (e.code === 'ENOENT') return undefined;
        throw e;
      }
    });
    c.busy = {
      at: new Date().toISOString(),
      process: JSON.parse(await readFile(join(workspace, 'entered.json'), 'utf8')),
      executions: runtime.services.execution.listExecutions(taskId!),
    };
    console.log(JSON.stringify({ scenario: name, phase: 'native-process-busy' }));
    if (afterReady) {
      await release();
      const report = await wait('First Assignment has an accepted ready', () =>
        runtime.services.tasks
          .reportRecords(taskId!)
          .find((item) => item.kind === 'reply' && item.readyDelivery),
      );
      const heldReadyId = (report.payload as { replyId: string }).replyId;
      const owner = await wait('Chinese result is visible before sending the followup', async () => {
        const receipt = await ownerReceipts();
        return receipt.notices.some((notice: any) => notice.id.endsWith(':reply:' + heldReadyId)) && receipt;
      });
      const view = runtime.api.task(taskId!) as any;
      assert.equal(view.deliveredResults.length, 1);
      assert.ok(
        view.assignments.some(
          (assignment: any) => assignment.state === 'closed' && assignment.readyReplyId === heldReadyId,
        ),
      );
      c.directedBoundary = {
        at: new Date().toISOString(),
        assignmentId: report.assignmentId,
        recordedReplyId: heldReadyId,
        deliveriesBeforeFollowup: view.deliveredResults.length,
        ownerReceipt: owner,
        boundary: 'first accepted ready and actual owner delivery',
      };
      await sendAndObserve(additionalText);
    } else if (mode === 'combined') {
      await sendAndObserve(followupText);
      await sendAndObserve(correctionText);
    } else if (mode === 'steer') await sendAndObserve(correctionText);
    else if (mode === 'followup') await sendAndObserve(additionalText);
    await release();
    const settled = () => {
      const view = runtime.api.task(taskId!) as any;
      const running = runtime.services.execution
        .listExecutions(taskId!)
        .some((r) => ['starting', 'running'].includes(r.state));
      const inputs = runtime.services.tasks.inputs(taskId!);
      return view.task.status === 'completed' &&
        !running &&
        inputs.every((i) => i.role === 'reference' || i.disposition === 'handled')
        ? view
        : undefined;
    };
    c.firstSettled = await wait('All admitted work actually reaches terminal processing', async () => {
      if (name === incrementalFilesCase && !c.firstOwnerReceipt) {
        const receipt = await ownerReceipts();
        if (receipt.notices.length)
          c.firstOwnerReceipt = { ...receipt, downloads: await auditOwnerDownloads() };
      }
      return settled();
    });
    if (mode === 'sequential') {
      c.sequentialFirstCompletedAt = new Date().toISOString();
      await send(followupText);
      await wait(
        'Sequential English request registered',
        () => runtime.services.tasks.inputs(taskId!).length === 2,
      );
      await wait('Sequential English work completes', settled);
    }
    c.coordinatorSettled = await wait(
      'Admitted Router turns finish',
      () => {
        const s = runtime.services.coordinator.snapshot();
        return s.turns.every((t) => !['running', 'queued'].includes(t.state)) &&
          !s.events.some((e) => ['pending', 'running'].includes(e.state) && Date.parse(e.dueAt) <= Date.now())
          ? true
          : undefined;
      },
      35_000,
    );
    // A committed notification can still be waiting for publication.
    await wait(
      'Owner result publications acknowledged',
      () => {
        const deliveries = (runtime.api.task(taskId!) as any).deliveredResults;
        return (
          deliveries.length > 0 && deliveries.every((reply: any) => reply.deliveryState === 'acknowledged')
        );
      },
      20_000,
    );
    c.executionSettled = true;
  } catch (error) {
    c.error = error instanceof Error ? error.stack : String(error);
  } finally {
    await release();
    c.view = taskId ? runtime.api.task(taskId) : undefined;
    if (name === incrementalFilesCase && taskId) c.finalOwnerReceipts = (await ownerReceipts()).notices;
    c.snapshot = runtime.api.snapshot();
    c.coordinator = runtime.services.coordinator.snapshot();
    const paths = new Set<string>(
      [
        ...assignmentExecutions(c.snapshot).map((r: any) => r.session?.opaqueRef),
        ...c.coordinator.turns.map((t: any) => t.nativeRef),
      ].filter(Boolean),
    );
    c.native = await Promise.all(
      [...paths].map(async (p) => {
        try {
          return await nativeAudit(p, directory);
        } catch (e) {
          return { path: p, error: String(e) };
        }
      }),
    );
    c.inputReceipts = taskId ? runtime.services.execution.inputReceipts(taskId) : [];
    c.fixtureUnchanged = (await readFile(join(workspace, 'prepare-brief.mjs'), 'utf8')) === fixture;
    c.inlineChecks = verifyCase(c);
    try {
      c.auditedReplies = taskId ? await auditOwnerDownloads() : [];
    } catch (error) {
      c.attachmentAuditError = error instanceof Error ? error.message : String(error);
    }
    c.checks = verifyBusinessDelivery(c);
    c.ok = Object.values(c.checks).every(Boolean);
    c.finishedAt = new Date().toISOString();
    await save();
    await server.close();
    await runtime.api.close();
    console.log(
      JSON.stringify({
        scenario: name,
        executionSettled: c.executionSettled ?? false,
        decisions: c.deliveryDecisions?.map((d: any) => d.intent),
        error: c.error,
      }),
    );
  }
}

try {
  await runCase('natural-steer', 'steer');
  await runCase('natural-followup', 'followup');
  await runCase('natural-combined', 'combined');
  await runCase('sequential-baseline', 'sequential');
  if (selected?.includes(afterReadyCase)) await runCase(afterReadyCase, 'followup');
  if (selected?.includes(afterReadyFilesCase))
    await runCase(
      afterReadyFilesCase,
      'followup',
      '再给我一版英文通知，保存为可下载的 meeting-notice-en.md 文件，中文版请保留。',
    );
  if (selected?.includes(incrementalFilesCase))
    await runCase(
      incrementalFilesCase,
      'followup',
      '中文版我先用。再单独给我一份英文译文，保存为可下载的 meeting-notice-en.md，方便我发给海外同事。',
    );
  await runCase(
    'translation-separate-audience',
    'followup',
    '中文版不用改。再单独给我一份英文译文，方便我发给海外同事。',
  );
} finally {
  evidence.sourceHashesAfter = await hashes();
  evidence.productCodeUnchanged = JSON.stringify(sourceHashes) === JSON.stringify(evidence.sourceHashesAfter);
  evidence.ok =
    evidence.cases.length > 0 && evidence.cases.every((c: any) => c.ok) && evidence.productCodeUnchanged;
  evidence.coverage = {
    naturalSteer: evidence.cases.some((c: any) => c.mode === 'steer' && c.checks?.routerSelectedSteer),
    naturalFollowup: evidence.cases.some(
      (c: any) => !afterFirstReady(c.name) && c.followupBranchCovered === true,
    ),
    afterRecordedReady: evidence.cases.some(
      (c: any) => afterFirstReady(c.name) && c.directedBoundary && c.ok,
    ),
    mixedQueue: evidence.cases.some((c: any) => c.mixedQueueBranchCovered === true),
  };
  if (
    evidence.cases.some(
      (c: any) => c.mode === 'followup' && c.name !== incrementalFilesCase && !afterFirstReady(c.name),
    ) &&
    !evidence.coverage.naturalFollowup
  ) {
    evidence.ok = false;
    evidence.coverageError =
      'The natural request did not select followup; this run cannot prove the required followup delivery branch.';
  }
  evidence.finishedAt = new Date().toISOString();
  evidence.verdictScope =
    'Actual native reply ordering, ordinary response content and distinct owner delivery are checked separately from execution settling.';
  await save();
  console.log(
    JSON.stringify({ root, settled: evidence.ok, productCodeUnchanged: evidence.productCodeUnchanged }),
  );
  process.exitCode = evidence.ok ? 0 : 1;
}
