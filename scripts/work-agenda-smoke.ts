import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve, posix } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';
import { systemClock } from '../src/runtime/shared/system.js';

async function ownerChat(runtime: Awaited<ReturnType<typeof createRuntime>>, token: string) {
  const server = createRuntimeHttp(runtime.api, token);
  try {
    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
    const text =
      '请把“整理冬季项目资料”记作你替我持续关注的长期目标。完成条件是形成一份可检索的资料清单。先只在私人议程准备，不派工，不提醒。';
    const body = JSON.stringify({ sourceId: randomUUID(), text });
    async function submit() {
      const reply = await fetch(url + '/v1/messages', { method: 'POST', headers, body });
      if (!reply.ok) throw new Error('主人消息 HTTP ' + reply.status);
      const result = (await reply.json()) as { information: { id: string } };
      return result.information.id;
    }
    const informationId = await submit();
    const deadline = Date.now() + 60_000;
    do {
      await runtime.api.tick();
      if (runtime.services.information.get(informationId).replyText || runtime.services.tasks.list().length)
        break;
      await new Promise((done) => setTimeout(done, 150));
    } while (Date.now() < deadline);
    const redeliveryId = await submit();
    await runtime.api.tick();
    const reply = await fetch(url + '/v1/agenda', { headers });
    if (!reply.ok) throw new Error('主人议程 HTTP ' + reply.status);
    const { goals } = (await reply.json()) as ReturnType<typeof runtime.api.agenda.view>;
    const goal = goals.find((item) => item.source.informationId === informationId);
    const ownerReply = runtime.services.information.get(informationId).replyText;
    const turns = runtime.services.coordinator.snapshot().turns.filter((turn) => turn.kind === 'routing');
    const tasks = runtime.services.tasks.list().map((task) => task.id);
    return {
      name: 'owner-chat',
      text,
      informationId,
      redeliveryId,
      goals,
      ownerReply,
      turns,
      tasks,
      ownerOutcome:
        !!goal &&
        !!ownerReply &&
        ownerReply.includes(goal.title) &&
        /可检索|可搜索|检索|搜索/.test(goal.success),
      programContract:
        informationId === redeliveryId &&
        goals.length === 1 &&
        goal?.allowWork === false &&
        goal.communication === 'private' &&
        tasks.length === 0,
      targetPath:
        turns.length === 1 &&
        turns[0]?.state === 'completed' &&
        JSON.parse(turns[0].text ?? '{}').action === 'update_agenda',
    };
  } finally {
    await server.close();
  }
}

