import { Component, HostListener, computed, inject, signal } from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';
import { BookingApi } from '../../core/api/booking-api';
import { asApiError, dateTimeEkb } from '../../core/format';
import { captureGuestLink, takeGuestToken } from '../../core/guest-link';
import { manualPassCode, passQr } from '../../shared/pass-codes';

@Component({
  selector: 'app-guest-pass',
  templateUrl: './guest-pass.html',
  styleUrl: '../ticket/ticket.scss',
})
export class GuestPassPage {
  private readonly api = inject(BookingApi);
  private readonly token = signal(takeGuestToken());
  protected readonly hasLink = computed(() => !!this.token());
  protected readonly dt = dateTimeEkb;
  protected readonly pass = rxResource({
    params: () => this.token(),
    stream: ({ params }) => this.api.readGuestPass(params),
  });
  protected readonly current = computed(() =>
    this.pass.hasValue() && !this.pass.isLoading() ? this.pass.value() : undefined,
  );
  protected readonly qr = computed(() => passQr(this.current()?.verification_code));
  protected readonly manual = computed(() => manualPassCode(this.current()?.manual_code));
  protected readonly missing = computed(() => asApiError(this.pass.error()).code === 'not_found');

  @HostListener('window:hashchange')
  newLink() {
    if (!location.hash) return;
    captureGuestLink();
    const next = takeGuestToken();
    if (next === this.token()) this.refresh();
    else this.token.set(next);
  }

  @HostListener('window:pageshow', ['$event'])
  restored(event: PageTransitionEvent) {
    if (event.persisted) this.refresh();
  }

  @HostListener('document:visibilitychange')
  refresh() {
    if (!document.hidden && this.hasLink()) this.pass.reload();
  }
  @HostListener('window:storage', ['$event'])
  changed(event: StorageEvent) {
    if (event.key === 'sb-refund' || event.key === 'sb-ticket-reissued') this.refresh();
  }
}
