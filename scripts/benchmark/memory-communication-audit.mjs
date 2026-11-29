import { assignmentExecutions } from '../helpers/assignment-executions.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const root = resolve(process.argv[2]);
const observations = JSON.parse(
  (await readFile(join(root, 'communication-stall-observation.json'), 'utf8')).replace(/^\uFEFF/, ''),
);
const a = observations.hosts.find((host) => host.name === 'host-a');
const b = observations.hosts.find((host) => host.name === 'host-b');
const view = a.taskViews[0];
const question = view.decisions.find(
  (item) => item.status === 'pending' && item.workerIssue?.origin === 'worker_material',
);
const answer = view.inputs.find(
  (input) => input.createdAt > question.createdAt && input.actorId === question.recipientId,
);
const result = view.inputs.find((input) => input.dependencyResult);
assert(question && answer && result);
const audit = {
  auditedAt: new Date().toISOString(),
  modelCallsByAuditor: 0,
  productionMutations: 0,
  root,
  observation: join(root, 'communication-stall-observation.json'),
  taskId: view.task.id,
  classification: 'Actual cross-Host result returned but original Task remained waiting_input',
  originalQuestion: question,
  ownerAnswer: answer,
  collaboratorResultInput: result,
  taskState: view.task.status,
  executionStates: assignmentExecutions(view).map(({ id, state, startedAt, updatedAt, report }) => ({
    id,
    state,
    startedAt,
    updatedAt,
    reportOutcome: report?.outcome,
    reportText: report?.text,
    replyId: report?.replyId,
    handledInputIds: report?.handledInputIds,
  })),
  dependency: view.dependencies[0],
  bTask: b.taskViews[0].task,
  native: [],
  timeline: [],
  knownLimits: [
    'One fixed sample; no rescue, retry sampling or production change.',
    'Peer result arrival and model message semantics are separate; diagnosis is based on durable state and native proof.',
  ],
};
const nativePaths = new Set(
  observations.hosts
    .flatMap((host) => assignmentExecutions(host.snapshot).map((run) => run.session?.opaqueRef))
    .filter(Boolean),
);
for (const path of nativePaths) {
  assert(path.startsWith(root));
  const text = await readFile(path, 'utf8');
  const rows = text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const visible = rows.flatMap((row, index) => {
    if (row.type === 'custom_message')
      return [
        {
          line: index + 1,
          id: row.id,
          timestamp: row.timestamp,
          kind: row.customType,
          inputId: row.details?.inputId,
          text: row.content,
        },
      ];
    if (!row.message) return [];
    if (row.message.role === 'assistant')
      return [
        {
          line: index + 1,
          id: row.id,
          timestamp: row.timestamp,
          role: 'assistant',
          stopReason: row.message.stopReason,
          content: (row.message.content ?? []).filter(
            (item) => item.type === 'text' || item.type === 'toolCall',
          ),
          usage: row.message.usage,
        },
      ];
    if (row.message.role === 'toolResult')
      return [
        {
          line: index + 1,
          id: row.id,
          timestamp: row.timestamp,
          role: 'toolResult',
          toolName: row.message.toolName,
          toolCallId: row.message.toolCallId,
          isError: row.message.isError,
          content: row.message.content?.filter((item) => item.type === 'text'),
        },
      ];
    return [];
  });
  audit.native.push({ path, sha256: createHash('sha256').update(text).digest('hex'), visible });
}
const nativeA = audit.native.find(
  (native) => native.path === assignmentExecutions(view)[1].session.opaqueRef,
);
assert(
  nativeA.visible.some(
    (row) => row.id === answer.consumptionHistory.find((receipt) => receipt.stage === 'read').nativeEntryId,
  ),
);
assert(
  answer.consumptionHistory.some(
    (receipt) => receipt.stage === 'covered' && receipt.assignmentId === assignmentExecutions(view)[1].id,
  ),
);
assert.equal(answer.disposition, 'handled');
assert.equal(result.disposition, 'pending');
assert(!result.consumptionHistory?.length);
assert.equal(view.dependencies[0].state, 'result_received');
assert.equal(view.task.status, 'waiting_input');
assert.equal(assignmentExecutions(view).length, 2);
audit.timeline = [
  { at: view.inputs[0].createdAt, fact: 'Original user request persisted', inputId: view.inputs[0].id },
  {
    at: question.createdAt,
    fact: 'Formal Worker material question persisted and Assignment paused',
    decisionId: question.id,
    afterInputId: question.workerIssue.afterInputId,
  },
  { at: answer.createdAt, fact: 'Owner ordinary answer persisted', inputId: answer.id },
  ...answer.consumptionHistory.map((receipt) => ({
    at: receipt.at,
    fact: 'Actual Pi input ' + receipt.stage,
    assignmentId: receipt.assignmentId,
    nativeEntryId: receipt.nativeEntryId,
    coveredByEntryId: receipt.coveredByEntryId,
  })),
  {
    at: result.createdAt,
    fact: 'Peer result persisted as work Input, pending and never read',
    inputId: result.id,
  },
  ...nativeA.visible
    .filter((row) => row.role === 'assistant' && row.content?.some((item) => item.type === 'text'))
    .map((row) => ({
      at: row.timestamp,
      fact: 'Native assistant visible answer',
      entryId: row.id,
      text: row.content
        .filter((item) => item.type === 'text')
        .map((item) => item.text)
        .join('\n'),
    })),
  { at: observations.observedAt, fact: 'Still waiting_input; only 2 Assignments; peer result unconsumed' },
].sort((left, right) => String(left.at).localeCompare(String(right.at)));
await writeFile(join(root, 'communication-stall-audit.json'), JSON.stringify(audit, null, 2) + '\n');
const evidence = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8'));
if (evidence.finishedAt) {
  const finalHosts = [];
  const routerUsage = [];
  const ownedProcesses = [...evidence.coreProcesses.map((entry) => ({ kind: 'core', pid: entry.pid }))];
  for (const host of observations.hosts) {
    const directory = join(root, host.name);
    const database = new DatabaseSync(join(directory, 'state/kernel.sqlite'), { readOnly: true });
    const tables = {};
    for (const table of [
      'tasks',
      'inputs',
      'decisions',
      'dependencies',
      'assignments',
      'reports',
      'comm_inbox',
      'comm_outbox',
      'coordinator_turns',
    ]) {
      if (table === 'assignments') {
        tables.assignments = database
          .prepare('SELECT payload, execution FROM assignments ORDER BY rowid')
          .all()
          .map(({ payload, execution }) => ({
            ...JSON.parse(String(payload)),
            ...(execution ? { execution: JSON.parse(String(execution)) } : {}),
          }));
        continue;
      }
      tables[table] = database
        .prepare(`SELECT payload FROM ${table} ORDER BY rowid`)
        .all()
        .map((row) => JSON.parse(String(row.payload)));
    }
    database.close();
    finalHosts.push({ name: host.name, tables });
    const logs = await readFile(join(directory, 'host.log'), 'utf8');
    const ready = logs.split(/\r?\n/).flatMap((line) => {
      try {
        const value = JSON.parse(line);
        return value.ready ? [value] : [];
      } catch {
        return [];
      }
    })[0];
    assert(ready?.pid);
    ownedProcesses.push({ kind: host.name, pid: ready.pid });
    for (const path of new Set(tables.coordinator_turns.map((turn) => turn.nativeRef).filter(Boolean))) {
      const text = await readFile(path, 'utf8');
      const rows = text
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const usages = rows
        .filter((row) => row.message?.role === 'assistant' && row.message.usage)
        .map((row) => row.message.usage);
      assert(usages.some((usage) => usage.totalTokens > 0));
      routerUsage.push({
        host: host.name,
        path,
        sha256: createHash('sha256').update(text).digest('hex'),
        usages,
        turns: tables.coordinator_turns
          .filter((turn) => turn.nativeRef === path)
          .map(({ id, key, state, access }) => ({ id, key, state, contextId: access?.contextId })),
      });
    }
  }
  assert.equal(finalHosts[0].tables.tasks[0].status, 'waiting_input');
  assert.equal(finalHosts[0].tables.inputs.find((input) => input.id === result.id).disposition, 'pending');
  assert.equal(finalHosts[0].tables.decisions.find((item) => item.id === question.id).status, 'pending');
  const final = {
    auditedAt: new Date().toISOString(),
    evidence: join(root, 'evidence.json'),
    fixedSamples: 1,
    productionChanges: 0,
    overallPassed: false,
    passed: evidence.cases.filter((item) => item.ok).length,
    failed: evidence.cases.filter((item) => !item.ok).length,
    productSourceUnchanged: evidence.productSourceUnchanged,
    coreSource: evidence.coreSource,
    coreLlmExtractionEnabled: false,
    realRouterWorker: true,
    routerUsage,
    failureAudit: join(root, 'communication-stall-audit.json'),
    finalHosts,
    processes: ownedProcesses.map((process) => {
      let alive = false;
      try {
        globalThis.process.kill(process.pid, 0);
        alive = true;
      } catch {}
      return { ...process, aliveAfterCleanup: alive };
    }),
    limitations: [
      'Core L1-L3 extraction and embedding quality were disabled, not benchmarked.',
      'No production QQ/Feishu/cloud deployment or personal 8431 Core was used.',
      'A/B overlap is evidenced by actual Assignment timestamps; no completed parallel-delivery claim is made because A stalled.',
      'One semantic and scheduling sample is not a reliability-rate or load benchmark.',
    ],
  };
  assert(final.processes.every((entry) => !entry.aliveAfterCleanup));
  await writeFile(join(root, 'audit.json'), JSON.stringify(final, null, 2) + '\n');
  await writeFile(
    join(root, 'index.json'),
    JSON.stringify(
      {
        root,
        evidence: join(root, 'evidence.json'),
        audit: join(root, 'audit.json'),
        failureAudit: final.failureAudit,
        cases: evidence.cases.map(({ name, ok, criteria, error }) => ({
          name,
          ok,
          criteria,
          error,
          evidence: join(root, 'evidence.json'),
        })),
        logs: ['core.stdout.log', 'core.stderr.log', 'host-a/host.log', 'host-b/host.log'].map((path) =>
          join(root, path),
        ),
        passed: final.passed,
        failed: final.failed,
        productSourceUnchanged: final.productSourceUnchanged,
      },
      null,
      2,
    ) + '\n',
  );
}
console.log(
  JSON.stringify({
    audit: join(root, 'communication-stall-audit.json'),
    taskId: audit.taskId,
    formalQuestionPending: true,
    ownerAnswerActuallyConsumed: true,
    peerResultReceivedButUnread: true,
    productionChanges: 0,
  }),
);
