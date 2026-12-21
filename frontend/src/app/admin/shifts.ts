import { Component } from '@angular/core';
import { Workspace, controls, dirtyGuard } from './workspace';
import { Shift, ShiftSale, ShiftPage } from '../core/api/contract';
import { StaffError } from '../core/api/staff';
export const shifts = 'cashier/shifts';

const rubles = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export function shiftMoney(kopecks: number | null | undefined) {
  if (kopecks == null) return '—';
  return (kopecks < 0 ? '−' : '') + rubles.format(Math.abs(kopecks) / 100) + ' ₽';
}
const breakdown = [
  { label: 'Билеты и доплаты за перенос', kind: 'ticket', cash: 'cash_ticket_kopecks', card: 'card_ticket_kopecks' },
  { label: 'Доплаты за время', kind: 'overtime', cash: 'cash_overtime_kopecks', card: 'card_overtime_kopecks' },
  { label: 'Товары, услуги и абонементы', kind: 'extra', cash: 'cash_extra_kopecks', card: 'card_extra_kopecks' },
  { label: 'Возвраты', kind: 'refund', cash: 'cash_refund_kopecks', card: 'card_refund_kopecks' },
] as const;
export function hasBreakdown(s: Shift) {
  return breakdown.every((r) => r.kind === 'extra' || s[r.cash] != null && s[r.card] != null);
}
export function ownShift(rows: Shift[], id: string, bath: number) {
  return rows.find((s) => !s.closed_at && s.actor_id === id && s.bath_id === bath);
}
export async function requireShift(api: import('../core/api/staff').Staff, actor: string, bath: number) {
  const shift = ownShift(await api.all<Shift>(shifts, { bath_id: bath, status: 'open' }), actor, bath);
  if (!shift) throw new Error('Откройте свою смену в этой бане и повторите операцию.');
  return shift.id;
}
export function verifySales(rows: ShiftSale[], s: Shift) {
  if (rows.length !== s.count) return false;
  // The journal signs refunds, while shift subtotals use their positive magnitudes.
  const amounts = {
    cash: { ticket: 0, overtime: 0, refund: 0, extra: 0 },
    card: { ticket: 0, overtime: 0, refund: 0, extra: 0 },
  };
  for (const r of rows) {
    const kind = r.kind === 'move_refund' || r.kind === 'refund' ? 'refund'
      : r.kind === 'overtime' ? 'overtime'
      : !r.kind || r.kind === 'ticket' || r.kind === 'move_charge' ? 'ticket' : 'extra';
    amounts[r.test_tender][kind] += kind === 'refund' ? Math.abs(r.amount_kopecks) : r.amount_kopecks;
  }
  return (['cash', 'card'] as const).every((tender) => {
    const a = amounts[tender];
    return (
      a.ticket + a.overtime + a.extra - a.refund === s[tender === 'cash' ? 'cash_kopecks' : 'card_kopecks'] &&
      breakdown.every((r) => s[r[tender]] == null || s[r[tender]] === a[r.kind])
    );
  });
}
@Component({ imports: controls, templateUrl: './shifts.html', styleUrl: './shifts.scss' })
export class Page extends Workspace {
  readonly shiftMoney = shiftMoney;
  readonly breakdown = breakdown;
  readonly hasBreakdown = hasBreakdown;
  status = this.params['status'] === 'open' ? 'open' : '';
  off = 0;
  start = 0;
  rows: Shift[] = [];
  selected?: Shift;
  previous?: Shift;
  needsRefresh = false;
  sales: ShiftSale[] = [];
  actual: number | null = null;
  comment = '';
  matches = false;
  kop = (v: number) => Math.round(v * 100);
  difference = (n: number | null) =>
    n == null ? '—' : n < 0 ? 'Недостача ' + shiftMoney(n) : n ? 'Излишек +' + shiftMoney(n) : 'Без расхождения';
  canClose(s: Shift) {
    return !s.closed_at && (this.workRole === 'owner' || (s.actor_id === this.me.id && this.auth.can('cashier')));
  }
  validClose(s: Shift) {
    return (
      !this.needsRefresh &&
      this.actual != null &&
      this.actual >= 0 &&
      this.actual <= 1e10 &&
      this.kop(this.actual) / 100 === this.actual &&
      ((this.kop(this.actual) === s.expected_kopecks && s.actor_id === this.me.id) || !!this.comment.trim())
    );
  }
  constructor() {
    super();
    this.run(async () => {
      await this.initScope(true);
      await this.fetch();
      const id = this.params['shift'];
      if (id) await this.detail(id);
    });
  }
  async fetch() {
    const page = await this.api.get<ShiftPage>(shifts, {
      bath_id: this.bath || undefined,
      status: this.status,
      limit: 20,
      offset: this.off,
    });
    this.rows = this.workRole === 'cashier' ? page.items.filter((s) => s.actor_id === this.me.id) : page.items;
  }
  list(n: number, filter?: HTMLSelectElement) {
    if (!dirtyGuard(this)) {
      if (filter) filter.value = this.status;
      return;
    }
    if (filter) this.status = filter.value;
    this.dirty = false;
    this.off = n;
    this.selected = undefined;
    this.previous = undefined;
    this.rows = [];
    this.run(() => this.fetch());
  }
  async detail(id: string) {
    const path = shifts + '/' + encodeURIComponent(id);
    let s = await this.api.get<Shift>(path);
    if (!hasBreakdown(s)) s = await this.api.get<Shift>(path);
    if (this.workRole === 'cashier' && s.actor_id !== this.me.id) throw new Error('Смена недоступна.');
    const rows = await this.api.all<ShiftSale>(path + '/sales');
    const before = this.selected;
    if (before && before.id === id && !before.closed_at && before.version !== s.version) {
      this.previous = before;
      this.actual = null;
      this.dirty = !s.closed_at && !!this.comment;
    }
    this.selected = s;
    this.sales = rows;
    this.matches = verifySales(rows, s);
    this.needsRefresh = false;
  }
  open(s: Shift) {
    if (this.busy()) return;
    if (this.dirty && !confirm('Отменить ввод суммы?')) return;
    this.selected = this.previous = undefined;
    this.actual = null;
    this.dirty = false;
    this.comment = '';
    this.start = 0;
    this.run(() => this.detail(s.id));
  }
  override refresh() {
    this.run(async () => {
      await this.fetch();
      if (this.selected) await this.detail(this.selected.id);
    });
  }
  close(s: Shift) {
    if (
      this.busy() ||
      this.selected !== s ||
      !this.canClose(s) ||
      this.actual == null ||
      !this.validClose(s) ||
      !confirm(
        'Закрыть смену ' +
          this.bathName(s.bath_id) +
          ' · ' +
          s.actor_name +
          ' от ' +
          this.dt(s.opened_at) +
          '? Ожидается ' +
          shiftMoney(s.expected_kopecks) +
          ' · Пересчитано ' +
          shiftMoney(this.kop(this.actual)) +
          ' · ' +
          this.difference(this.kop(this.actual) - s.expected_kopecks),
      )
    )
      return;
    const actual_kopecks = this.kop(this.actual);
    return this.run(async () => {
      let r: Shift;
      try {
        r = await this.api.send<Shift>(shifts + '/' + s.id + '/close', {
          version: s.version,
          actual_kopecks,
          comment: this.comment.trim(),
        });
      } catch (e) {
        if (!(e instanceof StaffError) || e.code !== 'version_conflict' || e.status !== 409) throw e;
        this.needsRefresh = true;
        this.actual = null;
        this.start = 0;
        try {
          await this.detail(s.id);
        } catch {
          throw new Error('Смена изменилась. Не удалось получить итоги. Обновите смену перед закрытием.');
        }
        await this.fetch();
        throw new Error(
          this.selected?.closed_at
            ? 'Смену уже закрыли. Проверьте итоговые суммы.'
            : 'Итоги смены изменились. Пересчитайте наличные, введите сумму заново и подтвердите закрытие.',
        );
      }
      this.previous = undefined;
      this.selected = r;
      this.dirty = false;
      this.note.set(
        r.difference_kopecks === actual_kopecks - r.expected_kopecks
          ? 'Смена закрыта. ' + this.difference(r.difference_kopecks)
          : 'Итоги закрытия расходятся. Обратитесь к владельцу.',
      );
      await this.fetch();
      await this.detail(s.id);
    });
  }
}
