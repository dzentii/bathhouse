import { Component } from '@angular/core';
import { controls, Workspace } from './workspace';
import { OperationCounts, OperationsSummary } from '../core/api/contract';
export const issues = {
  expired_hold: 'Просроченный резерв',
  allocation_mismatch: 'Расхождение мест',
  payment_mismatch: 'Расхождение оплаты',
  cancellation_requested: 'Заявка на отмену',
};
@Component({ imports: controls, templateUrl: './operations.html' })
export class Page extends Workspace {
  rows: OperationCounts[] = [];
  labels = issues;
  keys = Object.keys(issues) as (keyof typeof issues)[];
  constructor() {
    super();
    this.run(async () => {
      await this.initScope(true);
      await this.fetch();
    });
  }
  async fetch() {
    this.rows = (await this.api.get<OperationsSummary>('operations', { bath_id: this.bath || undefined })).items;
  }
  override refresh() {
    this.run(() => this.fetch());
  }
}
