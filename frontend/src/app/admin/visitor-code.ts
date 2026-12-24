import { Component, Input, OnChanges, signal } from '@angular/core';
import { Workspace, controls } from './workspace';
import { StaffError } from '../core/api/staff';
import { hasBathAccess } from '../core/staff-access';
import { orderNumber } from '../cabinet/visitor-api';

type Code = { claim_code: string; expires_at: string; contact_required: boolean };
@Component({
  selector: 'cash-visitor-code',
  imports: [...controls],
  template: `
    @if (allowed && !denied()) {
      <details class="no-print">
        <summary>Код для привязки кассовой покупки</summary>
        @if (orderId) {
          <p>Заказ {{ orderId }}</p>
        } @else {
          <label
            >Номер кассового заказа<input
              inputmode="numeric" [(ngModel)]="manual"
              [disabled]="busy()"
              (ngModelChange)="reset()"
              [attr.aria-invalid]="!!manual && !orderNumber.test(manual.trim())"
          /></label>
        }
        <small>Код действует до 10 минут. При повторной выдаче предыдущий код перестаёт действовать.</small>
        <label><input type="checkbox" [(ngModel)]="checked" [disabled]="busy()" />Я проверил покупку</label>
        <button [disabled]="busy() || !checked || !orderNumber.test(id)" (click)="issue()">
          {{ code() ? 'Выдать новый код' : 'Выдать код' }}
        </button>
        <work-status [page]="this" />
        @if (code(); as value) {
          <p>Передайте код лично покупателю. Действует до {{ dt(value.expires_at) }} по Екатеринбургу.</p>
          <strong>{{ value.claim_code }}</strong>
          <p>
            {{
              value.contact_required
                ? 'Для привязки также нужно подтвердить исходный телефон покупки.'
                : 'Подтверждать телефон не требуется.'
            }}
          </p>
          <button (click)="reset()">Скрыть код</button>
        }
      </details>
    }
  `,
})
export class CashVisitorCode extends Workspace implements OnChanges {
  @Input() orderId = '';
  @Input({ required: true }) bathId = 0;
  readonly orderNumber = orderNumber;
  readonly code = signal<Code | null>(null);
  readonly denied = signal(false);
  private timer?: ReturnType<typeof setTimeout>;
  checked = false;
  manual = '';
  get id() {
    return (this.orderId || this.manual).trim();
  }
  get allowed() {
    const e = this.auth.employee();
    return !!e && ['owner', 'admin', 'cashier'].includes(e.role) && hasBathAccess(e, this.bathId);
  }
  constructor() {
    super();
    this.life.onDestroy(() => clearTimeout(this.timer));
  }
  ngOnChanges() {
    this.manual = '';
    this.denied.set(false);
    this.reset();
  }
  reset() {
    clearTimeout(this.timer);
    this.code.set(null);
    this.error.set('');
    this.checked = false;
  }
  issue() {
    if (!this.allowed || !this.checked || !orderNumber.test(this.id) || this.busy()) return;
    const id = this.id,
      bath = this.bathId;
    clearTimeout(this.timer);
    this.code.set(null);
    return this.run(async () => {
      try {
        const value = await this.api.send<Code>('orders/' + id + '/visitor-code', {
          purchase_verified: true,
        });
        if (this.life.destroyed || this.id !== id || this.bathId !== bath || !this.allowed) return;
        this.checked = false;
        const delay = Date.parse(value.expires_at) - Date.now();
        if (!(delay > 0)) throw new Error('Время действия кода истекло.');
        this.code.set(value);
        this.timer = setTimeout(() => this.code.set(null), Math.min(600000, delay));
      } catch (e) {
        if (e instanceof StaffError && e.status === 403) this.denied.set(true);
        if (e instanceof StaffError && e.status === 404)
          throw new Error('Проверьте заказ и возможность выдачи кода.');
        throw e;
      }
    });
  }
}
