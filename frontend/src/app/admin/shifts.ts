import { Component } from '@angular/core';
import { Workspace, controls, dirtyGuard } from './workspace';
import { Shift, ShiftSale, ShiftPage } from '../core/api/contract';
export const shifts = 'cashier/shifts';
export function ownShift(rows: Shift[], id: string, bath: number) {
  return rows.find((s) => !s.closed_at && s.actor_id === id && s.bath_id === bath);
}
export async function requireShift(api: import('../core/api/staff').Staff, actor: string, bath: number) {
  const shift = ownShift(await api.all<Shift>(shifts, { bath_id: bath, status: 'open' }), actor, bath);
  if (!shift) throw new Error('Откройте свою смену в этой бане и повторите операцию.');
  return shift.id;
}
export function verifySales(rows: ShiftSale[], s: Shift) {
  const total = (key: string) => rows.filter((r) => r.test_tender === key).reduce((a, r) => a + r.amount_kopecks, 0);
  return rows.length === s.count && total('cash') === s.cash_kopecks && total('card') === s.card_kopecks;
}
@Component({ imports: controls, templateUrl: './shifts.html' })
export class Page extends Workspace {
  status = '';
  off = 0;
  start = 0;
  rows: Shift[] = [];
  selected?: Shift;
  sales: ShiftSale[] = [];
  actual: number | null = null;
  comment = '';
  verify = verifySales;
  kop = (v: number) => Math.round(v * 100);
  difference = (n: number) =>
    n < 0 ? 'Недостача ' + this.money(-n) : n ? 'Излишек ' + this.money(n) : 'Без расхождения';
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
    this.rows = (
      await this.api.get<ShiftPage>(shifts, {
        bath_id: this.bath || undefined,
        status: this.status,
        limit: 20,
        offset: this.off,
      })
    ).items;
  }
  list(n: number) {
    if (!dirtyGuard(this)) return;
    this.dirty = false;
    this.off = n;
    this.selected = undefined;
    this.run(() => this.fetch());
  }
  async detail(id: string) {
    const path = shifts + '/' + encodeURIComponent(id);
    const [s, rows] = await Promise.all([this.api.get<Shift>(path), this.api.all<ShiftSale>(path + '/sales')]);
    this.selected = s;
    this.sales = rows;
  }
  open(s: Shift) {
    if (this.dirty && !confirm('Отменить ввод суммы?')) return;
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
      this.actual == null ||
      !confirm(
        'Закрыть смену ' +
          this.bathName(s.bath_id) +
          ' · ' +
          s.actor_name +
          ' от ' +
          this.dt(s.opened_at) +
          '? Ожидается ' +
          this.money(s.expected_kopecks),
      )
    )
      return;
    const actual_kopecks = this.kop(this.actual);
    this.run(
      async () => {
        const r = await this.api.send<Shift>(shifts + '/' + s.id + '/close', {
          version: s.version,
          actual_kopecks,
          comment: this.comment.trim(),
        });
        this.selected = r;
        this.dirty = false;
        this.note.set(
          r.difference_kopecks === actual_kopecks - r.expected_kopecks
            ? 'Смена закрыта. ' + this.difference(r.difference_kopecks)
            : 'Итоги закрытия расходятся. Обратитесь к владельцу.',
        );
        await this.fetch();
        await this.detail(s.id);
      },
      () => this.detail(s.id),
    );
  }
}
