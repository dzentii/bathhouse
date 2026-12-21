import { policyText, groupText } from '../../core/family';
import { guestLink } from '../../core/guest-link';
import { manualPassCode, passQr } from '../../shared/pass-codes';
import { firstValueFrom } from 'rxjs';
import { Component, HostListener, linkedSignal, computed, inject, input, signal } from '@angular/core';
import { CheckoutStore } from '../../core/checkout.store';
import { RouterLink } from '@angular/router';
import { rxResource } from '@angular/core/rxjs-interop';
import { BookingApi } from '../../core/api/booking-api';
import { OrderView } from '../../core/models';
import { asApiError, childrenText, dateFull, dateTimeEkb, plural, resourcesText } from '../../core/format';
import { SiteHeader } from '../../shared/site-header';
import { LoadError } from '../../shared/load-error';
import { MoneyPipe } from '../../shared/money.pipe';
import { Icon } from '../../shared/icon';

type Transfer = { url?: string; notice?: string; copyManually?: boolean };

export function passGuestCount(ticket: OrderView, seatIndex: number) {
  if (seatIndex === 0) return ticket.guests.adults + ticket.guests.children.length;
  return ticket.quote.admission_groups?.find((g) => g.guardian_seat === seatIndex)?.guests ?? 1;
}

export function canTransfer(order: OrderView, ticketToken: string) {
  return (
    (order.bookingSource ?? 'web') === 'web' &&
    order.status === 'confirmed' &&
    !order.fullyReturned &&
    !order.balanceDue &&
    order.paymentStatus !== 'partially_paid' &&
    !!order.ticketToken &&
    order.ticketToken === ticketToken &&
    (!order.visitDeadline || Date.parse(order.visitDeadline) > Date.now())
  );
}

@Component({
  selector: 'app-ticket',
  imports: [RouterLink, SiteHeader, LoadError, MoneyPipe, Icon],
  templateUrl: './ticket.html',
  styleUrl: './ticket.scss',
})
export class TicketPage {
  readonly policyText = policyText;
  readonly groupText = groupText;
  readonly group = computed(() =>
    this.current()?.quote.admission_groups?.find((g) => g.guardian_seat === this.pass()?.seat_index),
  );
  private api = inject(BookingApi);
  readonly token = input.required<string>();
  readonly embedded = input(false);
  readonly allowShare = input(true);
  private readonly shareDenied = signal(false);
  private store = inject(CheckoutStore);
  readonly owner = computed(() => {
    const id = this.current()?.id;
    return id && this.store.access(id) ? id : undefined;
  });
  readonly copied = signal(false);

  readonly ticket = rxResource({ params: () => this.token(), stream: ({ params }) => this.api.getTicket(params) });
  /** PDF формирует сервер; ссылка содержит секретный токен — открываем, не логируем. */
  readonly orderId = history.state?.orderId as string | undefined;
  readonly superseded = computed(() => {
    if (!this.ticket.hasValue() || !this.ownerOrder.hasValue()) return false;
    const ticket = this.ticket.value(), order = this.ownerOrder.value();
    return ticket.id !== order.id || order.status !== 'confirmed' || order.fullyReturned ||
      order.ticketToken !== this.token() || order.returnedSeats?.some((i) => !ticket.returnedSeats?.includes(i));
  });
  readonly current = computed(() =>
    this.ticket.hasValue() && !this.ticket.isLoading() && !this.ownerOrder.isLoading() && !this.superseded()
      ? this.ticket.value() : undefined,
  );
  readonly passes = computed(() => this.current()?.seatPasses ?? []);
  readonly index = linkedSignal(() => {
    this.passes();
    return 0;
  });
  readonly pass = computed(() => this.passes()[this.index()]);
  readonly code = computed(() =>
    this.passes().length ? this.pass()?.verification_code : this.current()?.verificationCode,
  );
  readonly manual = computed(() => {
    const code = this.passes().length ? this.pass()?.manual_code : this.current()?.manualCode;
    return manualPassCode(code);
  });
  readonly pdf = computed(() => {
    const url = this.api.ticketPdfUrl(this.token());
    const count = this.current()?.returnedSeats?.length;
    return url && count ? url + '?revision=' + count : url;
  });
  private startX = 0;
  startSwipe(e: TouchEvent) {
    this.startX = e.touches[0].clientX;
  }
  endSwipe(e: TouchEvent) {
    const dx = this.startX - e.changedTouches[0].clientX;
    if (Math.abs(dx) >= 50 && this.passes().length)
      this.index.update((i) => Math.max(0, Math.min(this.passes().length - 1, i + Math.sign(dx))));
  }
  @HostListener('window:storage', ['$event']) onStorage(e: StorageEvent) {
    if (e.key === 'sb-refund' || e.key === 'sb-ticket-reissued') {
      this.reload();
    }
  }
  @HostListener('document:visibilitychange') refresh() {
    if (!document.hidden) this.reload();
  }
  @HostListener('window:pageshow', ['$event']) restored(event: PageTransitionEvent) {
    if (event.persisted) this.refresh();
  }
  reload() {
    this.copied.set(false);
    this.transfer.set(undefined);
    this.transferError.set('');
    this.ownerOrder.reload();
    this.ticket.reload();
  }

