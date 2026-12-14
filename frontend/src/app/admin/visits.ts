import { Component } from '@angular/core';
import { controls, Workspace } from './workspace';
import { TestVisit, VisitPage } from '../core/api/contract';
@Component({ imports: controls, templateUrl: './visits.html' })
export class Page extends Workspace {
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
      await this.initScope(true, false);
      await this.fetch();
    });
  }
  async fetch() {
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
    this.off = n;
    this.refresh();
  }
  override refresh() {
    this.run(() => this.fetch());
  }
  exit(r: TestVisit) {
    if (!this.admin || !this.reason.trim()) return;
    if (confirm('Выход всей группы по заказу ' + r.order_id + ' в ' + this.bathName(r.bath_id) + '?'))
      this.run(
        async () => {
          await this.api.send('orders/' + r.order_id + '/manual-exit', {
            bath_id: r.bath_id,
            action: 'exit',
            reason: this.reason.trim(),
          });
          this.manual = '';
          await this.fetch();
        },
        () => this.fetch(),
      );
  }
}
