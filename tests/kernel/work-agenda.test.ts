import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRuntime, type RuntimeOverrides } from '../../src/runtime/composition.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { systemClock } from '../../src/runtime/shared/system.js';
import type { AgendaChoice } from '../../src/kernel/coordinator/agenda.js';
import type { CoordinatorDriver } from '../../src/kernel/coordinator/index.js';
import type { Task } from '../../src/kernel/tasks/types.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import type { Watch } from '../../src/runtime/flows/observations.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});
const token = 'private-agenda-testing-credential';
const headers = { authorization: 'Bearer ' + token };
const goal = {
  kind: 'goal' as const,
  title: '投稿准备',
  success: '独立核对实验安排',
  allowWork: true,
  communication: 'immediate' as const,
};
const change = (kind: AgendaChoice['kind'], extra: Partial<AgendaChoice> = {}): AgendaChoice => ({
  kind,
  goalId: 'paper',
  text: '准备投稿核对清单',
  reason: '经核对还有一项待办',
  expected: '看到可用清单',
  evidence: ['goal:paper'],
  ...extra,
});
type Turn = Parameters<CoordinatorDriver['run']>[0];
async function fixture(overrides: RuntimeOverrides) {
  const dir = await mkdtemp(join(tmpdir(), 'agenda-host-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const inbox = join(dir, 'inbox');
  await mkdir(inbox, { recursive: true });
  let time = '2026-11-01T00:00:00.000Z';
  vi.spyOn(systemClock, 'now').mockImplementation(() => time);
  const config = runtimeConfig({
    X_AGENT_ID: 'agenda-host',
    X_AGENT_OWNER_ID: 'owner',
    X_AGENT_TOKEN: token,
    X_AGENT_NEXT_DATA_DIR: join(dir, 'state'),
    X_AGENT_ACTIVATION_DIR: join(dir, 'activation'),
    X_AGENT_READ_ROOT: inbox,
    X_AGENT_CODEX_ENABLED: 'false',
    X_AGENT_CLAUDE_ENABLED: 'false',
  });
  const open = () =>
    createRuntime(config, {
      ...(!overrides.coordinatorDriver && {
        decision: { decide: async () => ({ action: 'new' as const, reason: '另一项工作' }) },
      }),
      reviewReply: async (input) => input.text,
      ...overrides,
    });
  let runtime = await open();
  let server = createRuntimeHttp(runtime.api, token);
  const close = async () => {
    await server.close();
    await runtime.api.close();
  };
  cleanups.push(close);
  return {
    inbox,
    get runtime() {
      return runtime;
    },
    get server() {
      return server;
    },
    advance: (ms: number) => {
      time = new Date(Date.parse(time) + ms).toISOString();
    },
    async wake() {
      time = runtime.services.agenda.settings().nextAt;
      runtime.flows.coordinator.kick();
      await runtime.flows.coordinator.drain();
    },
    async restart() {
      await close();
      runtime = await open();
      server = createRuntimeHttp(runtime.api, token);
    },
    async post(path: string, body: Record<string, unknown>) {
      const reply = await server.inject({ method: 'POST', url: path, headers, payload: body });
      expect(reply.statusCode, reply.payload).toBe(200);
      return reply.json();
    },
  };
}
const controlledDriver = (run: (turn: Turn) => Promise<unknown>): CoordinatorDriver => ({
  run: async (turn) => {
    const sessionRef = 'test:' + turn.sessionId;
    await turn.onSession(sessionRef);
    return { sessionRef, text: JSON.stringify(await run(turn)) };
  },
  close: async () => {},
});
const use = (turn: Turn, name: string, input: Record<string, unknown>) =>
  turn.tools.find((tool) => tool.name === name)!.execute(input);
const eventKind = (prompt: unknown) => (prompt as { event?: { kind: string } }).event?.kind;

describe('主人私有议程与 Host 主动工作时段', () => {
  it('保留各自的跟进时间，后来写草稿和重启均不抹去已经承诺的检查', async () => {
    const first = '2026-11-01T06:20:00.000Z';
    const second = '2026-11-01T06:40:00.000Z';
    const triggers: unknown[] = [];
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        triggers.push((turn.prompt as { event: { agendaTriggers?: unknown } }).event.agendaTriggers);
        return {
          summary: '按各自约定跟进',
          actions: [],
          agendaActions:
            triggers.length === 1
              ? [
                  change('wait', { text: '跟进预算', checkAt: first }),
                  change('wait', { text: '跟进人选', checkAt: second }),
                  change('prepare', { text: '草拟名单' }),
                ]
              : [],
        };
      }),
    });
    await host.post('/v1/agenda/goals/paper', goal);
    await host.wake();
    await host.restart();
    expect(host.runtime.services.agenda.settings().nextAt).toBe(first);
    await host.wake();
    expect(host.runtime.services.agenda.settings().nextAt).toBe(second);
    await host.wake();
    expect(triggers.slice(1)).toEqual(
      [first, second].map((at) => [{ goalId: 'paper', reason: 'check', at }]),
    );
  });

  it('暂缓后只改为汇总，原恢复日期有效，期间不执行准备', async () => {
    const until = '2026-11-05T10:00:00.000Z';
    const host = await fixture({
      coordination: async () => ({
        summary: '整理清单',
        actions: [],
        agendaActions: [change('prepare')],
      }),
    });
    await host.post('/v1/agenda/goals/paper', goal);
    await host.post('/v1/agenda/goals/paper/feedback', { kind: 'later', until, revision: 1 });
    await host.post('/v1/agenda/goals/paper/feedback', { kind: 'digest', revision: 2 });
    await host.restart();
    expect(host.runtime.services.agenda.goal('paper')).toMatchObject({
      resumeAt: until,
      communication: 'digest',
    });
    await host.wake();
    expect(host.runtime.services.agenda.steps().some((step) => step.status === 'applied')).toBe(false);
  });

  it('目标改为线上后撤下场地问题，原 HTTP 答复被拒，新日期问题可以作答', async () => {
    let question = '线下场地选哪里？';
    const host = await fixture({
      coordination: async () => ({
        summary: '确认安排',
        actions: [],
        agendaActions: [change('ask', { text: question })],
      }),
    });
    await host.post('/v1/agenda/goals/paper', { ...goal, success: '办好线下活动' });
    await host.wake();
    const original = host.runtime.api.agenda.inbox()[0]!.step;
    await host.post('/v1/agenda/goals/paper', { ...goal, success: '改成纯线上活动', revision: 1 });
    await host.restart();
    expect(host.runtime.api.agenda.inbox()).toEqual([]);
    const stale = await host.server.inject({
      method: 'POST',
      url: '/v1/agenda/goals/paper/feedback',
      headers,
      payload: { kind: 'answer', revision: 2, stepId: original.id, text: '一号厅' },
    });
    expect(stale.statusCode).toBe(409);
    question = '线上活动定哪天？';
    await host.wake();
    const [current] = host.runtime.api.agenda.inbox();
    expect(current?.step.text).toBe(question);
    await host.post('/v1/agenda/goals/paper/feedback', {
      kind: 'answer',
      revision: 2,
      stepId: current!.step.id,
      text: '周三',
    });
    expect(host.runtime.api.agenda.inbox()).toEqual([]);
    expect(host.runtime.services.agenda.step(original.id)?.text).toBe('线下场地选哪里？');
  });

  it('相同纪要可以产生两项准备，相同通知改期后只发布一次并在新时间唤醒', async () => {
    let round = 0;
    const updateAt = '2026-11-01T06:15:00.000Z',
      originalAt = '2026-11-01T07:00:00.000Z';
    const sameTurnAt = '2026-11-01T07:30:00.000Z';
    const newAt = '2026-11-01T08:00:00.000Z';
    const host = await fixture({
      coordination: async () => ({
        summary: '核对纪要',
        actions: [],
        agendaActions:
          ++round === 1
            ? [
                change('wait', { text: '再看纪要', checkAt: updateAt }),
                change('prepare', { text: '参会名单' }),
                change('notify', { text: '纪要已备好', checkAt: originalAt }),
                change('notify', { text: '纪要已备好', checkAt: sameTurnAt }),
              ]
            : round === 2
              ? [
                  change('prepare', { text: '行动清单' }),
                  change('notify', { text: '纪要已备好', checkAt: newAt }),
                ]
              : [],
      }),
    });
    await host.post('/v1/agenda/goals/paper', goal);
    await host.wake();
    expect(host.runtime.api.agenda.inbox()[0]?.step.rescheduledCheck?.checkAt).toBe(sameTurnAt);
    await host.wake();
    const steps = host.runtime.services.agenda.steps().filter((step) => step.status === 'applied');
    expect(steps.filter((step) => step.kind === 'prepare').map((step) => step.text)).toEqual([
      '参会名单',
      '行动清单',
    ]);
    expect(host.runtime.api.agenda.inbox().map((item) => item.step.text)).toEqual(['纪要已备好']);
    expect(host.runtime.services.agenda.settings().nextAt).toBe(newAt);
  });

  it('同轮通知并结案后仍有一条未读，校准分别核对生成、可见、已读和答复', async () => {
    const source = 'files:inbox/纪要.txt';
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        await use(turn, 'read_context', { resource: source });
        return {
          summary: '材料已核对',
          actions: [],
          agendaActions: [
            change('notify', { text: '材料已备齐', evidence: [source] }),
            change('complete', { evidence: [source] }),
            change('ask', { goalId: 'second', text: '定哪天？', evidence: ['goal:second'] }),
            change('ask', { goalId: 'third', text: '还需要名单吗？', evidence: ['goal:third'] }),
            change('complete', { goalId: 'third', evidence: [source] }),
          ],
        };
      }),
    });
    await writeFile(join(host.inbox, '纪要.txt'), '资料齐全');
    for (const id of ['paper', 'second', 'third']) await host.post('/v1/agenda/goals/' + id, goal);
    await host.wake();
    await host.restart();
    const inbox = host.runtime.api.agenda.inbox();
    expect(inbox.map((item) => item.step.text)).toEqual(['材料已备齐', '定哪天？']);
    const calibrate = async () => {
      const { stdout } = await promisify(execFile)(process.execPath, [
        '--import',
        'tsx',
        'scripts/work-agenda-calibration.ts',
        join(host.runtime.config.dataDir, 'kernel.sqlite'),
      ]);
      return JSON.parse(stdout);
    };
    expect((await calibrate()).programContract).toMatchObject({
      generated: 3,
      availableInWorkbench: 2,
      inboxNow: 2,
      read: 0,
      answered: 0,
    });
    await host.post('/v1/agenda/notices/' + inbox[0]!.step.id + '/read', {});
    await host.post('/v1/agenda/goals/second/feedback', {
      revision: 1,
      kind: 'answer',
      stepId: inbox[1]!.step.id,
      text: '周三',
    });
    expect(host.runtime.api.agenda.inbox()).toEqual([]);
    const report = await calibrate();
    expect(report.programContract).toMatchObject({
      generated: 3,
      availableInWorkbench: 2,
      inboxNow: 0,
      read: 2,
      answered: 1,
    });
    expect(report.targetPath.owner_answered).toBe(1);
  });

  it('keeps a delivery goal open when its required-file task failed without a published reply', async () => {
    let task: Task;
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        if (eventKind(turn.prompt) !== 'agenda_fact') return { summary: '已记录', actions: [] };
        await use(turn, 'read_agenda', { taskId: task.id });
        return {
          summary: '建议结案',
          actions: [],
          agendaActions: [change('complete', { evidence: ['task:' + task.id] })],
        };
      }),
    });
    task = host.runtime.api.createTask({
      sourceId: 'required-file',
      text: '交付 final.txt',
      criteria: [{ id: 'file', kind: 'artifact', required: true, description: '交付 final.txt' }],
    }) as Task;
    await host.post('/v1/agenda/goals/paper', {
      ...goal,
      success: '主人收到文件 final.txt',
      taskIds: [task.id],
    });
    host.runtime.services.tasks.executionFact({
      taskId: task.id,
      assignmentId: task.currentAssignmentId!,
      phase: 'failed',
    });
    await host.wake();
    expect(host.runtime.api.agenda.facts(task.id).replies).toEqual([]);
    expect(host.runtime.services.agenda.steps()).toContainEqual(
      expect.objectContaining({ kind: 'complete', status: 'superseded' }),
    );
    expect(host.runtime.services.agenda.goal('paper')?.status).toBe('active');
  });

  it('cannot use an unrelated inbox file as proof of delivery, even before a task exists', async () => {
    const source = 'files:inbox/notes.md';
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        await use(turn, 'read_context', { resource: source });
        return {
          summary: '已有材料',
          actions: [],
          agendaActions: [change('complete', { evidence: [source] })],
        };
      }),
    });
    await writeFile(join(host.inbox, 'notes.md'), '明天开会');
    await host.post('/v1/agenda/goals/paper', {
      ...goal,
      success: 'The owner has received the requested file final.txt',
    });
    await host.wake();
    expect(host.runtime.services.agenda.goal('paper')?.status).toBe('active');
    expect(host.runtime.services.agenda.steps().at(-1)?.status).toBe('superseded');
    // Independent documents can establish an observation-only goal.
    await host.post('/v1/agenda/goals/paper', { ...goal, success: '看到明天开会的确认', revision: 1 });
    await host.wake();
    expect(host.runtime.services.agenda.goal('paper')?.status).toBe('completed');
  });

  it('keeps stopping work on the agenda and only permits replacement after the actual stop', async () => {
    const host = await fixture({
      coordination: async (input) => ({
        summary: '另行承办',
        actions: [],
        agendaActions: eventKind(input) === 'agenda_window' ? [change('start_task')] : [],
      }),
    });
    const { tasks, operations } = host.runtime.services;
    const task = host.runtime.api.createTask({ sourceId: 'first-dispatch', text: '准备投稿' }) as Task;
    const assignmentId = task.currentAssignmentId!;
    tasks.executionFact({ taskId: task.id, assignmentId, phase: 'started' });
    await host.post('/v1/agenda/goals/paper', { ...goal, taskIds: [task.id] });
    tasks.requestStop(task.id, host.runtime.api.owner);
    await host.wake();
    expect(tasks.get(task.id).status).toBe('cancel_requested');
    expect(tasks.list()).toHaveLength(1);
    expect(host.runtime.api.agenda.view().work.items.map((item) => item.id)).toContain(task.id);
    expect(operations.list().filter((item) => item.kind === 'execution.start')).toHaveLength(1);
    tasks.executionFact({ taskId: task.id, assignmentId, phase: 'stopped', confirmed: true });
    await host.wake();
    expect(tasks.get(task.id).status).toBe('cancelled');
    expect(tasks.list()).toHaveLength(2);
    expect(operations.list().filter((item) => item.kind === 'execution.start')).toHaveLength(2);
  });

  it('drops obsolete instructions after a goal-only edit on a titled task, but keeps a plan across ordinary progress', async () => {
    let task: Task;
    let previousGoal: string | undefined;
    let first = true;
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        if (!eventKind(turn.prompt))
          return { action: 'new', complexity: 'ordinary', title: '月报', reason: '主人要求办理' };
        if (eventKind(turn.prompt) !== 'agenda_window') return { summary: '已记录', actions: [] };
        const read = (await use(turn, 'read_agenda', { taskId: task.id })) as { goal?: string };
        previousGoal = read.goal;
        const text = first ? '继续准备印刷' : '生成电子预览';
        if (first) await host.runtime.api.updateRequirements(task.id, { goal: '只做电子预览' });
        else {
          host.advance(15_000);
          host.runtime.services.tasks.executionFact({
            taskId: task.id,
            assignmentId: task.currentAssignmentId!,
            phase: 'progress',
            text: '在排版',
          });
        }
        first = false;
        return {
          summary: text,
          actions: [],
          agendaActions: [change('add_input', { taskId: task.id, text, evidence: ['task:' + task.id] })],
        };
      }),
    });
    const input = await host.post('/v1/messages', { sourceId: 'monthly', text: '打印月报' });
    await host.runtime.flows.information.decide(input.information.id);
    task = host.runtime.services.tasks.list()[0]!;
    expect(task.title).toBe('月报');
    await host.post('/v1/agenda/goals/paper', { ...goal, taskIds: [task.id] });
    await host.wake();
    expect(host.runtime.services.tasks.inputs(task.id).map((item) => item.text)).not.toContain(
      '继续准备印刷',
    );
    expect(previousGoal).toBe('打印月报');
    await host.wake();
    expect(previousGoal).toBe('只做电子预览');
    expect(
      host.runtime.services.tasks.inputs(task.id).filter((item) => item.text === '生成电子预览'),
    ).toHaveLength(1);
  });

  it('continues a completed task with a fresh assignment when the authorized goal has more work', async () => {
    let task: Task;
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        if (eventKind(turn.prompt) !== 'agenda_window') return { summary: '已记录成果', actions: [] };
        await use(turn, 'read_agenda', { taskId: task.id });
        return {
          summary: '补充预览',
          actions: [],
          agendaActions: [
            change('add_input', {
              taskId: task.id,
              text: '再准备一份电子预览',
              evidence: ['task:' + task.id],
            }),
          ],
        };
      }),
    });
    const { tasks } = host.runtime.services;
    task = host.runtime.api.createTask({ sourceId: 'original', text: '准备月报提纲' }) as Task;
    const result = {
      assignmentId: task.currentAssignmentId!,
      replyId: 'outline',
      text: '本周进展、下周安排',
      handledInputIds: tasks.inputs(task.id).map((input) => input.id),
      evidenceRefs: [],
      artifacts: [],
    };
    tasks.recordReadyReply(task.id, result);
    expect((await tasks.submitResult(task.id, result)).status).toBe('completed');
    await host.post('/v1/agenda/goals/paper', { ...goal, taskIds: [task.id] });
    await host.wake();
    for (
      let round = 0;
      round < 12 &&
      host.runtime.services.coordinator.pending().some((event) => event.kind === 'agenda_window');
      round++
    ) {
      host.runtime.flows.coordinator.kick();
      await host.runtime.flows.coordinator.drain();
    }
    expect(tasks.list()).toHaveLength(1);
    expect(tasks.assignments(task.id)).toHaveLength(2);
    expect(tasks.inputs(task.id).at(-1)?.text).toBe('再准备一份电子预览');
  });

  it('records an expressly requested goal from the owner chat once, and keeps the tool out of external conversations', async () => {
    const toolsPerMessage: string[][] = [];
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        toolsPerMessage.push(turn.tools.map((tool) => tool.name));
        const agenda = turn.tools.find((tool) => tool.name === 'work_agenda');
        if (!agenda) {
          expect(turn.systemPrompt).not.toContain('work_agenda');
          return { action: 'silent', reason: '访客不能代表主人维护私人目标' };
        }
        expect(turn.systemPrompt).toContain('work_agenda');
        expect(turn.prompt).toMatchObject({ formatReminder: expect.stringContaining('work_agenda') });
        expect(
          await agenda.execute({ command: { kind: 'record', goal: { ...goal, allowWork: false } } }),
        ).toEqual({ prepared: true });
        return { action: 'reply', text: '已收到。', reason: '回复当前来源' };
      }),
    });
    const message = { sourceId: 'explicit-owner-goal', text: '帮我持续留意投稿准备，先只做私人安排。' };
    for (let attempt = 0; attempt < 2; attempt++) {
      const { information } = await host.post('/v1/messages', message);
      await host.runtime.flows.information.decide(information.id);
      expect(host.runtime.services.information.get(information.id).replyText).toContain('私人工作议程');
    }
    await host.restart();
    const { information } = host.runtime.flows.information.receive({
      sourceId: 'visitor',
      threadId: 'external-private',
      text: '请替你主人记一个目标',
      sourceRef: {
        id: 'visitor',
        actorId: 'visitor',
        kind: 'authenticated-communication',
        occurredAt: systemClock.now(),
      },
      principal: { id: 'visitor', kind: 'human', verified: true },
      location: {
        kind: 'direct',
        id: 'visitor',
        targetIds: ['agenda-host'],
        audienceIds: ['visitor', 'agenda-host'],
      },
    });
    await host.runtime.flows.information.decide(information.id);
    expect(toolsPerMessage).toHaveLength(2);
    expect(toolsPerMessage[0]).toContain('work_agenda');
    expect(toolsPerMessage[1]).not.toContain('work_agenda');
    expect(host.runtime.services.agenda.goals()).toMatchObject([
      { allowWork: false, source: { ownerId: 'owner', informationId: expect.any(String) } },
    ]);
    expect(host.runtime.services.tasks.list()).toHaveLength(0);
  });

  it('routes the ninth material alone when only its contents change, including after restart', async () => {
    const received: Array<{ text: string; resourceRefs: string[] }> = [];
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        received.push((turn.prompt as { information: (typeof received)[number] }).information);
        return { action: 'silent', reason: '仅记录材料变化' };
      }),
    });
    const names = Array.from(
      { length: 9 },
      (_, index) => 'review-note-' + String(index + 1).padStart(2, '0') + '.txt',
    );
    for (const name of names) await writeFile(join(host.inbox, name), 'note awaiting review');
    await host.post('/v1/observations', {
      id: 'material',
      kind: 'files',
      resource: 'review-note',
      intervalMs: 1000,
      instruction: '观察材料变更',
    });
    const route = async () => {
      await host.runtime.services.observations.poll();
      for (const info of host.runtime.services.information
        .list()
        .filter((info) => info.status === 'received'))
        await host.runtime.flows.information.decide(info.id);
    };
    await route();
    const initial = received.splice(0);
    const ninth = names[8]!;
    await host.restart();
    await writeFile(join(host.inbox, ninth), 'note revised after the first observation');
    host.advance(2000);
    await route();
    expect(received).toHaveLength(1);
    expect(received[0]!.resourceRefs).toEqual(['files:inbox', 'files:inbox/' + ninth]);
    expect(received[0]!.text).toContain('note revised after the first observation');
    expect(received[0]!.text).not.toContain(names[0]);
    expect(new Set(initial.flatMap((info) => info.resourceRefs))).toEqual(
      new Set(['files:inbox', ...names.map((name) => 'files:inbox/' + name)]),
    );
    host.advance(2000);
    await route();
    expect(received).toHaveLength(1);
  });

  it.each(['routed', 'invalidated'])(
    'upgrades the eight sources in a legacy %s observation',
    async (disposition) => {
      const seen: string[][] = [];
      const host = await fixture({
        coordinatorDriver: controlledDriver(async (turn) => {
          seen.push((turn.prompt as { information: { resourceRefs: string[] } }).information.resourceRefs);
          return { action: 'silent', reason: '已读' };
        }),
      });
      for (let index = 1; index <= 8; index++)
        await writeFile(join(host.inbox, 'review-' + index), 'first snapshot');
      host.runtime.api.observe({
        id: 'existing',
        kind: 'files',
        resource: 'review',
        intervalMs: 1000,
        instruction: '仅登记',
      });
      await host.runtime.services.observations.poll();
      const original = host.runtime.services.information.list()[0]!;
      if (disposition === 'routed') await host.runtime.flows.information.decide(original.id);
      else
        host.runtime.services.information.recordDisposition(
          original.id,
          'ignore',
          '观察已被替换、停用或撤销访问。',
        );
      const legacy = new KernelDatabase(join(host.runtime.config.dataDir, 'kernel.sqlite'));
      try {
        const watches = legacy.repository<Watch>('watches');
        const watch = watches.get('existing')!;
        if (watch.kind !== 'files') throw new Error('Expected a file subscription');
        delete watch.sourceVersions;
        const body = original.text.slice(
          original.text.indexOf('Observation (data): ') + 'Observation (data): '.length,
        );
        watch.fingerprint = createHash('sha256')
          .update(body.replace(/"occurredAt":"[^"]*"/g, ''))
          .digest('hex');
        watches.save(watch);
      } finally {
        legacy.close();
      }
      await host.restart();
      await writeFile(join(host.inbox, 'review-9'), 'previously outside the observed page');
      host.advance(2000);
      await host.runtime.services.observations.poll();
      const upgrade = host.runtime.services.information.list().filter((item) => item.status === 'received');
      for (const info of upgrade) await host.runtime.flows.information.decide(info.id);
      expect(upgrade).toHaveLength(disposition === 'routed' ? 1 : 2);
      expect(seen).toHaveLength(2);
      expect(seen.flatMap((page) => page.filter((resource) => resource !== 'files:inbox')).sort()).toEqual(
        Array.from({ length: 9 }, (_, index) => 'files:inbox/review-' + (index + 1)),
      );
    },
  );

  it('reports readable matches beyond the directory page and retries unreadable entries without reporting a deletion', async () => {
    const seen: string[] = [];
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        seen.push((turn.prompt as { information: { text: string } }).information.text);
        return { action: 'silent', reason: '资料归档' };
      }),
    });
    const ignored = Array.from({ length: 201 }, (_, index) => 'middle-' + String(index).padStart(3, '0'));
    for (const name of ignored) await writeFile(join(host.inbox, name), 'unrelated');
    const blocked = '00-oversize.txt';
    const matching = 'zz-material.txt';
    await writeFile(join(host.inbox, blocked), 'x'.repeat(1_000_001));
    await writeFile(join(host.inbox, matching), '独立的有效材料');
    host.runtime.api.observe({
      id: 'scope',
      kind: 'files',
      resource: 'material',
      intervalMs: 1000,
      instruction: '留意资料',
    });
    const scan = async () => {
      host.advance(2000);
      await host.runtime.services.observations.poll();
      for (const info of host.runtime.services.information
        .list()
        .filter((item) => item.status === 'received'))
        await host.runtime.flows.information.decide(info.id);
      return host.runtime.services.observations.list()[0];
    };
    expect(await scan()).toMatchObject({
      lastRead: { state: 'partial', scanned: 203, matched: 1, unreadable: ['files:inbox/' + blocked] },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('独立的有效材料');
    await writeFile(join(host.inbox, matching), 'x'.repeat(1_000_001));
    await scan();
    expect(seen).toHaveLength(1);
    await writeFile(join(host.inbox, blocked), 'unrelated');
    await writeFile(join(host.inbox, matching), '独立的有效材料');
    expect(await scan()).toMatchObject({ lastRead: { state: 'observed', scanned: 203, matched: 1 } });
    expect(seen).toHaveLength(1);
    await rm(join(host.inbox, matching));
    expect(await scan()).toMatchObject({ lastRead: { state: 'empty' } });
    expect(seen.at(-1)).toContain('no_longer_matches');
    expect(seen).toHaveLength(2);
  });

  it('reoffers current material after a paused pending observation and leaves an already routed version quiet', async () => {
    const seen: string[] = [];
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        seen.push((turn.prompt as { information: { text: string } }).information.text);
        return { action: 'silent', reason: '已知悉' };
      }),
    });
    const path = join(host.inbox, 'review-note.txt');
    const { observations, information } = host.runtime.services;
    await writeFile(path, '等候路由的旧正文');
    host.runtime.api.observe({
      id: 'resumed',
      kind: 'files',
      resource: 'review',
      intervalMs: 1000,
      instruction: '观察',
    });
    await observations.poll();
    const original = information.list()[0]!;
    host.runtime.api.setObservationEnabled('resumed', false);
    await host.runtime.flows.information.decide(original.id);
    expect(information.get(original.id)).toMatchObject({ status: 'ignored', observationInvalidated: true });
    expect(seen).toEqual([]);
    host.runtime.api.setObservationEnabled('resumed', true);
    await observations.poll();
    const replay = information.list().at(-1)!;
    expect(replay.id).not.toBe(original.id);
    await host.runtime.flows.information.decide(replay.id);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('等候路由的旧正文');
    await writeFile(path, '暂停前的中间版本');
    host.advance(2000);
    await observations.poll();
    const pending = information.list().at(-1)!;
    host.runtime.api.setObservationEnabled('resumed', false);
    await writeFile(path, '恢复时真正有效的正文');
    host.runtime.api.setObservationEnabled('resumed', true);
    await observations.poll();
    await host.runtime.flows.information.decide(pending.id);
    await host.runtime.flows.information.decide(information.list().at(-1)!.id);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain('恢复时真正有效的正文');
    expect(seen[1]).not.toContain('暂停前的中间版本');
    host.runtime.api.setObservationEnabled('resumed', false);
    host.runtime.api.setObservationEnabled('resumed', true);
    await observations.poll();
    expect(information.list()).toHaveLength(4);
  });

  it('puts the 25th and only due goal in the first Router request and preserves pagination', async () => {
    type Page = {
      total: number;
      goals: { id: string; status: string; title: string; success: string; dueAt?: string }[];
    };
    const requests: Array<{ event: { agendaTriggers?: unknown[] }; agenda: Page }> = [];
    let secondPage: Page | undefined;
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        requests.push(turn.prompt as (typeof requests)[number]);
        secondPage = (await use(turn, 'read_agenda', { offset: 24 })) as Page;
        return { summary: '已核对本次到期目标', actions: [] };
      }),
    });
    const archived = Array.from({ length: 24 }, (_, index) => 'archived-' + (index + 1));
    for (const id of archived) {
      host.runtime.api.agenda.putGoal(id, { ...goal, title: id });
      host.runtime.api.agenda.respond(id, 1, { kind: 'complete' });
    }
    const dueAt = '2026-11-01T00:12:00.000Z';
    const id = 'due-later-page';
    await host.post('/v1/agenda/goals/' + id, { ...goal, dueAt });
    await host.restart();
    host.advance(12 * 60_000 - 1);
    const kick = async () => {
      host.runtime.flows.coordinator.kick();
      await host.runtime.flows.coordinator.drain();
    };
    await kick();
    expect(requests).toHaveLength(0);
    host.advance(1);
    await kick();
    await kick();
    expect(requests).toHaveLength(1);
    const { event, agenda } = requests[0]!;
    expect(agenda.goals.filter((item) => item.status === 'active')).toEqual([
      expect.objectContaining({ id, title: goal.title, success: goal.success, dueAt }),
    ]);
    expect(event.agendaTriggers).toEqual([{ goalId: id, reason: 'deadline', at: dueAt }]);
    expect(agenda.goals).toHaveLength(24);
    expect(agenda.total).toBe(25);
    expect(secondPage!.goals).toHaveLength(1);
    expect(new Set([...agenda.goals, ...secondPage!.goals].map((item) => item.id))).toEqual(
      new Set([...archived, id]),
    );
  });

  it('keeps crossed deadlines and resume times when an earlier window is still queued', async () => {
    const events: Array<{ agendaTriggers?: unknown[] }> = [];
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        events.push((turn.prompt as { event: (typeof events)[number] }).event);
        return { summary: '记录本次唤醒', actions: [] };
      }),
    });
    const deadline = '2026-11-01T00:05:00.000Z';
    const resume = '2026-11-01T00:08:00.000Z';
    host.runtime.api.agenda.putGoal('first', { ...goal, dueAt: deadline });
    host.runtime.api.agenda.putGoal('second', goal);
    host.runtime.api.agenda.respond('second', 1, { kind: 'later', until: resume });
    host.runtime.services.coordinator.enqueue({ kind: 'agenda_window', eventKey: 'earlier-pending-window' });
    host.advance(12 * 60_000);
    host.runtime.flows.coordinator.kick();
    await host.runtime.flows.coordinator.drain();
    await host.restart();
    host.runtime.flows.coordinator.kick();
    await host.runtime.flows.coordinator.drain();
    expect(events).toHaveLength(2);
    expect(events[1]!.agendaTriggers).toEqual([
      { goalId: 'first', reason: 'deadline', at: deadline },
      { goalId: 'second', reason: 'resume', at: resume },
    ]);
  });

  it('allows a subscribed observation to stay silent or deliver passive reference, distinguishes empty from unreadable', async () => {
    let disposition: 'new' | 'silent' | 'reference' = 'new';
    const host = await fixture({
      decision: { decide: async () => ({ action: disposition, reason: '根据这次变化的意义安排' }) },
    });
    const { observations, information, tasks } = host.runtime.services;
    host.runtime.api.observe({
      id: 'notes',
      kind: 'files',
      resource: 'notes',
      intervalMs: 1000,
      instruction: '有实质变更才续办',
    });
    const changeFile = async (text: string) => {
      await writeFile(join(host.inbox, 'notes.txt'), text);
      host.advance(2000);
      await observations.poll();
      const latest = information.list().at(-1)!;
      await host.runtime.flows.information.decide(latest.id);
      return information.get(latest.id);
    };
    const first = await changeFile('有新工作');
    expect(first.taskId).toBeTruthy();
    disposition = 'silent';
    expect((await changeFile('只有排版变化')).status).toBe('ignored');
    disposition = 'reference';
    const reference = await changeFile('仅作背景');
    expect(tasks.inputs(first.taskId!).filter((input) => input.informationId === reference.id)).toMatchObject(
      [{ role: 'reference', deliveryIntent: { timing: 'passive' } }],
    );
    expect(tasks.list()).toHaveLength(1);
    await rm(join(host.inbox, 'notes.txt'));
    host.advance(2000);
    await observations.poll();
    expect(observations.list()[0]).toMatchObject({ lastRead: { state: 'empty' } });
    const before = information.list().length;
    await rm(host.inbox, { recursive: true });
    host.advance(2000);
    await observations.poll();
    expect(observations.list()[0]).toMatchObject({ lastRead: { state: 'unavailable' } });
    expect(information.list()).toHaveLength(before);
  });
  it('wakes without an incoming message, candidate or Task, reads independently and deduplicates across downtime', async () => {
    let round = 0;
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        round++;
        const paths = await use(turn, 'list_context', {});
        expect(paths).toEqual(['files:inbox/results.txt']);
        const doc = (await use(turn, 'read_context', { resource: 'files:inbox/results.txt' })) as {
          text: string;
        };
        expect(doc.text).toBe('只有一次实验');
        return {
          summary: '需要复测',
          actions: [],
          agendaActions: [change('prepare', { evidence: ['files:inbox/results.txt'] })],
        };
      }),
    });
    await writeFile(join(host.inbox, 'results.txt'), '只有一次实验');
    expect((await host.server.inject({ method: 'GET', url: '/v1/agenda' })).statusCode).toBe(401);
    await host.post('/v1/agenda/goals/paper', goal);
    expect(host.runtime.services.coordinator.snapshot().events).toHaveLength(0);
    await host.wake();
    expect(host.runtime.services.agenda.steps()).toMatchObject([
      { status: 'applied', evidenceVersions: [{ version: expect.stringMatching(/^[a-f0-9]{64}$/) }] },
    ]);
    expect(host.runtime.services.tasks.list()).toHaveLength(0);
    expect(host.runtime.services.information.list()).toHaveLength(0);
    expect(host.runtime.api.agenda.inbox()).toHaveLength(0);
    await host.restart();
    host.advance(7 * 86400000);
    host.runtime.flows.coordinator.kick();
    await host.runtime.flows.coordinator.drain();
    host.runtime.flows.coordinator.kick();
    await host.runtime.flows.coordinator.drain();
    expect(round).toBe(2);
    expect(host.runtime.services.agenda.steps()).toHaveLength(1);
    expect(host.runtime.services.coordinator.snapshot().events).toHaveLength(2);
  });

  it('starts once through task management and distinguishes collaborator acceptance, return and handling of the exact version', async () => {
    const host = await fixture({
      coordination: async (input) => ({
        summary: '工作安排',
        actions: [],
        agendaActions: [change('start_task', { text: '为投稿准备一个实验方案' })],
      }),
    });
    await host.post('/v1/agenda/goals/paper', goal);
    await host.wake();
    const tasks = host.runtime.services.tasks;
    const [task] = tasks.list();
    expect(task?.requesterId).toBe('owner');
    const input = tasks.inputs(task!.id)[0]!;
    expect(host.runtime.services.information.get(input.informationId).sourceRef).toMatchObject({
      kind: 'coordination',
      actorId: 'agenda-host',
    });
    const dep = tasks.delegateRequest(task!.id, host.runtime.api.owner, { peerId: 'lab', goal: '提供数据' });
    await tasks.receiveDependency(dep.id, 'lab', { kind: 'accepted' });
    expect(host.runtime.api.agenda.facts(task!.id).dependencies).toMatchObject([
      { state: 'accepted', handled: false },
    ]);
    await tasks.receiveDependency(dep.id, 'lab', { kind: 'result', text: '结果 21' });
    await tasks.receiveDependency(dep.id, 'lab', { kind: 'result', text: '结果 21' });
    const facts = host.runtime.api.agenda.facts(task!.id);
    expect(facts.dependencies).toMatchObject([{ state: 'result_received', revision: 1, handled: false }]);
    expect(
      tasks.inputs(task!.id).filter((value) => value.dependencyResult?.resultRevision === 1),
    ).toHaveLength(1);
    expect(
      host.runtime.services.coordinator.snapshot().events.filter((event) => event.kind === 'agenda_fact'),
    ).toHaveLength(2);
    await host.wake();
    expect(tasks.list()).toHaveLength(1);
    expect(host.runtime.services.agenda.goal('paper')?.status).toBe('active');
    expect(host.runtime.api.agenda.view().goals[0]?.linkedTaskIds).toEqual([task!.id]);
  });

  it('invalidates in-flight work after owner edits, loss of source version or a stopped goal', async () => {
    let revise: () => void = () => {};
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        await use(turn, 'read_context', { resource: 'files:inbox/facts.txt' });
        revise();
        await writeFile(join(host.inbox, 'facts.txt'), '更新后的资料');
        return {
          summary: '原资料已读',
          actions: [],
          agendaActions: [change('start_task', { evidence: ['files:inbox/facts.txt'] })],
        };
      }),
    });
    await writeFile(join(host.inbox, 'facts.txt'), '原资料');
    await host.post('/v1/agenda/goals/paper', goal);
    await host.wake();
    expect(host.runtime.services.agenda.steps()[0]?.status).toBe('superseded');
    revise = () => {
      host.runtime.api.agenda.respond('paper', 1, { kind: 'cancel' });
    };
    await host.wake();
    expect(host.runtime.services.tasks.list()).toHaveLength(0);
    expect(host.runtime.api.agenda.inbox()).toHaveLength(0);
  });

  it('keeps guesses private until the owner confirms, and publishes only to the owner inbox', async () => {
    let round = 0;
    const host = await fixture({
      coordination: async () => {
        round++;
        return {
          summary: '比较两个目标',
          actions: [],
          agendaActions:
            round === 1
              ? [
                  change('ask', { text: '周四机器能留给实验吗？' }),
                  change('notify', { goalId: 'private', text: '提醒', evidence: ['goal:private'] }),
                ]
              : [change('ask', { text: '请再次确认机器时间' })],
          ideas: [
            {
              title: '共享测试设备',
              success: '整理设备空档',
              reason: '两个目标使用同一设备',
              evidence: ['goal:paper', 'goal:private'],
            },
          ],
        };
      },
    });
    await host.post('/v1/agenda/goals/paper', goal);
    await host.post('/v1/agenda/goals/private', {
      ...goal,
      title: '私人汇总',
      communication: 'digest',
      allowWork: false,
    });
    await host.wake();
    await host.wake();
    const list = host.runtime.api.agenda.inbox();
    expect(list).toHaveLength(1);
    expect(list[0]!.step.text).toBe('周四机器能留给实验吗？');
    const idea = host.runtime.services.agenda.goals().find((item) => item.source.proposedByRouter)!;
    expect(idea).toMatchObject({ status: 'proposed', allowWork: false, communication: 'private' });
    expect(host.runtime.services.communication.listOutbox()).toEqual([]);
    await host.post('/v1/agenda/notices/' + list[0]!.step.id + '/read', {});
    expect(host.runtime.api.agenda.inbox()).toHaveLength(1);
    await host.post('/v1/agenda/goals/paper/feedback', {
      revision: 1,
      kind: 'answer',
      stepId: list[0]!.step.id,
      text: '周四上午可以',
    });
    await host.post('/v1/agenda/goals/' + idea.id + '/feedback', { revision: 1, kind: 'accept' });
    expect(host.runtime.services.agenda.goal(idea.id)).toMatchObject({ status: 'active', allowWork: false });
    expect(host.runtime.api.agenda.inbox()).toHaveLength(0);
  });

  it('holds speculative work when authority is removed during cognition', async () => {
    const host = await fixture({
      coordination: async () => {
        host.runtime.api.setPolicy({
          principalId: 'owner',
          action: 'read_context',
          effect: 'deny',
          resourcePrefix: 'files:inbox',
        });
        return { summary: '旧权限下的结论', actions: [], agendaActions: [change('start_task')] };
      },
    });
    await host.post('/v1/agenda/goals/paper', goal);
    await host.wake();
    expect(host.runtime.services.tasks.list()).toHaveLength(0);
    expect(host.runtime.services.coordinator.snapshot().events[0]).toMatchObject({
      state: 'pending',
      attempts: 1,
    });
  });

  it('uses the evidence already shown to the Router after a real answer and rechecks the original file version', async () => {
    let rounds = 0;
    const source = 'files:inbox/设备日历.txt';
    const host = await fixture({
      coordinatorDriver: controlledDriver(async (turn) => {
        rounds++;
        if (rounds === 1) await use(turn, 'read_context', { resource: source });
        return {
          summary: '按主人的取舍更新安排',
          actions: [],
          agendaActions: [
            change(rounds === 1 ? 'ask' : 'prepare', {
              text: rounds === 1 ? '选哪个时段？' : '按答复安排周五上午',
              evidence: [source],
            }),
          ],
        };
      }),
    });
    await writeFile(join(host.inbox, '设备日历.txt'), '尚有一个空档');
    await host.post('/v1/agenda/goals/paper', goal);
    await host.wake();
    const question = host.runtime.api.agenda.inbox()[0]!;
    await host.post('/v1/agenda/goals/paper/feedback', {
      kind: 'answer',
      stepId: question.step.id,
      revision: 1,
      text: '周五上午',
    });
    host.runtime.flows.coordinator.kick();
    await host.runtime.flows.coordinator.drain();
    expect(host.runtime.services.agenda.steps().map((step) => [step.kind, step.status])).toEqual([
      ['ask', 'applied'],
      ['prepare', 'applied'],
    ]);
    await writeFile(join(host.inbox, '设备日历.txt'), '空档取消');
    await host.wake();
    expect(host.runtime.services.agenda.steps().at(-1)).toMatchObject({
      kind: 'prepare',
      status: 'superseded',
    });
    expect(host.runtime.api.agenda.inbox()).toHaveLength(0);
  });

  it('replays four weeks of inactivity, postponement and cancellation without notifications or duplicate work', async () => {
    let reviews = 0;
    const host = await fixture({
      coordination: async () => {
        reviews++;
        return { summary: '仍在等材料', actions: [], agendaActions: [change('wait')] };
      },
    });
    await host.post('/v1/agenda/settings', { enabled: true, intervalMinutes: 1440 });
    await host.post('/v1/agenda/goals/paper', goal);
    await host.wake();
    await host.post('/v1/agenda/goals/paper/feedback', {
      kind: 'later',
      until: '2026-11-12T08:00:00.000Z',
      revision: 1,
    });
    for (let day = 0; day < 27; day++) {
      if (day === 13) await host.restart();
      if (day === 20) await host.post('/v1/agenda/goals/paper/feedback', { kind: 'cancel', revision: 2 });
      await host.wake();
    }
    expect(reviews).toBe(28);
    expect(host.runtime.services.agenda.steps().filter((step) => step.status === 'applied')).toHaveLength(2);
    expect(host.runtime.services.tasks.list()).toHaveLength(0);
    expect(host.runtime.api.agenda.inbox()).toHaveLength(0);
    expect(host.runtime.services.agenda.goal('paper')?.status).toBe('cancelled');
  });
});
