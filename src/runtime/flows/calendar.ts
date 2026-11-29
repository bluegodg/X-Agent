import { Temporal } from '@js-temporal/polyfill';
import type { CalendarSchedule } from '../../kernel/shared/calendar.js';

/** Adjacent occurrences on either side of now, including now on the earlier side. */
export function calendarWindow(schedule: CalendarSchedule, now: string) {
  const { frequency, timeZone, timeOfDay, weekday } = schedule;
  if (!['daily', 'weekly'].includes(frequency) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(timeOfDay))
    throw new Error('A daily or weekly schedule requires a local time in HH:mm format');
  if (frequency === 'weekly' ? !Number.isInteger(weekday) || weekday! < 1 || weekday! > 7 : weekday !== undefined)
    throw new Error('Only weekly schedules take an ISO weekday from 1 to 7');
  if (timeZone !== 'UTC' && !/^[A-Za-z_]+\/[A-Za-z\d_+/\-]+$/.test(timeZone))
    throw new Error('An explicit IANA time zone or UTC is required');

  const instant = Temporal.Instant.from(now);
  const today = instant.toZonedDateTimeISO(timeZone).toPlainDate();
  const days = frequency === 'weekly' ? 7 : 1;
  let date = today.subtract({ days: frequency === 'weekly' ? (today.dayOfWeek - weekday! + 7) % 7 : 0 });
  // Temporal selects the first occurrence of a repeated time, and shifts a skipped time by the DST gap.
  const at = (date: Temporal.PlainDate) => date.toZonedDateTime({ timeZone, plainTime: timeOfDay }).toInstant();
  if (Temporal.Instant.compare(at(date), instant) > 0) date = date.subtract({ days });
  const iso = (value: Temporal.Instant) => value.toString({ smallestUnit: 'millisecond' });
  return { previous: iso(at(date)), next: iso(at(date.add({ days }))) };
}