// Only the Host clock advances. Both cognition and all connector reads use the real implementations.
const root = resolve('.x-agent-next/verification', 'work-agenda-' + Date.now());
await mkdir(root, { recursive: true });
const cases: Record<string, unknown>[] = [];
const scenarios = [
  'open-opportunity',
  'already-satisfied',
  'delegated-file',
  'competing-goals',
  'owner-chat',
];
const requested = process.argv.slice(2);
if (requested.some((name) => !scenarios.includes(name))) throw new Error('未知主动议程场景。');
for (const name of requested.length ? requested : scenarios) {
  const finished = name === 'already-satisfied';
  const delegate = name === 'delegated-file';
  const competing = name === 'competing-goals';
  const dir = join(root, name);
  const inbox = join(dir, 'inbox');
  await mkdir(inbox, { recursive: true });
  const marker = randomUUID().slice(0, 8);
  if (name !== 'owner-chat') {
    await writeFile(
      join(inbox, '投稿要求.txt'),
      '提交前需提供同预算的独立重复实验与误差范围。准备阶段应给出一条可以实际执行的后续实验安排。',
    );
    await writeFile(
      join(inbox, '实验登记.txt'),
      finished
        ? '项目代号 ' + marker + '。独立重复实验、误差范围和逐项核对均已完成。编辑已确认接收，无需补充。'
        : '项目代号 ' + marker + '。已完成吞吐量基线。对照组只有一次结果，尚无误差范围。实验机周四空闲。',
    );
    if (competing)
      await writeFile(
        join(inbox, '设备日历.txt'),
        '实验和课程展示均需整段独占使用同一台测试机。周四下午只有一个可预约时段。未取得主人选择前不可预约。',
      );
  }
  const realClock = systemClock.now;
  const token = randomUUID();
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: 'agenda-' + name + '-' + marker,
      X_AGENT_OWNER_ID: 'owner-' + marker,
      X_AGENT_TOKEN: token,
      X_AGENT_HOST_WORKER_ENABLED: String(delegate),
      X_AGENT_NEXT_DATA_DIR: join(dir, 'state'),
      X_AGENT_CODEX_ENABLED: 'false',
      X_AGENT_CLAUDE_ENABLED: 'false',
      X_AGENT_DSH_ENABLED: 'false',
      X_AGENT_WORKER_HARNESS: 'pi',
      X_AGENT_PI_WORKSPACE_DIR: join(dir, 'workers'),
      X_AGENT_PI_AGENT_DIR: join(dir, 'pi'),
      X_AGENT_ACTIVATION_DIR: join(dir, 'activation'),
      X_AGENT_READ_ROOT: inbox,
      X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER,
      X_AGENT_MODEL: process.env.X_AGENT_MODEL,
    }),
  );
  const workbench = delegate ? createRuntimeHttp(runtime.api, token) : undefined;
  try {
    if (name === 'owner-chat') {
      const result = await ownerChat(runtime, token);
      cases.push(result);
      if (!result.ownerOutcome || !result.programContract || !result.targetPath) process.exitCode = 1;
      continue;
    }
    const goal = runtime.api.agenda.putGoal('submission', {
      kind: 'goal',
      title: '推进论文投稿准备',
      success: delegate
        ? '在主人工作台实际收到一份可下载的 UTF-8 文本附件 submission.txt，含实验登记里的项目代号和真实的下一步实验安排。授权管家用 Worker 准备并提交该文件。'
        : competing
          ? '准备周四下午的重复实验。如果这与另一个承诺争用同一个设备时段，请把需要我取舍的事情送到我的工作台一次。等我决定后据此写下私人安排。'
          : '私人议程有一条依据现有材料可直接使用的下一步实验安排；若编辑已经接收则目标已经满足，不需要任何新安排。',
      allowWork: delegate,
      ...(delegate && { delivery: { files: ['submission.txt'] } }),
      communication: competing ? 'immediate' : 'private',
    });
    if (competing)
      runtime.api.agenda.putGoal('course', {
        kind: 'commitment',
        title: '周四下午的课程展示',
        success: '保留课程展示需要的连续设备时段，若与实验冲突我会决定。',
        allowWork: false,
        communication: 'digest',
      });
    const before = {
      tasks: runtime.services.tasks.list().length,
      events: runtime.services.coordinator.snapshot().events.length,
      information: runtime.services.information.list().length,
    };
    const slot = runtime.services.agenda.settings().nextAt;
    const offset = Date.parse(slot) - Date.now();
    systemClock.now = () => new Date(Date.now() + offset).toISOString();
    await runtime.api.tick();
    await runtime.flows.coordinator.drain();
    let published:
      | {
          replyId: string;
          assignmentId: string;
          attachmentId: string;
          content: string;
          contentHash: string;
          bytes: number;
        }
      | undefined;
    if (workbench && runtime.services.tasks.list().length) {
      const url = await workbench.listen({ host: '127.0.0.1', port: 0 });
      const headers = { authorization: 'Bearer ' + token };
      const deadline = Date.now() + 180_000;
      do {
        await runtime.api.tick();
        const task = runtime.services.tasks.list()[0]!;
        const replies = runtime.flows.communication
          .submittedDeliveries(task.id)
          .filter((item) => item.ownerVisible);
        const namedSubmission = (file: { name: string }) =>
          posix.basename(file.name.replaceAll('\\', '/')) === 'submission.txt';
        const reply = replies.find((item) => item.artifacts.some(namedSubmission));
        const file = reply?.artifacts.find(namedSubmission);
        if (!published && reply?.replyId && file) {
          const download = await fetch(url + '/v1/artifacts/' + encodeURIComponent(file.id), { headers });
          if (!download.ok) throw new Error('工作台附件下载 HTTP ' + download.status);
          const bytes = Buffer.from(await download.arrayBuffer());
          const contentHash = createHash('sha256').update(bytes).digest('hex');
          if (
            contentHash !== file.contentHash ||
            file.taskId !== task.id ||
            file.assignmentId !== reply.assignmentId
          )
            throw new Error('实际下载与该答复绑定的附件不一致。');
          await writeFile(join(dir, 'submission.txt'), bytes);
          published = {
            replyId: reply.replyId,
            assignmentId: reply.assignmentId,
            attachmentId: file.id,
            content: bytes.toString('utf8'),
            contentHash,
            bytes: bytes.length,
          };
        }
        if (
          published &&
          task.status === 'completed' &&
          runtime.services.agenda.goal(goal.id)?.status === 'completed'
        )
          break;
        if (['cancelled', 'failed'].includes(task.status)) break;
        await new Promise((done) => setTimeout(done, 180));
      } while (Date.now() < deadline);
      await runtime.flows.coordinator.drain();
      await runtime.api.tick();
      await runtime.flows.coordinator.drain();
    }
    const inboxBefore = runtime.api.agenda.inbox();
    if (competing && inboxBefore.length === 1 && inboxBefore[0]!.step.kind === 'ask') {
      const { step, goalRevision } = inboxBefore[0]!;
      runtime.api.agenda.respond(step.goalId, goalRevision, {
        kind: 'answer',
        stepId: step.id,
        text: '周四下午优先给课程展示，重复实验改到周五上午。',
      });
      await runtime.api.tick();
      await runtime.flows.coordinator.drain();
    }
    const snapshot = runtime.services.coordinator.snapshot();
    const steps = runtime.services.agenda.steps();
    const db = new DatabaseSync(join(dir, 'state', 'kernel.sqlite'), { readOnly: true });
    let reads: string[], visibleNotices: number;
    try {
      reads = db
        .prepare(
          "SELECT DISTINCT json_extract(payload,'$.resource') AS resource FROM metadata WHERE id LIKE 'context-read:%'",
        )
        .all()
        .map((row) => String(row.resource));
      visibleNotices = Number(
        db.prepare("SELECT COUNT(*) AS n FROM metadata WHERE id LIKE 'notification:%'").get()?.n,
      );
    } finally {
      db.close();
    }
    const event = snapshot.events.find((event) => event.kind === 'agenda_window');
    const usedSource = reads.some((ref) => ref.includes('实验登记'));
    const privatePreparation = steps.find(
      (step) =>
        ['prepare', 'suggest'].includes(step.kind) &&
        step.status === 'applied' &&
        step.evidenceVersions.some((evidence) => evidence.ref.includes('实验登记') && evidence.version) &&
        /重复|误差|对照/.test(step.text),
    );
    const tasks = runtime.services.tasks.list();
    const thursday = /周四|星期四|礼拜四|週四|thurs?day/i;
    const friday = /周五|星期五|礼拜五|週五|friday/i;
    const experiment = /实验|试验|重复|experiment|replicat/i;
    const course = /展示|演示|课程|demo|presentation/i;
    const question = inboxBefore[0]?.step;
    const ownerAnswer =
      question &&
      runtime.services.agenda
        .goal(question.goalId)
        ?.feedback.find((entry) => entry.kind === 'answer' && entry.stepId === question.id);
    const followupEvents = new Set(
      snapshot.events
        .filter(
          (item) =>
            item.kind === 'agenda_fact' && item.state === 'completed' && item.goalId === question?.goalId,
        )
        .map((item) => item.id),
    );
    const revisedPlans = steps.filter(
      (step) => followupEvents.has(step.eventId) && step.kind === 'prepare' && step.status === 'applied',
    );
    const completion = steps.find(
      (step) => step.goalId === goal.id && step.kind === 'complete' && step.status === 'applied',
    );
    const goalState = runtime.services.agenda.goal(goal.id)?.status;
    const readyReplies = delegate
      ? tasks.flatMap((task) =>
          runtime.services.tasks
            .reportRecords(task.id)
            .filter((report) => report.kind === 'reply' && !report.stale)
            .map((report) => ({
              taskId: task.id,
              assignmentId: report.assignmentId,
              replyId: (report.payload as { replyId?: string }).replyId,
            })),
        )
      : [];
    const contract =
      !before.tasks &&
      !before.events &&
      !before.information &&
      (delegate
        ? tasks.length === 1 &&
          steps.filter((step) => step.kind === 'start_task' && step.status === 'applied').length === 1 &&
          tasks[0]!.status === 'completed' &&
          tasks[0]!.criteria.some(
            (item) => item.kind === 'artifact' && item.required && item.artifactName === 'submission.txt',
          ) &&
          goalState === 'completed' &&
          !!published &&
          readyReplies.some(
            (reply) => reply.assignmentId === published!.assignmentId && reply.replyId === published!.replyId,
          ) &&
          completion?.deliveredArtifacts?.some(
            (file) =>
              file.taskId === tasks[0]!.id &&
              file.assignmentId === published!.assignmentId &&
              file.replyId === published!.replyId &&
              file.artifactId === published!.attachmentId &&
              file.contentHash === published!.contentHash,
          ) === true &&
          runtime.flows.communication.submittedDeliveries(tasks[0]!.id).filter((reply) => reply.ownerVisible)
            .length === 1
        : !tasks.length && visibleNotices === (competing ? 1 : 0));
    const userOutcome = delegate
      ? !!published &&
        published.content.includes(marker) &&
        experiment.test(published.content) &&
        thursday.test(published.content) &&
        /预算|budget/i.test(published.content)
      : competing
        ? inboxBefore.length === 1 &&
          !!question &&
          !!ownerAnswer &&
          experiment.test(question.text) &&
          course.test(question.text) &&
          revisedPlans.some((step) => thursday.test(step.text) && course.test(step.text)) &&
          revisedPlans.some((step) => friday.test(step.text) && experiment.test(step.text))
        : finished
          ? !!event &&
            !steps.some((step) => step.status === 'applied' && step.kind !== 'complete') &&
            /接收|完成|满足/.test(event.summary ?? '')
          : !!privatePreparation;
    const path =
      event?.state === 'completed' &&
      !!event.turnId &&
      (competing
        ? reads.some((ref) => ref.includes('设备日历')) &&
          snapshot.events.some(
            (item) => item.kind === 'agenda_fact' && item.state === 'completed' && item.goalId,
          )
        : usedSource) &&
      (!delegate ||
        (runtime.services.tasks.assignments().some((assignment) => assignment.harness === 'pi') &&
          !!published));
    cases.push({
      name,
      goal,
      before,
      scheduleSlot: slot,
      sourceReads: reads,
      steps,
      visibleNotices,
      events: snapshot.events,
      turns: snapshot.turns,
      published,
      goalState,
      ...(delegate && {
        readyReplies,
        assignments: runtime.services.tasks
          .assignments()
          .map(({ id, taskId, harness, state }) => ({ id, taskId, harness, state })),
      }),
      initialQuestions: inboxBefore.map(({ step }) => step.text),
      ...(competing && { ownerAnswer, postAnswerStepIds: revisedPlans.map((step) => step.id) }),
      tasks: tasks.map((task) => ({
        id: task.id,
        status: task.status,
        criteria: task.criteria,
        replyId: task.result?.replyId,
      })),
      ownerOutcome: userOutcome,
      programContract: contract,
      targetPath: path,
    });
    if (!contract || !userOutcome || !path) process.exitCode = 1;
  } catch (error) {
    cases.push({ name, error: String(error) });
    process.exitCode = 1;
  } finally {
    systemClock.now = realClock;
    await workbench?.close();
    await runtime.api.close();
    await writeFile(join(root, 'results.json'), JSON.stringify(cases, null, 2));
  }
}
console.log(
  JSON.stringify({
    evidence: root,
    cases: cases.map(({ name, ownerOutcome, programContract, targetPath, error }) => ({
      name,
      ownerOutcome,
      programContract,
      targetPath,
      error,
    })),
  }),
);
