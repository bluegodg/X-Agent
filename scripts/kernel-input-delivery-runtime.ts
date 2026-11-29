import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import type { Task } from '../src/kernel/tasks/index.js';
import type { InformationRouting } from '../src/kernel/information/index.js';

interface OwnerReply {
  assignmentId: string;
  replyId: string;
  delivered: boolean;
  handled: string[];
  notice?: { text: string; at: string; recipientId: string; threadId: string };
}

export function gradeOwnerDelivery(
  replies: OwnerReply[],
  firstAssignmentId: string,
  followupAssignmentId: string | undefined,
  followupInputId: string,
  steerMarker: string,
  followupMarker: string,
) {
  const first = replies.find((reply) => reply.assignmentId === firstAssignmentId);
  const later = replies.find((reply) => reply.assignmentId === followupAssignmentId);
  const firstText = first?.notice?.text ?? '';
  const laterText = later?.notice?.text ?? '';
  const reminderCount = replies.filter((reply) => reply.notice?.text.includes(followupMarker)).length;
  return {
    userOutcome: {
      firstCheckDeliveredWithCorrection: Boolean(
        first?.delivered &&
        firstText.includes('REAL_NATIVE_GATE_RELEASED') &&
        firstText.includes(steerMarker) &&
        !firstText.includes(followupMarker),
      ),
      reminderDeliveredSeparatelyAfterCheck: Boolean(
        first?.delivered &&
        later?.delivered &&
        first.notice &&
        later.notice &&
        later.replyId !== first.replyId &&
        later.assignmentId !== first.assignmentId &&
        later.notice.recipientId === first.notice.recipientId &&
        later.notice.threadId === first.notice.threadId &&
        Date.parse(later.notice.at) > Date.parse(first.notice.at) &&
        later.handled.includes(followupInputId) &&
        laterText.includes(followupMarker) &&
        reminderCount === 1,
      ),
    },
    wording: {
      reminderRestatesCommandOutput: laterText.includes('REAL_NATIVE_GATE_RELEASED'),
      reminderRepeatsCorrectionNumber: laterText.includes(steerMarker),
    },
  };
}

