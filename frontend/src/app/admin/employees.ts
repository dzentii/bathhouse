import { Component, signal, Signal } from '@angular/core';
import { roles } from '../core/admin-auth.service';
import { Employee, EmployeePatch, ManagedBath, Order, Shift } from '../core/api/contract';
import { controls, Workspace, dirtyGuard } from './workspace';

export function employeeChanges(a: Employee, b: Employee, password: string) {
  const patch: EmployeePatch = { version: a.version };
  if (a.display_name !== b.display_name) patch.display_name = b.display_name;
  if (a.role !== b.role) patch.role = b.role;
  if (a.active !== b.active) patch.active = b.active;
  if (password) patch.password = password;
  const ids = b.role === 'owner' ? null : (b.bath_ids ?? null);
  if (JSON.stringify(a.bath_ids ?? null) !== JSON.stringify(ids)) patch.bath_ids = ids;
  return patch;
}
@Component({ imports: controls, templateUrl: './employees.html' })
export class Page extends Workspace {
  rows: Employee[] = [];
  roles = roles;
  keys = Object.keys(roles) as Employee['role'][];
  form?: Employee;
  original?: Employee;
  access = 'none';
  password = '';
  conflict = false;
  workBath = 0;
  operations?: { shifts: Signal<Shift[] | null | undefined>; holds: Signal<Order[] | null | undefined> };
  constructor() {
    super();
    this.run(async () => {
      this.baths = await this.api.all<ManagedBath>('baths');
      await this.list();
    });
  }
  async list() {
    this.rows = await this.api.all<Employee>('employees');
  }
  override refresh() {
    this.loadOperations();
    this.run(() => this.list());
  }
  loadOperations() {
    const id = this.original?.id;
    this.operations = undefined;
    if (!id || this.me.role !== 'owner') return;
    // Keep both reads independent of the edit form, including during an emergency lockout.
    const shifts = signal<Shift[] | null | undefined>(undefined);
    const holds = signal<Order[] | null | undefined>(undefined);
    this.operations = { shifts, holds };
    void this.api.all<Shift>('cashier/shifts', { status: 'open', actor_id: id }).then(
      (rows) => shifts.set(rows),
      () => shifts.set(null),
    );
    void this.api.all<Order>('orders', { status: 'held', cashier_id: id }).then(
      (rows) => holds.set(rows),
      () => holds.set(null),
    );
  }
  get openShifts() {
    return this.operations?.shifts()?.filter((s) => !this.workBath || s.bath_id === this.workBath);
  }
  get holds() {
    return this.operations?.holds()?.filter((o) => !this.workBath || o.quote.bath_id === this.workBath);
  }
  private warning(before: Employee, after: Employee) {
    const removed =
      after.bath_ids != null &&
      (before.bath_ids == null || before.bath_ids.some((id) => !after.bath_ids!.includes(id)));
    if (!removed && before.role === after.role && (!before.active || after.active)) return '';
    const shifts = this.operations?.shifts();
    const holds = this.operations?.holds();
    if (shifts?.length === 0 && holds?.length === 0) return '';
    return [
      'Во всех банях открытых смен — ' +
        (shifts?.length ?? 'неизвестно') +
        ', незавершённых оформлений — ' +
        (holds?.length ?? 'неизвестно') +
        '.',
      'Смены и операции останутся у сотрудника. Резервы нужно передать отдельно.',
      '',
    ].join('\n');
  }
  edit(row?: Employee) {
    if (!dirtyGuard(this)) return;
    this.run(async () => {
      this.original = row ? await this.api.get<Employee>('employees/' + row.id) : undefined;
      this.workBath = 0;
      this.loadOperations();
      this.form = this.original
        ? structuredClone(this.original)
        : {
            id: '',
            username: '',
            display_name: '',
            role: 'cashier',
            version: 0,
            bath_ids: [],
            active: true,
            created_at: '',
          };
      this.access = this.form.bath_ids == null ? 'all' : this.form.bath_ids.length ? 'some' : 'none';
      this.password = '';
      this.dirty = false;
      this.conflict = false;
    });
  }
  roleChanged() {
    if (this.form!.role === 'owner') {
      this.access = 'all';
      this.scopeChanged();
    }
  }
  scopeChanged() {
    this.form!.bath_ids = this.access === 'all' ? null : [];
  }
  toggle(id: number) {
    const a = this.form!.bath_ids || [];
    this.form!.bath_ids = a.includes(id) ? a.filter((x) => x !== id) : [...a, id];
  }
  save(e: Employee) {
    if (
      this.password &&
      !(new TextEncoder().encode(this.password).length >= 12 && new TextEncoder().encode(this.password).length <= 72)
    ) {
      this.error.set('Пароль должен содержать от 12 до 72 байт UTF-8.');
      return;
    }
    this.run(
      async () => {
        const before = this.original;
        if (before) {
          const patch = employeeChanges(before, e, this.password);
          if (Object.keys(patch).length === 1) throw new Error('Нет изменений');
          if (!confirm(this.warning(before, e) + 'Сохранить изменения с возможным отзывом сессий?')) return;
          this.original = await this.api.send<Employee>('employees/' + e.id, patch, 'PATCH');
          this.form = structuredClone(this.original);
          this.loadOperations();
        } else
          await this.api.send('employees', {
            username: e.username.trim(),
            display_name: e.display_name.trim(),
            role: e.role,
            password: this.password,
            bath_ids: e.role === 'owner' ? null : e.bath_ids,
          });
        this.password = '';
        if (!before) this.form = undefined;
        this.conflict = false;
        this.dirty = false;
        this.note.set('Сотрудник сохранён');
        await this.list();
      },
      async () => {
        if (e.id) {
          this.original = await this.api.get<Employee>('employees/' + e.id);
          this.loadOperations();
          this.conflict = true;
        }
      },
    );
  }
}
