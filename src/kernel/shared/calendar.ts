/** Local civil time. ISO weekdays start on Monday (1). */
export interface CalendarSchedule {
  frequency: 'daily' | 'weekly';
  timeZone: string;
  timeOfDay: string;
  weekday?: number;
}

export function describeCalendarSchedule(schedule: CalendarSchedule): string {
  const frequency = schedule.frequency === 'daily' ? '每天' : '每周' + '一二三四五六日'.charAt(schedule.weekday! - 1);
  const zone = schedule.timeZone === 'Asia/Shanghai' ? '北京时间' : schedule.timeZone;
  return `${frequency} ${schedule.timeOfDay}（${zone}）`;
}
