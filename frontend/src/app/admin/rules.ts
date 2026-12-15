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
import { uuidv4 } from '../core/format';
import { BookingConfig,TariffPreview } from '../core/api/extended';
import { PriceImpact } from './age-settings';
import { Ready } from './readiness';
import { firstValueFrom } from 'rxjs';
@Component({ imports: [...controls, Ready, PriceImpact], templateUrl: './rules.html' })
export class Page extends Workspace {
  schedule = this.route.snapshot.routeConfig?.path === 'schedule';
  readonly readOnly = this.auth.role() === 'cashier';
  title = this.schedule ? 'Расписание' : 'Тарифы';
  cfg?: BookingConfig;
  remote?: BookingConfig;
  preview?: SchedulePreview;
  price?: TariffPreview;
  source = '';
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
  exception(remove?: string) {
    const s = this.cfg!.schedule;
    if (remove) delete s.exceptions[remove];
    else if (this.date)
      s.exceptions[this.date] ??= structuredClone(s.week[new Date(this.date + 'T12:00Z').getUTCDay()] || []);
    this.invalidate();
  }
  calendar(remove?: string) {
    if (remove) delete this.cfg!.schedule.calendar[remove];
    else if (this.date) this.cfg!.schedule.calendar[this.date] ??= 'holiday';
    this.invalidate();
  }
  rule(r?: Tariff) {
    const sauna = this.cfg!.mode === 'sauna';
    this.cfg!.tariffs.rules.push({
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
    });
    this.invalidate();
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
    if (!this.schedule) {
      const show = (r: Tariff) =>
        [
          r.valid_from,
          r.valid_until,
          r.day_types.map((t) => this.labels[t]).join(', '),
          r.start_minute + '–' + r.end_minute + ' мин',
          r.duration_minutes + ' мин',
          this.money(r.adult_kopecks || r.hourly_kopecks),
          this.money(r.child_kopecks || r.extra_hourly_kopecks),
        ].join(' · ');
      const rows = a.tariffs.rules.map(show),
        next = b.tariffs.rules.map(show);
      return [
        ...rows.filter((r) => !next.includes(r)).map((r) => 'Было ' + r),
        ...next.filter((r) => !rows.includes(r)).map((r) => 'Станет ' + r),
      ];
    }
    const lines: string[] = [];
    for (const key of ['week', 'exceptions', 'calendar'] as const) {
      const left = a.schedule[key],
        right = b.schedule[key];
      const show = (v: Slot[] | string) =>
        v == null
          ? 'нет'
          : typeof v === 'string'
            ? this.labels[v as keyof typeof this.labels]
            : v.map((s) => s.start + '–' + s.end + ' ' + this.names[s.gender]).join(', ') || 'Закрыто';
      for (const k of new Set([...Object.keys(left), ...Object.keys(right)]))
        if (show(left[k]) !== show(right[k]))
          lines.push((this.week[k] || k) + ' · ' + show(left[k]) + ' → ' + show(right[k]));
    }
    return lines;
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
    this.run(
      () => this.test(),
      () => this.latest(),
    );
  }
  publish() {
    if (
      this.readOnly ||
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
