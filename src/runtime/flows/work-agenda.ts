import { ownerAgendaChange, ownerAgendaCommand } from '../contracts/work-agenda.js';
import {
  WorkAgenda,
  agendaCheckAt,
  agendaDefinitionRevision,
  goalDelivery,
  inAgendaInbox,
  openAgendaQuestion,
  type AgendaGoal,
  type AgendaDeliveredArtifact,
  type AgendaChoice,
  type AgendaFeedback,
  type AgendaGoalInput,
  type AgendaIdea,
  type AgendaStep,
} from '../../kernel/coordinator/agenda.js';
import type { Task, TaskService } from '../../kernel/tasks/index.js';
import { matchesArtifactName } from '../../kernel/tasks/types.js';
import type { ExecutionService } from '../../kernel/execution/service.js';
import type { Clock, Principal, SourceRef } from '../../kernel/shared/ports.js';
import type { CommunicationFlow } from './communication.js';
import type { CoordinatorService } from '../../kernel/coordinator/index.js';
import type { OwnerAgendaAccess, OwnerAgendaChange, QuotedAgendaGoal } from '../../kernel/decision/index.js';

export type AgendaEvidence = Map<string, string>;
export class WorkAgendaFlow {
  constructor(
    readonly store: WorkAgenda,
    private readonly options: {
      coordinator: CoordinatorService;
      tasks: TaskService;
      execution: ExecutionService;
      communication(): Pick<
        CommunicationFlow,
        'submittedDeliveries' | 'agendaNotice' | 'replyReceipts' | 'publishedOwnerArtifacts'
      >;
      clock: Clock;
      owner: Principal;
      agentId: string;
      hash(value: string): string;
      createTask(text: string, sourceId: string, sourceRef: SourceRef, criteria?: Task['criteria']): Task;
      addInput(taskId: string, text: string, sourceId: string, sourceRef: SourceRef): string;
    },
  ) {}

