import { assignmentExecutions } from './helpers/assignment-executions.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[2]);
const evidence = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8'));
assert(evidence.finishedAt, 'The model experiment must have finished before read-only audit');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const checks = [];
const audit = {
  auditedAt: new Date().toISOString(),
  evidence: join(root, 'evidence.json'),
  modelCallsByAuditor: 0,
  productMutationsByAuditor: 0,
  originalScriptExitClassification: 'Three passed; partial-handback first-call-only audit assertion failed',
  originalEvidencePreserved: true,
  cases: [],
};
for (const [path, expected] of Object.entries(evidence.sourceHashes))
  checks.push({ path, matches: hash(await readFile(path)) === expected });
assert(checks.every((check) => check.matches));
audit.productSourceHashes = checks;

for (const c of evidence.cases) {
  const natives = c.nativeJournals;
  assert(natives.every((native) => !native.error));
  const bindings = c.messages.map((message) => {
    const requests = natives.flatMap((native) =>
      native.requests.filter((request) => request.informationId === message.informationId),
    );
    const turns = c.coordinator.turns.filter((turn) =>
      requests.some((request) => request.contextId === turn.access?.contextId),
    );
    assert(requests.length && turns.length);
    assert(
      requests.every((request) => request.sourceId === message.sourceId && request.text === message.text),
    );
    assert(turns.every((turn) => turn.state === 'completed' && turn.nativeRef));
    return {
      informationId: message.informationId,
      sourceId: message.sourceId,
      turns: turns.map(({ id, key, state }) => ({ id, key, state })),
    };
  });
  const nativeHashes = [];
  for (const native of natives) {
    const text = await readFile(native.path, 'utf8');
    const rows = text.split(/\r?\n/).filter(Boolean);
    const prefix = rows.slice(0, native.lines).join('\n') + '\n';
    const fullMatch = hash(text) === native.sha256;
    const prefixMatch = hash(prefix) === native.sha256;
    assert(fullMatch || prefixMatch, 'Native evidence changed beyond append-only cleanup');
    nativeHashes.push({
      path: native.path,
      fullMatch,
      prefixMatch,
      capturedLines: native.lines,
      currentLines: rows.length,
      appendedVisibleStops: rows.slice(native.lines).map((row) => {
        const value = JSON.parse(row);
        return { type: value.type, role: value.message?.role, stopReason: value.message?.stopReason };
      }),
    });
  }
  const routerNatives = natives.filter((native) => native.requests.length);
  assert(routerNatives.some((native) => native.usage.some((usage) => usage.totalTokens > 0)));
  const workers = natives.filter((native) =>
    assignmentExecutions(c.snapshot).some((run) => run.session?.opaqueRef === native.path),
  );
  assert(workers.length && workers.every((native) => native.usage.some((usage) => usage.totalTokens > 0)));
  assert(assignmentExecutions(c.snapshot).every((run) => !['starting', 'running'].includes(run.state)));
  const record = {
    name: c.name,
    scriptPassed: c.ok,
    originalScriptError: c.error,
    verifiedHttpPosts: c.requests
      .filter((request) => request.method === 'POST')
      .map(({ path, status }) => ({ path, status })),
    bindings,
    nativeHashes,
    taskCount: c.snapshot.tasks.length,
    executionCount: assignmentExecutions(c.snapshot).length,
    actualRouterUsage: routerNatives
      .flatMap((native) => native.usage)
      .reduce((sum, usage) => sum + (usage.totalTokens ?? 0), 0),
    actualWorkerUsage: workers
      .flatMap((native) => native.usage)
      .reduce((sum, usage) => sum + (usage.totalTokens ?? 0), 0),
    outputObservation: c.outputObservation,
  };
  if (c.name === 'mixed-partial-handback') {
    const calls = c.workerA.calls.filter(
      (call) => call.name.endsWith('input_handback') && call.arguments.remainderText,
    );
    const attempts = calls.map((call) => ({
      call,
      result: c.workerA.results.find((result) => result.toolCallId === call.id),
    }));
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].result.isError, true);
    assert.equal(attempts[1].result.isError, false);
    const success = JSON.parse(attempts[1].result.text);
    assert.equal(success.recorded, true);
    assert.equal(success.receipt?.state, 'returned');
    assert.equal(success.responsibility?.transferred, 'quoted_remainder');
    const original = c.taskA.inputs.find((input) => input.informationId === c.original.id);
    const derived = c.taskB.inputs.find((input) => input.informationId === c.derived.id);
    assert.equal(original.disposition, 'handled');
    assert.equal(derived.disposition, 'handled');
    assert.equal(c.derived.parentInformationId, c.original.id);
    assert.equal(c.derived.taskId, c.initialB.taskId);
    assert.equal(c.original.taskId, c.initialA.taskId);
    assert.equal(c.taskA.task.status, 'completed');
    assert.equal(c.taskB.task.status, 'completed');
    assert.equal(c.snapshot.tasks.length, 2);
    assert.equal(assignmentExecutions(c.taskA).length, 2);
    assert.equal(assignmentExecutions(c.taskB).length, 2);
    assert.equal(
      assignmentExecutions(c.taskA)[1].session.opaqueRef,
      assignmentExecutions(c.initialA.view)[0].session.opaqueRef,
    );
    assert.equal(
      assignmentExecutions(c.taskB)[1].session.opaqueRef,
      assignmentExecutions(c.initialB.view)[0].session.opaqueRef,
    );
    const routed = natives.flatMap((native) =>
      native.requests.filter((request) => request.informationId === c.derived.id),
    );
    assert(routed.length);
    record.partialHandback = {
      attempts,
      success,
      originalInputId: original.id,
      derivedInputId: derived.id,
      derivedRouterRequests: routed,
      sameAssignmentCorrection: true,
      originalRetainedAndHandled: true,
      derivedHandledByExistingB: true,
      replacementTasks: 0,
    };
    record.instrumentationFault =
      'The original script selected the first matching call instead of the actual successful corrected call.';
    record.cleanupBoundary = {
      incompleteOptionalReviewTurns: c.coordinator.turns
        .filter((turn) => turn.state !== 'completed')
        .map(({ id, kind, key, state }) => ({ id, kind, key, state })),
      note: 'The audit assertion interrupted the normal review drain. Routing/delivery turns completed; optional review may be aborted by fixture cleanup, recorded in append-only native hash checks.',
    };
    record.outputObservation = {
      agenda: c.taskA.task.result.text,
      welcome: c.taskB.task.result.text,
      englishSingleSentenceSatisfied: false,
      note: 'Welcome aboard! is followed by another sentence; A also exposes internal handback bookkeeping in its user-facing answer.',
    };
  } else assert.equal(c.ok, true);
  record.mechanismVerified = true;
  audit.cases.push(record);
}
audit.mechanismCasesVerified = audit.cases.length;
audit.scriptPassedCases = audit.cases.filter((c) => c.scriptPassed).length;
audit.outputRequirementsAllSatisfied = false;
audit.totalHttpUserMessages = evidence.cases.reduce((sum, c) => sum + c.messages.length, 0);
audit.totalTaskCount = audit.cases.reduce((sum, c) => sum + c.taskCount, 0);
audit.totalExecutionCount = audit.cases.reduce((sum, c) => sum + c.executionCount, 0);
await writeFile(join(root, 'audit.json'), JSON.stringify(audit, null, 2) + '\n');
console.log(
  JSON.stringify({
    audit: join(root, 'audit.json'),
    mechanismCasesVerified: audit.mechanismCasesVerified,
    scriptPassedCases: audit.scriptPassedCases,
    messages: audit.totalHttpUserMessages,
    tasks: audit.totalTaskCount,
    executions: audit.totalExecutionCount,
  }),
);
