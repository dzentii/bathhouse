import { Component, effect, inject, input } from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { BathReadiness } from '../../core/api/extended';
import { Staff } from '../../core/api/staff';
import { dateTimeEkb } from '../../core/format';
import { configurationIssues } from '../readiness';
import { names } from '../workspace';

@Component({ imports: [RouterLink], templateUrl: './readiness.html' })
export class BathReadinessPage {
  private readonly api = inject(Staff);
  readonly banyaId = input.required<string>();
  readonly dt = dateTimeEkb;
  readonly names = names;
  readonly configurationIssues = configurationIssues;
  readonly issues: Record<string, string> = {
    bath_archived: 'Баня в архиве',
    no_online_departments: 'Нет активных онлайн-отделений',
    departments_not_ready: 'Проверьте настройки отделений ниже',
    archived: 'Отделение в архиве',
    sync_pending: 'Синхронизация ещё идёт',
    sync_error: 'Ошибка синхронизации',
    booking_mismatch: 'Данные каталога и Booking расходятся',
    sales_paused: 'Продажи приостановлены',
    configuration_invalid: 'Проверьте настройки бронирования',
  };
  readonly report = rxResource({
    params: () => this.banyaId(),
    stream: ({ params }) => this.api.call<BathReadiness>('baths/' + encodeURIComponent(params) + '/readiness'),
  });
  constructor() {
    effect((onCleanup) => {
      if (!this.report.hasValue() || this.report.isLoading()) return;
      const waiting = this.report
        .value()
        .items.some(
          (d) =>
            d.sync_status === 'pending' || d.issues.includes('sync_pending') || d.issues.includes('booking_mismatch'),
        );
      if (!waiting) return;
      const timer = setTimeout(() => this.report.reload(), 5000);
      onCleanup(() => clearTimeout(timer));
    });
  }
}