  putGoal(id: string, input: AgendaGoalInput, revision?: number) {
    for (const taskId of input.taskIds ?? []) this.privateTask(taskId);
    return this.store.put(id, input, revision);
  }
  configure(enabled: boolean, intervalMinutes: number) {
    return this.store.configure(enabled, intervalMinutes);
  }
  respond(id: string, revision: number, input: AgendaFeedback) {
    return this.store.respond(id, revision, input);
  }
  confirmedGoal(reply: { id: string; replyAgendaGoalId?: string }): QuotedAgendaGoal | undefined {
    // 早期的首次登记已有可靠的原始来信绑定。
    const goal = this.store.goal(reply.replyAgendaGoalId ?? 'owner-' + reply.id);
    if (goal && (reply.replyAgendaGoalId || goal.source.informationId === reply.id)) {
      const { id, title, revision, status } = goal;
      return { id, title, revision, status };
    }
  }
  ownerAccess(quotedGoal?: QuotedAgendaGoal): OwnerAgendaAccess {
    const revisions = new Map<string, number>();
    if (quotedGoal) revisions.set(quotedGoal.id, quotedGoal.revision);
    return {
      inspect: (offset) => {
        if (quotedGoal) {
          const goal = this.store.goal(quotedGoal.id);
          if (goal) revisions.set(goal.id, goal.revision);
          return {
            goals: goal
              ? [
                  {
                    ...goal,
                    pendingQuestion: this.store.steps().find((step) => openAgendaQuestion(goal, step)),
                  },
                ]
              : [],
          };
        }
        const view = this.view(offset);
        for (const goal of view.goals) revisions.set(goal.id, goal.revision);
        return view;
      },
      prepare: (input) => {
        const command = ownerAgendaCommand.parse(input);
        if (quotedGoal && (command.kind !== 'feedback' || command.goalId !== quotedGoal.id))
          throw new Error('这条回复只对应主人引用的原议程目标。');
        if (command.kind === 'record') return command;
        if (command.kind !== 'feedback') throw new Error('请选择一项明确的议程变更。');
        const revision = revisions.get(command.goalId);
        if (!revision) throw new Error('请先在当前议程中找到主人所指的安排。');
        return { ...command, revision };
      },
    };
  }
  ownerChange(informationId: string, raw: OwnerAgendaChange) {
    const change = ownerAgendaChange.parse(raw);
    if (change.kind === 'record') {
      const goal = this.store.put('owner-' + informationId, change.goal, undefined, { informationId });
      return { goalId: goal.id, text: '已加入私人工作议程：' + goal.title + '。' };
    }
    const goal = this.store.respond(change.goalId, change.revision, change.feedback);
    return { goalId: goal.id, text: '已更新「' + goal.title + '」的安排。' };
  }
  tick() {
    this.store.wake((slot, triggers) => {
      if (
        !triggers.length &&
        this.options.coordinator
          .snapshot()
          .events.some(
            (event) => event.kind === 'agenda_window' && ['pending', 'running'].includes(event.state),
          )
      )
        return;
      this.options.coordinator.enqueue({
        kind: 'agenda_window',
        eventKey: 'agenda:window:' + slot,
        agendaTriggers: triggers,
      });
    });
  }
  linked(taskId: string) {
    const links = this.store
      .steps()
      .filter((step) => step.status === 'applied' && step.reference?.taskId === taskId);
    return this.store
      .goals()
      .some(
        (goal) =>
          goal.status === 'active' &&
          (goal.taskIds?.includes(taskId) || links.some((step) => step.goalId === goal.id)),
      );
  }
  capture(taskId: string, identity: string) {
    if (this.linked(taskId) && this.store.settings().enabled)
      this.options.coordinator.enqueue({ kind: 'agenda_fact', eventKey: 'agenda:fact:' + identity, taskId });
  }
  private privateTask(id: string) {
    const task = this.options.tasks.get(id);
    if (
      task.requesterId !== this.options.owner.id ||
      task.origin ||
      !task.authorization.allowedAudience.every((actor) =>
        [this.options.owner.id, this.options.agentId].includes(actor),
      )
    )
      throw new Error('议程不能改变其他主体或共享工作的承办安排。');
    return task;
  }
  facts(id: string) {
    const { tasks, execution, communication } = this.options;
    const task = this.privateTask(id);
    const assignment = task.currentAssignmentId ? tasks.assignment(task.currentAssignmentId) : undefined;
    const native = assignment && execution.executionForAssignment(assignment.id);
    const inputs = tasks.inputs(id);
    const reports = tasks
      .reportRecords(id)
      .filter(
        (record) =>
          !record.stale &&
          ['result', 'reply', 'progress', 'needs_input', 'needs_decision', 'failed'].includes(record.kind),
      );
    const dependencies = tasks.dependencies(id).map((dep) => ({
      id: dep.id,
      peerId: dep.peerId,
      required: dep.required,
      state: dep.state,
      revision: dep.resultRevision,
      supersededBy: dep.supersededByDependencyId,
      at: dep.updatedAt,
      handled:
        !!dep.resultRevision &&
        (inputs.some(
          (input) =>
            input.dependencyResult?.dependencyId === dep.id &&
            input.dependencyResult.resultRevision === dep.resultRevision &&
            input.disposition === 'handled',
        ) ||
          dep.assessments?.some(
            (item) =>
              item.source === 'owner' &&
              item.outcome === 'pass' &&
              item.resultRevision === dep.resultRevision,
          ) === true),
    }));
    const progress = [
      ...reports.map((report) => report.createdAt),
      ...inputs.flatMap((input) =>
        (input.consumptionHistory ?? [])
          .filter((fact) => fact.stage === 'covered' || fact.stage === 'read')
          .map((fact) => fact.at),
      ),
      ...dependencies.filter((dep) => dep.revision || dep.state === 'rejected').map((dep) => dep.at),
    ]
      .sort()
      .at(-1);
    return {
      id,
      title: task.title ?? task.goal,
      goal: task.goal,
      status: task.status,
      workerId: task.workerId,
      criteria: task.criteria,
      assignment: assignment && {
        id: assignment.id,
        state: assignment.state,
        nodeId: assignment.nodeId,
        harness: assignment.harness,
      },
      execution: native && { state: native.state, observedAt: native.updatedAt },
      lastProgressAt: progress ?? null,
      decisions: tasks.decisions(id).map(({ id, status, recipientId, question, response }) => ({
        id,
        status,
        recipientId,
        question,
        response,
      })),
      followups: tasks
        .followups(id)
        .map(({ id, state, dueAt, recipientId }) => ({ id, state, dueAt, recipientId })),
      dependencies,
      inputs: inputs.map((input) => ({
        id: input.id,
        delivery: input.delivery,
        disposition: input.disposition,
        lastConsumption: input.consumptionHistory?.at(-1),
      })),
      submissions: reports.flatMap((report) => {
        if (report.kind !== 'result' && report.kind !== 'reply') return [];
        const result = report.payload as Partial<import('../../kernel/tasks/types.js').TaskResult>;
        return [
          {
            id: report.id,
            replyId: result.replyId,
            assignmentId: report.assignmentId,
            at: report.createdAt,
            boundArtifactIds: result.artifacts?.map((file) => file.id) ?? [],
          },
        ];
      }),
      replies: communication()
        .submittedDeliveries(id)
        .map((reply) => ({
          replyId: reply.replyId,
          assignmentId: reply.assignmentId,
          text: reply.text,
          artifacts: reply.artifacts.map(({ id, assignmentId, name, mediaType, contentHash }) => ({
            id,
            assignmentId,
            name,
            mediaType,
            contentHash,
          })),
          publishedToWorkbench: reply.ownerVisible,
          publicationState: reply.deliveryState,
          channelReceipts: communication().replyReceipts(id, reply.assignmentId, reply.replyId),
        })),
    };
  }
  work(offset: number, limit: number) {
    const tasks = this.options.tasks.list().filter((task) => this.options.tasks.settlement(task) === 'open');
    return {
      total: tasks.length,
      offset,
      items: tasks.slice(offset, offset + limit).map((task) => ({
        id: task.id,
        title: (task.title || task.goal).slice(0, 240),
        status: task.status,
        workerId: task.workerId,
        assignmentId: task.currentAssignmentId,
      })),
    };
  }
  view(offset = 0, limit = 30, focus?: ReadonlySet<string>) {
    const goals = this.store.goals();
    if (focus?.size)
      goals.sort((first, second) => Number(focus.has(second.id)) - Number(focus.has(first.id)));
    const steps = this.store.steps();
    return {
      settings: this.store.settings(),
      total: goals.length,
      offset,
      work: this.work(offset, limit),
      goals: goals.slice(offset, offset + limit).map((goal) => {
        const history = steps.filter((step) => step.goalId === goal.id);
        return {
          ...goal,
          delivery: goalDelivery(goal),
          recentSteps: history.slice(-8).map((step) => ({ ...step, nextCheckAt: agendaCheckAt(step) })),
          pendingQuestionId: history.find((step) => openAgendaQuestion(goal, step))?.id,
          stepCount: history.length,
          linkedTaskIds: [...this.linkedTaskIds(goal, history)],
        };
      }),
    };
  }
  inbox() {
    const goals = new Map(this.store.goals().map((goal) => [goal.id, goal]));
    return this.store
      .steps()
      .filter((step) => {
        const goal = goals.get(step.goalId);
        return goal && inAgendaInbox(goal, step);
      })
      .map((step) => ({ step, goalRevision: goals.get(step.goalId)!.revision }));
  }
  markRead(id: string) {
    const step = this.store.step(id);
    const goal = step && this.store.goal(step.goalId);
    if (!step?.reference?.noticeId || !goal || (!step.readAt && !inAgendaInbox(goal, step)))
      throw new Error('Agenda notice not found in the owner inbox');
    if (!step.readAt) this.store.saveStep({ ...step, readAt: this.options.clock.now() });
    return { recorded: true };
  }
  recordInboxAvailability(stepIds: string[]) {
    for (const stepId of stepIds) {
      const step = this.store.step(stepId);
      if (!step) continue;
      const goal = this.store.goal(step.goalId);
      if (goal && inAgendaInbox(goal, step))
        this.store.saveStep({ ...step, availableAt: this.options.clock.now() });
    }
  }
  basis(goalId: string, versions: AgendaEvidence) {
    const goal = this.store.goal(goalId);
    if (goal) versions.set('goal:' + goalId, String(goal.revision));
  }
  suggest(eventId: string, idea: AgendaIdea, versions: AgendaEvidence, fingerprint: string) {
    const evidence = [...new Set(idea.evidence)]
      .sort()
      .map((ref) => ({ ref, version: versions.get(ref) ?? '' }));
    if (
      !this.store.settings().enabled ||
      !evidence.length ||
      evidence.some(
        (item) =>
          !item.version ||
          (item.ref.startsWith('goal:') &&
            String(this.store.goal(item.ref.slice(5))?.revision) !== item.version),
      )
    )
      return;
    const basis = JSON.stringify(evidence);
    const existing = this.store
      .goals()
      .filter((goal) => goal.source.proposedByRouter && JSON.stringify(goal.source.evidence) === basis);
    if (
      existing.some(
        (goal) =>
          goal.title === idea.title.trim() ||
          goal.feedback.some((entry) => entry.kind === 'reject' || entry.kind === 'cancel'),
      )
    )
      return;
    const id = 'suggestion-' + this.options.hash(JSON.stringify([idea.title.trim(), evidence]));
    if (this.store.goal(id)) return;
    this.store.put(
      id,
      { kind: 'goal', title: idea.title, success: idea.success, allowWork: false, communication: 'private' },
      undefined,
      { proposedByRouter: true, eventId, reason: idea.reason, evidence, accessFingerprint: fingerprint },
    );
  }
  private linkedTaskIds(goal: AgendaGoal, steps = this.store.steps()) {
    return new Set([
      ...(goal.taskIds ?? []),
      ...steps.flatMap((step) =>
        step.goalId === goal.id && step.status === 'applied' && step.reference?.taskId
          ? [step.reference.taskId]
          : [],
      ),
    ]);
  }

