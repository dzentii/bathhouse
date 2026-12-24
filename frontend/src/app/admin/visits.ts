import { Component, ElementRef, viewChild } from '@angular/core';
import { Admission, TicketCheck } from './admission';
import { requireShift } from './shifts';
import { StaffError } from '../core/api/staff';
import { controls } from './workspace';
import { OperationCounts, TestVisit, VisitPage, WalkStatus } from '../core/api/contract';
const conflicts: Record<string, string> = {
  visit_changed: 'Отметка уже изменена. Проверьте новое время и выберите нужную отметку заново.',
  visit_cancelled: 'Баня отменила посещение. Доступен только выход.',
  visit_ended: 'Время посещения истекло. Отменить вход нельзя.',
  overtime_paid: 'Доплата уже оплачена. Отменить выход нельзя.',
  walkin_capacity: 'В отделении недостаточно свободных мест для восстановления посещения.',
};
type Correction = { row: TestVisit; reason: string; retry: boolean; stale: boolean };

@Component({ imports: [...controls, TicketCheck], templateUrl: './visits.html' })
export class Page extends Admission {
  tender: 'cash' | 'card' = 'cash';
  pending?: { path: string; body: object };
  key(r: TestVisit) {
    return r.order_id + ':' + (r.seat_index ?? 0);
  }
  who(r: TestVisit) {
    return r.seat_index ? 'Место ' + r.seat_index : 'Вся группа';
  }
  elapsed(seconds: number) {
    if (!Number.isFinite(seconds) || seconds <= 0) return 'нет';
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    const restHours = hours % 24;
    const restMinutes = minutes % 60;
    if (days) return `${days} д ${restHours} ч`;
    if (hours) return `${hours} ч ${restMinutes} мин`;
    if (minutes) return `${minutes} мин`;
    return `${seconds} с`;
  }
  departmentName(r: TestVisit) {
    return this.deps.find((d) => d.id === r.department_id)?.name ?? r.department_id;
  }
  canCollect(r: TestVisit) {
    return (
      this.auth.can('cashier') && !!r.exited_at && (r.overtime_kopecks ?? 0) > 0 && !r.overtime_paid
    );
  }
  collect(r: TestVisit) {
    if (this.pending || !this.canCollect(r)) return;
    const tender = this.tender;
    if (
      !confirm(
        this.who(r) +
          ' · принять ' +
          this.money(r.overtime_kopecks!) +
          ' · ' +
          this.names[tender] +
          '?',
      )
    )
      return;
    this.run(
      async () => {
        const shift_id = await requireShift(this.api, this.me.id, r.bath_id);
        this.pending = {
          path: 'orders/' + r.order_id + '/overtime',
          body: {
            seat_index: r.seat_index ?? 0,
            shift_id,
            test_tender: tender,
            expected_amount_kopecks: r.overtime_kopecks,
          },
        };
        await this.pay();
      },
      () => this.fetch(),
    );
  }
  retry() {
    this.run(
      () => this.pay(),
      () => this.fetch(),
    );
  }
  private async pay() {
    if (!this.pending || !this.auth.can('cashier')) return;
    try {
      await this.api.send(this.pending.path, this.pending.body);
    } catch (e) {
      if (e instanceof StaffError && !e.uncertain) this.pending = undefined;
      throw e;
    }
    this.pending = undefined;
    this.note.set('Доплата зарегистрирована.');
    await this.fetch();
  }
  correction?: Correction;
  private readonly reasonInput = viewChild<ElementRef<HTMLTextAreaElement>>('correctionReason');
  inside?: number;
  available?: number;
  get canCorrect() {
    return this.workRole === 'owner' || this.workRole === 'admin';
  }
  correctable(r: TestVisit) {
    return (
      this.canCorrect && (r.exited_at ? !r.overtime_paid : Date.parse(r.scheduled_end) > Date.now())
    );
  }
  get validReason() {
    const n = Array.from(this.correction?.reason.trim() ?? '').length;
    return n > 0 && n <= 300;
  }
  beginCorrection(row: TestVisit) {
    if (this.busy() || !this.correctable(row) || this.correction?.retry) return;
    const previous = this.correction;
    const reason = previous && this.key(previous.row) === this.key(row) ? previous.reason : '';
    this.manual = '';
    return this.run(async () => {
      if (!row.visit_revision) {
        await this.fetch();
        const current = this.rows.find((r) => this.key(r) === this.key(row));
        if (!current?.visit_revision || !this.correctable(current))
          throw new Error('Нет актуальной отметки для исправления. Обновите журнал.');
        row = current;
      }
      this.correction = { row: { ...row }, reason, retry: false, stale: false };
      requestAnimationFrame(() => this.reasonInput()?.nativeElement.focus());
    });
  }
  confirmCorrection() {
    const c = this.correction;
    if (!c || !this.canCorrect || c.stale || !c.row.visit_revision || !this.validReason) return;
    const r = c.row;
    return this.run(async () => {
      if (!c.retry && !this.correctable(r)) {
        c.stale = true;
        await this.fetch();
        throw new Error(r.exited_at ? conflicts['overtime_paid'] : conflicts['visit_ended']);
      }
      try {
        await this.api.send('orders/' + r.order_id + '/visit-correction', {
          bath_id: r.bath_id,
          department_id: r.department_id,
          seat_index: r.seat_index ?? 0,
          visit_revision: r.visit_revision,
          action: r.exited_at ? 'undo_exit' : 'undo_enter',
          reason: c.reason.trim(),
        });
      } catch (e) {
        if (!(e instanceof StaffError)) throw e;
        c.retry = e.uncertain;
        if (!e.uncertain && (e.status === 409 || e.status === 404)) {
          c.stale = true;
          await this.fetch();
          throw new Error(
            e.status === 404
              ? 'Отметка не найдена. Журнал обновлён.'
              : (conflicts[e.code] ?? e.message),
          );
        }
        throw e;
      }
      this.correction = undefined;
      this.clearCode();
      this.note.set(
        r.exited_at ? 'Выход отменён. Посещение снова открыто.' : 'Ошибочный вход отменён.',
      );
      if (r.exited_at && this.status === 'exited') this.status = 'inside';
      await this.afterVisit();
    });
  }
  protected afterVisit() {
    this.off = 0;
    return this.fetch();
  }
  rows: TestVisit[] = [];
  get journal() {
    if (!this.overtime) return this.rows;
    return [...this.rows].sort((a,b) => Number(this.canCollect(b)) - Number(this.canCollect(a)));
  }
  off = 0;
  readonly overtime = this.auth.can('cashier') && String(this.params['overtime']) === '1';
  status = this.overtime ? 'exited' : this.params['status'] === 'overdue' ? 'overdue' : 'inside';
  manual = '';
  reason = '';
  get people() {
    return this.rows.reduce((a, r) => a + r.guests, 0);
  }
  constructor() {
    super();
    this.run(async () => {
      await this.initScope(this.workRole !== 'controller', false);
      if (this.workRole === 'controller' && !this.dep && this.deps.length === 1)
        this.dep = this.deps[0].id;
      await this.fetch();
    });
  }
  async fetch() {
    this.rows = [];
    this.inside = this.available = undefined;
    const bath_id = this.bath || undefined;
    const [page, operations, walk] = await Promise.all([
      this.api.get<VisitPage>('visits', {
        bath_id: this.bath || undefined,
        department_id: this.dep,
        status: this.status,
        limit: 25,
        offset: this.off,
      }),
      this.canCorrect
        ? this.api
            .get<{ items: OperationCounts[] }>('operations', { bath_id })
            .catch(() => undefined)
        : undefined,
      this.workRole !== 'controller' && this.current?.mode === 'info'
        ? this.api.get<WalkStatus>('walkins/' + encodeURIComponent(this.dep)).catch(() => undefined)
        : undefined,
    ]);
    this.rows = page.items;
    if (this.status === 'overdue')
      this.rows.sort((a, b) => Date.parse(a.scheduled_end) - Date.parse(b.scheduled_end));
    if (operations?.items?.length && operations.items.every((row) => row.inside_guests != null))
      this.inside = operations.items.reduce((sum, row) => sum + row.inside_guests!, 0);
    this.available = walk?.available;
    const c = this.correction;
    if (c && !c.retry && !this.rows.some((row) => row.visit_revision === c.row.visit_revision))
      c.stale = true;
  }
  load(n: number) {
    this.clearCode();
    if (!this.correction?.retry) this.correction = undefined;
    this.manual = '';
    this.off = n;
    this.refresh();
  }
  override refresh() {
    this.run(() => this.fetch());
  }
  exit(r: TestVisit) {
    if (!this.admin || !this.reason.trim()) return;
    if (
      confirm(
        this.who(r) + ' · выход по заказу ' + r.order_number + ' в ' + this.bathName(r.bath_id) + '?',
      )
    )
      this.run(
        async () => {
          const exit = await this.api.send<TestVisit>('orders/' + r.order_id + '/manual-exit', {
            bath_id: r.bath_id,
            department_id: r.department_id || this.dep,
            action: 'exit',
            seat_index: r.seat_index ?? 0,
            reason: this.reason.trim(),
          });
          this.manual = '';
          this.reason = '';
          this.clearCode();
          this.note.set(
            'Выход зарегистрирован. Итоговая доплата ' + this.money(exit?.overtime_kopecks ?? 0),
          );
          await this.fetch();
        },
        () => this.fetch(),
      );
  }
}
