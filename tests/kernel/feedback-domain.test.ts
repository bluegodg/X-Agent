import { describe, expect, it, vi } from 'vitest';
import {
  FeedbackService,
  type FeedbackIncident,
  type FeedbackNotice,
  type FeedbackSignal,
} from '../../src/kernel/feedback/index.js';
import type { Entity, Repository, UnitOfWork } from '../../src/kernel/shared/ports.js';

function fixture() {
  const maps: Map<string, Entity>[] = [];
  const repository = <T extends Entity>(): Repository<T> => {
    const values = new Map<string, Entity>();
    maps.push(values);
    return {
      get: (id) => structuredClone(values.get(id)) as T | undefined,
      list: () => structuredClone([...values.values()]) as T[],
      save: (value) => {
        values.set(value.id, structuredClone(value));
      },
      delete: (id) => {
        values.delete(id);
      },
    };
  };
  const uow: UnitOfWork = {
    run: <T>(work: () => T): T => {
      const before = maps.map((map) => structuredClone([...map]));
      try {
        return work();
      } catch (error) {
        maps.forEach((map, i) => {
          map.clear();
          for (const [key, value] of before[i]!) map.set(key, value);
        });
        throw error;
      }
    },
  };
  let sequence = 0,
    milliseconds = Date.parse('2026-11-14T02:00:00Z');
  const incidents = repository<FeedbackIncident>(),
    notices = repository<FeedbackNotice>();
  const source = repository<Entity & { status?: string }>(),
    outbox = repository<Entity & { noticeId?: string }>();
  const onNotice = vi.fn((notice: FeedbackNotice) => {
    outbox.save({ id: `publish:${notice.id}`, noticeId: notice.id });
  });
  const service = new FeedbackService({
    incidents,
    notices,
    uow,
    ids: { next: () => `feedback-${++sequence}` },
    clock: { now: () => new Date(milliseconds).toISOString() },
    onNotice,
  });
  const signal: FeedbackSignal = {
    key: 'routing:information-one',
    source: 'information',
    code: 'ROUTING_RETRY',
    state: 'retrying',
    severity: 'warning',
    message: '消息已受理，暂时未能安排执行。',
    impact: '这条消息尚未交给 Worker。',
    next: '系统会自动重试。',
    informationId: 'information-one',
    peerId: 'requester',
    audience: 'both',
  };
  return {
    service,
    incidents,
    notices,
    source,
    outbox,
    onNotice,
    signal,
    uow,
    advance: () => {
      milliseconds += 1000;
    },
  };
}

