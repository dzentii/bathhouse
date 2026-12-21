import { Component } from '@angular/core';
import { Workspace, controls, iso, dirtyGuard } from './workspace';
import {
  ManagedDepartment,
  SchedulePreview,
  Tariff,
  Slot,
  Layout,
  Selection,
} from '../core/api/contract';
import { formatMoney, toMinutes, uuidv4 } from '../core/format';
import { daySlots } from '../core/closures';
import { validDate } from './booking-changes/draft';
import { compareSchedule, compareTariffs } from './booking-changes/comparison';
import { BookingConfig,TariffPreview } from '../core/api/extended';
import { PriceImpact } from './age-settings';
import { Ready } from './readiness';
import { firstValueFrom } from 'rxjs';

export function tariffSummary(rule: Tariff): string {
  const dayLabels = { weekday: 'Будни', weekend: 'Выходные', holiday: 'Праздники' };
  const days = rule.day_types.map((day) => dayLabels[day]).join(', ') || 'Дни не выбраны';
  const time =
    rule.start_minute === 0 && rule.end_minute === 1440
      ? 'весь день'
      : `${minuteTime(rule.start_minute)}–${minuteTime(rule.end_minute)}`;
  const from = shortDate(rule.valid_from);
  const until = shortDate(rule.valid_until);
  const period = `с ${from}${until ? ` до ${until} (не включая)` : ''}`;
  const price =
    rule.duration_minutes > 0
      ? `${rule.duration_minutes} мин · взрослый ${formatMoney(rule.adult_kopecks)} · ребёнок ${formatMoney(rule.child_kopecks)}`
      : `час ${formatMoney(rule.hourly_kopecks)} · дополнительный гость ${formatMoney(rule.extra_hourly_kopecks)}`;
  return `${days} · ${time} · ${period} · ${price}` + (rule.benefits?.length ? ' · Льготы ' + rule.benefits.length : '');
}

export function scheduleDaySummary(label: string, rows: Slot[]): string {
  if (!rows.length) return `${label} · закрыто`;
  const count = rows.length;
  const countLabel =
    count === 1 ? '1 интервал' : count >= 2 && count <= 4 ? `${count} интервала` : `${count} интервалов`;
  return `${label} · ${countLabel} · ${rows[0].start}–${rows[rows.length - 1].end}`;
}

export function tariffMinute(value: string, end = false) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return -1;
  return end && value === '00:00' ? 1440 : toMinutes(value);
}

function minuteTime(value: number): string {
  if (value < 0) return '';
  const hours = Math.floor(value / 60).toString().padStart(2, '0');
  const minutes = (value % 60).toString().padStart(2, '0');
  return `${hours}:${minutes}`;
}

function shortDate(value: string): string {
  return value ? value.split('-').reverse().join('.') : '';
}

