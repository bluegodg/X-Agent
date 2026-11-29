import type { Clock, IdGenerator, Repository, UnitOfWork } from '../shared/ports.js';
import type { FeedbackSignal, FeedbackSink } from '../shared/feedback.js';
import type { FeedbackDeliveryReceipt, FeedbackIncident, FeedbackNotice } from './types.js';
export * from './types.js';

export interface FeedbackOptions {
  incidents: Repository<FeedbackIncident>;
  notices: Repository<FeedbackNotice>;
  clock: Clock;
  ids: IdGenerator;
  uow: UnitOfWork;
  /** Must enqueue its delivery intent synchronously in the same UnitOfWork. */
  onNotice?(notice: FeedbackNotice): void;
}

function publicExplanation(signal: FeedbackSignal): FeedbackSignal {
  return {
    key: signal.key,
    source: signal.source,
    code: signal.code,
    state: signal.state,
    severity: signal.severity,
    message: signal.message,
    impact: signal.impact,
    next: signal.next,
    requiresAction: signal.requiresAction ?? false,
    audience: signal.audience ?? 'owner',
    taskId: signal.taskId,
    informationId: signal.informationId,
    operationId: signal.operationId,
    assignmentId: signal.assignmentId,
    nodeId: signal.nodeId,
    peerId: signal.peerId,
  };
}
const receiptKey = (receipt: FeedbackDeliveryReceipt) =>
  JSON.stringify({
    id: receipt.id,
    recipientId: receipt.recipientId,
    state: receipt.state,
    messageId: receipt.messageId,
    channelId: receipt.channelId,
    at: receipt.at,
    code: receipt.code,
  });

/** Durable public explanations only. Source modules retain Task and execution ownership. */
export class FeedbackService implements FeedbackSink {
  constructor(private readonly options: FeedbackOptions) {}

  incident(key: string): FeedbackIncident | undefined {
    return this.options.incidents.list().find((entry) => entry.key === key);
  }
  current(key: string): FeedbackSignal['state'] | undefined {
    return this.incident(key)?.state;
  }
  notice(id: string): FeedbackNotice {
    const notice = this.options.notices.get(id);
    if (!notice) throw new Error('Feedback notice is unavailable');
    return notice;
  }
  snapshot(): { incidents: FeedbackIncident[]; notices: FeedbackNotice[] } {
    return { incidents: this.options.incidents.list(), notices: this.options.notices.list() };
  }

  report(signal: FeedbackSignal): FeedbackIncident | undefined {
    for (const value of [signal.key, signal.source, signal.code, signal.message, signal.impact, signal.next])
      if (typeof value !== 'string' || !value.trim())
        throw new Error('Feedback needs a stable identity and a public explanation');
    if (
      !['waiting', 'retrying', 'failed', 'degraded', 'resolved', 'info'].includes(signal.state) ||
      !['info', 'warning', 'error'].includes(signal.severity) ||
      (signal.audience !== undefined && !['owner', 'requester', 'both'].includes(signal.audience))
    )
      throw new Error('Invalid feedback state, severity or audience');
    const o = this.options;
    return o.uow.run(() => {
      const previous = this.incident(signal.key);
      if (signal.state === 'resolved' && (!previous || previous.state === 'resolved')) return previous;
      const current = publicExplanation({
        ...signal,
        taskId: signal.taskId ?? previous?.taskId,
        informationId: signal.informationId ?? previous?.informationId,
        operationId: signal.operationId ?? previous?.operationId,
        assignmentId: signal.assignmentId ?? previous?.assignmentId,
        nodeId: signal.nodeId ?? previous?.nodeId,
        peerId: signal.peerId ?? previous?.peerId,
      });
      const now = o.clock.now();
      const reopened = previous?.state === 'resolved';
      const changed =
        !previous || reopened || JSON.stringify(publicExplanation(previous)) !== JSON.stringify(current);
      const episode = previous ? previous.episode + (reopened ? 1 : 0) : 1;
      let incident: FeedbackIncident = {
        ...current,
        id: previous?.id ?? o.ids.next(),
        episode,
        occurrences: (previous?.occurrences ?? 0) + 1,
        episodeOccurrences: reopened ? 1 : (previous?.episodeOccurrences ?? 0) + 1,
        firstSeenAt: previous?.firstSeenAt ?? now,
        episodeStartedAt: !previous || reopened ? now : previous.episodeStartedAt,
        lastSeenAt: now,
        changedAt: changed ? now : previous!.changedAt,
        resolvedAt: signal.state === 'resolved' ? now : undefined,
        latestNoticeId: previous?.latestNoticeId,
      };
      if (changed) {
        const notice: FeedbackNotice = {
          ...current,
          id: o.ids.next(),
          incidentId: incident.id,
          episode,
          createdAt: now,
          deliveries: [],
        };
        incident = { ...incident, latestNoticeId: notice.id };
        o.incidents.save(incident);
        o.notices.save(notice);
        o.onNotice?.(notice);
      } else o.incidents.save(incident);
      return incident;
    });
  }

  resolve(key: string, message?: string): FeedbackIncident | undefined {
    const current = this.incident(key);
    if (!current || current.state === 'resolved') return current;
    return this.report({
      ...publicExplanation(current),
      state: 'resolved',
      severity: 'info',
      message: message?.trim() || '此前报告的异常已恢复。',
      impact: '这条异常记录已解除，任务仍按自身状态继续。',
      next: '可继续查看原任务或消息的处理进展。',
      requiresAction: false,
    });
  }

  acknowledge(id: string): FeedbackNotice {
    return this.options.uow.run(() => {
      const current = this.notice(id);
      if (current.readAt) return current;
      const next = { ...current, readAt: this.options.clock.now() };
      this.options.notices.save(next);
      return next;
    });
  }

  recordDelivery(noticeId: string, receipt: FeedbackDeliveryReceipt): FeedbackNotice {
    if (
      !receipt.id?.trim() ||
      !receipt.recipientId?.trim() ||
      !['queued', 'delivered', 'blocked'].includes(receipt.state) ||
      !Number.isFinite(Date.parse(receipt.at))
    )
      throw new Error('Invalid feedback delivery fact');
    return this.options.uow.run(() => {
      const current = this.notice(noticeId);
      const prior = current.deliveries.find((entry) => entry.id === receipt.id);
      if (prior) {
        if (receiptKey(prior) !== receiptKey(receipt))
          throw new Error('Feedback receipt identity conflicts with its recorded fact');
        return current;
      }
      const next = { ...current, deliveries: [...current.deliveries, { ...receipt }] };
      this.options.notices.save(next);
      return next;
    });
  }
}
