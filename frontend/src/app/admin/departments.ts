import { Component } from '@angular/core';
import { Workspace, controls, iso, local, dirtyGuard } from './workspace';
import {
  ManagedDepartment,
  ManagedLayout,
  ManagedResource,
  Department,
  BookingPolicy,
  WalkStatus,
  WalkSetup,
  NewBookingSetup,
} from '../core/api/contract';
import { Ready } from './readiness';
import { toMinutes } from '../core/format';
@Component({ imports: [...controls, Ready], templateUrl: './departments.html' })
export class Page extends Workspace {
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
  toggleReserve(id: string) {
    if (!this.policy) return;
    const ids = this.policy.counter_resource_ids ?? [];
    this.policy.counter_resource_ids = ids.includes(id) ? ids.filter((i) => i !== id) : [...ids, id];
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
  settingsDirty = false;
  editSettings() {
    this.settingsDirty = true;
    this.dirty = true;
  }
  constructor() {
    super();
    this.run(async () => {
      await this.initScope();
      await this.read();
    });
  }
  get walkPath() {
    return 'walkins/' + encodeURIComponent(this.dep);
  }
  reset() {
    this.resources = [];
    this.record = undefined;
    this.info = undefined;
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
    this.info = this.record.active ? await this.api.get<Department>(this.base + '/info') : undefined;
    if (d.sync_status !== 'ready') return;
    if (d.mode === 'info') {
      this.walk = await this.api.get<WalkStatus>(this.walkPath);
      this.setup = { overtime_minutes: 30, overtime_kopecks: 0, ...this.walk.policy };
      this.price = this.setup.unit_kopecks ? this.setup.unit_kopecks / 100 : undefined;
    } else {
      const policy = await this.api.get<BookingPolicy>(this.base + '/booking-policy');
      this.policy = {
        overtime_minutes: 30,
        overtime_kopecks: 0,
        ...policy,
        counter_resource_ids: policy.counter_resource_ids ?? [],
      };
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
      this.pause = local(this.policy.sales_paused_until);
    }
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
        ? { policy: this.policy, pause: this.pause, setup: this.setup, price: this.price }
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
    const r = this.record;
    this.run(
      async () => {
        if (kind === 'walk' && this.setup) {
          if (!this.price || this.price < 0) throw new Error('Укажите цену за человека');
          this.checkOvertime(this.setup);
          if (this.setup.child_kopecks != null && this.setup.child_kopecks < 0)
            throw new Error('Проверьте детскую цену.');
          await this.api.send(this.walkPath, { ...this.setup, unit_kopecks: Math.round(this.price * 100) }, 'PUT');
        } else if (kind === 'policy' && this.policy) {
          const p = this.policy;
          this.checkOvertime(p);
          if (!p.online_sales_enabled && (!p.sales_pause_reason.trim() || !this.pause))
            throw new Error('Укажите срок и причину паузы');
          await this.api.send(
            this.base + '/booking-policy',
            {
              ...p,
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
          await this.api.send(this.base, { version: r.version, ...patch }, 'PATCH');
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
          this.conflict = this.money(p.unit_kopecks) + ' · ' + p.duration_minutes + ' мин · ' + p.capacity + ' чел.';
        } else {
          this.record = await this.api.get<ManagedDepartment>(this.base);
          this.info = this.record.active ? await this.api.get<Department>(this.base + '/info') : undefined;
          this.conflict =
            this.record.name + ' · ' + this.record.description + ' · ' + (this.record.active ? 'активно' : 'архив');
        }
      },
    );
  }
}
