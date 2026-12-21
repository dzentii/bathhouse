import type {
  BookingConfig,
  BookingPolicy,
  ChangePlan,
  Schedule,
  Slot,
  Tariff,
  Tariffs,
} from '../../core/api/contract';
import { formatMoney } from '../../core/format';

export type PlanItem = ChangePlan['items'][number];
export type Difference = { label: string; before: string; after: string };
const week = ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'];
const dayTypes = { weekday: 'Будни', weekend: 'Выходные', holiday: 'Праздники' };
const genders = { male: 'мужское', female: 'женское', mixed: 'общее' };

function intervals(value: Slot[] | undefined, fallback: string) {
  if (!value) return fallback;
  return value.map((s) => s.start + '–' + s.end + ' · ' + genders[s.gender] +
    (s.channel === 'online' ? ' · только онлайн' : s.channel === 'counter' ? ' · только в кассе' : '')).join(', ') || 'Закрыто';
}

export function compareSchedule(a: Schedule, b: Schedule) {
  const result: Difference[] = [];
  for (const section of ['week', 'exceptions', 'calendar'] as const) {
    const keys = new Set([...Object.keys(a[section] ?? {}), ...Object.keys(b[section] ?? {})]);
    for (const key of [...keys].sort()) {
      const show = (s: Schedule) =>
        section === 'calendar'
          ? (dayTypes[s.calendar?.[key]] ?? 'По календарю')
          : intervals(s[section]?.[key], section === 'week' ? 'Закрыто' : 'По неделе');
      const label = section === 'week' ? week[+key] : key + (section === 'calendar' ? ' · Тип дня' : ' · Интервалы');
      const before = show(a),
        after = show(b);
      if (before !== after) result.push({ label, before, after });
    }
  }
  return result;
}

function clock(minute: number) {
  return String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
}

function tariffText(rule: Tariff | undefined, sauna: boolean) {
  if (!rule) return 'Нет правила';
  const prices = sauna
    ? 'Час ' + formatMoney(rule.hourly_kopecks) + ', доп. гость за час ' + formatMoney(rule.extra_hourly_kopecks)
    : rule.duration_minutes +
      ' мин · Взрослый ' +
      formatMoney(rule.adult_kopecks) +
      ', детский ' +
      formatMoney(rule.child_kopecks);
  return [
    rule.valid_from + ' — до ' + rule.valid_until + ' (не включая)',
    rule.day_types.map((t) => dayTypes[t]).join(', '),
    clock(rule.start_minute) + '–' + clock(rule.end_minute),
    prices,
    ...(rule.benefits ?? []).map(b => b.name + ' · ' + formatMoney(b.price_kopecks) + ' · ' + b.document),
  ].join(' · ');
}

export function compareTariffs(a: Tariffs, b: Tariffs, sauna: boolean) {
  const result: Difference[] = [];
  const left = new Map(a.rules.map((r) => [r.id, r]));
  const right = new Map(b.rules.map((r) => [r.id, r]));
  for (const id of new Set([...right.keys(), ...left.keys()])) {
    const before = tariffText(left.get(id), sauna),
      after = tariffText(right.get(id), sauna);
    if (before !== after) result.push({ label: 'Тариф', before, after });
  }
  return result;
}

const policyLabels = {
  child_from_age: 'Детский тариф с возраста',
  full_from_age: 'Полный тариф с возраста',
  max_minors_per_adult: 'Лимит детей на взрослого',
  age_schedule: 'Будущие изменения возраста',
  sauna_deposit_percent: 'Предоплата сауны, %',
  sauna_extra_from_age: 'Доплата за гостя с возраста',
  overtime_minutes: 'Интервал доплаты, мин',
  overtime_kopecks: 'Доплата за интервал',
  web_hold_minutes: 'Резерв на сайте, мин',
  cash_hold_minutes: 'Резерв в кассе, мин',
  entry_lead_minutes: 'Вход до начала, мин',
  advance_days: 'Горизонт записи, дней',
  max_order_seats: 'Мест в заказе',
};
function comparePolicy(current: BookingConfig, proposal: BookingPolicy) {
  const result: Difference[] = [];
  for (const key of Object.keys(policyLabels) as (keyof typeof policyLabels)[]) {
    const show = (p: BookingConfig | BookingPolicy) => {
      if (key === 'age_schedule')
        return (
          p.age_schedule
            ?.map(
              (r) =>
                r.valid_from +
                ' · детский с ' +
                r.child_from_age +
                ', полный с ' +
                r.full_from_age +
                ', лимит детей ' +
                (r.max_minors_per_adult || 'отключён'),
            )
            .join(' / ') || 'Нет'
        );
      if (key === 'overtime_kopecks') return formatMoney(p[key] ?? 0);
      if (key === 'max_minors_per_adult') return String(p[key] || 'Отключён');
      return String(p[key] ?? '—');
    };
    const before = show(current),
      after = show(proposal);
    if (before !== after) result.push({ label: policyLabels[key], before, after });
  }
  return result;
}

export function comparePlan(current: BookingConfig, item: PlanItem) {
  if (
    current.id !== item.department_id ||
    current.schedule_version !== item.schedule_version ||
    current.tariff_version !== item.tariff_version ||
    current.policy_version !== item.policy_version
  )
    throw new Error('Настройки изменились во время проверки. Повторите предпросмотр.');
  return [
    ...(item.proposed_schedule ? compareSchedule(current.schedule, item.proposed_schedule) : []),
    ...(item.proposed_tariffs ? compareTariffs(current.tariffs, item.proposed_tariffs, current.mode === 'sauna') : []),
    ...(item.proposed_policy ? comparePolicy(current, item.proposed_policy) : []),
  ];
}
