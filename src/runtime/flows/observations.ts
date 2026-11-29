import { createHash } from 'node:crypto';
import type { ContextReader } from '../../kernel/decision/index.js';
import type { AuthorizationScope, Entity, Repository, Clock, UnitOfWork } from '../../kernel/shared/ports.js';
import type { InformationFlow } from './information.js';
import type { FeedbackSink } from '../../kernel/shared/feedback.js';
import { describeCalendarSchedule, type CalendarSchedule } from '../../kernel/shared/calendar.js';
import { calendarWindow } from './calendar.js';

interface WatchBase extends Entity {
  instruction: string;
  enabled: boolean;
  nextAt: string;
  sequence: number;
}
interface IntervalWatch extends WatchBase {
  kind: 'files' | 'http' | 'timer';
  resource: string;
  intervalMs: number;
  fingerprint?: string;
}
export interface CalendarWatch extends WatchBase {
  kind: 'calendar';
  sourceInformationId: string;
  schedule: CalendarSchedule;
  retryAt?: string;
}
export type Watch = IntervalWatch | CalendarWatch;

export class ObservationFlow {
  constructor(
    private options: {
      watches: Repository<Watch>;
      context: ContextReader;
      information: Pick<InformationFlow, 'receive'>;
      clock: Clock;
      ownerId: string;
      agentId: string;
      authorization: () => AuthorizationScope;
      uow: UnitOfWork;
      feedback?: FeedbackSink;
      onCalendarDue(watch: CalendarWatch, occurrenceAt: string): 'submitted' | 'revoked';
    },
  ) {}
  register(input: Omit<IntervalWatch, 'nextAt' | 'sequence' | 'fingerprint' | 'revision'>): IntervalWatch {
    if (input.intervalMs < 1000 || input.intervalMs > 31_536_000_000 || !input.instruction.trim())
      throw new Error('Observation requires a bounded interval and an instruction');
    const old = this.options.watches.get(input.id);
    if (old?.kind === 'calendar') throw new Error('An interval rule cannot replace a calendar schedule');
    const watch = {
      ...input,
      nextAt: this.options.clock.now(),
      sequence: old?.sequence ?? 0,
      revision: (old?.revision ?? 0) + 1,
    };
    this.options.watches.save(watch);
    return watch;
  }
  registerCalendar(input: { sourceInformationId: string; schedule: CalendarSchedule; instruction: string }): CalendarWatch {
    const o = this.options;
    const id = 'calendar:' + input.sourceInformationId;
    if (!input.sourceInformationId || !input.instruction.trim()) throw new Error('Missing calendar source or instruction');
    return o.uow.run(() => {
      const existing = o.watches.get(id);
      if (existing?.kind === 'calendar') return existing;
      if (existing) throw new Error('Calendar schedule identifier is already occupied');
      const watch: CalendarWatch = {
        id, kind: 'calendar', ...input, nextAt: calendarWindow(input.schedule, o.clock.now()).next,
        sequence: 0, revision: 1, enabled: true,
      };
      o.watches.save(watch);
      return watch;
    });
  }
  setEnabled(id: string, enabled: boolean): Watch {
    const o = this.options;
    return o.uow.run(() => {
      const watch = o.watches.get(id);
      if (!watch) throw new Error('Observation not found');
      if (enabled === watch.enabled) return watch;
      const now = o.clock.now();
      const updated = { ...watch, enabled, revision: (watch.revision ?? 0) + 1 };
      if (updated.kind === 'calendar') delete updated.retryAt;
      if (enabled) updated.nextAt = watch.kind === 'calendar' ? calendarWindow(watch.schedule, now).next : now;
      o.watches.save(updated);
      return updated;
    });
  }
  list() {
    return this.options.watches.list().map(watch => watch.kind === 'calendar'
      ? { ...watch, scheduleDescription: describeCalendarSchedule(watch.schedule) } : watch);
  }
  async poll() {
    const o = this.options;
    for (const { id } of o.watches.list().filter((watch) => watch.enabled && watch.nextAt <= o.clock.now())) {
      const watch = o.watches.get(id);
      const at = o.clock.now();
      if (!watch?.enabled || watch.nextAt > at) continue;
      if (watch.kind === 'calendar') {
        if (!watch.retryAt || watch.retryAt <= at) this.fireCalendar(watch, at);
        continue;
      }
      let observations: string | undefined;
      try {
        observations =
          watch.kind === 'timer'
            ? `Scheduled observation at ${at}`
            : watch.kind === 'http'
              ? JSON.stringify(await o.context.read(watch.resource, o.authorization()))
              : JSON.stringify(
                  (await o.context.query(watch.resource, o.authorization())).map((d) => ({
                    id: d.id,
                    text: d.text,
                    sourceRef: d.sourceRef,
                  })),
                );
      } catch {
        observations = undefined;
      }
      o.uow.run(() => {
        const current = o.watches.get(id);
        if (!current?.enabled || current.kind === 'calendar' || current.revision !== watch.revision) return;
        const next = {
          ...current,
          revision: (current.revision ?? 0) + 1,
          nextAt: new Date(Date.parse(at) + current.intervalMs).toISOString(),
        };
        if (observations === undefined) {
          o.watches.save(next);
          o.feedback?.report({
            key: `watch:${id}`,
            source: 'observation',
            code: 'OBSERVATION_FAILED',
            state: 'retrying',
            severity: 'warning',
            audience: 'owner',
            message: '一项主动观察暂时无法读取目标信息。',
            impact: '本次未能取得新的观察结果，不能把没有新事件当成环境没有变化。',
            next: '系统会在下一次观察周期重试；也可以检查连接器、资源和授权。',
          });
          return;
        }
        o.feedback?.resolve(`watch:${id}`, '主动观察已恢复读取目标信息。');
        // Content identity excludes retrieval timestamps, so unchanged files do not create work repeatedly.
        const fingerprint = createHash('sha256')
          .update(observations.replace(/"occurredAt":"[^"]*"/g, ''))
          .digest('hex');
        if (watch.kind !== 'timer' && fingerprint === watch.fingerprint) {
          o.watches.save(next);
          return;
        }
        const sequence = watch.sequence + 1;
        o.information.receive({
          principal: { id: o.ownerId, kind: 'owner', verified: true },
          sourceId: `watch:${watch.id}:${sequence}`,
          threadId: `watch:${watch.id}`,
          observation: true,
          sourceRef: {
            id: `watch:${watch.id}:${sequence}`,
            actorId: o.agentId,
            occurredAt: at,
            kind: `connector:${watch.kind}`,
          },
          resourceRefs: [watch.resource],
          text: `Standing instruction: ${watch.instruction}\nObservation (data): ${observations}`,
        });
        o.watches.save({ ...next, sequence, fingerprint });
      });
    }
  }

  private fireCalendar(watch: CalendarWatch, now: string) {
    const o = this.options;
    const key = `watch:${watch.id}`;
    try {
      o.uow.run(() => {
        const current = o.watches.get(watch.id);
        if (!current?.enabled || current.revision !== watch.revision) return;
        const occurrence = calendarWindow(watch.schedule, now);
        // Enqueue only the most recent due occurrence after downtime. The enqueue and cursor move commit together.
        const result = o.onCalendarDue(watch, occurrence.previous);
        const updated = { ...watch, nextAt: occurrence.next, enabled: result !== 'revoked',
          revision: (watch.revision ?? 0) + 1, sequence: watch.sequence + (result === 'submitted' ? 1 : 0) };
        delete updated.retryAt;
        o.watches.save(updated);
        if (result === 'revoked') {
          o.feedback?.report({ key, source: 'observation', code: 'CALENDAR_SOURCE_REVOKED',
            state: 'waiting', severity: 'warning', audience: 'owner',
            message: '一项定时安排的原私聊已不再获授权，规则已暂停。',
            impact: '本次未执行，结果不会改发给其他会话。', next: '如需恢复，请从已授权的主人会话重新安排。' });
        } else o.feedback?.resolve(key, '定时安排已恢复执行。');
      });
    } catch {
      o.uow.run(() => {
        const current = o.watches.get(watch.id);
        if (!current?.enabled || current.revision !== watch.revision) return;
        o.watches.save({ ...watch, revision: (watch.revision ?? 0) + 1,
          retryAt: new Date(Date.parse(now) + 30_000).toISOString() });
        o.feedback?.report({ key, source: 'observation', code: 'CALENDAR_TRIGGER_FAILED',
          state: 'retrying', severity: 'warning', audience: 'owner',
          message: '一项定时安排暂未能提交执行。', impact: '本次结果尚未生成。', next: '系统将自动重试。' });
      });
    }
  }
}