  readonly printable = computed(() => {
    const o = this.current();
    if (!o || o.fullyReturned) return [];
    if (!this.passes().length) {
      return o.verificationCode ? [{ label: this.res(o), image: passQr(o.verificationCode), manual: manualPassCode(o.manualCode) }] : [];
    }
    return this.passes().map(p => {
      const group = o.quote.admission_groups?.find(g => g.guardian_seat === p.seat_index);
      return {
        label: group ? groupText(group, o.originalSeats ?? []) : 'Место ' + p.label,
        image: passQr(p.verification_code),
        manual: manualPassCode(p.manual_code),
      };
    });
  });
  readonly qrImage = computed(() => passQr(this.code()));
  // Keep the order key stable during an in-place ticket reload.
  private readonly ownerOrderId = computed(() => {
    const id = this.ticket.hasValue() ? this.ticket.value().id : undefined;
    return !this.api.isDemo && id && this.store.access(id) ? id : undefined;
  });
  protected readonly ownerOrder = rxResource({
    params: this.ownerOrderId,
    stream: ({ params }) => this.api.getOrder(params, this.store.access(params)!),
  });
  readonly transferable = computed(() => {
    const order = this.ownerOrder.hasValue() && !this.ownerOrder.isLoading() ? this.ownerOrder.value() : undefined;
    return this.allowShare() && !this.shareDenied() && !!order && order.id === this.owner() && canTransfer(order, this.token());
  });
  readonly seatIndex = computed(() => this.pass()?.seat_index ?? 0);
  readonly passGuestCount = passGuestCount;
  readonly canShare = typeof navigator.share === 'function';
  readonly transfer = linkedSignal<Transfer | undefined>(() => {
    this.current();
    this.seatIndex();
    return undefined;
  });
  readonly transferError = signal('');

  async prepareTransfer() {
    const id = this.owner();
    const token = id && this.store.access(id);
    if (!id || !token || !this.transferable() || this.transfer()) return;
    const request: Transfer = {};
    this.transfer.set(request);
    this.transferError.set('');
    try {
      if (this.embedded()) {
        const latest = await firstValueFrom(this.api.getOrder(id, token));
        if (this.transfer() !== request || token !== this.store.access(id)) return;
        if (latest.version !== this.ownerOrder.value()?.version || !canTransfer(latest, this.token())) {
          this.reload();
          this.transferError.set('Заказ изменился. Проверьте обновлённый билет перед передачей.');
          return;
        }
      }
      const secret = await firstValueFrom(this.api.shareGuestPass(id, this.seatIndex(), token));
      if (this.transfer() === request) this.transfer.set({ url: guestLink(secret) });
    } catch (e) {
      if (this.transfer() !== request) return;
      this.transfer.set(undefined);
      const error = asApiError(e);
      if (error.code === 'forbidden') this.shareDenied.set(true);
      if (error.conflictKind === 'guest_pass') {
        this.reload();
        this.transferError.set('Этот пропуск уже нельзя передать. Проверьте обновлённый билет.');
      } else {
        this.transferError.set(
          error.code === 'not_found'
            ? 'Заказ недоступен. Проверьте доступ к заказу в браузере покупки.'
            : error.message,
        );
      }
    }
  }
  async sendPass(copy: boolean) {
    const active = this.transfer();
    if (!active?.url || !this.transferable()) return;
    try {
      if (copy) await navigator.clipboard.writeText(active.url);
      else await navigator.share({ url: active.url });
      if (this.transfer() === active)
        this.transfer.set({
          url: active.url,
          notice: copy ? 'Гостевая ссылка скопирована' : 'Ссылка передана в меню отправки',
        });
    } catch (e) {
      if (this.transfer() !== active || (e instanceof DOMException && e.name === 'AbortError')) return;
      this.transfer.set({
        url: active.url,
        copyManually: copy,
        notice: copy ? 'Выделите ссылку и скопируйте вручную.' : 'Меню отправки недоступно. Скопируйте ссылку.',
      });
    }
  }
  full(d: string): string {
    return dateFull(d);
  }
  res(o: OrderView): string {
    if (o.returnedSeats?.length && o.originalSeats)
      return o.originalSeats.filter((_, i) => !o.returnedSeats!.includes(i + 1)).join(', ');
    return o.department.mode === 'info' ? 'Без выбора места' : resourcesText(o.selection);
  }
  paidAt(o: OrderView): string {
    return o.paidAt ? dateTimeEkb(o.paidAt) : '';
  }
  notFound(e: unknown): boolean {
    const c = asApiError(e).code;
    return c === 'not_found' || c === 'forbidden';
  }

  guestLines(o: OrderView): string[] {
    const g = o.guests,
      r: string[] = [];
    if (g.adults) r.push(`${g.adults} ${plural(g.adults, 'взрослый', 'взрослых', 'взрослых')}`);
    if (g.children.length) r.push(childrenText(g.children));
    return r;
  }

  copy(): void {
    navigator.clipboard?.writeText(location.href).then(
      () => {
        this.copied.set(true);
        setTimeout(() => this.copied.set(false), 2500);
      },
      () => undefined,
    );
  }
  print(): void {
    window.print();
  }
}
