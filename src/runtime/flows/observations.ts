import type { AuthorizationScope, Entity, Repository, Clock, UnitOfWork } from '../../kernel/shared/ports.js';
import type { ConnectorContextReader, InformationFlow } from './information.js';
import type { FeedbackSink } from '../../kernel/shared/feedback.js';
import { describeCalendarSchedule, type CalendarSchedule } from '../../kernel/shared/calendar.js';
import { calendarWindow } from './calendar.js';
import type { Information, InformationService } from '../../kernel/information/index.js';

interface SourceVersion {
  version: string | null;
  informationId?: string;
}
// For each source keep its last routed version and any newer observations still awaiting a decision.
type SourceVersions = Record<string, SourceVersion[]>;
interface ObservationBatch {
  data: string;
  sources: string[];
  versions: Record<string, string | null>;
}
interface ObservationRead {
  at: string;
  state: 'observed' | 'empty' | 'partial' | 'unavailable';
  scanned?: number;
  matched?: number;
  unreadable?: string[];
}
const inbox = 'files:inbox';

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
  sourceVersions?: SourceVersions;
  generation?: number;
  lastRead?: ObservationRead;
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
      context: Pick<ConnectorContextReader, 'read' | 'scanFiles'>;
      information: Pick<InformationFlow, 'receive'>;
      records: Pick<InformationService, 'find' | 'list'>;
      clock: Clock;
      ownerId: string;
      agentId: string;
      authorization: () => AuthorizationScope;
      permitted?(scope: AuthorizationScope, resource: string): boolean;
      uow: UnitOfWork;
      feedback?: FeedbackSink;
      onCalendarDue(watch: CalendarWatch, occurrenceAt: string): 'submitted' | 'revoked';
    },
  ) {}
  register(
    input: Pick<IntervalWatch, 'id' | 'kind' | 'resource' | 'intervalMs' | 'instruction' | 'enabled'>,
  ): IntervalWatch {
    if (input.intervalMs < 1000 || input.intervalMs > 31_536_000_000 || !input.instruction.trim())
      throw new Error('Observation requires a bounded interval and an instruction');
    const old = this.options.watches.get(input.id);
    if (old?.kind === 'calendar') throw new Error('An interval rule cannot replace a calendar schedule');
    const watch = {
      ...input,
      nextAt: this.options.clock.now(),
      generation: (old?.generation ?? 0) + 1,
      sequence: old?.sequence ?? 0,
      revision: (old?.revision ?? 0) + 1,
    };
    this.options.watches.save(watch);
    return watch;
  }
  registerCalendar(input: {
    sourceInformationId: string;
    schedule: CalendarSchedule;
    instruction: string;
  }): CalendarWatch {
    const o = this.options;
    const id = 'calendar:' + input.sourceInformationId;
    if (!input.sourceInformationId || !input.instruction.trim())
      throw new Error('Missing calendar source or instruction');
    return o.uow.run(() => {
      const existing = o.watches.get(id);
      if (existing?.kind === 'calendar') return existing;
      if (existing) throw new Error('Calendar schedule identifier is already occupied');
      const watch: CalendarWatch = {
        id,
        kind: 'calendar',
        ...input,
        nextAt: calendarWindow(input.schedule, o.clock.now()).next,
        sequence: 0,
        revision: 1,
        enabled: true,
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
      if (updated.kind !== 'calendar') updated.generation = (updated.generation ?? 0) + 1;
      if (updated.kind === 'calendar') delete updated.retryAt;
      if (enabled)
        updated.nextAt = watch.kind === 'calendar' ? calendarWindow(watch.schedule, now).next : now;
      o.watches.save(updated);
      return updated;
    });
  }
  list() {
    return this.options.watches.list().map((watch) => {
      if (watch.kind === 'calendar')
        return { ...watch, scheduleDescription: describeCalendarSchedule(watch.schedule) };
      const { sourceVersions, ...summary } = watch;
      return summary;
    });
  }
  current(info: Information) {
    if (!info.watchOrigin) return true;
    const watch = this.options.watches.get(info.watchOrigin.watchId);
    if (
      !watch?.enabled ||
      watch.kind === 'calendar' ||
      (watch.generation ?? 0) !== info.watchOrigin.generation
    )
      return false;
    const scope = this.options.authorization();
    return info.resourceRefs.every((ref) => this.options.permitted?.(scope, ref) !== false);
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
      let lastRead: ObservationRead = { at, state: 'observed' };
      let batches: ObservationBatch[] = [];
      const versions: SourceVersions = watch.kind === 'timer' ? {} : this.sourceVersions(watch);
      try {
        if (watch.kind === 'timer')
          batches.push({ data: 'Scheduled observation at ' + at, sources: [], versions: {} });
        else if (watch.kind === 'http') {
          const document = await o.context.read(watch.resource, o.authorization());
          const resource = 'http:' + watch.resource;
          if (versions[resource]?.at(-1)?.version !== document.id)
            batches.push({
              data: JSON.stringify(document),
              sources: [resource],
              versions: { [resource]: document.id },
            });
        } else {
          ({ batches, lastRead } = await this.readFiles(watch, at, versions));
        }
      } catch {
        lastRead = { at, state: 'unavailable' };
      }
      o.uow.run(() => {
        const current = o.watches.get(id);
        if (!current?.enabled || current.kind === 'calendar' || current.revision !== watch.revision) return;
        const next: IntervalWatch = {
          ...current,
          revision: (current.revision ?? 0) + 1,
          nextAt: new Date(Date.parse(at) + current.intervalMs).toISOString(),
          lastRead,
        };
        if (lastRead.state === 'unavailable' || lastRead.state === 'partial') {
          o.feedback?.report({
            key: `watch:${id}`,
            source: 'observation',
            code: 'OBSERVATION_FAILED',
            state: 'retrying',
            severity: 'warning',
            audience: 'owner',
            message: '一项主动观察暂时无法读取目标信息。',
            impact:
              lastRead.state === 'partial'
                ? '可读材料已核对，未读到的条目会单独重试。'
                : '本次未能取得新的观察结果，不能把没有新事件当成环境没有变化。',
            next: '系统会在下一次观察周期重试；也可以检查连接器、资源和授权。',
          });
        } else o.feedback?.resolve(`watch:${id}`, '主动观察已恢复读取目标信息。');
        for (const batch of batches) {
          const sequence = ++next.sequence;
          const received = o.information.receive({
            principal: { id: o.ownerId, kind: 'owner', verified: true },
            sourceId: `watch:${watch.id}:${sequence}`,
            threadId: `watch:${watch.id}`,
            observation: true,
            watchOrigin: { watchId: id, generation: current.generation ?? 0 },
            sourceRef: {
              id: `watch:${watch.id}:${sequence}`,
              actorId: o.agentId,
              occurredAt: at,
              kind: `connector:${watch.kind}`,
            },
            resourceRefs: batch.sources,
            text: `Standing instruction: ${watch.instruction}\nObservation (data): ${batch.data}`,
          });
          for (const [resource, version] of Object.entries(batch.versions))
            (versions[resource] ??= []).push({ version, informationId: received.information.id });
        }
        if (watch.kind !== 'timer' && lastRead.state !== 'unavailable') {
          next.sourceVersions = versions;
          delete next.fingerprint;
        }
        o.watches.save(next);
      });
    }
  }

  private sourceVersions(watch: IntervalWatch): SourceVersions {
    const versions: SourceVersions = {};
    const receipts = new Map<string, Information | undefined>();
    for (const [resource, history] of Object.entries(watch.sourceVersions ?? this.previousSnapshot(watch))) {
      let retained: SourceVersion[] = [];
      for (const entry of history) {
        const id = entry.informationId;
        if (!id) {
          retained.push(entry);
          continue;
        }
        if (!receipts.has(id)) receipts.set(id, this.options.records.find(id));
        const info = receipts.get(id);
        if (!info || info.observationInvalidated) continue;
        if (info.status === 'received') {
          if (!info.watchOrigin || info.watchOrigin.generation === (watch.generation ?? 0))
            retained.push(entry);
        } else {
          retained = entry.version === null ? [] : [{ version: entry.version }];
        }
      }
      if (retained.length) versions[resource] = retained;
    }
    return versions;
  }

  /** Seed existing subscriptions only from the actual documents in their last persisted observation. */
  private previousSnapshot(watch: IntervalWatch): SourceVersions {
    const versions: SourceVersions = {};
    if (!watch.fingerprint) return versions;
    const previous = this.options.records
      .list()
      .find(
        (info) =>
          info.actorId === this.options.ownerId && info.sourceId === `watch:${watch.id}:${watch.sequence}`,
      );
    if (!previous || previous.kind !== 'observation') return versions;
    // Earlier hosts recorded a discarded observation only through this specific disposition.
    if (previous.status === 'ignored' && previous.decisionReason === '观察已被替换、停用或撤销访问。') return versions;
    const prefix = `Standing instruction: ${watch.instruction}\nObservation (data): `;
    if (!previous.text.startsWith(prefix)) return versions;
    try {
      const data = JSON.parse(previous.text.slice(prefix.length));
      const documents = Array.isArray(data) ? data : [data];
      for (const document of documents) {
        const resource =
          watch.kind === 'http'
            ? 'http:' + watch.resource
            : document?.sourceRef?.kind?.replace(/^connector:/, '');
        if (previous.resourceRefs.includes(resource) && typeof document?.id === 'string')
          versions[resource] = [{ version: document.id, informationId: previous.id }];
      }
      if (watch.kind === 'files' && Array.isArray(data))
        versions[inbox] = [{ version: 'listed', informationId: previous.id }];
    } catch {
      /* The next scan supplies a fresh baseline if no document versions can be recovered. */
    }
    return versions;
  }

  private async readFiles(watch: IntervalWatch, at: string, versions: SourceVersions) {
    const scope = this.options.authorization();
    const batches: ObservationBatch[] = [];
    const missing = new Set(Object.keys(versions).filter((ref) => ref !== inbox));
    const unreadable: string[] = [];
    let scanned = 0;
    let matched = 0;
    let changes: Array<{ resource: string; version: string | null; data: unknown }> = [];
    const flush = () => {
      const sources = [inbox, ...changes.map((change) => change.resource)];
      batches.push({
        sources,
        data: JSON.stringify(changes.map((change) => change.data)),
        versions: {
          [inbox]: 'listed',
          ...Object.fromEntries(changes.map((change) => [change.resource, change.version])),
        },
      });
      changes = [];
    };
    const add = (resource: string, version: string | null, data: unknown) => {
      changes.push({ resource, version, data });
      if (changes.length === 8) flush();
    };
    for await (const { resource, document, unreadable: failed } of this.options.context.scanFiles(
      watch.resource,
      scope,
    )) {
      scanned++;
      if (failed) {
        unreadable.push(resource);
        missing.delete(resource);
      } else if (document) {
        missing.delete(resource);
        matched++;
        if (versions[resource]?.at(-1)?.version !== document.id) {
          const preview = document.text.slice(0, 4000);
          add(
            resource,
            document.id,
            preview.length === document.text.length
              ? document
              : { ...document, text: preview, truncated: true, textLength: document.text.length },
          );
        }
      }
    }
    for (const resource of missing) {
      if (this.options.permitted?.(scope, resource) === false) delete versions[resource];
      else if (versions[resource]?.at(-1)?.version !== null)
        add(resource, null, { resource, change: 'no_longer_matches' });
    }
    if (changes.length || (!batches.length && !matched && !unreadable.length && !versions[inbox])) flush();
    const state = unreadable.length ? 'partial' : matched ? 'observed' : 'empty';
    const lastRead: ObservationRead = {
      at,
      state,
      scanned,
      matched,
      ...(unreadable.length > 0 && { unreadable }),
    };
    return { lastRead, batches };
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
        const updated = {
          ...watch,
          nextAt: occurrence.next,
          enabled: result !== 'revoked',
          revision: (watch.revision ?? 0) + 1,
          sequence: watch.sequence + (result === 'submitted' ? 1 : 0),
        };
        delete updated.retryAt;
        o.watches.save(updated);
        if (result === 'revoked') {
          o.feedback?.report({
            key,
            source: 'observation',
            code: 'CALENDAR_SOURCE_REVOKED',
            state: 'waiting',
            severity: 'warning',
            audience: 'owner',
            message: '一项定时安排的原私聊已不再获授权，规则已暂停。',
            impact: '本次未执行，结果不会改发给其他会话。',
            next: '如需恢复，请从已授权的主人会话重新安排。',
          });
        } else o.feedback?.resolve(key, '定时安排已恢复执行。');
      });
    } catch {
      o.uow.run(() => {
        const current = o.watches.get(watch.id);
        if (!current?.enabled || current.revision !== watch.revision) return;
        o.watches.save({
          ...watch,
          revision: (watch.revision ?? 0) + 1,
          retryAt: new Date(Date.parse(now) + 30_000).toISOString(),
        });
        o.feedback?.report({
          key,
          source: 'observation',
          code: 'CALENDAR_TRIGGER_FAILED',
          state: 'retrying',
          severity: 'warning',
          audience: 'owner',
          message: '一项定时安排暂未能提交执行。',
          impact: '本次结果尚未生成。',
          next: '系统将自动重试。',
        });
      });
    }
  }
}
