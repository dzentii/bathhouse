import { Component, inject, input, resource } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Staff } from '../core/api/staff';
import { Availability, ManagedDepartment, PeriodOperationalReport } from '../core/api/contract';
import { formatMoney, timeEkb, todayEkb } from '../core/format';

@Component({
  selector: 'day-overview',
  imports: [RouterLink],
  template: `
    <div class="day">
      <a routerLink="/admin/reports" [queryParams]="{ bath_id: bath() }">
        Тестовая выручка сегодня · за вычетом возвратов
        @if (sales.hasValue()) {
          <strong>{{ money(sales.value().turnover.net_kopecks) }}</strong>
          <span>Посетили сегодня · {{ sales.value().attendance.entered_guests }} чел.</span>
        } @else {
          <span>{{ sales.error() ? 'Нет данных о продажах' : 'Загружаем…' }}</span>
        }
      </a>
      @if (bath()) {
        <div>
          <b>Ближайшие сеансы сегодня</b>
          @if (sessions.hasValue()) {
            @for (row of sessions.value(); track row.id) {
              <a
                routerLink="/admin/today"
                [queryParams]="{ bath_id: bath(), department_id: row.id, date: today }"
              >
                <span>{{ row.name }}</span
                ><span>{{ row.text }}</span>
              </a>
            } @empty {
              <p>Нет отделений с сеансами.</p>
            }
          } @else {
            <p>{{ sessions.error() ? 'Расписание временно недоступно' : 'Загружаем…' }}</p>
          }
        </div>
      } @else {
        <a routerLink="/admin/today">Занятость и бронирования по отделениям →</a>
      }
    </div>
  `,
  styles: `
    .day {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 290px), 1fr));
      gap: 16px;
    }
    .day > * {
      padding: 20px;
      border-radius: 10px;
      background: var(--surface);
      border: 1px solid var(--line);
      display: grid;
      gap: 10px;
      align-content: start;
    }
    .day a {
      color: var(--green);
      text-decoration: none;
    }
    .day a:hover {
      text-decoration: underline;
    }
    .day > a:first-child {
      background: var(--green);
      color: white;
    }
    strong {
      font: 600 32px var(--serif);
    }
    div a:has(span + span) {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 6px;
      border-top: 1px solid var(--line);
      padding-top: 10px;
    }
  `,
})
export class DayOverview {
  private api = inject(Staff);
  bath = input.required<number>();
  today = todayEkb();
  money = formatMoney;
  sales = resource({
    params: () => this.bath(),
    loader: async ({ params }) => {
      const report = await this.api.get<PeriodOperationalReport>('reports/period', {
        bath_id: params || undefined,
        from: this.today,
        to: this.today,
      });
      if (!report.performance) throw new Error('Нет данных за день');
      return report.performance;
    },
  });
  sessions = resource({
    params: () => this.bath() || undefined,
    loader: async ({ params, abortSignal }) => {
      const departments = (
        await this.api.all<ManagedDepartment>('baths/' + params + '/departments')
      ).filter((d) => d.active && d.mode === 'session' && d.sync_status === 'ready');
      const rows: { id: string; name: string; text: string }[] = [];
      // Booking admits two expensive reads at once. The daily report uses the other slot.
      for (const { id, name } of departments) {
        if (abortSignal.aborted) break;
        try {
          const day = await this.api.get<Availability>(
            'departments/' + encodeURIComponent(id) + '/availability',
            { date: this.today },
            true,
          );
          const next = day.items.find(
            (s) => Date.parse(s.starts_at) >= Date.parse(day.server_time),
          );
          const text = next
            ? timeEkb(next.starts_at) +
              ' · свободно ' +
              next.resources.filter((r) => r.state === 'free').length +
              ' из ' +
              next.resources.length
            : 'На сегодня сеансов больше нет';
          rows.push({ id, name, text });
        } catch {
          rows.push({ id, name, text: 'Нет данных' });
        }
      }
      return rows;
    },
  });
}