/** A normal Pi Worker performs the foreground gate command; neither Worker nor Router is replaced. */
export async function verifyInputDeliveryRuntime(root: string): Promise<Record<string, unknown>> {
  const base = join(root, 'runtime-pi');
  const workspace = join(base, 'workspace');
  await mkdir(workspace, { recursive: true });
  const enteredPath = join(workspace, 'entered.json');
  const releasePath = join(workspace, 'release');
  const gateScript = [
    "import {existsSync, writeFileSync} from 'node:fs';",
    "writeFileSync('entered.json', JSON.stringify({pid:process.pid,enteredAt:new Date().toISOString()}));",
    'const deadline=Date.now()+120000;',
    "while(!existsSync('release')) {if(Date.now()>deadline)throw new Error('Isolated test gate expired');await new Promise(done=>setTimeout(done,25));}",
    "console.log('REAL_NATIVE_GATE_RELEASED');",
  ].join('\n');
  await writeFile(join(workspace, 'wait-gate.mjs'), gateScript);
  const result: Record<string, unknown> = {
    scenario: 'real_runtime_delivery_choice_and_reference_responsibility',
    harness: 'pi',
    ok: false,
    realRouter: true,
    realNativeWorker: true,
    noWorkerOverride: true,
    programContract: null,
    userOutcome: null,
    pathCoverage: { busyRouterSelectedBoth: false },
  };
  const local = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: `delivery-runtime-${randomUUID()}`,
      X_AGENT_OWNER_ID: `delivery-owner-${randomUUID()}`,
      X_AGENT_TOKEN: randomUUID(),
      X_AGENT_NEXT_PORT: '0',
      X_AGENT_NEXT_DATA_DIR: join(base, 'state'),
      X_AGENT_ACTIVATION_DIR: join(base, 'activation'),
      X_AGENT_READ_ROOT: join(base, 'input'),
      X_AGENT_NEXT_ARTIFACT_ROOT: join(base, 'artifacts'),
      X_AGENT_PI_AGENT_DIR: join(base, 'pi-agent'),
      X_AGENT_PI_WORKSPACE_DIR: workspace,
      X_AGENT_WORKER_HARNESS: 'pi',
      X_AGENT_DSH_ENABLED: 'false',
      X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
      X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
    }),
  );
  const evidencePath = join(base, 'evidence.json');
  const save = () => writeFile(evidencePath, JSON.stringify(result, null, 2));
  const wait = async <T>(label: string, read: () => T | undefined, timeout = 100_000): Promise<T> => {
    const deadline = Date.now() + timeout;
    for (;;) {
      await local.api.tick();
      const value = read();
      if (value !== undefined) return value;
      if (Date.now() >= deadline) throw new Error(`Runtime delivery timed out: ${label}`);
      await new Promise((done) => setTimeout(done, 80));
    }
  };
  let a: Task | undefined;
  try {
    const backgroundMarker = `SHARED_REFERENCE_${randomUUID()}`;
    const b = local.api.createTask({
      sourceId: randomUUID(),
      threadId: 'reference-original-owner',
      harness: 'pi',
      text: `这次联调的记录编号是 ${backgroundMarker}。请回我一句，确认收到了这个编号。`,
    }) as Task;
    await wait('source B completes', () =>
      local.services.tasks.get(b.id).status === 'completed' ? true : undefined,
    );
    const originalB = local.services.information.get(local.services.tasks.inputs(b.id)[0]!.informationId);
    const bWorkRoute = local.services.information
      .routingHistory(originalB.id)
      .filter((entry) => entry.role === 'work');
    assert(bWorkRoute.length);
    const steerMarker = `RUNTIME_STEER_${randomUUID()}`;
    const followupMarker = `RUNTIME_FOLLOWUP_${randomUUID()}`;
    a = local.api.createTask({
      sourceId: randomUUID(),
      threadId: 'busy-owner-task',
      harness: 'pi',
      text: '请在当前工作目录前台运行 node wait-gate.mjs，给它留足两分钟。由我来放行，你不用操作。命令返回后把实际结果简短发给我。',
    }) as Task;
    await wait('A starts its actual native Assignment', () =>
      local.services.execution.listExecutions(a!.id).at(-1),
    );
    const enterDeadline = Date.now() + 60_000;
    for (;;) {
      await local.api.tick();
      try {
        await stat(enteredPath);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (Date.now() >= enterDeadline)
        throw new Error('The real Worker did not enter the foreground Node gate');
      await new Promise((done) => setTimeout(done, 80));
    }
    const gate = JSON.parse(await readFile(enteredPath, 'utf8')) as { pid: number; enteredAt: string };
    assert(gate.pid > 0);
    const originalRun = local.services.execution.listExecutions(a.id).at(-1)!;
    const assignments = local.services.tasks.assignments(a.id).map((entry) => entry.id);
    const followupSource = randomUUID();
    await local.api.receive({
      sourceId: followupSource,
      taskId: a.id,
      threadId: 'busy-owner-task',
      text: `等你把这次检查的结果发给我以后，再单独发一条提醒，内容用这个编号：${followupMarker}。`,
    });
    const followupInput = await wait('Router decides when to deliver the later reminder', () =>
      local.services.tasks
        .inputs(a!.id)
        .find((entry) => local.services.information.get(entry.informationId).sourceId === followupSource),
    );
    result.followupInput = followupInput;
    assert.equal(followupInput.deliveryIntent?.timing, 'followup');
    assert.equal(followupInput.deliveryIntent?.source, 'router');
    const pendingBeforeReference = local.services.tasks.pendingWork(a.id).map((entry) => entry.id);
    local.api.reference(a.id, {
      informationId: originalB.id,
      reason: 'Control plane fans the same original information out as reference to active A',
      deliveryIntent: {
        timing: 'steer',
        wake: false,
        reason: 'Supply current background to an already running Worker',
        source: 'system',
      },
    });
    const reference = local.services.tasks
      .inputs(a.id)
      .find((entry) => entry.informationId === originalB.id && entry.role === 'reference');
    assert(reference);
    assert.deepEqual(
      local.services.tasks.pendingWork(a.id).map((entry) => entry.id),
      pendingBeforeReference,
    );
    assert.equal(local.services.information.get(originalB.id).taskId, b.id);
    const routes = local.api.routing(originalB.id) as InformationRouting[];
    assert.deepEqual(
      routes.filter((entry) => entry.role === 'work'),
      bWorkRoute,
    );
    assert(routes.some((entry) => entry.role === 'reference' && entry.taskId === a!.id));
    await wait('the active original Assignment durably accepts the reference before gate release', () =>
      local.services.execution
        .inputReceipts(a!.id)
        .find((entry) => entry.inputId === reference.id && entry.assignmentId === originalRun.id),
    );
    assert.deepEqual(
      local.services.tasks.assignments(a.id).map((entry) => entry.id),
      assignments,
    );
    const steerSource = randomUUID();
    await local.api.receive({
      sourceId: steerSource,
      taskId: a.id,
      threadId: 'busy-owner-task',
      text: `补充一下，刚才那条检查结果请带上本次变更编号 ${steerMarker}，不用重跑命令。`,
    });
    const steerInput = await wait('Router decides how to deliver the correction', () =>
      local.services.tasks
        .inputs(a!.id)
        .find((entry) => local.services.information.get(entry.informationId).sourceId === steerSource),
    );
    result.steerInput = steerInput;
    assert.equal(steerInput.deliveryIntent?.timing, 'steer');
    assert.equal(steerInput.deliveryIntent?.source, 'router');
    await wait('the original Assignment accepts the steer before releasing its command', () =>
      local.services.execution
        .inputReceipts(a!.id)
        .find((entry) => entry.inputId === steerInput.id && entry.assignmentId === originalRun.id),
    );
    const controllerReleaseAt = new Date().toISOString();
    await writeFile(releasePath, 'released by the isolated verification controller');
    await wait('both assignments settle after delivery', () => {
      const status = local.services.tasks.get(a!.id).status;
      const work = local.services.execution.listExecutions(a!.id);
      return work.length >= 2 &&
        ['completed', 'idle', 'failed'].includes(status) &&
        work.every((entry) => ['result', 'failed', 'interrupted', 'stopped'].includes(entry.state))
        ? true
        : undefined;
    });
    await local.api.tick();
    const history = () =>
      local.services.tasks
        .inputs(a!.id)
        .flatMap((input) =>
          (input.consumptionHistory ?? []).map((entry) => ({ ...entry, inputId: input.id })),
        );
    const referenceRead = await wait('reference consumed in A original Assignment', () =>
      history().find((entry) => entry.inputId === reference.id && entry.stage === 'read'),
    );
    assert.equal(referenceRead.assignmentId, originalRun.id);
    assert.equal(referenceRead.delivery?.requestedTiming, 'steer');
    assert.equal(referenceRead.delivery?.wake, false);
    const finalReference = local.services.tasks.inputs(a.id).find((entry) => entry.id === reference.id)!;
    assert.equal(finalReference.role, 'reference');
    assert.notEqual(
      finalReference.disposition,
      'handled',
      'A reference must not become a handled work obligation',
    );
    const rows = history();
    const followupRead = rows.find((entry) => entry.inputId === followupInput.id && entry.stage === 'read');
    const deferred = rows.find(
      (entry) =>
        entry.inputId === followupInput.id &&
        entry.stage === 'queued' &&
        entry.assignmentId === originalRun.id &&
        entry.delivery?.busy === true &&
        entry.delivery.requestedTiming === 'followup' &&
        entry.delivery?.deferredToNextAssignment,
    );
    const followupCovered = rows.find(
      (entry) => entry.inputId === followupInput.id && entry.stage === 'covered',
    );
    type OwnerNotification = {
      id: string;
      taskId: string;
      recipientId: string;
      threadId: string;
      at: string;
      text: string;
    };
    const { notifications } = local.api.snapshot() as { notifications: OwnerNotification[] };
    const taskId = a.id;
    const ownerReplies = local.services.operations
      .list()
      .flatMap((operation) => {
        if (
          operation.kind !== 'notification.publish' ||
          operation.payload.taskId !== taskId ||
          !operation.payload.replyId ||
          !operation.payload.assignmentId
        )
          return [];
        const { assignmentId, replyId, notificationId } = operation.payload;
        const canonical = local.services.tasks.committedResultDelivery(taskId, assignmentId, replyId);
        const notice = notifications.find((item) => item.id === `notification:${taskId}:${notificationId}`);
        const delivered = Boolean(
          canonical &&
          notice &&
          operation.state === 'acknowledged' &&
          canonical.deliveryOperationId === operation.id &&
          notice.text === canonical.result.text &&
          notice.recipientId === a!.ownerId &&
          notice.threadId === a!.threadId,
        );
        const readyAt = local.services.tasks
          .reportRecords(taskId)
          .find((entry) => entry.id === canonical?.reportId)?.createdAt;
        return [
          {
            assignmentId,
            replyId,
            delivered,
            notice,
            readyAt,
            handled: canonical?.result.handledInputIds ?? [],
          },
        ];
      })
      .sort(
        (left, right) => Number(new Date(left.notice?.at ?? 0)) - Number(new Date(right.notice?.at ?? 0)),
      );
    const first = ownerReplies.find((reply) => reply.assignmentId === originalRun.id);
    const later = ownerReplies.find((reply) => reply.assignmentId === followupRead?.assignmentId);
    const correction = ownerReplies.find(
      (reply) => reply.assignmentId !== originalRun.id && reply.handled.includes(steerInput.id),
    );
    const accepted = local.services.tasks.assignments(taskId).filter((assignment) => assignment.readyReplyId);
    const steerCoverage = rows.filter(
      (entry) => entry.inputId === steerInput.id && entry.stage === 'covered',
    );
    const steerCovered = steerCoverage.find(
      (entry) =>
        entry.assignmentId === originalRun.id &&
        entry.delivery?.busy === true &&
        entry.delivery.appliedTiming === 'steer' &&
        !!first?.readyAt &&
        Date.parse(entry.at) <= Date.parse(first.readyAt),
    );
    const nativeTurns = (await readFile(referenceRead.sessionRef!, 'utf8'))
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter(
        (entry) =>
          entry.type === 'custom' &&
          entry.customType === 'x-agent-input-turn' &&
          entry.data?.taskId === taskId &&
          entry.data.inputIds?.includes(steerInput.id),
      )
      .map((entry) => ({
        assistantEntryId: String(entry.data.assistantEntryId),
        inputIds: entry.data.inputIds as string[],
      }));
    // Pi retains the accepting Assignment on an old input. The actual covering native reply
    // can also be proved by matching the later Assignment's receipt in the same Session.
    const carriedSteer = Boolean(
      correction &&
      rows.some(
        (entry) =>
          entry.assignmentId === correction.assignmentId &&
          entry.sessionRef === referenceRead.sessionRef &&
          entry.stage === 'covered' &&
          nativeTurns.some((turn) => turn.assistantEntryId === entry.coveredByEntryId),
      ),
    );
    const programContract = {
      eachReplyDeliveredOnce:
        accepted.length > 0 &&
        ownerReplies.length === accepted.length &&
        new Set(ownerReplies.map((reply) => reply.replyId)).size === accepted.length &&
        accepted.every((assignment) =>
          ownerReplies.some(
            (reply) =>
              reply.assignmentId === assignment.id &&
              reply.replyId === assignment.readyReplyId &&
              reply.delivered,
          ),
        ) &&
        notifications.filter((notice) => notice.taskId === taskId && notice.id.includes(':reply:')).length ===
          accepted.length,
      followupConsumedByNextAssignment: Boolean(
        deferred &&
        followupRead &&
        followupCovered &&
        followupRead.assignmentId !== originalRun.id &&
        followupCovered.assignmentId === followupRead.assignmentId &&
        followupRead.sessionRef &&
        followupRead.sessionRef === referenceRead.sessionRef &&
        later?.delivered &&
        later.handled.includes(followupInput.id),
      ),
      steerAccountedForAcrossReady: steerCovered
        ? Boolean(first?.delivered && first.handled.includes(steerInput.id))
        : Boolean(carriedSteer && correction?.delivered && correction.notice?.text.includes(steerMarker)),
      referenceRemainedBackground:
        finalReference.role === 'reference' &&
        finalReference.disposition !== 'handled' &&
        referenceRead.delivery?.wake === false &&
        referenceRead.assignmentId === originalRun.id &&
        local.services.tasks
          .assignments(taskId)
          .filter((assignment) => !assignments.includes(assignment.id))
          .every((assignment) =>
            ownerReplies.some(
              (reply) =>
                reply.assignmentId === assignment.id &&
                (reply.handled.includes(steerInput.id) || reply.handled.includes(followupInput.id)),
            ),
          ),
    };
    const pathCoverage = {
      busyRouterSelectedBoth:
        followupInput.deliveryIntent?.timing === 'followup' &&
        steerInput.deliveryIntent?.timing === 'steer' &&
        followupInput.deliveryIntent.source === 'router' &&
        steerInput.deliveryIntent.source === 'router',
      steerCoveredInOriginalAssignmentBeforeFollowup: Boolean(
        steerCovered && followupRead && Date.parse(steerCovered.at) <= Date.parse(followupRead.at),
      ),
      steerCoveredInFollowingAssignment: Boolean(carriedSteer),
    };
    const { userOutcome, wording } = gradeOwnerDelivery(
      ownerReplies,
      originalRun.id,
      followupRead?.assignmentId,
      followupInput.id,
      steerMarker,
      followupMarker,
    );
    assert.equal(
      await readFile(join(workspace, 'wait-gate.mjs'), 'utf8'),
      gateScript,
      'The Worker must execute the supplied fixture, not rewrite it',
    );
    const journalPath = join(
      base,
      'state',
      'execution-journal',
      createHash('sha256').update(originalRun.id).digest('hex') + '.json',
    );
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
      nativeEffects?: Array<{
        toolName: string;
        input: Record<string, unknown>;
        state: string;
        finishedAt?: string;
        resultText?: string;
      }>;
    };
    const nativeGate = journal.nativeEffects?.find(
      (entry) =>
        entry.toolName === 'bash' &&
        entry.state === 'result' &&
        /\bnode\s+[^;&|\r\n]*wait-gate\.mjs\b/.test(String(entry.input.command)) &&
        entry.resultText?.includes('REAL_NATIVE_GATE_RELEASED'),
    );
    assert(nativeGate, 'The actual native journal must prove the supplied foreground Node command ran');
    assert(nativeGate.finishedAt && Date.parse(nativeGate.finishedAt) >= Date.parse(controllerReleaseAt));
    Object.assign(result, {
      ok:
        Object.values(programContract).every(Boolean) &&
        Object.values(userOutcome).every(Boolean) &&
        pathCoverage.steerCoveredInOriginalAssignmentBeforeFollowup &&
        pathCoverage.busyRouterSelectedBoth,
      programContract,
      pathCoverage,
      userOutcome,
      wording,
      ownerReplies,
      steerCoverage,
      nativeTurns,
      taskA: local.services.tasks.get(a.id),
      taskB: local.services.tasks.get(b.id),
      originalAssignmentId: originalRun.id,
      nativeGateProcess: gate,
      nativeGate,
      controllerReleaseAt,
      followupInput,
      steerInput,
      referenceInput: finalReference,
      referenceRead,
      sourceInformation: local.services.information.get(originalB.id),
      sourceRoutes: routes,
      primaryWorkUnchanged: true,
      referenceDidNotAddPendingWork: true,
      referenceDidNotCreateAssignment: true,
      originalRunReceivedReference: true,
      steerCoveredBeforeFollowupRead: pathCoverage.steerCoveredInOriginalAssignmentBeforeFollowup,
      steerCovered,
      followupRead,
      deferred,
      followupCovered,
      snapshot: local.api.snapshot(),
    });
    await save();
    return result;
  } catch (error) {
    Object.assign(result, {
      error: error instanceof Error ? error.stack : String(error),
      snapshot: local.api.snapshot(),
    });
    await save();
    throw error;
  } finally {
    await writeFile(releasePath, 'cleanup release');
    if (
      a &&
      !['completed', 'cancelled', 'transferred', 'failed'].includes(local.services.tasks.get(a.id).status)
    ) {
      await local.api.stop(a.id);
      for (let index = 0; index < 5; index++) await local.api.tick();
    }
    await local.api.close();
  }
}
