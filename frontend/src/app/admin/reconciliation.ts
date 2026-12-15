import { Component, input } from '@angular/core';
import { Reconciliation, reconciliationStates } from '../core/finance';
import { MoneyPipe } from '../shared/money.pipe';

@Component({
  selector: 'order-reconciliation',
  imports: [MoneyPipe],
  template: `
    @let r = data();
    <p>
      <strong>Сверка всего заказа {{ orderId() }}</strong> · {{ states[r.state] || r.state }}
    </p>
    @if (r.state !== 'unavailable') {
      <p>
        Оформлено {{ r.refund_kopecks | money }} · Задание на возврат {{ r.refund_target_kopecks | money }} ·
        Подтверждено банком {{ r.bank_refunded_kopecks | money }}
      </p>
    }
  `,
})
export class ReconciliationView {
  data = input.required<Reconciliation>();
  orderId = input.required<string>();
  states = reconciliationStates;
}
