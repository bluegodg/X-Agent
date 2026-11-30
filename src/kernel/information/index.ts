import type { Clock, IdGenerator, Principal, Repository, UnitOfWork } from '../shared/ports.js';
import { canAcceptWorkInput } from '../tasks/index.js';
import { resolveInputDelivery, type InputDeliveryIntent } from '../shared/input-delivery.js';
import type {
  Information,
  InformationInput,
  InformationRoute,
  Subscription,
  TaskSummary,
  Thread,
  Clarification,
  InformationRouting,
} from './types.js';
export * from './types.js';
export class TaskReferenceUnavailableError extends Error {
  constructor() {
    super('Explicit task reference is unavailable to this principal');
    this.name = 'TaskReferenceUnavailableError';
  }
}
/** Bound one information item's automatic ownership search, not a Task's conversation length. */
export const MAX_AUTOMATIC_FULL_HANDBACKS = 3;
const deliveryKey = (intent: InputDeliveryIntent | undefined) =>
  intent &&
  JSON.stringify({
    timing: intent.timing,
    wake: intent.wake,
    reason: intent.reason,
    source: intent.source,
    selection: intent.selection,
  });

export interface TaskSummaryReader {
  get(id: string): TaskSummary | undefined;
  list(): TaskSummary[];
}
export interface ReferenceDeliveryPolicyCheck {
  subscriptionId: string;
  taskId: string;
  valid: boolean;
}
export class InformationService {
  private readonly routing: Repository<InformationRouting>;
  constructor(
    private readonly options: {
      information: Repository<Information>;
      threads: Repository<Thread>;
      subscriptions: Repository<Subscription>;
      clarifications?: Repository<Clarification>;
      routing?: Repository<InformationRouting>;
      tasks: TaskSummaryReader;
      uow: UnitOfWork;
      clock: Clock;
      ids: IdGenerator;
      ownerId: string;
    },
  ) {
    // Unit fixtures may use an in-memory repository; the runtime supplies durable storage.
    const records = new Map<string, InformationRouting>();
    this.routing = options.routing ?? {
      get: (id) => records.get(id),
      list: () => [...records.values()],
      save: (value) => {
        records.set(value.id, value);
      },
      delete: (id) => {
        records.delete(id);
      },
    };
  }
  receive(input: InformationInput): { information: Information; duplicate: boolean } {
    if (!input.principal.verified || !input.sourceId.trim() || !input.text.trim())
      throw new Error('Information requires verified origin, source and text');
    return this.options.uow.run(() => {
      const prior = this.options.information
        .list()
        .find((message) => message.actorId === input.principal.id && message.sourceId === input.sourceId);
      const at = this.options.clock.now();
      const location = input.location ?? {
        kind: 'direct' as const,
        id: input.principal.id,
        audienceIds: [input.principal.id],
        targetIds: [],
      };
      if (prior) {
        const normalized = (values: string[] | undefined) =>
          JSON.stringify([...new Set(values ?? [])].sort());
        if (
          prior.text !== input.text ||
          prior.originalThreadRef !== input.threadId ||
          prior.kind !== (input.observation ? 'observation' : 'message') ||
          prior.calendarOrigin?.informationId !== input.calendarOrigin?.informationId ||
          prior.calendarOrigin?.occurrenceAt !== input.calendarOrigin?.occurrenceAt ||
          prior.calendarOrigin?.timeZone !== input.calendarOrigin?.timeZone ||
          prior.watchOrigin?.watchId !== input.watchOrigin?.watchId ||
          prior.watchOrigin?.generation !== input.watchOrigin?.generation ||
          prior.taskRef !== input.taskRef ||
          prior.replyTo !== input.replyTo ||
          prior.followup !== (input.followup ?? false) ||
          prior.clarificationRef !== input.clarificationRef ||
          deliveryKey(prior.deliveryIntent) !== deliveryKey(input.deliveryIntent) ||
          prior.location.kind !== location.kind ||
          prior.location.id !== location.id ||
          prior.location.topicId !== location.topicId ||
          normalized(prior.location.audienceIds) !== normalized(location.audienceIds) ||
          normalized(prior.location.targetIds) !== normalized(location.targetIds) ||
          normalized(prior.correlationIds) !== normalized(input.correlationIds) ||
          normalized(prior.resourceRefs) !== normalized(input.resourceRefs) ||
          (input.sourceRef && JSON.stringify(prior.sourceRef) !== JSON.stringify(input.sourceRef))
        )
          throw new Error('Source identity reused with different information');
        return { information: prior, duplicate: true };
      }
      const key = JSON.stringify([
        location.kind,
        location.id,
        location.topicId ?? '',
        input.threadId ?? input.sourceId,
      ]);
      let thread = this.options.threads.list().find((thread) => thread.key === key);
      if (!thread)
        thread = {
          id: this.options.ids.next(),
          key,
          participants: [input.principal.id],
          createdAt: at,
          updatedAt: at,
        };
      else
        thread = {
          ...thread,
          participants: [...new Set([...thread.participants, input.principal.id])],
          updatedAt: at,
        };
      this.options.threads.save(thread);
      const information: Information = {
        ...(input.watchOrigin && { watchOrigin:input.watchOrigin }),
        id: this.options.ids.next(),
        actorId: input.principal.id,
        principal: input.principal,
        sourceId: input.sourceId,
        sourceRef: input.sourceRef ?? {
          id: input.sourceId,
          actorId: input.principal.id,
          occurredAt: at,
          kind: input.observation ? 'observation' : 'message',
        },
        threadId: thread.id,
        originalThreadRef: input.threadId,
        text: input.text,
        kind: input.observation ? 'observation' : 'message',
        ...(input.calendarOrigin && { calendarOrigin: input.calendarOrigin }),
        location,
        taskRef: input.taskRef,
        replyTo: input.replyTo,
        correlationIds: input.correlationIds ?? [],
        followup: input.followup ?? false,
        resourceRefs: input.resourceRefs ?? [],
        clarificationRef: input.clarificationRef,
        ...(input.deliveryIntent ? { deliveryIntent: { ...input.deliveryIntent } } : {}),
        status: 'received',
        routeRevision: 1,
        createdAt: at,
      };
      this.options.information.save(information);
      return { information, duplicate: false };
    });
  }
  route(informationId: string): InformationRoute {
    const information = this.get(informationId);
    const excluded = new Set(information.excludedTaskIds ?? []);
    const permitted = (task: TaskSummary) =>
      this.canSupply(information.principal, task) && canAcceptWorkInput(task) && !excluded.has(task.id);
    const strong = new Set<string>();
    let ambiguousReply = false;
    if (information.taskRef) {
      const task = this.options.tasks.get(information.taskRef);
      if (!task || !this.canSupply(information.principal, task)) throw new TaskReferenceUnavailableError();
      // A valid reference to stopped work remains context for R, never a resume command.
      if (permitted(task)) strong.add(task.id);
    }
    if (information.replyTo) {
      const byId = this.options.information.get(information.replyTo);
      const originals = byId
        ? [byId]
        : this.options.information
            .list()
            .filter(
              (message) =>
                message.sourceId === information.replyTo &&
                message.location.kind === information.location.kind &&
                message.location.id === information.location.id &&
                message.location.topicId === information.location.topicId,
            );
      ambiguousReply = originals.length > 1;
      for (const original of originals)
        if (original.taskId) {
          const task = this.options.tasks.get(original.taskId);
          if (task && permitted(task)) strong.add(task.id);
        }
    }
    const explicitWorkReference = strong.size > 0;
    for (const subscription of this.options.subscriptions
      .list()
      .filter((subscription) => subscription.active && subscription.role !== 'reference')) {
      // Generic correlation is context, never a substitute for a verified work reference.
      const matching = !subscription.correlationId && subscription.threadId === information.threadId;
      const task = this.options.tasks.get(subscription.taskId);
      if (matching && task && permitted(task)) strong.add(task.id);
    }
    const strongTasks = [...strong].flatMap((taskId) => {
      const task = this.options.tasks.get(taskId);
      return task ? [task] : [];
    });
    if (strongTasks.length === 1 && !ambiguousReply)
      return {
        kind: 'attach',
        taskId: strongTasks[0]!.id,
        ...(explicitWorkReference && { explicitWorkReference: true }),
        candidates: strongTasks,
        reason: 'Unambiguous authorized reference or subscription',
      };
    const correlatedTasks = this.options.subscriptions.list().flatMap((subscription) => {
      if (
        !subscription.active ||
        subscription.principalId !== information.actorId ||
        !subscription.correlationId ||
        !information.correlationIds.includes(subscription.correlationId)
      )
        return [];
      const task = this.options.tasks.get(subscription.taskId);
      return task && permitted(task) ? [task] : [];
    });
    const candidates = strongTasks.length
      ? strongTasks
      : [
          ...new Map(
            [
              ...correlatedTasks,
              ...this.options.tasks
                .list()
                .filter(
                  (task) =>
                    task.threadId === (information.contextThreadId ?? information.threadId) &&
                    permitted(task),
                ),
            ].map((task) => [task.id, task]),
          ).values(),
        ];
    return {
      kind: 'decide',
      candidates,
      reason:
        strongTasks.length > 1
          ? 'Multiple references require judgment'
          : 'Thread is context, not proof of a task match',
    };
  }
  bind(
    informationId: string,
    taskId: string,
    options: {
      reason?: string;
      subscribe?: boolean;
      inputId?: string;
      deliveryIntent?: InputDeliveryIntent;
    } = {},
  ): Information {
    return this.options.uow.run(() => {
      const info = this.get(informationId);
      const task = this.options.tasks.get(taskId);
      if (!task || !this.canSupply(info.principal, task)) throw new Error('Task binding is not authorized');
      if (!canAcceptWorkInput(task))
        throw new Error('Task cannot accept new work while cancellation is pending or complete');
      if (info.excludedTaskIds?.includes(taskId))
        throw new Error('This Task already handed this information back');
      if (info.taskId && info.taskId !== taskId)
        throw new Error('Information is already bound to another task');
      const bound = { ...info, status: 'bound' as const, taskId };
      this.options.information.save(bound);
      const revision = info.routeRevision ?? 1;
      const deliveryIntent = resolveInputDelivery('work', options.deliveryIntent ?? info.deliveryIntent);
      const routeId = `route:${info.id}:work:${revision}`;
      const existingRoute = this.routing.get(routeId);
      if (existingRoute && existingRoute.taskId !== taskId)
        throw new Error('Routing revision already belongs to another Task');
      if (!existingRoute)
        this.routing.save({
          id: routeId,
          informationId,
          taskId,
          role: 'work',
          revision,
          state: 'active',
          reason: options.reason ?? 'Authorized work assignment',
          createdAt: this.options.clock.now(),
          ...(options.inputId ? { inputId: options.inputId } : {}),
          deliveryIntent,
        });
      if (
        options.subscribe === false ||
        ((info.excludedTaskIds?.length ?? 0) > 0 && options.subscribe !== true)
      )
        return bound;
      for (const selector of [
        { threadId: info.threadId },
        ...info.correlationIds.map((correlationId) => ({ correlationId })),
      ]) {
        const existing = this.options.subscriptions
          .list()
          .find(
            (subscription) =>
              subscription.taskId === taskId &&
              subscription.principalId === info.actorId &&
              subscription.threadId === ('threadId' in selector ? selector.threadId : undefined) &&
              subscription.correlationId ===
                ('correlationId' in selector ? selector.correlationId : undefined),
          );
        if (existing && (existing.role === 'reference' || !existing.active))
          this.options.subscriptions.save({
            ...existing,
            role: 'work',
            active: true,
            deliveryIntent: undefined,
          });
        else if (!existing)
          this.options.subscriptions.save({
            id: this.options.ids.next(),
            taskId,
            principalId: info.actorId,
            ...selector,
            active: true,
            role: 'work',
            createdAt: this.options.clock.now(),
          });
      }
      return bound;
    });
  }
  routingHistory(informationId?: string): InformationRouting[] {
    return this.routing.list().filter((route) => !informationId || route.informationId === informationId);
  }
  /** Associate a verified control/report fact with history, without assigning work or subscribing its Thread. */
  associateTaskFact(informationId: string, taskId: string, reason: string): Information {
    return this.options.uow.run(() => {
      const info = this.get(informationId);
      if (info.taskId && info.taskId !== taskId)
        throw new Error('Information is already associated with another task');
      this.addReference(informationId, taskId, reason);
      // The reference route holds this association. taskId is reserved for work ownership.
      const associated = { ...info, status: 'reference' as const };
      this.options.information.save(associated);
      return associated;
    });
  }
  markHandled(informationId: string, taskId: string, revision: number): void {
    const route = this.routing.get(`route:${informationId}:work:${revision}`);
    if (route?.taskId === taskId && route.state === 'active')
      this.routing.save({ ...route, state: 'handled', endedAt: this.options.clock.now() });
  }
  markReferenceOnly(informationId: string): void {
    const info = this.get(informationId);
    if (info.status === 'received') this.options.information.save({ ...info, status: 'reference' });
  }
  requeue(informationId: string): Information {
    return this.options.uow.run(() => {
      const info = this.get(informationId);
      if (info.status !== 'deferred') throw new Error('Only deferred information may be retried');
      const retried = {
        ...info,
        status: 'received' as const,
        routeRevision: (info.routeRevision ?? 1) + 1,
        consecutiveFullHandbacks: 0,
      };
      this.options.information.save(retried);
      return retried;
    });
  }
  handoffLimitReached(informationId: string): boolean {
    return this.fullHandbacks(this.get(informationId)) >= MAX_AUTOMATIC_FULL_HANDBACKS;
  }
  private fullHandbacks(info: Information): number {
    // Earlier durable versions have only routing history. Explicit retry sets zero,
    // so retained pre-retry history is never mistaken for a fresh exhausted budget.
    return (
      info.consecutiveFullHandbacks ??
      this.routingHistory(info.id).filter(
        (route) => route.role === 'work' && route.state === 'returned' && !route.handback?.remainderText,
      ).length
    );
  }
  referenceTargets(informationId: string): TaskSummary[] {
    return this.referenceDeliveries(informationId).map((target) => target.task);
  }
  referenceDeliveries(
    informationId: string,
    onPolicyCheck?: (check: ReferenceDeliveryPolicyCheck) => void,
  ): Array<{ task: TaskSummary; deliveryIntent: InputDeliveryIntent }> {
    const info = this.get(informationId);
    const targets = new Map<string, Subscription>();
    for (const subscription of this.options.subscriptions.list())
      if (
        subscription.active &&
        subscription.role === 'reference' &&
        subscription.threadId === info.threadId
      ) {
        const prior = targets.get(subscription.taskId);
        // An explicit source-matching policy takes precedence over a generic/default subscription.
        if (
          !prior ||
          (subscription.principalId === info.actorId && prior.principalId !== info.actorId) ||
          ((subscription.principalId === info.actorId) === (prior.principalId === info.actorId) &&
            !prior.deliveryIntent &&
            subscription.deliveryIntent)
        )
          targets.set(subscription.taskId, subscription);
      }
    return [...targets].flatMap(([id, subscription]) => {
      const task = this.options.tasks.get(id);
      if (!task || !this.canSupply(info.principal, task)) return [];
      let deliveryIntent: InputDeliveryIntent;
      try {
        deliveryIntent = resolveInputDelivery('reference', subscription.deliveryIntent);
      } catch {
        // Only an actual fanout caller opts into diagnostics; read-only queries remain side-effect free.
        onPolicyCheck?.({ subscriptionId: subscription.id, taskId: task.id, valid: false });
        return [];
      } // An invalid reference policy never obstructs primary ownership.
      onPolicyCheck?.({ subscriptionId: subscription.id, taskId: task.id, valid: true });
      return [{ task, deliveryIntent }];
    });
  }
  addReference(
    informationId: string,
    taskId: string,
    reason: string,
    subscribe = false,
    intent?: InputDeliveryIntent,
  ): InformationRouting {
    return this.options.uow.run(() => {
      const info = this.get(informationId);
      const task = this.options.tasks.get(taskId);
      if (!task || !this.canSupply(info.principal, task))
        throw new Error('Reference delivery is not authorized');
      const id = `route:${info.id}:reference:${taskId}`;
      const prior = this.routing.get(id);
      if (subscribe) {
        const subscriptionId = `reference:${taskId}:${info.actorId}:${info.threadId}`;
        const existing = this.options.subscriptions.get(subscriptionId);
        const work = this.options.subscriptions
          .list()
          .some(
            (subscription) =>
              subscription.active &&
              subscription.role !== 'reference' &&
              subscription.taskId === taskId &&
              subscription.threadId === info.threadId,
          );
        if (!work)
          this.options.subscriptions.save({
            ...(existing ?? { id: subscriptionId, createdAt: this.options.clock.now() }),
            taskId,
            principalId: info.actorId,
            threadId: info.threadId,
            role: 'reference',
            active: true,
            ...(intent ? { deliveryIntent: resolveInputDelivery('reference', intent) } : {}),
          });
      }
      if (prior) return prior;
      const record: InformationRouting = {
        id,
        informationId,
        taskId,
        role: 'reference',
        revision: info.routeRevision ?? 1,
        state: 'active',
        reason,
        deliveryIntent: resolveInputDelivery('reference', intent),
        createdAt: this.options.clock.now(),
      };
      this.routing.save(record);
      return record;
    });
  }
  release(
    informationId: string,
    input: {
      taskId: string;
      routeRevision: number;
      reason: string;
      assignmentId: string;
      epoch: number;
    },
  ): Information {
    return this.options.uow.run(() => {
      const info = this.get(informationId);
      const id = `route:${info.id}:work:${input.routeRevision}`;
      const previous = this.routing.get(id);
      if (previous?.state === 'returned') {
        if (previous.taskId !== input.taskId || previous.handback?.reason !== input.reason)
          throw new Error('Conflicting handback');
        return info;
      }
      if (info.taskId !== input.taskId || (info.routeRevision ?? 1) !== input.routeRevision)
        throw new Error('Stale input ownership');
      const now = this.options.clock.now();
      const consecutiveFullHandbacks = this.fullHandbacks(info) + 1;
      this.routing.save({
        ...(previous ?? {
          id,
          informationId,
          taskId: input.taskId,
          role: 'work' as const,
          revision: input.routeRevision,
          reason: 'Historical assignment',
          createdAt: info.createdAt,
        }),
        state: 'returned',
        endedAt: now,
        handback: {
          reason: input.reason,
          assignmentId: input.assignmentId,
          epoch: input.epoch,
        },
      });
      const updated: Information = {
        ...info,
        status: consecutiveFullHandbacks >= MAX_AUTOMATIC_FULL_HANDBACKS ? 'deferred' : 'received',
        taskId: undefined,
        routeRevision: input.routeRevision + 1,
        excludedTaskIds: [...new Set([...(info.excludedTaskIds ?? []), input.taskId])],
        consecutiveFullHandbacks,
        decisionReason: input.reason,
      };
      this.options.information.save(updated);
      return updated;
    });
  }
  deriveRemainder(informationId: string, taskId: string, inputId: string, text: string): Information {
    return this.options.uow.run(() => {
      const original = this.get(informationId);
      const remainder = text.trim();
      if (!remainder || remainder === original.text.trim() || !original.text.includes(remainder))
        throw new Error('Partial handback must quote an unprocessed part of the original information');
      const prior = this.list().find(
        (info) => info.parentInformationId === informationId && info.parentInputId === inputId,
      );
      if (prior) {
        if (prior.text !== remainder) throw new Error('Conflicting partial handback');
        return prior;
      }
      const derived: Information = {
        ...original,
        id: this.options.ids.next(),
        sourceId: `${original.sourceId}:remainder:${inputId}`,
        text: remainder,
        taskId: undefined,
        taskRef: undefined,
        replyTo: undefined,
        clarificationRef: undefined,
        correlationIds: [],
        status: 'received',
        parentInformationId: informationId,
        parentTaskId: taskId,
        parentInputId: inputId,
        routeRevision: 1,
        consecutiveFullHandbacks: 0,
        excludedTaskIds: [...new Set([...(original.excludedTaskIds ?? []), taskId])],
        decisionReason: 'Unprocessed part returned by the original Worker',
        createdAt: this.options.clock.now(),
      };
      this.options.information.save(derived);
      return derived;
    });
  }
  recordConversationReply(informationId: string, reason: string, text: string, agendaGoalId?: string): Information {
    const info = this.get(informationId);
    const owner = info.principal.kind === 'owner' && info.actorId === this.options.ownerId && info.location.kind === 'direct';
    const contact = info.principal.kind === 'human' && info.actorId !== this.options.ownerId &&
      (info.location.kind === 'direct' || info.location.kind === 'group');
    const calendar = owner && info.kind === 'observation' && info.sourceRef.kind === 'calendar-occurrence' && !!info.calendarOrigin;
    const original = info.sourceRef.id === info.sourceId && (calendar || info.sourceRef.kind === 'authenticated-communication' ||
      (owner && info.sourceRef.kind === 'message' && info.sourceRef.actorId === this.options.ownerId));
    if (info.status !== 'received' || (!calendar && info.kind !== 'message') || !info.principal.verified || info.principal.id !== info.actorId ||
        (!owner && !contact) || !original || !text.trim())
      throw new Error('A conversation reply requires a pending message from its verified human author and a reply body');
    const updated: Information = {
      ...info, status: owner ? 'answered' : 'reply_queued', replyText: text, decisionReason: reason, answeredAt: this.options.clock.now(),
      ...(owner && agendaGoalId && { replyAgendaGoalId: agendaGoalId }),
    };
    this.options.information.save(updated);
    return updated;
  }
  recordDisposition(
    informationId: string,
    action: 'ignore' | 'stale_observation' | 'defer' | 'clarify' | 'resource',
    reason: string,
  ): Information {
    const info = this.get(informationId);
    const updated = {
      ...info,
      status:
        action === 'resource' ? ('resource' as const) : action === 'ignore' || action === 'stale_observation'
          ? ('ignored' as const)
          : action === 'defer'
            ? ('deferred' as const)
            : ('clarify' as const),
      decisionReason: reason,
      ...(action === 'stale_observation' && { observationInvalidated: true as const }),
    };
    this.options.information.save(updated);
    return updated;
  }
  find(id: string): Information | undefined {
    return this.options.information.get(id);
  }
  get(id: string): Information {
    const info = this.find(id);
    if (!info) throw new Error('Information not found');
    return info;
  }
  list(): Information[] {
    return this.options.information.list();
  }
  previousMessage(info: Information): Information | undefined {
    const messages = this.list().filter(item =>
      item.threadId === info.threadId && item.kind === 'message' && item.actorId === info.actorId && !item.parentInformationId
    );
    const position = messages.findIndex(item => item.id === info.id);
    return position > 0 ? messages[position - 1] : undefined;
  }
  listSubscriptions(): Subscription[] {
    return this.options.subscriptions.list();
  }
  listClarifications(): Clarification[] {
    return this.options.clarifications?.list() ?? [];
  }
  getClarification(id: string): Clarification {
    const record = this.options.clarifications?.get(id);
    if (!record) throw new Error('Clarification not found');
    return record;
  }
  requestClarification(informationId: string, question: string): Clarification {
    if (!question.trim()) throw new Error('Clarification question is empty');
    const records = this.options.clarifications;
    if (!records) throw new Error('Clarification repository is not configured');
    return this.options.uow.run(() => {
      const info = this.get(informationId);
      const existing = records.list().find((c) => c.informationId === informationId && c.state === 'pending');
      if (existing) return existing;
      const record: Clarification = {
        id: this.options.ids.next(),
        informationId,
        requesterId: info.actorId,
        question,
        state: 'pending',
        createdAt: this.options.clock.now(),
      };
      records.save(record);
      this.recordDisposition(informationId, 'clarify', question);
      return record;
    });
  }
  resolveClarification(id: string, responseInformationId: string): Clarification {
    return this.options.uow.run(() => {
      const record = this.getClarification(id);
      const response = this.get(responseInformationId);
      const original = this.get(record.informationId);
      if (
        response.principal.id !== record.requesterId ||
        !response.principal.verified ||
        response.clarificationRef !== id
      )
        throw new Error('Clarification reply identity is not authorized');
      if (record.state === 'resolved') {
        if (record.responseInformationId !== responseInformationId)
          throw new Error('Clarification has already been answered');
        return record;
      }
      const resolved = {
        ...record,
        state: 'resolved' as const,
        responseInformationId,
        resolvedAt: this.options.clock.now(),
      };
      this.options.clarifications!.save(resolved);
      this.options.information.save({
        ...response,
        contextThreadId: original.contextThreadId ?? original.threadId,
      });
      return resolved;
    });
  }
  clarificationContext(
    informationId: string,
    seen = new Set<string>(),
  ): { information: Information; original?: Information; originals?: Information[] } {
    if (seen.has(informationId)) throw new Error('Clarification context contains a cycle');
    seen.add(informationId);
    const information = this.get(informationId);
    if (!information.clarificationRef) return { information };
    const record = this.getClarification(information.clarificationRef);
    if (record.state !== 'resolved' || record.responseInformationId !== information.id)
      throw new Error('Clarification reply is not current');
    const original = this.get(record.informationId);
    const prior = this.clarificationContext(original.id, seen);
    return {
      information: {
        ...information,
        text: `Original request:\n${prior.information.text}\nClarification question:\n${record.question}\nReply:\n${information.text}`,
      },
      original,
      originals: [...(prior.originals ?? []), original],
    };
  }
  canReference(principal: Principal, taskId: string): boolean {
    const task = this.options.tasks.get(taskId);
    return !!task && this.canSupply(principal, task);
  }
  private canSupply(principal: Principal, task: TaskSummary): boolean {
    return (
      principal.verified &&
      (principal.id === this.options.ownerId ||
        principal.id === task.requesterId ||
        task.allowedInputPeers.includes(principal.id))
    );
  }
}
