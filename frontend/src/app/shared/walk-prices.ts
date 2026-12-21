import { Component, input } from '@angular/core';
import type { WalkPolicy } from '../core/api/contract';
import { MoneyPipe } from './money.pipe';

@Component({
  selector: 'app-walk-prices',
  imports: [MoneyPipe],
  styles: `
    :host { display: grid; gap: .45rem; line-height: 1.45; }
    .rate { display: flex; flex-wrap: wrap; justify-content: space-between; gap: .2rem .8rem; }
    small { font-size: .9em; }
  `,
  template: `
    @let p = policy();
    @let first = p.child_from_age ?? 3;
    @let full = p.full_from_age ?? 8;
    <strong>Билет на {{ p.duration_minutes }} мин</strong>
    <div class="rate">
      <span>{{ p.child_kopecks == null ? 'Все гости' : 'От ' + full + ' лет' }}</span>
      <b>{{ p.unit_kopecks | money }}</b>
    </div>
    @if (p.child_kopecks != null) {
      <div class="rate">
        <span>Дети {{ first }}–{{ full - 1 }} лет</span>
        <b>{{ p.child_kopecks | money }}
          @if (p.child_overtime_kopecks != null && p.duration_minutes > 60 && p.duration_minutes % 60 === 0 && p.child_kopecks * 60 === p.child_overtime_kopecks * p.duration_minutes) {
            ({{ p.child_overtime_kopecks | money }}/ч)
          }
        </b>
      </div>
      <div class="rate"><span>До {{ first }} лет</span><b>Бесплатно</b></div>
    }
    @if (p.overtime_kopecks || p.child_overtime_kopecks) {
      <small>
        За {{ p.overtime_minutes === 60 ? 'каждый следующий начатый час' : 'каждые следующие начатые ' + p.overtime_minutes + ' мин' }}
        @if (p.child_overtime_kopecks != null) {
          — {{ (p.overtime_kopecks ?? 0) | money }} с гостя от {{ full }} лет,
          {{ p.child_overtime_kopecks | money }} с ребёнка {{ first }}–{{ full - 1 }} лет.
        } @else {
          — {{ (p.overtime_kopecks ?? 0) | money }} за всю группу.
        }
      </small>
    }
  `,
})
export class WalkPrices {
  readonly policy = input.required<WalkPolicy>();
}
