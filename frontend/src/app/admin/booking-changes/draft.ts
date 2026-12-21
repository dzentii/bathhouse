import type { ChangeInput, ManagedDepartment, Slot } from '../../core/api/contract';
import { addDays, todayEkb } from '../../core/format';

type Day = NonNullable<ChangeInput['days']>[number];
type Field = NonNullable<ChangeInput['price_change']>['fields'][number];
type Part = NonNullable<ChangeInput['copy']>[number];
export type Action = 'days' | 'price' | 'copy' | 'restore';
export type DayDraft = {
  date: string;
  type: Day['day_type'] | '';
  mode: 'keep' | 'closed' | 'reset' | 'custom';
  slots: Slot[];
};

export function dayDraftSummary(day: DayDraft): string {
  const date = day.date ? day.date.split('-').reverse().join('.') : 'Дата не выбрана';
  const type = {
    '': 'тип дня без изменений',
    weekday: 'будний день',
    weekend: 'выходной',
    holiday: 'праздник',
    default: 'сбросить тип дня',
  }[day.type || ''];
  const intervals = {
    keep: 'расписание без изменений',
    closed: 'закрыть день',
    reset: 'вернуть расписание по неделе',
    custom: `${day.slots.length} ${day.slots.length === 1 ? 'интервал' : day.slots.length >= 2 && day.slots.length <= 4 ? 'интервала' : 'интервалов'}`,
  }[day.mode];
  return `${date} · ${type} · ${intervals}`;
}

export const copyParts: { key: Part; label: string }[] = [
  { key: 'week', label: 'Недельное расписание' },
  { key: 'exceptions', label: 'Все исключения и календарь' },
  { key: 'tariffs', label: 'Тарифы' },
  { key: 'policy', label: 'Правила бронирования, возрастные ограничения и их будущие изменения' },
];
export const priceFields: Record<'sauna' | 'session', { key: Field; label: string }[]> = {
  session: [
    { key: 'adult', label: 'Взрослый' },
    { key: 'child', label: 'Детский' },
  ],
  sauna: [
    { key: 'hourly', label: 'Час' },
    { key: 'extra_hourly', label: 'Дополнительный гость за час' },
  ],
};

export function isBookingAudit(id: string) {
  return /^booking-audit:[1-9]\d*$/.test(id);
}

export function validDate(date: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) && addDays(date, 0) === date;
}

export function basisPoints(percent: string) {
  const value = percent.trim().replace(',', '.').replace('−', '-');
  if (!/^[+-]?\d+(\.\d{1,2})?$/.test(value)) return 0;
  const points = Math.round(Number(value) * 100);
  return points !== 0 && points >= -9999 && points <= 100000 ? points : 0;
}

export function newSlot(): Slot {
  return { start: '09:00', end: '10:00', gender: 'mixed' };
}

function buildDays(days: DayDraft[], today: string): Day[] {
  if (!days.length || days.length > 90 || new Set(days.map((d) => d.date)).size !== days.length)
    throw new Error('Выберите от 1 до 90 разных дат.');
  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  return days.map(({ date, type, mode, slots }) => {
    if (!validDate(date) || date < today) throw new Error('Укажите даты с сегодняшнего дня по Екатеринбургу.');
    const day: Day = { date };
    if (type) day.day_type = type;
    if (mode === 'keep' && !type) throw new Error(date + ' · Выберите тип дня или измените интервалы.');
    if (mode === 'reset') day.reset_slots = true;
    if (mode === 'closed') day.slots = [];
    if (mode === 'custom') {
      if (!slots.length || slots.length > 48) throw new Error(date + ' · Укажите от 1 до 48 интервалов.');
      day.slots = slots.map((s) => ({ ...s })).sort((a, b) => a.start.localeCompare(b.start));
      let last = '';
      for (const s of day.slots) {
        if (
          !time.test(s.start) ||
          (!time.test(s.end) && s.end !== '24:00') ||
          s.start >= s.end ||
          s.start < last ||
          !['mixed', 'male', 'female'].includes(s.gender)
        )
          throw new Error(date + ' · Проверьте время, назначение и пересечения интервалов.');
        last = s.end;
      }
    }
    return day;
  });
}

export class ChangeDraft {
  action: Action = 'days';
  source = '';
  parts = new Set<Part>();
  fields = new Set<Field>();
  percent = '';
  from = todayEkb();
  until = '';
  days: DayDraft[] = [];
  restore = '';

  constructor() {
    this.addDay();
  }

  addDay() {
    const prev = this.days.at(-1)?.date ?? '';
    let date = validDate(prev) ? addDays(prev, 1) : todayEkb();
    while (this.days.some((d) => d.date === date)) date = addDays(date, 1);
    this.days.push({ date, type: '', mode: 'keep', slots: [newSlot()] });
  }

  build(targets: ManagedDepartment[], source?: ManagedDepartment, today = todayEkb()): ChangeInput {
    const department_ids = targets.map((d) => d.id);
    if (!targets.length || targets.length > 20 || new Set(department_ids).size !== targets.length)
      throw new Error('Выберите от 1 до 20 разных отделений.');
    if (this.action === 'restore') {
      if (targets.length !== 1 || !isBookingAudit(this.restore))
        throw new Error('Выберите запись в истории отделения.');
      return { department_ids, restore_before: this.restore };
    }
    if (this.action === 'days') return { department_ids, days: buildDays(this.days, today) };
    const mode = targets[0].mode;
    if (mode === 'info' || targets.some((d) => d.mode !== mode)) throw new Error('Выберите отделения одного типа.');
    if (this.action === 'copy') {
      if (!source || source.id !== this.source || source.mode !== mode || department_ids.includes(source.id))
        throw new Error('Выберите отдельный источник того же типа.');
      if (!this.parts.size) throw new Error('Выберите разделы для копирования.');
      return { department_ids, source_department_id: source.id, copy: [...this.parts] };
    }
    const basis_points = basisPoints(this.percent);
    if (!basis_points) throw new Error('Укажите ненулевое изменение от −99,99 до +1000 % с точностью до сотых.');
    if (
      !validDate(this.from) ||
      this.from < today ||
      (this.until && (!validDate(this.until) || this.until <= this.from))
    )
      throw new Error('Начало периода не может быть в прошлом. Конец должен быть позже начала.');
    const fields = [...this.fields];
    if (!fields.length || fields.some((key) => !priceFields[mode].some((f) => f.key === key)))
      throw new Error('Выберите подходящие виды цен.');
    return {
      department_ids,
      price_change: { valid_from: this.from, ...(this.until ? { valid_until: this.until } : {}), basis_points, fields },
    };
  }
}