  /** Each required file needs a matching attachment on a published reply from its responsible task. */
  private deliveryCandidates(goal: AgendaGoal, linked: Task[]): AgendaDeliveredArtifact[][] {
    const service = this.options.tasks;
    const delivery = goalDelivery(goal);
    const criteria = linked.flatMap((task) =>
      service.requiredArtifacts(task).map((criterion) => ({ task, criterion })),
    );
    if (!delivery && !criteria.length) return [];
    const receipts = linked
      .filter((task) => service.settlement(task) === 'completed')
      .flatMap((task) => this.options.communication().publishedOwnerArtifacts(task.id));
    const checks = delivery
      ? (delivery.files.length ? delivery.files : [undefined]).map((name) =>
          receipts.filter((file) => matchesArtifactName(file.name, name)),
        )
      : [];
    for (const { task, criterion } of criteria) {
      // A settled failed attempt can be replaced by a completed task delivering the same named goal.
      if (
        service.settlement(task) === 'ended_without_completion' &&
        delivery &&
        (!criterion.artifactName || delivery.files.includes(criterion.artifactName))
      )
        continue;
      checks.push(
        receipts.filter(
          (file) => file.taskId === task.id && matchesArtifactName(file.name, criterion.artifactName),
        ),
      );
    }
    return checks;
  }

