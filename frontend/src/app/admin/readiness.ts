import { Component, input, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { rxResource } from '@angular/core/rxjs-interop';
import { Staff } from '../core/api/staff';
import { Readiness } from '../core/api/contract';
import { dateTimeEkb } from '../core/format';
export const configurationIssues: Record<string, string[]> = {
  archived: ['Отделение в архиве', 'departments'],
  no_resources: ['Нет активных мест', 'hall'],
  multiple_sauna_resources: ['Выберите одно помещение сауны', 'hall'],
  invalid_schedule: ['Исправить расписание', 'schedule'],
  no_upcoming_sessions: ['Нет ближайших сеансов', 'schedule'],
  invalid_tariffs: ['Проверить тарифы', 'tariffs'],
  missing_price: ['Заполнить пропуски в цене', 'tariffs'],
};
@Component({ selector: 'sales-readiness', imports: [RouterLink], templateUrl: './readiness.html' })
export class Ready {
  private api = inject(Staff);
  dep = input.required<string>();
  bath = input.required<number>();
  revision = input(0);
  dt = dateTimeEkb;
  check = rxResource({
    params: () => ({ id: this.dep(), v: this.revision() }),
    stream: ({ params }) => this.api.call<Readiness>('departments/' + encodeURIComponent(params.id) + '/readiness'),
  });
  issues = configurationIssues;
}
