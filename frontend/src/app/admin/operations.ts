import { DayOverview } from './day-overview';
import { Component, HostListener } from '@angular/core';
import { controls, Workspace } from './workspace';
import type { OperationCounts, OperationsSummary } from '../core/api/contract';
import { StaffError } from '../core/api/staff';
import { hasBathAccess } from '../core/staff-access';
import { issueKeys, issues } from './order-issues';

@Component({ imports: [...controls, DayOverview], templateUrl: './operations.html', styleUrl: './operations.scss' })
export class Page extends Workspace {
  rows: OperationCounts[] = [];
  readonly labels = issues;
  readonly keys = issueKeys.filter((k) => k !== 'balance_due' && k !== 'balance_overdue');

  hasAttention(row: OperationCounts) {
    return row.balance_due !== 0 || !!row.balance_overdue || this.keys.some((key) => !!row[key]);
  }

  constructor() {
    super();
    this.refresh();
  }

  // The summary is scoped to a bath and needs no department catalogue.
  override async loadDeps() {}

  @HostListener('window:focus')
  onFocus() {
    if (!document.hidden) this.refresh();
  }

  override refresh() {
    return this.run(async () => {
      this.rows = [];
      try {
        if (!this.scopeReady) await this.initScope(true);
        const bath = this.bath;
        if (!this.baths.length) return;
        const result = await this.api.get<OperationsSummary>('operations', { bath_id: bath || undefined });
        const employee = this.auth.employee();
        if (!employee || this.life.destroyed) return;
        this.rows = result.items.filter(
          (r) => (!bath || bath === r.bath_id) && hasBathAccess(employee, r.bath_id),
        );
      } catch (e) {
        if (e instanceof StaffError) {
          if (e.status === 503)
            throw new Error('Сводка не обновилась. Сервис временно недоступен. Повторите позже.');
          if ([401, 403, 404].includes(e.status)) {
            this.scopeReady = false;
            this.baths = [];
            throw new Error('Нет доступа к сводке. Проверьте права на выбранную баню.');
          }
        }
        throw e;
      }
    });
  }
}
