import { Component } from '@angular/core';
import { Admission, TicketCheck } from './admission';
import { requireShift } from './shifts';
import { StaffError } from '../core/api/staff';
import { controls } from './workspace';
import { TestVisit, VisitPage } from '../core/api/contract';
@Component({ imports: [...controls, TicketCheck], templateUrl: './visits.html' })
export class Page extends Admission {
  tender: 'cash' | 'card' = 'cash';
  pending?: { path: string; body: object };
  key(r: TestVisit) {
    return r.order_id + ':' + (r.seat_index ?? 0);
  }
  who(r: TestVisit) {
    return r.seat_index ? 'Проход №' + r.seat_index : 'Вся группа';
  }
  canCollect(r: TestVisit) {
    return this.auth.can('cashier') && !!r.exited_at && (r.overtime_kopecks ?? 0) > 0 && !r.overtime_paid;
  }
  collect(r: TestVisit) {
    if (this.pending || !this.canCollect(r)) return;
    const tender = this.tender;
    if (!confirm(this.who(r) + ' · принять ' + this.money(r.overtime_kopecks!) + ' · ' + this.names[tender] + '?'))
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
  protected afterVisit() {
    this.off = 0;
    return this.fetch();
  }
  rows: TestVisit[] = [];
  off = 0;
  status = 'inside';
  manual = '';
  reason = '';
  get people() {
    return this.rows.reduce((a, r) => a + r.guests, 0);
  }
  constructor() {
    super();
    this.run(async () => {
      await this.initScope(this.me.role !== 'controller', false);
      await this.fetch();
    });
  }
  async fetch() {
    this.rows = [];
    this.rows = (
      await this.api.get<VisitPage>('visits', {
        bath_id: this.bath || undefined,
        department_id: this.dep,
        status: this.status,
        limit: 25,
        offset: this.off,
      })
    ).items;
  }
  load(n: number) {
    this.clearCode();
    this.manual = '';
    this.off = n;
    this.refresh();
  }
  override refresh() {
    this.run(() => this.fetch());
  }
  exit(r: TestVisit) {
    if (!this.admin || !this.reason.trim()) return;
    if (confirm(this.who(r) + ' · выход по заказу ' + r.order_id + ' в ' + this.bathName(r.bath_id) + '?'))
      this.run(
        async () => {
          await this.api.send('orders/' + r.order_id + '/manual-exit', {
            bath_id: r.bath_id,
            action: 'exit',
            seat_index: r.seat_index ?? 0,
            reason: this.reason.trim(),
          });
          this.manual = '';
          await this.fetch();
        },
        () => this.fetch(),
      );
  }
}
