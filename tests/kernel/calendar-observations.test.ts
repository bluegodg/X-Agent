import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeCalendarSchedule, type CalendarSchedule } from '../../src/kernel/shared/calendar.js';
import { calendarWindow } from '../../src/runtime/flows/calendar.js';
import { ObservationFlow, type CalendarWatch } from '../../src/runtime/flows/observations.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';

const weekly: CalendarSchedule = { frequency: 'weekly', weekday: 1, timeOfDay: '09:00', timeZone: 'Asia/Shanghai' };
const input = { sourceInformationId: 'original-private-input', schedule: weekly, instruction: '把本周待办发给我' };
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'xagent-calendar-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'kernel.sqlite');
  let now = '2026-11-29T23:59:00.000Z';
  const submit = vi.fn<(_watch: CalendarWatch, _at: string) => 'submitted' | 'revoked'>(() => 'submitted');
  const receive = vi.fn();
  const feedback = { report: vi.fn(), resolve: vi.fn() };
  function open() {
    const db = new KernelDatabase(path);
    let closed = false;
    const close = () => { if (!closed) db.close(); closed = true; };
    cleanup.push(close);
    const flow = new ObservationFlow({
      watches: db.repository('watches'), onCalendarDue: submit, information: { receive },
      uow: db, clock: { now: () => now }, context: { read: vi.fn(), scanFiles: vi.fn() },
      records: { find: vi.fn(), list: vi.fn() },
      authorization: vi.fn(), ownerId: 'owner', agentId: 'assistant', feedback,
    });
    return { flow, close, database: db };
  }
  return { open, submit, feedback, receive, setTime: (value: string) => { now = value; } };
}

describe('calendar rules on the observation clock', () => {
  it('uses Beijing civil time and strictly schedules after registration', () => {
    expect(calendarWindow(weekly, '2026-11-30T01:00:00.000Z')).toEqual({
      previous: '2026-11-30T01:00:00.000Z', next: '2026-12-07T01:00:00.000Z',
    });
    expect(describeCalendarSchedule(weekly)).toBe('每周一 09:00（北京时间）');
  });

  it('handles DST without doubling a repeated time; moves a nonexistent time forward by the gap', () => {
    const daily: CalendarSchedule = { frequency: 'daily', timeOfDay: '01:30', timeZone: 'America/New_York' };
    expect(calendarWindow(daily, '2026-11-01T06:00:00Z')).toEqual({
      previous: '2026-11-01T05:30:00.000Z', next: '2026-11-02T06:30:00.000Z',
    });
    expect(calendarWindow({ ...daily, timeOfDay: '02:30' }, '2026-03-08T06:59:59Z').next)
      .toBe('2026-03-08T07:30:00.000Z');
  });

  it('rejects invalid or ambiguous calendar settings', () => {
    for (const patch of [{ timeOfDay: '27:00' }, { timeZone: 'CST' }, { timeZone: 'Unknown/Zone' },
      { weekday: 0 }, { weekday: undefined }, { frequency: 'daily' as const }])
      expect(() => calendarWindow({ ...weekly, ...patch }, '2026-11-29T00:00:00Z')).toThrow();
  });

  it('persists the original private input and occurrence; restart coalesces missed weeks into the latest', async () => {
    const test = setup();
    const first = test.open();
    const watch = first.flow.registerCalendar(input);
    expect(first.flow.registerCalendar(input)).toEqual(watch);
    await first.flow.poll();
    expect(test.submit).not.toHaveBeenCalled();
    test.setTime(watch.nextAt);
    await Promise.all([first.flow.poll(), first.flow.poll()]);
    expect(test.submit).toHaveBeenCalledTimes(1);
    expect(test.submit.mock.calls[0]).toEqual([watch, '2026-11-30T01:00:00.000Z']);
    first.close();

    test.setTime('2026-12-24T14:00:00.000Z');
    const second = test.open();
    await second.flow.poll();
    await second.flow.poll();
    expect(test.submit.mock.calls.map(([, at]) => at)).toEqual(['2026-11-30T01:00:00.000Z', '2026-12-21T01:00:00.000Z']);
    expect(second.flow.list()).toMatchObject([{ nextAt: '2026-12-28T01:00:00.000Z', sequence: 2,
      sourceInformationId: input.sourceInformationId, schedule: weekly }]);
  });

  it('does not advance an occurrence on error or block a healthy rule; retries and respects revoked origin', async () => {
    const test = setup();
    const { flow } = test.open();
    const watch = flow.registerCalendar(input);
    flow.registerCalendar({ ...input, sourceInformationId: 'another-owner-dm' });
    test.setTime(watch.nextAt);
    test.submit.mockImplementationOnce(() => { throw new Error('storage temporarily unavailable'); });
    await flow.poll();
    expect(flow.list()).toMatchObject([{ nextAt: watch.nextAt, sequence: 0 }, { sequence: 1 }]);
    expect(test.feedback.report).toHaveBeenCalledWith(expect.objectContaining({ code: 'CALENDAR_TRIGGER_FAILED' }));
    test.setTime('2026-11-30T01:00:30.000Z');
    test.submit.mockReturnValueOnce('revoked');
    await flow.poll();
    expect(flow.list()[0]).toMatchObject({ enabled: false, sequence: 0 });
    expect(test.feedback.report).toHaveBeenCalledWith(expect.objectContaining({ code: 'CALENDAR_SOURCE_REVOKED' }));
  });

  it('rolls back a partially submitted occurrence before retrying it', async () => {
    const test = setup();
    const { flow, database } = test.open();
    const effects = database.repository('operations');
    const watch = flow.registerCalendar(input);
    test.setTime(watch.nextAt);
    test.submit.mockImplementationOnce((rule, at) => {
      effects.save({ id: rule.id + ':' + at });
      throw new Error('simulated failure after queue insertion');
    });
    await flow.poll();
    expect(effects.list()).toEqual([]);
    expect(flow.list()[0]).toMatchObject({ sequence: 0, nextAt: watch.nextAt });
    test.submit.mockImplementation((rule, at) => {
      effects.save({ id: rule.id + ':' + at });
      return 'submitted';
    });
    test.setTime('2026-11-30T01:00:31.000Z');
    await flow.poll();
    await flow.poll();
    expect(effects.list()).toEqual([{ id: watch.id + ':' + watch.nextAt }]);
    expect(flow.list()[0].sequence).toBe(1);
  });

  it('keeps paused schedules dormant, resumes at the next calendar time and preserves interval timers', async () => {
    const test = setup();
    const { flow } = test.open();
    const watch = flow.registerCalendar(input);
    flow.setEnabled(watch.id, false);
    flow.register({ id: 'old-timer', kind: 'timer', resource: 'news', intervalMs: 3600000, instruction: 'check', enabled: true });
    await flow.poll();
    expect(test.receive).toHaveBeenCalledTimes(1);
    test.setTime('2026-11-30T01:00:01.000Z');
    await flow.poll();
    expect(test.submit).not.toHaveBeenCalled();
    expect(flow.setEnabled(watch.id, true).nextAt).toBe('2026-12-07T01:00:00.000Z');
    expect(flow.list()[0]).toMatchObject({ sourceInformationId: input.sourceInformationId, schedule: weekly });
  });
});
