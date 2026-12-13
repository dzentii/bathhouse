import { Component, computed, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { rxResource } from '@angular/core/rxjs-interop';
import { throwError } from 'rxjs';
import { BookingApi } from '../../core/api/booking-api';
import { CheckoutStore } from '../../core/checkout.store';
import { OrderView } from '../../core/models';
import { asApiError, dateTimeEkb } from '../../core/format';
import { SiteHeader } from '../../shared/site-header';
import { Notice } from '../../shared/notice';
import { MoneyPipe } from '../../shared/money.pipe';
import { Icon } from '../../shared/icon';

type View = 'success' | 'declined' | 'pending' | 'expired' | 'released';

@Component({
  selector: 'app-result',
  imports: [RouterLink, SiteHeader, Notice, MoneyPipe, Icon],
  templateUrl: './result.html',
  styleUrl: './result.scss',
})
export class ResultPage {
  private api = inject(BookingApi);
  private store = inject(CheckoutStore);
  readonly orderId = input.required<string>();
  token: string | null = null;
  readonly copied = signal(false);
  readonly payment = rxResource({
    params: () => this.orderId(),
    stream: ({ params }) => {
      this.token = this.store.access(params);
      return this.token ? this.api.checkPayment(params, this.token) : throwError(() => ({ code: 'not_found', message: 'Оформление не найдено.' }));
    },
  });
  readonly order = computed(() => this.payment.hasValue() ? this.payment.value().order : undefined);

  readonly view = computed<View>(() => {
    if (!this.payment.hasValue()) return 'pending';
    const { result } = this.payment.value();
    switch (result) {
      case 'confirmed': return 'success';
      case 'declined': return 'declined';
      case 'expired': return 'expired';
      case 'released': return 'released';
      default: return 'pending';
    }
  });

  readonly backLink = computed(() => {
    const s = this.order()?.selection;
    return s ? ['/banya', s.banyaId, s.departmentId, s.kind === 'session' ? 'seans' : 'sauna'] : ['/'];
  });

  readonly canRetryPayment = computed(() => {
    if (!this.payment.hasValue()) return false;
    const { result, order } = this.payment.value();
    return (result === 'declined' || result === 'unknown') && order.status === 'held'
      && !!order.holdExpiresAt && Date.parse(order.holdExpiresAt) > Date.now()
      && !this.api.hasPaymentInProgress(order.id);
  });
  readonly expiresLabel = computed(() => {
    const expires = this.order()?.holdExpiresAt;
    return expires ? dateTimeEkb(this.order()?.serverHoldExpiresAt ?? expires) : '';
  });

  copy(o: OrderView): void {
    const url = `${location.origin}/ticket/${o.ticketToken}`;
    navigator.clipboard?.writeText(url).then(() => { this.copied.set(true); setTimeout(() => this.copied.set(false), 2500); }, () => undefined);
  }

  msg(e: unknown): string { return asApiError(e).message; }
}
