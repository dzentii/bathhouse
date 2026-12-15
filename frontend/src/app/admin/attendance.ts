import { Component, input } from '@angular/core';
import type { Attendance } from '../core/api/contract';

@Component({
  selector: 'visit-attendance',
  template: `
    @if (data(); as a) {
      <p>
        Ожидалось гостей — {{ a.expected_guests }} · Вошли — {{ a.entered_guests }} (из них опоздали —
        {{ a.late_guests }}) · Сейчас внутри — {{ a.inside_guests }} (из них после окончания —
        {{ a.overdue_guests }}) · Не пришли — {{ a.no_show_guests }}
      </p>
    } @else {
      <p>Нет данных о проходах</p>
    }
  `,
})
export class VisitAttendance {
  readonly data = input<Attendance>();
}
