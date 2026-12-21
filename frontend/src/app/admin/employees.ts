import { Component, signal, Signal } from '@angular/core';
import { roles } from '../core/admin-auth.service';
import { StaffError } from '../core/api/staff';
import { uuidv4 } from '../core/format';
import { validStaffPassword } from '../core/staff-password';
import { Employee, EmployeePatch, ManagedBath, Order, Shift } from '../core/api/contract';
import { controls, Workspace, dirtyGuard, iso, local } from './workspace';
import { accessLabel, accessState, effectiveBaths, nextBoundary, validateTemporary } from '../core/staff-access';

export function employeeChanges(a: Employee, b: Employee) {
  const patch: EmployeePatch = { version: a.version };
  if (a.display_name !== b.display_name) patch.display_name = b.display_name;
  if (a.role !== b.role) patch.role = b.role;
  if (a.active !== b.active) patch.active = b.active;
  const ids = b.role === 'owner' ? null : (b.bath_ids ?? null);
  if (JSON.stringify(a.bath_ids ?? null) !== JSON.stringify(ids)) patch.bath_ids = ids;
  return patch;
}
@Component({ imports: controls, templateUrl: './employees.html' })
export class Page extends Workspace {
  rows: Employee[] = [];
  listOpen = true;
  search = '';
  roleFilter = '';
  get visibleEmployees() {
    const query = this.search.trim().toLowerCase();
    return this.rows.filter(e =>
      (!this.roleFilter || this.roleFilter === e.role) &&
      (e.display_name + ' ' + e.username).toLowerCase().includes(query)
    );
  }
  closeEditor() {
    if (this.busy() || this.resetKey || !dirtyGuard(this)) return;
    this.clearReset();
    this.form = this.original = undefined;
    this.operations = undefined;
    this.password = '';
    this.dirty = false;
    this.listOpen = true;
  }
  roles = roles;
  keys = Object.keys(roles) as Employee['role'][];
  form?: Employee;
  original?: Employee;
  access = 'none';
  password = '';
  temporaryPassword = '';
  resetKey?: string;
  conflict = false;
  readonly effective = effectiveBaths;
  readonly state = accessState;
  temporary: 'keep' | 'replace' | 'clear' = 'keep';
  additional: number[] = [];
  starts = '';
  ends = '';
  private boundaryTimer?: ReturnType<typeof setTimeout>;
  workBath = 0;
  operations?: { shifts: Signal<Shift[] | null | undefined>; holds: Signal<Order[] | null | undefined> };
  constructor() {
    super();
    this.life.onDestroy(() => {
      clearTimeout(this.boundaryTimer);
      this.password = '';
      this.clearReset();
    });
    this.run(async () => {
      this.baths = await this.api.all<ManagedBath>('baths');
      await this.list();
    });
  }
  async list() {
    this.rows = await this.api.all<Employee>('employees');
    clearTimeout(this.boundaryTimer);
    const now = Date.now();
    const next = this.rows.reduce((at, e) => {
      const expiry = Date.parse(e.password_reset_until ?? '');
      return Math.min(at, nextBoundary(e.temporary_access, now), expiry > now ? expiry : Infinity);
    }, Infinity);
    if (Number.isFinite(next) && !this.life.destroyed) {
      this.boundaryTimer = setTimeout(() => this.refreshAccess(), Math.min(2147483647, next - now + 100));
    }
  }
  private refreshAccess() {
    if (this.busy()) {
      this.boundaryTimer = setTimeout(() => this.refreshAccess(), 1000);
      return;
    }
    this.run(() => this.list());
  }
  accessText(ids: Employee['bath_ids']) {
    return accessLabel(ids, this.baths);
  }
  get currentAccess() {
    const original = this.original;
    if (!original) return;
    return this.rows.find((e) => e.id === original.id && e.version >= original.version) ?? original;
  }
  resetExpired(until: string) {
    return Date.parse(until) <= Date.now();
  }
  clearReset() {
    this.temporaryPassword = '';
    this.resetKey = undefined;
  }
  get canReset() {
    return (
      this.me.role === 'owner' &&
      this.original?.active &&
      this.original.id !== this.me.id &&
      this.currentAccess?.active &&
      this.form?.active
    );
  }
  issuePassword() {
    const employee = this.original;
    if (!employee || !this.canReset || this.busy() || this.dirty) return;
    if (!validStaffPassword(this.temporaryPassword)) {
      this.error.set('Проверьте длину временного пароля.');
      return;
    }
    if (
      !this.resetKey &&
      !confirm(
        'Выдать временный пароль сотруднику «' +
          employee.display_name +
          '» на 30 минут? Прежний пароль перестанет действовать, все сеансы завершатся. Передайте пароль лично по защищённому каналу.',
      )
    ) {
      this.clearReset();
      return;
    }
    const path = 'employees/' + encodeURIComponent(employee.id);
    const key = this.resetKey ?? uuidv4();
    this.run(async () => {
      let updated: Employee;
      try {
        updated = await this.api.send<Employee>(
          path,
          { version: employee.version, password: this.temporaryPassword },
          'PATCH',
          {},
          false,
          key,
        );
      } catch (error) {
        if (error instanceof StaffError && error.uncertain) {
          this.resetKey = key;
          throw error;
        }
        this.clearReset();
        if (!(error instanceof StaffError) || error.status !== 409 || error.code !== 'version_conflict') throw error;
        const fresh = await this.api.get<Employee>(path);
        this.setEmployee(fresh);
        this.conflict = true;
        throw new Error(
          'Карточка изменилась. Сверьте обновлённые данные. Для нового сброса введите временный пароль и подтвердите выдачу ещё раз.',
        );
      }
      this.clearReset();
      this.setEmployee(updated);
      this.note.set('Временный пароль выдан. Все прежние сеансы завершены.');
      if (!updated.password_reset_until) this.setEmployee(await this.api.get<Employee>(path));
      await this.list();
    });
  }
  private setEmployee(employee: Employee) {
    this.original = employee;
    this.form = structuredClone(employee);
    this.rows = this.rows.map((r) => (r.id === employee.id ? employee : r));
    this.access = employee.bath_ids == null ? 'all' : employee.bath_ids.length ? 'some' : 'none';
    this.resetTemporary();
    this.conflict = false;
  }
  private resetTemporary() {
    const grant = this.original?.temporary_access;
    this.temporary = 'keep';
    this.additional = [...(grant?.bath_ids ?? [])];
    this.starts = local(grant?.starts_at ?? new Date().toISOString());
    this.ends = local(grant?.ends_at ?? new Date(Date.now() + 86400000).toISOString());
  }
  toggleAdditional(id: number) {
    this.additional = this.additional.includes(id) ? this.additional.filter((x) => x !== id) : [...this.additional, id];
  }
  get removesGrant() {
    const a = this.original,
      b = this.form;
    return !!(
      a?.temporary_access &&
      b &&
      (!b.active || a.role !== b.role || JSON.stringify(a.bath_ids) !== JSON.stringify(b.bath_ids))
    );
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
    this.listOpen = false;
    this.clearReset();
    this.password = '';
    this.run(async () => {
      this.original = row ? await this.api.get<Employee>('employees/' + row.id) : undefined;
      this.resetTemporary();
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
    this.temporary = 'keep';
    if (this.form!.role === 'owner') {
      this.access = 'all';
      this.scopeChanged();
    }
  }
  scopeChanged() {
    this.temporary = 'keep';
    this.form!.bath_ids = this.access === 'all' ? null : [];
  }
  toggle(id: number) {
    const a = this.form!.bath_ids || [];
    this.form!.bath_ids = a.includes(id) ? a.filter((x) => x !== id) : [...a, id];
    this.additional = this.additional.filter((x) => !this.form!.bath_ids?.includes(x));
  }
  save(e: Employee, revoke = false) {
    if (this.me.role !== 'owner' || this.busy() || this.resetKey) return;
    if (revoke && (!this.original || !dirtyGuard(this))) return;
    if (!this.original && !validStaffPassword(this.password)) {
      this.error.set('Проверьте длину пароля.');
      return;
    }
    this.run(
      async () => {
        const before = this.original;
        if (before) {
          const patch: EmployeePatch = revoke
            ? { version: before.version, revoke_sessions: true }
            : employeeChanges(before, e);
          if (!revoke && this.temporary === 'replace') {
            patch.temporary_access = validateTemporary(e, {
              bath_ids: [...this.additional],
              starts_at: iso(this.starts),
              ends_at: iso(this.ends),
            });
          } else if (!revoke && this.temporary === 'clear') patch.clear_temporary_access = true;
          if (Object.keys(patch).length === 1) throw new Error('Нет изменений');
          const blocking =
            !e.active && before.password_reset_until
              ? 'Временный пароль перестанет действовать даже после повторной активации. '
              : '';
          const prompt = revoke
            ? 'Завершить все сеансы сотрудника «' + before.display_name + '»? Повторный вход возможен с тем же паролем.'
            : this.warning(before, e) +
              blocking +
              'Сохранить изменения? При изменении доступа сотруднику потребуется новый вход.';
          if (!confirm(prompt)) return;
          this.clearReset();
          this.setEmployee(await this.api.send<Employee>('employees/' + e.id, patch, 'PATCH'));
          if (e.id === this.me.id && (revoke || patch.active === false || patch.role)) {
            this.dirty = false;
            this.auth.expired();
            return;
          }
          this.loadOperations();
        } else
          await this.api.send(
            'employees',
            {
              username: e.username.trim(),
              display_name: e.display_name.trim(),
              role: e.role,
              password: this.password,
              bath_ids: e.role === 'owner' ? null : e.bath_ids,
            },
            'POST',
            {},
            false,
            uuidv4(),
          );
        this.password = '';
        if (!before) {
          this.form = undefined;
          this.listOpen = true;
        }
        this.conflict = false;
        this.dirty = false;
        this.note.set(revoke ? 'Все сеансы завершены. Пароль не изменён.' : 'Сотрудник сохранён');
        await this.list();
      },
      async () => {
        if (e.id && this.original) {
          const edits = revoke ? {} : employeeChanges(this.original, e);
          this.original = await this.api.get<Employee>('employees/' + e.id);
          this.form = { ...structuredClone(this.original), ...edits, version: this.original.version };
          this.access = this.form.bath_ids == null ? 'all' : this.form.bath_ids.length ? 'some' : 'none';
          if (revoke) this.password = '';
          if (
            revoke ||
            this.temporary === 'keep' ||
            !this.form.active ||
            this.form.role === 'owner' ||
            this.form.bath_ids == null ||
            (this.temporary === 'clear' && !this.original.temporary_access)
          ) {
            this.resetTemporary();
          } else {
            this.additional = this.additional.filter((id) => !this.form!.bath_ids?.includes(id));
          }
          this.rows = this.rows.map((r) => (r.id === e.id ? this.original! : r));
          this.loadOperations();
          this.conflict = true;
        }
      },
    );
  }
}
