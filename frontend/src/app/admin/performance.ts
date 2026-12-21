import { Component, computed, input, linkedSignal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DailyOperationalDepartment, PeriodPerformance } from '../core/api/contract';
import { dateTimeEkb, formatMoney, todayEkb } from '../core/format';
import { refundReason } from '../core/finance';
import { names } from './workspace';

@Component({
  selector: 'report-pager',
  template: `
    @if (rows().length > size) {
      <div class="work-row">
        <button [disabled]="!start()" (click)="start.set(start() - size)">Назад</button>
        <span>{{ start() + 1 }}–{{ start() + visible().length }} из {{ rows().length }}</span>
        <button [disabled]="start() + size >= rows().length" (click)="start.set(start() + size)">
          Далее
        </button>
      </div>
    }
  `,
})
export class ReportPager<T> {
  readonly rows = input.required<T[]>();
  readonly size = 50;
  readonly start = linkedSignal({ source: this.rows, computation: () => 0 });
  readonly visible = computed(() => this.rows().slice(this.start(), this.start() + this.size));
}

@Component({
  selector: 'report-performance',
  imports: [RouterLink, ReportPager],
  templateUrl: './performance.html',
  styleUrl: './performance.scss',
})
export class Performance {
  readonly data = input.required<PeriodPerformance>();
  readonly departments = input.required<DailyOperationalDepartment[]>();
  readonly showShifts = input.required<boolean>();
  readonly money = formatMoney;
  readonly dt = dateTimeEkb;
  readonly names = names;
  readonly kinds: Record<string, string> = {
    ticket: 'Билет',
    deposit: 'Предоплата',
    balance: 'Доплата остатка',
    overtime: 'Доплата за время',
    refund: 'Возврат',
    move_charge: 'Доплата при переносе',
    move_refund: 'Возврат разницы при переносе',
  };
  private readonly baths = computed(() => new Map(this.departments().map((d) => [d.bath_id, d.bath_name])));
  private readonly units = computed(
    () => new Map(this.departments().map((d) => [d.department_id, d.department_name])),
  );
  private readonly decimal = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });

  bath(id: number) {
    return this.baths().get(id) || 'Баня №' + id;
  }
  unit(id: string) {
    return this.units().get(id) || id;
  }
  minutes(seconds: number) {
    return this.decimal.format(seconds / 60);
  }
  day(start: string) {
    return todayEkb(new Date(start));
  }
  readonly reason = refundReason;
}
