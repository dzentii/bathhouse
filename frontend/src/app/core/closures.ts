import type { ClosureAdmin, ClosureContact, ClosureImpact, ClosurePublic, Schedule, Slot } from './api/contract';
import { addDays } from './format';

export const closureModes = {
  pause: 'Пауза продаж',
  cancel: 'Отмена посещений',
  session: 'Отмена сеанса',
};
export const closureStates: Record<ClosureImpact['state'], string> = {
  released: 'Снятие без выплаты',
  desk_due: 'К выдаче на кассе',
  desk_paid: 'Выдано на кассе',
  web_queued: 'Задание на онлайн-возврат отправлено',
};
export const contactResults: Record<ClosureContact['contact'], string> = {
  reached: 'Связались',
  retry: 'Повторить',
  unreachable: 'Связаться не удалось',
  not_needed: 'Связь не требуется',
};
export const closurePeriods = ['Действуют', 'Предстоящие', 'Завершены по сроку', 'Сняты досрочно'];
export function closurePeriod(row: ClosureAdmin, now: number) {
  if (row.resumed_at) return 3;
  if (Date.parse(row.starts_at) > now) return 1;
  return Date.parse(row.ends_at) <= now ? 2 : 0;
}
export function closureReasonValid(value: string) {
  const size = Array.from(value.trim()).length;
  return size >= 3 && size <= 300 && !/[\p{Cc}\p{Zl}\p{Zp}@]|(?:\d[\s()+-]*){7}/u.test(value);
}
export function daySlots(schedule: Schedule, date: string) {
  return schedule.exceptions[date] ?? schedule.week[new Date(date + 'T12:00Z').getUTCDay()] ?? [];
}
export function sessionPeriod(date: string, slot: Slot) {
  const end = slot.end === '24:00' ? addDays(date, 1) + 'T00:00' : date + 'T' + slot.end;
  return { starts_at: date + 'T' + slot.start + ':00+05:00', ends_at: end + ':00+05:00' };
}
export function overlapsVisit(row: ClosurePublic, start?: string, end?: string) {
  return !start || !end || (Date.parse(row.starts_at) < Date.parse(end) && Date.parse(start) < Date.parse(row.ends_at));
}
