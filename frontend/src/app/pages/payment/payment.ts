import { dateTimeEkb } from '../../core/format';
import { PurchaseRules } from '../../shared/purchase-rules';
import { GroupSummary } from '../../shared/group-summary';
import { canDeposit, owesBalance, paymentDeadline, paymentAmount } from '../../core/payments';
import { PaymentPart } from '../../core/api/extended';
import { readClaim, forgetClaim } from '../../core/claim';
import { HostListener, Component, DestroyRef, computed, effect, inject, input, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { rxResource } from '@angular/core/rxjs-interop';
import { of, switchMap, throwError } from 'rxjs';
import { BookingApi } from '../../core/api/booking-api';
import { CheckoutStore } from '../../core/checkout.store';
import { ApiError, OrderView, TestPaymentOutcome } from '../../core/models';
import { asApiError, dateLong, guestsText, resourcesText, uuidv4 } from '../../core/format';
import { SiteHeader } from '../../shared/site-header';
import { Notice } from '../../shared/notice';
import { LoadError } from '../../shared/load-error';
import { MoneyPipe } from '../../shared/money.pipe';
import { Icon } from '../../shared/icon';

@Component({
  selector: 'app-payment',
  imports: [PurchaseRules, GroupSummary, RouterLink, SiteHeader, Notice, LoadError, MoneyPipe, Icon],
  templateUrl: './payment.html',
  styleUrl: './payment.scss',
})
export class PaymentPage {
  readonly dt = dateTimeEkb;
  private api = inject(BookingApi);
  private store = inject(CheckoutStore);
  private router = inject(Router);

  readonly orderId = input.required<string>();
  private readonly access = computed(() => this.store.access(this.orderId()));
  get token() { return this.access(); }

  readonly now = signal(Date.now());
  readonly paying = signal(false);
  readonly releasing = signal(false);
  readonly confirming = signal(false);
  readonly payError = signal<ApiError | null>(null);
  readonly releaseError = signal<string | null>(null);
  readonly outcome = signal<TestPaymentOutcome>('success');
  readonly balance = owesBalance;
  readonly deposit = canDeposit;
  readonly useDeposit = signal(false);
  part(o: OrderView): PaymentPart {
    return o.pendingMove ? 'move' : owesBalance(o) ? 'balance' : canDeposit(o) && this.useDeposit() ? 'deposit' : 'full';
  }
  amount(o: OrderView) {
    return paymentAmount(o, this.part(o));
  }
  selectDeposit(value: boolean) {
    this.useDeposit.set(value);
    this.payKey = uuidv4();
  }
  private payKey = uuidv4();

  readonly outcomes: { value: TestPaymentOutcome; label: string }[] = [
    { value: 'success', label: 'Успех' },
    { value: 'decline', label: 'Отказ' },
    { value: 'lost', label: 'Ответ потерян' },
    { value: 'lost-decline', label: 'Отказ без ответа' },
  ];

  readonly claiming = signal(false);
  readonly claimError = signal('');
  readonly invitation = computed(() => !this.token && !!readClaim(this.orderId()));
  private releaseKey = uuidv4();
  @HostListener('document:visibilitychange') refresh() {
    if (!document.hidden && this.token && !this.paying()) this.order.reload();
  }
  accept() {
    const id = this.orderId(),
      c = readClaim(id);
    if (!c || this.claiming()) return;
    this.claiming.set(true);
    this.claimError.set('');
    this.api.claim(id, c.secret, c.key).subscribe({
      next: (t) => {
        this.store.saveClaim(id, t);
        forgetClaim(id);
        this.claiming.set(false);
      },
      error: (e) => {
        this.claiming.set(false);
        this.claimError.set(
          asApiError(e).code === 'not_found'
            ? 'Ссылка недоступна. Срок истёк, ссылка отозвана или уже открыта.'
            : asApiError(e).message,
        );
      },
    });
  }
  readonly order = rxResource({
    params: () => this.token ? { id: this.orderId(), token: this.token } : undefined,
    stream: ({ params }) => {
      forgetClaim(params.id);
      return this.api.checkoutOrder(params.id, params.token);
    },
  });

  readonly remaining = computed(() => {
    const exp = this.order.hasValue() ? paymentDeadline(this.order.value()) : undefined;
    return exp ? Math.max(0, Math.ceil((Date.parse(exp) - this.now()) / 1000)) : 0;
  });
  readonly progress = computed(() => {
    const total = this.order.hasValue() && this.order.value().holdSeconds;
    return total ? Math.min(100, (100 * this.remaining()) / total) : 0;
  });
  readonly clock = computed(() => {
    const r = this.remaining();
    return `${String(Math.floor(r / 60)).padStart(2, '0')}:${String(r % 60).padStart(2, '0')}`;
  });

  constructor() {
    const id = setInterval(() => this.now.set(Date.now()), 1000);
    inject(DestroyRef).onDestroy(() => clearInterval(id));

    // Оформление уже не ждёт оплаты — показываем фактический результат.
    effect(() => {
      const o = this.order.hasValue() ? this.order.value() : undefined;
      if (o?.status === 'draft') {
        void this.router.navigate(['/order'], { replaceUrl: true });
        return;
      }
      if (
        o &&
        ((o.status !== 'held' && !owesBalance(o) && !o.pendingMove) ||
          o.attemptStatus === 'pending' ||
          (o.attemptStatus === 'rejected' && !o.pendingMove) ||
          (o.attemptStatus === 'accepted' && !owesBalance(o) && !o.pendingMove) ||
          (!o.pendingMove && o.paymentStatus === 'accepted') ||
          ['pending', 'unavailable'].includes(o.paymentStatus || '') ||
          o.paymentAttemptsUnavailable ||
          (!this.paying() && (!this.remaining() || this.api.hasPaymentInProgress(o.id))))
      ) {
        this.router.navigate(['/result', o.id], { replaceUrl: true });
      }
    });
  }

  heldTitle(o: OrderView): string {
    if (o.selection.kind === 'sauna') return 'Сауна удержана за вами';
    const s = o.selection.seats;
    return s.length === 1 ? `Место ${s[0]} удержано за вами` : `Места ${s.slice(0, -1).join(', ')} и ${s[s.length - 1]} удержаны за вами`;
  }

  needsConfirm(o: OrderView): boolean {
    return !o.pendingMove && !owesBalance(o) && o.previousTotal != null && !o.newTotalConfirmed;
  }

  confirmTotal(): void {
    const o = (this.order.hasValue() ? this.order.value() : undefined);
    if (!o || !this.token) return;
    this.confirming.set(true);
    this.api.confirmNewTotal(o.id, this.token).subscribe({
      next: (v) => { this.confirming.set(false); this.order.set(v); },
      error: (e: unknown) => { this.confirming.set(false); this.payError.set(asApiError(e)); },
    });
  }

  setOutcome(v: TestPaymentOutcome): void {
    if (this.paying() || v === this.outcome()) return;
    // Другой исход — другое тело запроса, значит и другой ключ повтора.
    this.outcome.set(v);
    this.payKey = uuidv4();
  }

  pay(o: OrderView): void {
    if (
      !this.token ||
      this.paying() ||
      this.releasing() ||
      this.order.isLoading() ||
      !this.remaining() ||
      this.needsConfirm(o)
    )
      return;
    this.paying.set(true);
    this.payError.set(null);
    this.api.payTest(o.id, this.token, this.outcome(), this.payKey, this.part(o), ...(o.pendingMove ? [o.pendingMove.price_hash] : [])).subscribe({
      next: () => this.router.navigate(['/result', o.id]),
      error: (e: unknown) => {
        const err = asApiError(e);
        this.paying.set(false);
        if (err.code === 'network' || err.code === 'unknown' || err.conflictKind === 'payment') {
          // Ответ не получен: это не успех и не отказ — уточняем сохранённый итог.
          this.router.navigate(['/result', o.id]);
        } else if (err.code === 'expired' || (o.pendingMove && err.code === 'declined')) {
          this.router.navigate(['/result', o.id]);
        } else if (err.code === 'declined') {
          // Отказ не снимает удержание: можно повторить до конца срока, но это уже новая попытка — новый ключ.
          this.payKey = uuidv4();
          this.payError.set({
            ...err,
            message: `${err.message} Удержание сохраняется до конца срока — можно попробовать ещё раз.`,
          });
          this.order.reload();
        } else {
          this.payError.set(err);
        }
      },
    });
  }

  changeSelection(o: OrderView): void {
    if (
      !this.token ||
      this.paying() ||
      this.releasing() ||
      o.status !== 'held' ||
      this.api.hasPaymentInProgress(o.id)
    )
      return;
    this.releasing.set(true);
    this.releaseError.set(null);
    const token = this.token;
    const latest = this.store.isVisitorOrder(o.id) ? this.api.getOrder(o.id, token) : of(o);
    latest.pipe(
      switchMap((order) => {
        if (order.version !== o.version || order.status !== 'held' || token !== this.token) {
          return throwError(() => ({ code: 'conflict', message: 'Заказ изменился. Сверьте его перед освобождением мест.' }));
        }
        return this.api.releaseHold(o.id, token, this.releaseKey);
      }),
    ).subscribe({
      next: () => {
        const s = o.selection;
        this.router.navigate(['/banya', s.banyaId, s.departmentId, s.kind === 'session' ? 'seans' : 'sauna']);
      },
      error: (e: unknown) => {
        this.releasing.set(false);
        if (asApiError(e).code === 'conflict') this.order.reload();
        this.releaseError.set(asApiError(e).message);
      },
    });
  }

  long(d: string): string { return dateLong(d); }
  res(o: OrderView): string { return resourcesText(o.selection); }
  guests(o: OrderView): string { return guestsText(o.guests); }
  connectionLost(e: unknown):boolean {return asApiError(e).code==='network';}
  msg(e: unknown): string { return asApiError(e).message; }
}
