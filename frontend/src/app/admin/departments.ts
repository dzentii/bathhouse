import { Extras } from './extras';
import { Component, viewChild } from '@angular/core';
import { ArchiveReview } from './baths/archive';
import { StaffError } from '../core/api/staff';
import { Workspace, controls, iso, local, dirtyGuard } from './workspace';
import {
  ManagedDepartment,
  ManagedLayout,
  ManagedResource,
  Department,
  NewBookingSetup,
} from '../core/api/contract';
import {
  BookingPolicy,
  WalkStatus,
  WalkPolicy as WalkSetup,
  TariffPreview,
  BookingConfig,
} from '../core/api/extended';
import { agePolicy, validAges, validSchedule } from '../core/family';
import { todayEkb, addDays, toMinutes } from '../core/format';
import { AgeFields, PriceImpact } from './age-settings';
import { Ready } from './readiness';
@Component({ imports: [...controls, Extras, Ready, AgeFields, PriceImpact, ArchiveReview], templateUrl: './departments.html' })
export class Page extends Workspace {
  goodsOpen = false;
  private readonly archive = viewChild.required(ArchiveReview);
  private syncTimer?: ReturnType<typeof setTimeout>;
  retryRecord = false;
  record?: ManagedDepartment;
  info?: Department;
  policy?: BookingPolicy;
  walk?: WalkStatus;
  setup?: WalkSetup;
  name = '';
  description = '';
  mode: Department['mode'] = 'session';
  active = false;
  start = '09:00';
  end = '10:00';
  places = 1;
  max = 5;
  price?: number;
  pause = '';
  syncReason = '';
  conflict = '';
  resources: ManagedResource[] = [];
  setChannel(id: string, channel: string) {
    if (!this.policy) return;
    for (const key of ['counter_resource_ids', 'online_resource_ids'] as const) {
      const ids = (this.policy[key] ?? []).filter((i) => i !== id);
      if (key === channel) ids.push(id);
      this.policy[key] = ids;
    }
    this.editSettings();
  }
  kopecks(rubles: number | null) {
    return rubles == null ? undefined : Math.round(rubles * 100);
  }
  checkOvertime(p: WalkSetup | BookingPolicy) {
    const m = p.overtime_minutes,
      k = p.overtime_kopecks;
    if (m == null || !Number.isInteger(m) || m < 1 || m > 1440 || k == null || k < 0 || k > 100000000)
      throw new Error('Проверьте интервал и сумму доплаты. Для отключения укажите цену 0.');
  }
  initialSchedule = '';
  impact?: TariffPreview;
  sampleStart = this.tomorrow + 'T10:00';
  sampleEnd = this.tomorrow + 'T11:00';
  sampleAdults = 1;
  sampleChildren = '';
  sampleSeats = 1;
  addChange() {
    const rows = this.policy!.age_schedule!;
    if (rows.length >= 32) return;
    const prev = rows.at(-1);
    const valid_from = prev?.valid_from ? addDays(prev.valid_from, 1) : this.tomorrow;
    rows.push({ ...agePolicy(this.policy, valid_from), valid_from });
    this.editSettings();
  }
  checkAge(p: WalkSetup | BookingPolicy) {
    if (!validAges(p))
      throw new Error(
        'Проверьте возрастные границы от 1 до 18 лет. Детский порог должен быть ниже полного. Лимит детей от 0 до 1000.',
      );
    if ('age_schedule' in p && !validSchedule(p.age_schedule ?? [], todayEkb()))
      throw new Error(
        'Укажите до 32 будущих дат по возрастанию без повторов и проверьте пороги и лимиты каждой даты.',
      );
  }
  testAges() {
    this.run(async () => {
      const p = this.policy!;
      this.checkAge(p);
      const ages = this.sampleChildren.trim() ? this.sampleChildren.split(',').map((a) => a.trim()) : [];
      if (
        !this.sampleStart ||
        !this.sampleEnd ||
        this.sampleStart >= this.sampleEnd ||
        !Number.isInteger(this.sampleAdults) ||
        this.sampleAdults < 1 ||
        !Number.isInteger(this.sampleSeats) ||
        this.sampleSeats < 1 ||
        this.sampleSeats > this.resources.length ||
        ages.some((a) => !/^\d{1,2}$/.test(a) || +a > 17)
      )
        throw new Error('Проверьте время, состав и число мест для примера.');
      const { tariffs } = await this.api.get<BookingConfig>('tariffs/' + encodeURIComponent(this.dep));
      this.impact = await this.api.send<TariffPreview>(this.base + '/tariff-preview', {
        tariffs,
        age_schedule: p.age_schedule,
        selection: {
          department_id: this.dep,
          starts_at: iso(this.sampleStart),
          ends_at: iso(this.sampleEnd),
          resource_ids: this.resources.slice(0, this.sampleSeats).map((r) => r.id),
          guests: [
            { category: 'adult', count: this.sampleAdults },
            ...ages.map((age) => ({ category: 'child', age: +age, count: 1 })),
          ],
        },
      });
    });
  }
  settingsDirty = false;
  editSettings() {
    this.impact = undefined;
    this.settingsDirty = true;
    this.dirty = true;
  }
  constructor() {
    super();
    this.life.onDestroy(() => clearTimeout(this.syncTimer));
    this.run(async () => {
      await this.initScope();
      await this.read();
    });
  }
  get walkPath() {
    return 'walkins/' + encodeURIComponent(this.dep);
  }
  reset() {
    clearTimeout(this.syncTimer);
    this.retryRecord = false;
    this.resources = [];
    this.record = undefined;
    this.info = undefined;
    this.impact = undefined;
    this.policy = undefined;
    this.walk = undefined;
    this.setup = undefined;
    this.conflict = '';
    this.dirty = false;
    this.settingsDirty = false;
    this.syncReason = '';
    this.name = '';
    this.description = '';
    this.active = false;
    this.price = undefined;
  }
  async read() {
    this.reset();
    if (!this.dep) return;
    const d = (this.record = await this.api.get<ManagedDepartment>(this.base));
    this.name = d.name;
    this.description = d.description;
    this.mode = d.mode;
    this.active = d.active;
    if (d.sync_status === 'pending') this.waitForSync();
    if (d.sync_status !== 'ready') return;
    this.info = d.active ? await this.api.get<Department>(this.base + '/info') : undefined;
    if (d.mode === 'info') {
      this.walk = await this.api.get<WalkStatus>(this.walkPath);
      this.setup = {
        overtime_minutes: 30,
        overtime_kopecks: 0,
        ...this.walk.policy,
        ...agePolicy(this.walk.policy, this.today),
      };
      this.price = this.setup.unit_kopecks ? this.setup.unit_kopecks / 100 : undefined;
    } else {
      const policy = await this.api.get<BookingPolicy>(this.base + '/booking-policy');
      this.policy = {
        overtime_minutes: 30,
        overtime_kopecks: 0,
        ...policy,
        ...(d.mode === 'session'
          ? {
              ...agePolicy(policy, this.today),
              age_schedule: (policy.age_schedule ?? [])
                .filter((r) => r.valid_from > this.today)
                .map((r) => ({ ...r, max_minors_per_adult: r.max_minors_per_adult ?? 0 })),
            }
          : { sauna_deposit_percent: policy.sauna_deposit_percent ?? 0 }),
        counter_resource_ids: policy.counter_resource_ids ?? [],
      };
      this.initialSchedule = JSON.stringify(this.policy.age_schedule ?? []);
      const registry: ManagedResource[] = [];
      for (;;) {
        const page = await this.api.get<ManagedLayout>(this.base + '/resources', {
          limit: 100,
          offset: registry.length,
        });
        registry.push(...page.resources);
        if (!page.limit || page.resources.length < page.limit) break;
      }
      this.resources = registry.filter((r) => r.active);
      const active = new Set(this.resources.map((r) => r.id));
      for (const key of ['counter_resource_ids', 'online_resource_ids'] as const)
        this.policy[key] = (this.policy[key] ?? []).filter((id) => active.has(id));
      this.pause = local(this.policy.sales_paused_until);
    }
  }
  private waitForSync() {
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      if (this.life.destroyed || this.record?.sync_status !== 'pending') return;
      if (this.busy()) return this.waitForSync();
      this.run(async () => {
        await this.afterSave('sync', this.record);
        if (this.record?.sync_status === 'ready') this.note.set('Синхронизация завершена.');
      });
    }, 2500);
  }
  override refresh() {
    if (this.dep && !this.dirty) this.change();
  }
  reload() {
    if (dirtyGuard(this)) this.change();
  }
  change() {
    this.run(() => this.read());
  }
  create() {
    if (!dirtyGuard(this)) return;
    this.dep = '';
    this.reset();
    this.mode = 'session';
    this.start = '09:00';
    this.end = '10:00';
  }
  initial(): NewBookingSetup {
    const sauna = this.mode === 'sauna',
      count = sauna ? 1 : this.places,
      duration = toMinutes(this.end) - toMinutes(this.start);
    if (!this.price || this.price < 0 || duration <= 0 || count < 1 || count > 500 || !Number.isInteger(count))
      throw new Error('Проверьте цену, интервал и количество мест от 1 до 500.');
    const amount = Math.round(this.price * 100);
    return {
      base_guests: 1,
      max_guests: this.max,
      min_duration_minutes: sauna ? 60 : duration,
      duration_step_minutes: 30,
      start_step_minutes: 30,
      buffer_minutes: 0,
      schedule: {
        week: Object.fromEntries(
          Array.from({ length: 7 }, (_, i) => [i, [{ start: this.start, end: this.end, gender: 'mixed' }]]),
        ),
        exceptions: {},
        calendar: {},
      },
      tariffs: {
        rules: [
          {
            id: 'base',
            valid_from: this.today,
            valid_until: '2100-01-01',
            day_types: ['weekday', 'weekend', 'holiday'],
            start_minute: 0,
            end_minute: 1440,
            duration_minutes: sauna ? 0 : duration,
            adult_kopecks: sauna ? 0 : amount,
            child_kopecks: sauna ? 0 : amount,
            hourly_kopecks: sauna ? amount : 0,
            extra_hourly_kopecks: 0,
          },
        ],
      },
      resources: Array.from({ length: count }, (_, i) => ({
        label: sauna ? 'Сауна' : String(i + 1),
        x: sauna ? 500 : 25 + (i % 20) * 50,
        y: sauna ? 500 : 20 + Math.floor(i / 20) * 40,
      })),
    };
  }
  // Saving one section must leave pending changes in the other one intact.
  private async afterSave(kind: string, previous?: ManagedDepartment) {
    const card =
      previous && kind !== 'record'
        ? {
            ...(this.name !== previous.name && { name: this.name }),
            ...(this.active !== previous.active && { active: this.active }),
            ...(kind !== 'info' && this.description !== previous.description && { description: this.description }),
          }
        : {};
    const settings =
      this.settingsDirty && kind !== 'walk' && kind !== 'policy'
        ? {
            initialSchedule: this.initialSchedule,
            policy: this.policy,
            pause: this.pause,
            setup: this.setup,
            price: this.price,
          }
        : undefined;
    try {
      await this.loadDeps(false);
      await this.read();
    } finally {
      Object.assign(this, card, settings);
      this.settingsDirty = !!settings;
      this.dirty = this.settingsDirty || !!Object.keys(card).length;
      if (this.dirty) this.note.update((n) => n + ' В другой части формы остались несохранённые изменения.');
    }
  }
  save(kind: string) {
    if (kind !== 'record' && this.retryRecord) return;
    const r = this.record;
    this.run(
      async () => {
        if (this.conflict && !confirm('Карточка обновлена. Сохранить изменения с новой версией?')) return;
        if (kind === 'walk' && this.setup) {
          if (!this.price || this.price < 0) throw new Error('Укажите цену за человека');
          this.checkAge(this.setup);
          this.checkOvertime(this.setup);
          if (this.setup.child_kopecks != null && this.setup.child_kopecks < 0)
            throw new Error('Проверьте детскую цену.');
          await this.api.send(this.walkPath, {
            ...this.setup,
            child_overtime_kopecks: this.setup.child_kopecks == null ? undefined : this.setup.child_overtime_kopecks,
            unit_kopecks: Math.round(this.price * 100),
          }, 'PUT');
        } else if (kind === 'policy' && this.policy) {
          const p = this.policy;
          if (this.mode === 'session') this.checkAge(p);
          this.checkOvertime(p);
          if (!p.online_sales_enabled && (!p.sales_pause_reason.trim() || !this.pause))
            throw new Error('Укажите срок и причину паузы');
          await this.api.send(
            this.base + '/booking-policy',
            {
              ...p,
              age_schedule:
                this.mode === 'session' && JSON.stringify(p.age_schedule) !== this.initialSchedule
                  ? p.age_schedule
                  : undefined,
              child_from_age: this.mode === 'session' ? p.child_from_age : undefined,
              full_from_age: this.mode === 'session' ? p.full_from_age : undefined,
              max_minors_per_adult: this.mode === 'session' ? p.max_minors_per_adult : undefined,
              sauna_extra_from_age: this.mode === 'sauna' ? p.sauna_extra_from_age : undefined,
              sauna_deposit_percent: this.mode === 'sauna' ? p.sauna_deposit_percent : undefined,
              sales_paused_until: p.online_sales_enabled ? null : iso(this.pause),
              sales_pause_reason: p.online_sales_enabled ? '' : p.sales_pause_reason,
            },
            'PATCH',
          );
        } else if (kind === 'info' && this.info)
          await this.api.send(
            this.base + '/info',
            { version: this.info.version, description: this.description },
            'PUT',
          );
        else if (kind === 'retry' && r)
          await this.api.send(this.base + '/sync-retry', { version: r.version, reason: this.syncReason.trim() });
        else if (r) {
          const patch = {
            ...(this.name !== r.name ? { name: this.name.trim() } : {}),
            ...(this.active !== r.active ? { active: this.active } : {}),
            ...(this.description !== r.description ? { description: this.description } : {}),
          };
          if (!Object.keys(patch).length) throw new Error('Нет изменений');
          if (!this.retryRecord && patch.active === false && !await this.archive().ask(this.bath, r.id)) return;
          if (!this.retryRecord && patch.active && !confirm('Восстановить отделение?')) return;
          try {
            await this.api.send(this.base, { version: r.version, ...patch }, 'PATCH');
            this.retryRecord = false;
          } catch (e) {
            this.retryRecord = e instanceof StaffError && e.uncertain;
            throw e;
          }
        } else {
          const d = await this.api.send<ManagedDepartment>('baths/' + this.bath + '/departments', {
            name: this.name.trim(),
            description: this.description,
            active: this.active,
            mode: this.mode,
            ...(this.mode === 'info' ? {} : { booking_setup: this.initial() }),
          });
          this.dep = d.id;
          this.record = d;
        }
        this.note.set('Сохранено. Статус синхронизации можно обновить без повторного создания.');
        await this.afterSave(kind, r);
      },
      async () => {
        if (!r) return;
        if (kind === 'policy' && this.policy) {
          const p = await this.api.get<BookingPolicy>(this.base + '/booking-policy');
          this.policy.version = p.version;
          this.conflict =
            'Вместимость ' +
            p.base_guests +
            '–' +
            p.max_guests +
            ' · минимум ' +
            p.min_duration_minutes +
            ' мин · шаги ' +
            p.start_step_minutes +
            '/' +
            p.duration_step_minutes +
            ' · уборка ' +
            p.buffer_minutes +
            ' · ' +
            p.sales_pause_reason;
        } else if (kind === 'walk' && this.setup) {
          this.walk = await this.api.get<WalkStatus>(this.walkPath);
          const p = this.walk.policy;
          this.setup.version = p.version;
          this.conflict =
            this.money(p.unit_kopecks) + ' · ' + p.duration_minutes + ' мин · ' + p.capacity + ' чел.';
        } else {
          const fresh = await this.api.get<ManagedDepartment>(this.base);
          if (this.name === r.name) this.name = fresh.name;
          if (this.description === r.description) this.description = fresh.description;
          if (this.active === r.active) this.active = fresh.active;
          this.record = fresh;
          this.conflict =
            fresh.name + ' · ' + fresh.description + ' · ' + (fresh.active ? 'активно' : 'архив');
          if (fresh.sync_status === 'pending') this.waitForSync();
          this.info = fresh.active && fresh.sync_status === 'ready' ? await this.api.get<Department>(this.base + '/info') : undefined;
        }
      },
    );
  }
}
