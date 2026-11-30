import type { Clock, Repository, UnitOfWork } from '../shared/ports.js';

export interface AgendaGoalInput {
  title: string;
  success: string;
  /** An owner-visible file delivery, with optional exact basenames. Omit for documentary goals. */
  delivery?: { files: string[] };
  kind: 'goal' | 'commitment';
  allowWork: boolean;
  communication: 'private' | 'digest' | 'immediate';
  dueAt?: string;
  taskIds?: string[];
}
export interface AgendaGoal extends AgendaGoalInput {
  id: string;
  revision: number;
  /** 目标内容上一次变更的版本。主人反馈也会推进 revision。 */
  definitionRevision?: number;
  status: 'proposed' | 'active' | 'completed' | 'cancelled';
  source: {
    ownerId: string;
    at: string;
    informationId?: string;
    proposedByRouter?: boolean;
    eventId?: string;
    evidence?: { ref: string; version: string }[];
    reason?: string;
    accessFingerprint?: string;
  };
  feedback: { at: string; text: string; kind: string; stepId?: string }[];
  resumeAt?: string;
}
export type AgendaChoice = {
  kind: 'prepare' | 'suggest' | 'wait' | 'start_task' | 'add_input' | 'notify' | 'ask' | 'complete';
  goalId: string;
  text: string;
  reason: string;
  expected: string;
  evidence: string[];
  taskId?: string;
  checkAt?: string;
};
export interface AgendaIdea {
  title: string;
  success: string;
  reason: string;
  evidence: string[];
}
export interface AgendaStep extends AgendaChoice {
  id: string;
  eventId: string;
  revision: number;
  at: string;
  status: 'applied' | 'superseded';
  reference?: { taskId?: string; inputId?: string; noticeId?: string };
  deliveredArtifacts?: AgendaDeliveredArtifact[];
  evidenceVersions: { ref: string; version: string }[];
  rescheduledCheck?: { checkAt: string; at: string };
  availableAt?: string;
  readAt?: string;
  accessFingerprint?: string;
}
export interface AgendaDeliveredArtifact {
  taskId: string;
  assignmentId: string;
  replyId: string;
  artifactId: string;
  name: string;
  contentHash: string;
}

