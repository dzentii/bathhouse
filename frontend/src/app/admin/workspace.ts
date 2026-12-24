import { shortRef } from '../core/numbers';
import {
  ChangeDetectorRef,
  Component,
  Directive,
  HostListener,
  inject,
  input,
  output,
  DestroyRef,
  signal,
} from '@angular/core';
import { FormsModule, NgModel } from '@angular/forms';
import { ActivatedRoute, RouterLink, Router } from '@angular/router';
import { AdminAuth } from '../core/admin-auth.service';
import { effectiveBaths } from '../core/staff-access';
import { dateTimeEkb, formatMoney, todayEkb, addDays } from '../core/format';
import { ManagedBath, ManagedDepartment, Quote } from '../core/api/contract';
import { Staff, StaffError } from '../core/api/staff';

export function iso(value: string) {
  return value ? value + (value.length === 16 ? ':00' : '') + '+05:00' : '';
}
export function local(iso: string | null) {
  return iso ? new Date(Date.parse(iso) + 18000000).toISOString().slice(0, 16) : '';
}
export const names: Record<string, string> = {
  drink: 'Напитки',
  hygiene: 'Предметы гигиены',
  rental: 'Прокат белья',
  storage: 'Камера хранения',
  service: 'Другие услуги',
  pass: 'Абонемент на месяц',
  ticket: 'Билет',
  overtime: 'Доплата',
  refund: 'Возврат',
    move_charge: 'Доплата при переносе',
    move_refund: 'Возврат разницы при переносе',
  cash: 'Наличные',
  card: 'Карта',
  phone: 'Телефон',
  web: 'Сайт',
  front_desk: 'Ручная бронь',
  cashier: 'Касса',
  confirmed: 'Подтверждён',
  cancelled: 'Отменён',
  held: 'Удержание',
  booked: 'Занято',
  blocked: 'Блокировка',
  ready: 'Готово',
  pending: 'Ожидание',
  error: 'Ошибка',
  released: 'Освобождён',
  expired: 'Истёк',
  draft: 'Черновик',
  session: 'Сеансы',
  sauna: 'Сауна',
  info: 'На месте',
  male: 'Мужское',
  female: 'Женское',
  mixed: 'Общее',
};
export function dirtyGuard(c: { dirty?: boolean | (() => boolean) }) {
  return !(typeof c.dirty === 'function' ? c.dirty() : c.dirty) || confirm('Выйти без сохранения изменений?');
}
@Directive()
export abstract class Workspace {
  readonly ref = shortRef;
  readonly api = inject(Staff);
  readonly auth = inject(AdminAuth);
  readonly route = inject(ActivatedRoute);
  readonly router = inject(Router);
  readonly cd = inject(ChangeDetectorRef);
  readonly life = inject(DestroyRef);
  readonly params = this.route.snapshot.queryParams;
  readonly money = formatMoney;
  readonly dt = dateTimeEkb;
  readonly names = names;
  readonly today = todayEkb();
  readonly tomorrow = addDays(this.today, 1);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly note = signal('');
  dirty = false;
  baths: ManagedBath[] = [];
  deps: ManagedDepartment[] = [];
  bath = Number(this.params['bath_id'] || sessionStorage.getItem('sb-staff:bath')) || 0;
  dep = String(this.params['department_id'] || '');
  scopeReady = false;
  get current() {
    return this.deps.find((d) => d.id === this.dep);
  }
  get base() {
    return 'departments/' + encodeURIComponent(this.dep);
  }
  readonly me = this.auth.employee()!;
  get workRole() {
    return this.auth.role?.() || this.me.role;
  }
  get admin() {
    return this.auth.can('orders');
  }
  seats(q: Quote) {
    return q.mode === 'info' ? 'Без выбора места' : q.resources.map((r) => r.label).join(', ');
  }
  bathName(id: number) {
    return this.baths.find((b) => b.id === id)?.name || 'Баня №' + id;
  }
  // An unfiltered view may include records from a bath whose access just expired.
  retainsAccess(ids: number[]) {
    return this.scopeReady && ids.includes(this.bath);
  }
  updateBaths(rows: ManagedBath[]) {
    const employee = this.auth.employee();
    const ids = employee && effectiveBaths(employee);
    this.baths = ids == null ? rows : rows.filter((b) => ids.includes(b.id));
    this.cd.markForCheck();
  }
  async initScope(optional = false, selectFirst = true) {
    this.updateBaths(await this.api.all<ManagedBath>('baths'));
    if (!this.baths.some((b) => b.id === this.bath))
      this.bath = optional && this.baths.length !== 1 ? 0 : this.baths[0]?.id || 0;
    await this.loadDeps(selectFirst);
    if (selectFirst && !this.params['department_id']) {
      const remembered = sessionStorage.getItem('sb-staff:dep:' + this.bath);
      if (remembered && this.deps.some(d => d.id === remembered)) this.dep = remembered;
    }
    if (this.bath && (this.params['bath_id'] || ['departments','hall'].includes(this.route.routeConfig?.path || ''))) sessionStorage.setItem('sb-staff:bath', String(this.bath));
    this.scopeReady = true;
    this.cd.markForCheck();
  }
  async loadDeps(first: boolean) {
    this.deps = this.bath ? await this.api.all<ManagedDepartment>('baths/' + this.bath + '/departments') : [];
    if (['hall', 'schedule', 'tariffs', 'blocks'].includes(this.route.routeConfig?.path || ''))
      this.deps = this.deps.filter((d) => d.mode !== 'info');
    if (!this.deps.some((d) => d.id === this.dep)) this.dep = first ? this.deps[0]?.id || '' : '';
  }
  async run(fn: () => Promise<unknown>, onConflict?: () => Promise<unknown>) {
    if (this.busy() || this.life.destroyed) return;
    this.busy.set(true);
    this.error.set('');
    this.note.set('');
    try {
      await fn();
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : 'Ошибка загрузки');
      if (e instanceof StaffError) {
        if (e.uncertain) this.error.update((s) => s + ' Результат не подтверждён. Повторите прежний запрос.');
        if (e.status === 409 && e.code !== 'last_owner' && !e.uncertain && onConflict) {
          try {
            await onConflict();
            this.error.update((s) => s + ' Данные обновлены. Сверьте изменения перед повтором.');
          } catch {
            this.error.update((s) => s + ' Не удалось обновить данные.');
          }
        }
      }
    } finally {
      this.busy.set(false);
      this.cd.markForCheck();
    }
  }
  refresh(): void {}
  @HostListener('document:visibilitychange') visible() {
    if (!document.hidden && !this.dirty && !this.busy() && this.auth.token) this.refresh();
  }
  @HostListener('window:beforeunload', ['$event']) leave(e: BeforeUnloadEvent) {
    if (this.dirty) e.preventDefault();
  }
}
@Component({
  selector: 'work-status',
  template: `
    @if (page().busy()) {
      <p role="status">Выполняем запрос…</p>
    }
    @if (page().error()) {
      <p role="alert" class="work-error">{{ page().error() }}</p>
    }
    @if (page().note()) {
      <p role="status" class="work-note">{{ page().note() }}</p>
    }
    @if (page().scopeReady && !page().baths.length) {
      <p>Нет доступных бань. Обратитесь к владельцу для настройки доступа.</p>
    }
  `,
})
export class Status {
  page = input.required<Workspace>();
}
@Component({
  selector: 'work-scope',
  imports: [FormsModule],
  template: ` <div class="work-row">
    @if (p().baths.length === 1 && p().bath === p().baths[0].id) {
      <strong>{{p().baths[0].name}}</strong>
    } @else {
    <label
      >Баня<select
        [disabled]="p().busy()"
        #bathSelect="ngModel"
        [ngModel]="p().bath"
        (ngModelChange)="choose($event, true, bathSelect)"
      >
        @if (all()) {
          <option [ngValue]="0">Все доступные</option>
        }
        @for (b of p().baths; track b.id) {
          <option [ngValue]="b.id">{{ b.name }}{{ b.active ? '' : ' · архив' }}</option>
        }
      </select></label
    >
    }
    @if (departments() && p().bath) {
      <label
        >Отделение<select
          [disabled]="p().busy()"
          #depSelect="ngModel"
          [ngModel]="p().dep"
          (ngModelChange)="choose($event, false, depSelect)"
        >
          @if (anyDep()) {
            <option value="">Все отделения</option>
          }
          @for (d of p().deps; track d.id) {
            <option [value]="d.id">{{ d.name }}{{ d.active ? '' : ' · архив' }}</option>
          }
        </select></label
      >
    }
  </div>`,
})
export class Scope {
  p = input.required<Workspace>();
  all = input(false);
  anyDep = input(false);
  departments = input(true);
  changed = output<void>();
  async choose(v: string | number, bath: boolean, select: NgModel) {
    const p = this.p();
    if (!dirtyGuard(p)) {
      select.control.setValue(bath ? p.bath : p.dep, { emitViewToModelChange: false });
      return;
    }
    if (bath) {
      const previous = { bath: p.bath, dep: p.dep, deps: p.deps };
      p.bath = Number(v);
      p.dep = '';
      await p.run(() => p.loadDeps(!this.anyDep()));
      if (p.error()) {
        Object.assign(p, previous);
        select.control.setValue(p.bath, { emitViewToModelChange: false });
        p.cd.markForCheck();
        return;
      }
      sessionStorage.setItem('sb-staff:bath', String(v));
    } else p.dep = String(v);
    if (p.bath && p.dep) sessionStorage.setItem('sb-staff:dep:' + p.bath, p.dep);
    p.dirty = false;
    this.changed.emit();
  }
}
export const controls = [FormsModule, RouterLink, Status, Scope];
