import { Component, input } from '@angular/core';
import { Quote } from '../core/models';
import { MoneyPipe } from './money.pipe';

@Component({
  selector: 'purchase-rules',
  imports: [MoneyPipe],
  template: `
    @if (quote(); as q) {
      @if (q.benefits?.length) {
        <section>
          <strong>Льготы для взрослых в кассе</strong>
          <p>Покажите документ до оплаты. На сайте действует обычная цена.</p>
          @for (b of q.benefits; track b.name) {
            <p>{{ b.name }} · {{ b.price_kopecks | money }} за место · {{ b.document }}</p>
          }
        </section>
      }
      @if (sauna() && q.extra_from_age != null) {
        <p>В цену аренды входит гостей — {{ q.base_guests ?? 0 }}.
          @if (q.extra_from_age > 0) {
            При расчёте доплаты учитываются гости с {{ q.extra_from_age }} лет.
            Для детей младше этого возраста возьмите документ о возрасте.
          } @else { При расчёте доплаты учитываются все гости. }
          Укажите всех посетителей, включая детей.</p>
      }
      <details>
        <summary>Оплата, посещение и отмена</summary>
        @if (sauna()) {
          <p>Цена рассчитывается по минутам каждого тарифного интервала.
            @if (q.deposit_kopecks) { При оплате частями внесите остаток до начала посещения. }
          </p>
          <p>Возврат действует на всю бронь. Из внесённой суммы удерживается</p>
          <ul>
            <li>за 12 часов и раньше — 0 %</li>
            <li>от 4 до 12 часов, не включая 12 — 10 %</li>
            <li>менее чем за 4 часа до начала — 25 %</li>
          </ul>
        } @else {
          <p>До начала сеанса можно запросить возврат за неиспользованные места.
            Дети входят вместе с сопровождающим. Места одной семейной группы возвращаются вместе.</p>
        }
        @if (q.overtime_kopecks && q.overtime_minutes) {
          <p>За каждые начатые {{ q.overtime_minutes }} мин сверх оплаченного времени
            — {{ q.overtime_kopecks | money }} за проход.</p>
        }
        <p>Билет появится после полной оплаты. Подайте заявку на отмену до начала визита в заказе
          или обратитесь к администратору. Возврат требует проверки. Сохраните чек.
          При обращении в другой день понадобится заявление.</p>
      </details>
    }
  `,
  styles: `
    :host { display: grid; gap: 10px; font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
    details, section { padding: 12px; border: 1px solid var(--line); border-radius: 12px; }
    summary { cursor: pointer; font-weight: 600; }
    p, ul { margin: 6px 0 0; }
    ul { padding-inline-start: 18px; }
  `,
})
export class PurchaseRules {
  quote = input.required<Quote>();
  sauna = input.required<boolean>();
}
