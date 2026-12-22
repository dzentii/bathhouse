import { owesBalance, paymentDeadline } from '../../core/payments';
import { DestroyRef, HostListener, Component, computed, inject, input, signal } from '@angular/core';
import { TicketActions } from './ticket-actions';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { rxResource } from '@angular/core/rxjs-interop';
import { map, throwError } from 'rxjs';
import { BookingApi } from '../../core/api/booking-api';
import { CheckoutStore } from '../../core/checkout.store';
import { PaymentCheck, OrderView } from '../../core/models';
import { asApiError, uuidv4, dateLong, resourcesText, dateTimeEkb } from '../../core/format';
import { SiteHeader } from '../../shared/site-header';
import { Notice } from '../../shared/notice';
import { MoneyPipe } from '../../shared/money.pipe';
import { Icon } from '../../shared/icon';

type View = 'rejected' | 'success' | 'declined' | 'pending' | 'expired' | 'released';

@Component({
  selector: 'app-result',
  imports: [RouterLink, SiteHeader, Notice, MoneyPipe, Icon, TicketActions],
  templateUrl: './result.html',
  styleUrl: './result.scss',
})
export class ResultPage {
  private api = inject(BookingApi);
  readonly supportsCabinet = this.api.supportsCabinet;
  private store = inject(CheckoutStore);
  readonly now = signal(Date.now());
  readonly recover = !!inject(ActivatedRoute).snapshot.data['recoverOrder'];
  constructor() {
    const timer = setInterval(() => {
      this.now.set(Date.now());
      if (
        !document.hidden &&
        !this.payment.isLoading() &&
        this.view() === 'pending' &&
        this.payment.hasValue() &&
        this.payment.value().result === 'pending'
      ) {
        this.payment.reload();
      }
    }, 5000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }
  readonly orderId = input.required<string>();
  readonly inCabinet = computed(() => this.store.isVisitorOrder(this.orderId()));
  token: string | null = null;
  readonly long = dateLong;
  readonly places = resourcesText;
  readonly dt = dateTimeEkb;
  readonly moveUntil = computed(() => Date.parse(this.order()?.moveDeadline ?? ''));
  readonly sending = signal(false);
  readonly error = signal('');
  private requestKey = uuidv4();
  @HostListener('window:online')
  @HostListener('window:storage', ['$event'])
  onStorage(e?: StorageEvent) {
    if (!e || e.key === 'sb-refund' || e.key === 'sb-ticket-reissued') this.refresh();
  }
  @HostListener('document:visibilitychange') refresh() {
    if (!document.hidden && this.token) this.payment.reload();
  }
  cancel(o: OrderView) {
    if (!this.token || !o.version || this.sending()) return;
    this.sending.set(true);
    this.api.requestCancellation(o.id, this.token, o.version, this.requestKey).subscribe({
      next: () => {
        this.sending.set(false);
        this.error.set('');
        this.payment.reload();
      },
      error: (e) => {
        this.sending.set(false);
        this.error.set(asApiError(e).message);
        if (asApiError(e).code === 'conflict') {
          this.requestKey = uuidv4();
          this.payment.reload();
        }
      },
    });
  }
  readonly balance = owesBalance;
  readonly canBalance = computed(() => {
    const o = this.order();
    return !!o && owesBalance(o) && Date.parse(paymentDeadline(o) ?? '') > this.now();
  });
  readonly detail = computed(() => (this.payment.hasValue() ? this.payment.value() : undefined));
  readonly payment = rxResource({
    params: () => this.orderId(),
    stream: ({ params }) => {
      this.token = this.store.access(params);
      if (!this.token) return throwError(() => ({ code: 'not_found', message: 'Оформление не найдено.' }));
      if (this.recover) return this.api.getOrder(params, this.token).pipe(map((order) => this.fromOrder(order)));
      return this.api.checkPayment(params, this.token);
    },
  });
  readonly order = computed(() => (this.payment.hasValue() ? this.payment.value().order : undefined));

  readonly view = computed<View>(() => {
    if (!this.payment.hasValue()) return 'pending';
    const { result } = this.payment.value();
    switch (result) {
      case 'confirmed':
        return 'success';
      case 'rejected':
        return 'rejected';
      case 'declined':
        return 'declined';
      case 'expired':
        return 'expired';
      case 'released':
        return 'released';
      default:
        return 'pending';
    }
  });

  readonly backLink = computed(() => {
    const s = this.order()?.selection;
    return s ? ['/banya', s.banyaId, s.departmentId, s.kind === 'session' ? 'seans' : 'sauna'] : ['/'];
  });

  readonly canRetryPayment = computed(() => {
    if (!this.payment.hasValue()) return false;
    const { result, order } = this.payment.value();
    return (
      (result === 'declined' || (result === 'unknown' && !order.paymentAttemptsUnavailable)) &&
      order.status === 'held' &&
      !!order.holdExpiresAt &&
      Date.parse(order.holdExpiresAt) > this.now() &&
      !this.api.hasPaymentInProgress(order.id)
    );
  });
  readonly expiresLabel = computed(() => {
    const expires = this.order()?.holdExpiresAt;
    return expires ? dateTimeEkb(this.order()?.serverHoldExpiresAt ?? expires) : '';
  });

  fromOrder(order: OrderView): PaymentCheck {
    const status = order.status;
    return {
      order,
      result: status === 'confirmed' || status === 'released' || status === 'expired' ? status : 'unknown',
    };
  }

  msg(e: unknown): string {
    return asApiError(e).message;
  }
}