@Component({ imports: [...controls, Ready, PriceImpact], templateUrl: './rules.html', styleUrl: './rules.scss' })
export class Page extends Workspace {
  schedule = this.route.snapshot.routeConfig?.path === 'schedule';
  readonly readOnly = this.auth.role() === 'cashier';
  title = this.schedule ? 'Расписание' : 'Тарифы';
  cfg?: BookingConfig;
  remote?: BookingConfig;
  preview?: SchedulePreview;
  price?: TariffPreview;
  source = '';
  openRuleId = '';
  openScheduleKey = '';
  targets: ManagedDepartment[] = [];
  comparison: string[] = [];
  keys = Object.keys;
  days = ['1', '2', '3', '4', '5', '6', '0'];
  week: Record<string, string> = {
    '1': 'Понедельник',
    '2': 'Вторник',
    '3': 'Среда',
    '4': 'Четверг',
    '5': 'Пятница',
    '6': 'Суббота',
    '0': 'Воскресенье',
  };
  dayTypes = ['weekday', 'weekend', 'holiday'] as const;
  labels = { weekday: 'Будни', weekend: 'Выходные', holiday: 'Праздники' };
  readonly targetDate = validDate(this.params['date']) ? String(this.params['date']) : '';
  readonly tariffSummary = tariffSummary;
  readonly minuteTime = minuteTime;
  readonly tariffMinute = tariffMinute;
  get invalidTime() {
    return !this.schedule && this.cfg?.tariffs.rules.some(r => r.start_minute < 0 || r.end_minute <= r.start_minute);
  }
  readonly scheduleSummary = scheduleDaySummary;
  get focusDate() {
    return this.params['department_id'] === this.dep ? this.targetDate : '';
  }
  get focusType() {
    const weekday = new Date(this.focusDate + 'T12:00Z').getUTCDay();
    return this.cfg!.schedule.calendar[this.focusDate] ?? (weekday % 6 === 0 ? 'weekend' : 'weekday');
  }
  get focusSlots() {
    return daySlots(this.cfg!.schedule, this.focusDate).map(s => s.start + '–' + s.end +
      (s.channel === 'online' ? ' (только онлайн)' : s.channel === 'counter' ? ' (только в кассе)' : '')).join(', ') || 'Закрыто';
  }
  scheduleDate(value: string) {
    return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value.split('-').reverse().join('.') : value;
  }
  date = this.tomorrow;
  sample = false;
  start = this.tomorrow + 'T10:00';
  end = this.tomorrow + 'T11:00';
  adults = 1;
  ages = '';
  seatCount = 1;
  constructor() {
    super();
    this.run(async () => {
      await this.initScope();
      await this.read();
    });
  }
  path(id: string) {
    return (this.schedule ? 'schedules/' : 'tariffs/') + encodeURIComponent(id);
  }
  get version() {
    return this.schedule ? this.cfg!.schedule_version : this.cfg!.tariff_version;
  }
  get accepted() {
    return this.schedule ? this.preview?.can_publish : this.price?.can_publish;
  }
  async read() {
    this.cfg = undefined;
    this.invalidate();
    this.dirty = false;
    this.remote = undefined;
    this.source = '';
    this.comparison = [];
    if (!this.dep || this.current?.mode === 'info') return;
    this.cfg = await this.api.get<BookingConfig>(this.path(this.dep));
    this.normalize(this.cfg);
    if (this.targetDate) {
      this.date = this.focusDate || this.tomorrow;
      this.start = this.date + 'T10:00';
      this.end = this.date + 'T11:00';
    }
  }
  normalize(c: BookingConfig) {
    for (const k of this.days) c.schedule.week[k] ??= [];
  }
  change() {
    this.run(() => this.read());
  }
  override refresh() {
    if (!this.dirty && this.dep) this.change();
  }
  invalidate() {
    this.preview = undefined;
    this.price = undefined;
    this.dirty = true;
  }
  add(rows: Slot[]) {
    rows.push({ start: '09:00', end: '10:00', gender: 'mixed' });
    this.invalidate();
  }
  get specialDay() {
    if (!this.cfg || !validDate(this.date)) return undefined;
    const schedule = this.cfg.schedule;
    const day = new Date(this.date + 'T12:00Z');
    const type = schedule.calendar[this.date] ?? (day.getUTCDay() % 6 === 0 ? 'weekend' : 'weekday');
    return {
      label: day.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }),
      tariff: this.labels[type],
      hours: daySlots(schedule, this.date).map(s => s.start + '–' + s.end +
      (s.channel === 'online' ? ' (только онлайн)' : s.channel === 'counter' ? ' (только в кассе)' : '')).join(', ') || 'Закрыто',
    };
  }
  closeDay() {
    if (!this.specialDay || !this.cfg || this.readOnly) return;
    const exceptions = this.cfg.schedule.exceptions;
    if (exceptions[this.date]?.length && !confirm('Заменить особые интервалы на ' + this.scheduleDate(this.date) + ' закрытием на весь день?')) return;
    exceptions[this.date] = [];
    this.openScheduleKey = this.date;
    this.invalidate();
  }
  exception(remove?: string) {
    const s = this.cfg!.schedule;
    if (remove) {
      delete s.exceptions[remove];
      this.openScheduleKey = '';
    } else if (this.date) {
      s.exceptions[this.date] ??= structuredClone(s.week[new Date(this.date + 'T12:00Z').getUTCDay()] || []);
      this.openScheduleKey = this.date;
    }
    this.invalidate();
  }
  scheduleToggled(key: string, open: boolean) {
    if (open) this.openScheduleKey = key;
    else if (this.openScheduleKey === key) this.openScheduleKey = '';
  }
  calendar(remove?: string) {
    if (remove) delete this.cfg!.schedule.calendar[remove];
    else if (this.date) this.cfg!.schedule.calendar[this.date] ??= 'holiday';
    this.invalidate();
  }
  addBenefit(r: Tariff) {
    (r.benefits ??= []).push({ name: '', document: '', price_kopecks: 0 });
    this.invalidate();
  }
  removeBenefit(r: Tariff, index: number) {
    r.benefits?.splice(index, 1);
    if (!r.benefits?.length) delete r.benefits;
    this.invalidate();
  }
  rule(r?: Tariff) {
    const sauna = this.cfg!.mode === 'sauna';
    const created: Tariff = {
      ...structuredClone(
        r ?? {
          valid_from: this.date,
          valid_until: '2100-01-01',
          day_types: ['weekday', 'weekend', 'holiday'],
          start_minute: 0,
          end_minute: 1440,
          duration_minutes: sauna ? 0 : 60,
          adult_kopecks: 0,
          child_kopecks: 0,
          hourly_kopecks: 0,
          extra_hourly_kopecks: 0,
        },
      ),
      id: uuidv4(),
    };
    this.cfg!.tariffs.rules.push(created);
    this.openRuleId = created.id;
    requestAnimationFrame(() => {
      if (!this.life.destroyed) document.getElementById('rule-' + created.id)?.scrollIntoView({block:'center'});
    });
    this.invalidate();
  }
  ruleToggled(rule: Tariff, open: boolean) {
    if (!open && this.openRuleId === rule.id) this.openRuleId = '';
  }
  toggle(r: Tariff, k: Tariff['day_types'][number]) {
    r.day_types = r.day_types.includes(k) ? r.day_types.filter((t) => t !== k) : [...r.day_types, k];
    this.invalidate();
  }
  kop = (n: number) => Math.round(n * 100);
  sources() {
    this.run(async () => {
      const catalog = await firstValueFrom(this.api.catalog());
      this.targets = catalog.flatMap((c) =>
        c.departments
          .filter((d) => d.id !== this.dep && d.mode === this.cfg?.mode)
          .map((d) => ({ ...d, name: c.banya.name + ' · ' + d.name })),
      );
    });
  }
  compare(a: BookingConfig, b: BookingConfig) {
    const changes = this.schedule
      ? compareSchedule(a.schedule, b.schedule)
      : compareTariffs(a.tariffs, b.tariffs, a.mode === 'sauna');
    return changes.map(d => d.label + ' · ' + d.before + ' → ' + d.after);
  }
  copy() {
    if (!dirtyGuard(this)) return;
    this.run(async () => {
      const [dst, src] = await Promise.all([
        this.api.get<BookingConfig>(this.path(this.dep)),
        this.api.get<BookingConfig>(this.path(this.source)),
      ]);
      this.cfg = dst;
      this.comparison = this.compare(dst, src);
      this.normalize(src);
      if (this.schedule) dst.schedule = src.schedule;
      else dst.tariffs = src.tariffs;
      this.invalidate();
      await this.test();
    });
  }
  async test() {
    const c = this.cfg!;
    if (this.schedule)
      this.preview = await this.api.send<SchedulePreview>(this.base + '/schedule-preview', { schedule: c.schedule });
    else {
      let selection: Selection | undefined;
      if (this.sample) {
        const seats = await this.api.get<Layout>(this.base + '/resources', {}, true);
        selection = {
          department_id: this.dep,
          starts_at: iso(this.start),
          ends_at: iso(this.end),
          resource_ids: seats.resources.slice(0, c.mode === 'sauna' ? 1 : this.seatCount).map((r) => r.id),
          guests: [
            { category: 'adult', count: this.adults },
            ...this.ages
              .split(',')
              .filter((x) => x.trim())
              .map((a) => ({ category: 'child' as const, age: Number(a), count: 1 })),
          ],
        };
      }
      this.price = await this.api.send<TariffPreview>(this.base + '/tariff-preview', { tariffs: c.tariffs, selection, ...(c.mode==='session' && c.age_schedule ? {age_schedule:c.age_schedule}: {}) });
    }
    if ((this.preview || this.price)?.current_version !== this.version) {
      await this.latest();
      throw new Error('Версия обновилась. Сравните с сервером и повторите проверку.');
    }
  }
  async latest() {
    this.remote = await this.api.get<BookingConfig>(this.path(this.dep));
    this.comparison = this.compare(this.remote, this.cfg!);
    this.invalidate();
  }
  rebase() {
    const dst = this.remote!;
    if (this.schedule) dst.schedule = this.cfg!.schedule;
    else dst.tariffs = this.cfg!.tariffs;
    this.cfg = dst;
    this.remote = undefined;
    this.invalidate();
  }
  check() {
    if (this.invalidTime) return;
    this.run(
      () => this.test(),
      () => this.latest(),
    );
  }
  publish() {
    if (
      this.readOnly ||
      this.invalidTime ||
      !this.accepted ||
      this.remote ||
      !confirm('Опубликовать для отделения «' + this.cfg!.name + '»?')
    )
      return;
    this.run(
      async () => {
        await this.api.send(
          this.path(this.dep),
          {
            version: this.version,
            ...(this.schedule ? { schedule: this.cfg!.schedule } : { tariffs: this.cfg!.tariffs }),
          },
          'PUT',
        );
        this.note.set('Опубликовано');
        await this.read();
      },
      () => this.latest(),
    );
  }
}