describe('durable feedback incidents and notices', () => {
  it('counts repeated observations without repeated public notices, and publishes material changes', () => {
    const f = fixture();
    const first = f.service.report(f.signal)!;
    const originalNotice = f.service.notice(first.latestNoticeId!);
    f.advance();
    const repeated = f.service.report({ ...f.signal })!;
    expect(repeated.id).toBe(first.id);
    expect(repeated.occurrences).toBe(2);
    expect(repeated.lastSeenAt).not.toBe(first.lastSeenAt);
    expect(repeated.changedAt).toBe(first.changedAt);
    expect(f.service.notice(originalNotice.id)).toEqual(originalNotice);
    expect(f.notices.list()).toHaveLength(1);
    f.service.report({
      ...f.signal,
      state: 'failed',
      severity: 'error',
      message: '自动重试未能完成。',
      next: '请重新提交或联系主人处理。',
      requiresAction: true,
    });
    expect(f.incidents.list()).toHaveLength(1);
    expect(f.notices.list()).toHaveLength(2);
    expect(f.onNotice).toHaveBeenCalledTimes(2);
    expect(f.outbox.list()).toHaveLength(2);
  });

  it('publishes one recovery and starts a new episode on recurrence under the same stable key', () => {
    const f = fixture();
    expect(f.service.resolve('unknown')).toBeUndefined();
    const first = f.service.report(f.signal)!;
    f.advance();
    const recovered = f.service.resolve(f.signal.key, '消息已重新安排。')!;
    expect(recovered).toMatchObject({
      id: first.id,
      episode: 1,
      state: 'resolved',
      severity: 'info',
      requiresAction: false,
    });
    const count = f.notices.list().length;
    expect(f.service.resolve(f.signal.key, '不重复通知')).toEqual(recovered);
    expect(f.notices.list()).toHaveLength(count);
    f.advance();
    const reopened = f.service.report(f.signal)!;
    expect(reopened).toMatchObject({ id: first.id, episode: 2, episodeOccurrences: 1, state: 'retrying' });
    expect(reopened.resolvedAt).toBeUndefined();
    expect(reopened.firstSeenAt).toBe(first.firstSeenAt);
    expect(reopened.episodeStartedAt).not.toBe(first.episodeStartedAt);
    expect(f.notices.list().map((notice) => notice.episode)).toEqual([1, 1, 2]);
  });

  it('publishes changes to the public impact, next step, severity or audience without depending on trace text', () => {
    const f = fixture();
    f.service.report(f.signal);
    f.service.report({ ...f.signal, impact: '投递也受到影响。' });
    f.service.report({ ...f.signal, next: '请补充目标任务。' });
    f.service.report({ ...f.signal, severity: 'error' });
    f.service.report({ ...f.signal, audience: 'owner' });
    expect(f.notices.list()).toHaveLength(5);
    expect(f.service.incident(f.signal.key)?.episode).toBe(1);
  });

  it('persists source state, notice and its publish intent atomically', () => {
    const f = fixture();
    f.onNotice.mockImplementationOnce((notice) => {
      f.outbox.save({ id: `publish:${notice.id}` });
      throw new Error('Publishing intent could not be committed');
    });
    expect(() =>
      f.uow.run(() => {
        f.source.save({ id: 'information-one', status: 'deferred' });
        f.service.report(f.signal);
      }),
    ).toThrow('could not be committed');
    expect(f.source.list()).toEqual([]);
    expect(f.incidents.list()).toEqual([]);
    expect(f.notices.list()).toEqual([]);
    expect(f.outbox.list()).toEqual([]);
  });

  it('acknowledges local reading without resolving the incident or claiming transport delivery', () => {
    const f = fixture();
    const incident = f.service.report(f.signal)!;
    const notice = f.service.acknowledge(incident.latestNoticeId!);
    expect(notice.readAt).toBeDefined();
    expect(notice.deliveries).toEqual([]);
    expect(f.service.incident(f.signal.key)?.state).toBe('retrying');
    f.advance();
    expect(f.service.acknowledge(notice.id).readAt).toBe(notice.readAt);
    expect(f.onNotice).toHaveBeenCalledOnce();
  });

  it('retains queued, blocked and delivered transport facts separately from local visibility', () => {
    const f = fixture();
    const noticeId = f.service.report(f.signal)!.latestNoticeId!;
    const at = '2026-11-14T02:00:01Z';
    const queued = {
      id: 'message:queued',
      recipientId: 'requester',
      state: 'queued' as const,
      messageId: 'message',
      channelId: 'channel',
      at,
    };
    f.service.recordDelivery(noticeId, queued);
    f.service.recordDelivery(noticeId, { ...queued });
    f.service.recordDelivery(noticeId, {
      ...queued,
      id: 'message:blocked',
      state: 'blocked',
      code: 'NETWORK_OFFLINE',
    });
    const delivered = f.service.recordDelivery(noticeId, {
      ...queued,
      id: 'message:delivered',
      state: 'delivered',
    });
    expect(delivered.deliveries.map((receipt) => receipt.state)).toEqual(['queued', 'blocked', 'delivered']);
    expect(delivered.readAt).toBeUndefined();
    expect(f.notices.list()).toHaveLength(1);
    expect(f.service.incident(f.signal.key)?.state).toBe('retrying');
    expect(() => f.service.recordDelivery(noticeId, { ...queued, recipientId: 'unrelated-peer' })).toThrow(
      'conflicts',
    );
    expect(f.service.notice(noticeId).deliveries).toHaveLength(3);
  });

  it('rejects incomplete public explanations and invalid receipt timestamps without changing records', () => {
    const f = fixture();
    expect(() => f.service.report({ ...f.signal, impact: '' })).toThrow('public explanation');
    const id = f.service.report(f.signal)!.latestNoticeId!;
    expect(() =>
      f.service.recordDelivery(id, { id: 'bad', recipientId: 'owner', state: 'delivered', at: 'invalid' }),
    ).toThrow('Invalid');
    expect(f.service.notice(id).deliveries).toEqual([]);
  });
});