/** Older goals have only prose. Recognize explicit file-receipt clauses without treating source files as deliverables. */
export function goalDelivery(
  goal: Pick<AgendaGoalInput, 'success' | 'delivery'>,
): AgendaGoalInput['delivery'] {
  if (goal.delivery) return goal.delivery;
  const files = new Set<string>();
  let expectsFile = false;
  for (const clause of goal.success.split(/[，。；;!?！？\n]/u)) {
    // Only infer a legacy receipt for the owner. A publisher's acceptance or a source to read is independent evidence.
    const verb = clause.match(
      /(?:主人(?:工作台)?|我)(?:实际|已经|已|能|可|最终|亲自|要|可以|能够|\s)*(?:收到|取得|拿到)|(?:发给|交付给)(?:主人|我)|\b(?:the\s+)?owner\s+(?:(?:has|actually|already|must|will)\s+)*receiv(?:e[ds]?|ing)\b/iu,
    );
    if (!verb) continue;
    const object = clause
      .slice(verb.index! + verb[0].length)
      .split(/(?:读取|参考|依据|基于|\b(?:from|using|based on)\b)/iu)[0]!;
    if (/(?:文件|附件|\b(?:files?|attachments?)\b)/iu.test(object)) expectsFile = true;
    for (const match of object.matchAll(
      /(?:^|[\s`"'“《「(：:]|文件|附件)([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.[A-Za-z][A-Za-z0-9]{0,15})(?=$|[^\w.-]|\.(?:\s|$))/gu,
    )) {
      files.add(match[1]!);
    }
  }
  return files.size || expectsFile ? { files: [...files] } : undefined;
}
export interface AgendaClock {
  id: string;
  enabled: boolean;
  intervalMinutes: number;
  nextAt: string;
  lastAt: string;
  periodicAt: string;
  generation?: number;
}
export interface AgendaTrigger {
  goalId: string;
  reason: 'deadline' | 'resume' | 'check';
  at: string;
}
export type AgendaFeedback = {
  kind: 'accept' | 'reject' | 'later' | 'cancel' | 'complete' | 'digest' | 'answer';
  text?: string;
  until?: string;
  stepId?: string;
};

export function agendaDefinitionRevision(goal: AgendaGoal): number {
  if (goal.definitionRevision !== undefined) return goal.definitionRevision;
  // 旧记录每次编辑或反馈各占一个版本，第一版为 1。
  return goal.feedback.findLastIndex((entry) => entry.kind === 'edit') + 2;
}

export function openAgendaQuestion(goal: AgendaGoal, step: AgendaStep): boolean {
  return (
    goal.id === step.goalId &&
    goal.status === 'active' &&
    step.kind === 'ask' &&
    step.status === 'applied' &&
    !!step.reference?.noticeId &&
    step.revision >= agendaDefinitionRevision(goal) &&
    !goal.feedback.some(
      (entry) => entry.stepId === step.id && (entry.kind === 'answer' || entry.kind === 'reject'),
    )
  );
}

export function inAgendaInbox(goal: AgendaGoal, step: AgendaStep): boolean {
  if (step.status !== 'applied' || !step.reference?.noticeId || step.goalId !== goal.id) return false;
  return step.kind === 'ask' ? openAgendaQuestion(goal, step) : step.kind === 'notify' && !step.readAt;
}

export function agendaCheckAt(step: AgendaStep): string | undefined {
  const { checkAt, at } = step.rescheduledCheck ?? step;
  if (checkAt) return new Date(Math.max(Date.parse(checkAt), Date.parse(at) + 15 * 60_000)).toISOString();
}

export class AgendaConflictError extends Error {}

/** Owns the owner's intentions and the Router's decisions. Execution and delivery facts stay at their sources. */
export class WorkAgenda {
  constructor(
    private readonly options: {
      goals: Repository<AgendaGoal>;
      steps: Repository<AgendaStep>;
      schedule: Repository<AgendaClock>;
      clock: Clock;
      uow: UnitOfWork;
      ownerId: string;
      onFeedback?(goal: AgendaGoal): void;
    },
  ) {}

  goals() {
    return this.options.goals.list();
  }
  steps() {
    return this.options.steps.list();
  }
  goal(id: string) {
    return this.options.goals.get(id);
  }
  step(id: string) {
    return this.options.steps.get(id);
  }
  saveStep(step: AgendaStep) {
    this.options.steps.save(step);
  }
  settings(): AgendaClock {
    const stored = this.options.schedule.get('work-agenda-clock');
    if (stored) return stored;
    const now = this.options.clock.now();
    const next = new Date(Date.parse(now) + 6 * 3_600_000).toISOString();
    const initial = {
      id: 'work-agenda-clock',
      enabled: true,
      intervalMinutes: 360,
      lastAt: now,
      nextAt: next,
      periodicAt: next,
    };
    this.options.schedule.save(initial);
    return initial;
  }
  configure(enabled: boolean, intervalMinutes: number) {
    if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < 15 || intervalMinutes > 10080)
      throw new Error('主动工作间隔应为 15 至 10080 分钟。');
    return this.options.uow.run(() => {
      const old = this.settings();
      if (enabled === old.enabled && intervalMinutes === old.intervalMinutes) return old;
      const now = this.options.clock.now();
      const periodicAt = new Date(Date.parse(now) + intervalMinutes * 60_000).toISOString();
      this.options.schedule.save({
        ...old,
        enabled,
        intervalMinutes,
        lastAt: now,
        nextAt: periodicAt,
        periodicAt,
        generation: (old.generation ?? 0) + 1,
      });
      return this.refreshClock();
    });
  }
  private upcomingTriggers(after: string): AgendaTrigger[] {
    const goals = new Map(
      this.goals()
        .filter((goal) => goal.status === 'active')
        .map((goal) => [goal.id, goal]),
    );
    const triggers: AgendaTrigger[] = [];
    for (const goal of goals.values()) {
      for (const [reason, at] of [
        ['resume', goal.resumeAt],
        ['deadline', goal.dueAt],
      ] as const)
        if (at && at > after) triggers.push({ goalId: goal.id, reason, at });
    }
    const scheduled = new Set<string>();
    for (const step of this.steps()) {
      const goal = goals.get(step.goalId);
      const at = agendaCheckAt(step);
      if (
        !goal ||
        !at ||
        step.status !== 'applied' ||
        step.revision < agendaDefinitionRevision(goal) ||
        goal.feedback.some(
          (entry) => entry.stepId === step.id && ['answer', 'reject', 'accept'].includes(entry.kind),
        )
      )
        continue;
      const key = JSON.stringify([goal.id, at]);
      if (at <= after || (goal.resumeAt && at < goal.resumeAt) || scheduled.has(key)) continue;
      scheduled.add(key);
      triggers.push({ goalId: goal.id, reason: 'check', at });
    }
    return triggers;
  }
  refreshClock() {
    const schedule = this.settings();
    const nextAt = this.upcomingTriggers(schedule.lastAt).reduce(
      (earliest, trigger) => (trigger.at < earliest ? trigger.at : earliest),
      schedule.periodicAt,
    );
    const updated = { ...schedule, nextAt };
    if (updated.nextAt !== schedule.nextAt) this.options.schedule.save(updated);
    return updated;
  }
  wake(enqueue: (slot: string, triggers: AgendaTrigger[]) => void) {
    const now = this.options.clock.now();
    const schedule = this.settings();
    if (!schedule.enabled || schedule.nextAt > now) return;
    this.options.uow.run(() => {
      const due = this.upcomingTriggers(schedule.lastAt).filter((trigger) => trigger.at <= now);
      enqueue(schedule.nextAt, due);
      const periodicAt =
        schedule.periodicAt <= now
          ? new Date(Date.parse(now) + schedule.intervalMinutes * 60_000).toISOString()
          : schedule.periodicAt;
      this.options.schedule.save({ ...schedule, lastAt: now, periodicAt, nextAt: periodicAt });
      this.refreshClock();
    });
  }
  put(
    id: string,
    input: AgendaGoalInput,
    previousRevision?: number,
    source?: Omit<AgendaGoal['source'], 'ownerId' | 'at'>,
  ) {
    return this.options.uow.run(() => {
      if (input.dueAt) input = { ...input, dueAt: new Date(input.dueAt).toISOString() };
      const previous = this.goal(id);
      const at = this.options.clock.now();
      const sameDefinition =
        previous &&
        previous.title === input.title &&
        previous.success === input.success &&
        JSON.stringify(goalDelivery(previous)) === JSON.stringify(goalDelivery(input)) &&
        previous.kind === input.kind &&
        previous.allowWork === input.allowWork &&
        previous.dueAt === input.dueAt &&
        JSON.stringify([...(previous.taskIds ?? [])].sort()) ===
          JSON.stringify([...(input.taskIds ?? [])].sort());
      if (previous && previousRevision === undefined) {
        if (sameDefinition && previous.communication === input.communication) return previous;
        throw new Error('这项目标已有记录，请刷新后提交修改。');
      }
      if (previousRevision !== previous?.revision) throw new Error('目标已变更，请刷新议程。');
      const value: AgendaGoal = {
        ...input,
        id,
        revision: (previous?.revision ?? 0) + 1,
        definitionRevision:
          previous && sameDefinition ? agendaDefinitionRevision(previous) : (previous?.revision ?? 0) + 1,
        status: previous?.status ?? (source?.proposedByRouter ? 'proposed' : 'active'),
        source: previous?.source ?? { ownerId: this.options.ownerId, at, ...source },
        resumeAt: previous?.resumeAt,
        feedback: previous
          ? [
              ...previous.feedback,
              {
                at,
                kind: 'edit',
                text: JSON.stringify({
                  title: previous.title,
                  success: previous.success,
                  delivery: previous.delivery,
                  dueAt: previous.dueAt,
                  taskIds: previous.taskIds,
                  allowWork: previous.allowWork,
                  communication: previous.communication,
                }),
              },
            ]
          : [],
      };
      this.options.goals.save(value);
      this.refreshClock();
      return value;
    });
  }
  respond(id: string, revision: number, feedback: AgendaFeedback) {
    return this.options.uow.run(() => {
      if (feedback.until) feedback = { ...feedback, until: new Date(feedback.until).toISOString() };
      const goal = this.goal(id);
      if (!goal || goal.revision !== revision) throw new AgendaConflictError('目标已变更，请刷新议程。');
      const step = feedback.stepId ? this.step(feedback.stepId) : undefined;
      if (feedback.stepId && (step?.goalId !== id || step.status !== 'applied'))
        throw new Error('反馈与原安排不匹配。');
      if (feedback.kind === 'answer' && (step?.kind !== 'ask' || !feedback.text?.trim()))
        throw new Error('请选择原问题并填写答复。');
      if (step?.kind === 'ask' && !openAgendaQuestion(goal, step))
        throw new AgendaConflictError('原问题已结束或目标已更改，请刷新议程。');
      if (feedback.kind === 'later' && (!feedback.until || feedback.until <= this.options.clock.now()))
        throw new Error('请指定未来的跟进时间。');
      if (goal.status !== 'active' && goal.status !== 'proposed') throw new Error('议程事项已结束。');
      const value: AgendaGoal = {
        ...goal,
        revision: revision + 1,
        status:
          feedback.kind === 'cancel' || (goal.status === 'proposed' && feedback.kind === 'reject')
            ? 'cancelled'
            : feedback.kind === 'complete'
              ? 'completed'
              : feedback.kind === 'accept'
                ? 'active'
                : goal.status,
        communication: feedback.kind === 'digest' ? 'digest' : goal.communication,
        resumeAt: feedback.kind === 'later' ? feedback.until : goal.resumeAt,
        feedback: [
          ...goal.feedback,
          {
            at: this.options.clock.now(),
            kind: feedback.kind,
            text: feedback.text ?? '',
            stepId: feedback.stepId,
          },
        ],
      };
      if (value.status === 'completed' || value.status === 'cancelled') delete value.resumeAt;
      this.options.goals.save(value);
      if (feedback.kind === 'answer' && step && !step.readAt)
        this.saveStep({ ...step, readAt: this.options.clock.now() });
      this.refreshClock();
      if (
        this.settings().enabled &&
        value.status === 'active' &&
        (feedback.kind === 'answer' || feedback.kind === 'accept')
      )
        this.options.onFeedback?.(value);
      return value;
    });
  }
  finish(goal: AgendaGoal) {
    this.options.goals.save({
      ...goal,
      status: 'completed',
      resumeAt: undefined,
      revision: goal.revision + 1,
    });
  }
}