  async verifyCompletion(goalId: string, read: (id: string, expectedHash: string) => Promise<Uint8Array>) {
    const verified = new Map<string, string>();
    const goal = this.store.goal(goalId);
    if (!goal || goal.status !== 'active') return verified;
    const linked = [...this.linkedTaskIds(goal)].map((id) => this.privateTask(id));
    if (linked.some((task) => this.options.tasks.settlement(task) === 'open')) return verified;
    const checked = new Set<string>();
    for (const candidates of this.deliveryCandidates(goal, linked)) {
      for (const file of candidates) {
        if (!checked.has(file.artifactId)) {
          checked.add(file.artifactId);
          try {
            await read(file.artifactId, file.contentHash);
            verified.set(file.artifactId, file.contentHash);
          } catch {
            // A missing or unreadable copy cannot prove delivery; an earlier independent reply may still qualify.
          }
        }
        if (verified.get(file.artifactId) === file.contentHash) break;
      }
    }
    return verified;
  }

  apply(
    eventId: string,
    index: number,
    choice: AgendaChoice,
    versions: AgendaEvidence,
    goalRevisions: Map<string, number>,
    accessFingerprint: string,
    verifiedFiles?: ReadonlyMap<string, string>,
  ) {
    if (choice.checkAt) choice = { ...choice, checkAt: new Date(choice.checkAt).toISOString() };
    const id = 'agenda:' + eventId + ':' + index;
    if (this.store.step(id)) return;
    const goal = this.store.goal(choice.goalId);
    const now = this.options.clock.now();
    const evidenceVersions = [...new Set(choice.evidence)]
      .sort()
      .map((ref) => ({ ref, version: versions.get(ref) ?? '' }));
    const step: AgendaStep = {
      ...choice,
      id,
      eventId,
      revision: goalRevisions.get(choice.goalId) ?? 0,
      at: now,
      status: 'applied',
      evidenceVersions,
      accessFingerprint,
    };
    const reject = (reason: string) => this.store.saveStep({ ...step, status: 'superseded', reason });
    if (
      !this.store.settings().enabled ||
      !goal ||
      goal.status !== 'active' ||
      goal.revision !== step.revision ||
      (goal.resumeAt && goal.resumeAt > now)
    )
      return reject('主人已变更或暂缓这项安排。');
    if (
      evidenceVersions.some(
        (entry) =>
          !entry.version ||
          (entry.ref.startsWith('goal:') &&
            String(this.store.goal(entry.ref.slice(5))?.revision) !== entry.version) ||
          (entry.ref.startsWith('task:') && this.taskVersion(entry.ref.slice(5)) !== entry.version),
      ) ||
      (choice.checkAt && choice.checkAt <= now)
    )
      return reject('引用缺少本轮读取凭据、已发生变化，或跟进时间已过。');
    const past = this.store.steps().filter((entry) => entry.goalId === goal.id && entry.status === 'applied');
    const sameAction = (entry: AgendaStep) =>
      entry.kind === choice.kind &&
      entry.taskId === choice.taskId &&
      entry.text.trim() === choice.text.trim() &&
      (choice.kind === 'notify' || choice.kind === 'ask' || entry.expected.trim() === choice.expected.trim());
    const prior = past.find((entry) => {
      if (!sameAction(entry) || entry.revision < agendaDefinitionRevision(goal)) return false;
      const pending = agendaCheckAt(entry);
      return (
        entry.revision === goal.revision ||
        choice.kind === 'notify' ||
        choice.kind === 'ask' ||
        (!!choice.checkAt && !!pending && pending > now)
      );
    });
    if (choice.kind !== 'wait' && !evidenceVersions.length) return reject('缺少与本次安排关联的可查依据。');
    const declined = goal.feedback
      .filter((feedback) => feedback.kind === 'reject')
      .map((feedback) => feedback.stepId);
    if (past.some((entry) => declined.includes(entry.id) && sameAction(entry)))
      return reject('主人已拒绝依据相同的这项建议。');
    if (prior) {
      if (choice.checkAt) {
        if (choice.checkAt === (prior.rescheduledCheck?.checkAt ?? prior.checkAt))
          return reject('原安排及跟进时间已记录。');
        this.store.saveStep({ ...prior, rescheduledCheck: { checkAt: choice.checkAt, at: now } });
        return reject('原安排已执行，仅更新其跟进时间。');
      }
      return;
    }
    if (['start_task', 'add_input'].includes(choice.kind) && !goal.allowWork)
      return reject('主人只授权私人准备。');
    const links = this.linkedTaskIds(goal, past);
    const sourceRef = { kind: 'coordination', id, actorId: this.options.agentId, occurredAt: now };
    if (choice.kind === 'start_task') {
      if ([...links].some((id) => this.options.tasks.settlement(this.privateTask(id)) === 'open'))
        return reject('这项目标已有承办任务，可核对原任务后续办。');
      const delivery = goalDelivery(goal);
      const criteria =
        delivery &&
        (delivery.files.length ? delivery.files : [undefined]).map((artifactName, index) => ({
          id: 'agenda-file-' + index,
          kind: 'artifact' as const,
          required: true,
          artifactName,
          description: artifactName ? '向主人交付附件 ' + artifactName : '向主人交付可下载的附件',
        }));
      step.reference = { taskId: this.options.createTask(choice.text, id, sourceRef, criteria).id };
    } else if (choice.kind === 'add_input') {
      if (!choice.taskId || !links.has(choice.taskId)) return reject('输入没有关联此目标的真实工作。');
      const task = this.privateTask(choice.taskId);
      if (
        !this.options.tasks.canContinue(task) ||
        versions.get('task:' + task.id) !== this.taskVersion(task.id)
      )
        return reject('任务状态已变化或本轮尚未核对承办状态。');
      step.reference = {
        taskId: task.id,
        inputId: this.options.addInput(task.id, choice.text, id, sourceRef),
      };
    } else if (choice.kind === 'notify' || choice.kind === 'ask') {
      if (goal.communication !== 'immediate') return reject('主人选择只在私人议程或汇总中查看。');
      if (choice.kind === 'ask' && past.some((entry) => openAgendaQuestion(goal, entry)))
        return reject('已有待主人答复的原问题。');
      step.reference = { noticeId: this.options.communication().agendaNotice(id, choice.text) };
    } else if (choice.kind === 'complete') {
      const linked = [...links].map((taskId) => this.privateTask(taskId));
      if (linked.some((task) => this.options.tasks.settlement(task) === 'open'))
        return reject('仍有承办事项尚未结清。');
      const receipts = new Map<string, AgendaDeliveredArtifact>();
      for (const candidates of this.deliveryCandidates(goal, linked)) {
        const delivered = candidates.find((file) => verifiedFiles?.get(file.artifactId) === file.contentHash);
        if (!delivered) return reject('尚无对应答复已向主人交付且可下载的必交附件。');
        receipts.set(delivered.artifactId, delivered);
      }
      if (receipts.size) step.deliveredArtifacts = [...receipts.values()];
      else if (
        !evidenceVersions.some(({ ref }) =>
          ref.startsWith('task:')
            ? linked.some(
                (task) => 'task:' + task.id === ref && this.options.tasks.settlement(task) === 'completed',
              )
            : !ref.startsWith('goal:'),
        )
      )
        return reject('尚缺独立的成果依据。');
      this.store.finish(goal);
    }
    this.store.saveStep(step);
    if (step.reference?.noticeId) return step.id;
  }
  taskVersion(id: string) {
    const task = this.privateTask(id);
    const communication = this.options.communication();
    const executionState =
      task.currentAssignmentId &&
      this.options.execution.executionForAssignment(task.currentAssignmentId)?.state;
    const publications = communication
      .submittedDeliveries(id)
      .map((reply) => [
        reply.assignmentId,
        reply.replyId,
        reply.ownerVisible,
        reply.deliveryState,
        communication.replyReceipts(id, reply.assignmentId, reply.replyId),
      ]);
    return this.options.hash(
      JSON.stringify([this.options.tasks.coordinationBasis(task), executionState, publications]),
    );
  }
}
