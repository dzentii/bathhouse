import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { rxResource, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Observable, map } from 'rxjs';
import { AdminAuth } from '../../core/admin-auth.service';
import { BookingApi } from '../../core/api/booking-api';
import { asApiError, dateLong, dateTimeEkb, isValidPhone, normalizePhone, timeEkb, todayEkb, uuidv4 } from '../../core/format';
import { ADMIN_ORDER_PAGE_SIZE, AdminOccupancyItem, Guests, OrderView, Selection, StaffBookingChannel } from '../../core/models';
import { LoadError } from '../../shared/load-error';
import { MoneyPipe } from '../../shared/money.pipe';
import { adminErrorHandler, catalogResource } from '../admin-common';

@Component({
  selector: 'app-admin-today',
  imports: [FormsModule, RouterLink, LoadError, MoneyPipe],
  templateUrl: './today.html',
  styleUrl: './today.scss',
})
export class AdminTodayPage {
  private api = inject(BookingApi);
  private auth = inject(AdminAuth);
  private router = inject(Router);
  readonly err = adminErrorHandler();
  readonly demo = this.api.isDemo;
  readonly catalog = catalogResource();
  readonly moveId = toSignal(inject(ActivatedRoute).queryParamMap.pipe(map((params) => params.get('move'))));
  readonly move = rxResource({
    params: () => this.moveId() || undefined,
    stream: ({ params }) => this.api.adminOrder(this.auth.token, params),
  });
  readonly original = computed(() => this.move.hasValue() ? this.move.value() : undefined);
  readonly mayMove = computed(() => {
    const o = this.original();
    return !!o && o.status === 'confirmed' && (o.bookingSource === 'phone' || o.bookingSource === 'front_desk');
  });

  readonly bath = signal('');
  readonly departmentId = signal('');
  readonly date = signal(todayEkb());
  readonly offset = signal(0);
  readonly sessionId = signal('');
  readonly seats = signal<string[]>([]);
  readonly hours = signal<number | undefined>(undefined);
  readonly saunaStart = signal('');
  readonly adults = signal(1);
  readonly childAges = signal('');
  readonly busy = signal(false);
  readonly error = signal('');
  readonly retryOperation = signal<(() => Observable<OrderView>) | undefined>(undefined);
  name = '';
  phone = '';
  reason = '';
  channel: StaffBookingChannel = 'phone';
  private lastOperation?: { signature: string; key: string };

  readonly departments = computed(() => this.catalog.hasValue()
    ? this.catalog.value().find((b) => b.banya.id === this.bath())?.departments.filter((d) => d.mode !== 'info') ?? []
    : []);
  readonly department = computed(() => this.departments().find((d) => d.id === this.departmentId()));

  readonly occupancy = rxResource({
    params: () => !this.demo && this.departmentId() && this.date()
      ? { departmentId: this.departmentId(), date: this.date(), offset: this.offset() } : undefined,
    stream: ({ params }) => this.api.adminOccupancy(this.auth.token, params.departmentId, params.date, params.offset),
  });
  readonly occupancyPage = computed(() => this.offset() / ADMIN_ORDER_PAGE_SIZE + 1);
  readonly sessions = rxResource({
    params: () => !this.demo && this.department()?.mode === 'session' && this.date()
      ? { departmentId: this.departmentId(), date: this.date() } : undefined,
    stream: ({ params }) => this.api.getSessions(params.departmentId, params.date),
  });
  readonly hall = rxResource({
    params: () => this.department()?.mode === 'session' && this.sessionId() && this.date()
      ? { departmentId: this.departmentId(), date: this.date(), sessionId: this.sessionId() } : undefined,
    stream: ({ params }) => this.api.getSessionAvailability(params.departmentId, params.date, params.sessionId),
  });
  readonly sauna = rxResource({
    params: () => !this.demo && this.department()?.mode === 'sauna' && this.date()
      ? { departmentId: this.departmentId(), date: this.date(), hours: this.hours() } : undefined,
    stream: ({ params }) => this.api.getSaunaDay(params.departmentId, params.date, params.hours),
  });
  readonly saunaDurations = signal<number[]>([]);

  readonly guests = computed<Guests | undefined>(() => {
    if (this.moveId()) return this.original()?.guests;
    const adults = this.adults();
    const raw = this.childAges().trim();
    const ages = raw ? raw.split(',').map((age) => age.trim()) : [];
    if (!Number.isInteger(adults) || adults < 1 || adults > 100 || ages.some((age) => !/^\d{1,2}$/.test(age) || Number(age) > 17)) return undefined;
    return { adults, children: ages.map(Number) };
  });
  readonly selection = computed<Selection | undefined>(() => {
    const d = this.department();
    const date = this.date();
    if (!d || !date) return undefined;
    const base = { banyaId: this.bath(), departmentId: d.id, date };
    if (d.mode === 'session' && this.sessions.hasValue() && this.hall.hasValue() && !this.hall.isLoading()) {
      const session = this.sessions.value().find((s) => s.id === this.sessionId());
      const seats = this.seats();
      const availableSeats = this.hall.value().seats;
      if (session && seats.length && seats.every((seat) => availableSeats[seat] === 'free')) {
        return { kind: 'session', ...base, sessionId: session.id, start: session.start, end: session.end, seats };
      }
    }
    if (d.mode === 'sauna' && this.sauna.hasValue() && !this.sauna.isLoading()) {
      const day = this.sauna.value();
      const slot = day.slots.find((s) => s.start === this.saunaStart() && s.free);
      if (slot) return { kind: 'sauna', ...base, start: slot.start, end: slot.end, hours: day.duration };
    }
    return undefined;
  });
  readonly quote = rxResource({
    params: () => {
      const selection = this.selection();
      const guests = this.guests();
      return selection && guests ? { selection, guests } : undefined;
    },
    stream: ({ params }) => this.api.quote(params.selection, params.guests),
  });

  constructor() {
    effect(() => {
      if (!this.catalog.hasValue() || this.moveId()) return;
      const catalog = this.catalog.value();
      const selected = untracked(this.bath);
      if (!catalog.some((b) => b.banya.id === selected)) {
        const first = catalog.find((b) => b.departments.some((d) => d.mode !== 'info'));
        if (first) untracked(() => this.selectBath(first.banya.id));
      }
    });
    let prefilled = '';
    effect(() => {
      const original = this.original();
      if (!original || original.id === prefilled) return;
      prefilled = original.id;
      untracked(() => {
        this.resetSelection();
        this.bath.set(original.banya.id);
        this.departmentId.set(original.department.id);
        this.date.set(original.selection.date);
        if (original.selection.kind === 'sauna') this.hours.set(original.selection.hours);
      });
    });
    effect(() => {
      if (this.sauna.hasValue() && !this.sauna.isLoading()) this.saunaDurations.set(this.sauna.value().durations);
    });
  }

  private resetSelection(): void {
    this.sessionId.set('');
    this.seats.set([]);
    this.hours.set(undefined);
    this.saunaDurations.set([]);
    this.saunaStart.set('');
    this.offset.set(0);
    this.error.set('');
  }

  selectBath(id: string): void {
    if (this.busy()) return;
    this.bath.set(id);
    this.selectDepartment(this.departments()[0]?.id ?? '');
  }

  selectDepartment(id: string): void {
    this.departmentId.set(id);
    this.resetSelection();
  }

  selectDate(date: string): void {
    this.date.set(date);
    this.resetSelection();
  }

  setSession(id: string): void {
    this.sessionId.set(id);
    this.seats.set([]);
  }

  toggleSeat(seat: string): void {
    this.seats.update((seats) => seats.includes(seat) ? seats.filter((x) => x !== seat) : [...seats, seat]);
  }

  page(delta: number): void {
    this.offset.update((n) => Math.max(0, n + delta * ADMIN_ORDER_PAGE_SIZE));
  }

  submit(): void {
    const selection = this.selection();
    const guests = this.guests();
    const original = this.original();
    if (this.busy() || !selection || !guests || this.quote.isLoading() || !this.quote.hasValue() || (this.moveId() && !this.mayMove())) return;
    const buyer = { name: this.name.trim(), phone: normalizePhone(this.phone) };
    const reason = this.reason.trim();
    if (original ? !reason : !buyer.name || !isValidPhone(this.phone)) {
      this.error.set(original ? 'Укажите причину переноса.' : 'Укажите имя и телефон покупателя.');
      return;
    }
    const amount = this.quote.value().total;
    const signature = JSON.stringify([original?.id, original?.version, selection, guests, buyer, this.channel, reason, amount]);
    if (this.lastOperation?.signature !== signature) this.lastOperation = { signature, key: uuidv4() };
    const key = this.lastOperation.key;
    const channel = this.channel;
    this.send(original
      ? () => this.api.rescheduleStaffBooking(this.auth.token, original, selection, reason, amount, key)
      : () => this.api.createStaffBooking(this.auth.token, selection, guests, buyer, channel, amount, key));
  }

  retry(): void {
    const operation = this.retryOperation();
    if (operation && !this.busy()) this.send(operation);
  }

  private send(operation: () => Observable<OrderView>): void {
    this.error.set('');
    this.busy.set(true);
    operation().subscribe({
      next: (o) => {
        this.lastOperation = undefined;
        this.retryOperation.set(undefined);
        this.busy.set(false);
        void this.router.navigate(['/admin/orders', o.id]);
      },
      error: (e: unknown) => {
        this.busy.set(false);
        this.error.set(this.err(e));
        const code = asApiError(e).code;
        this.retryOperation.set(code === 'network' || code === 'unknown' ? operation : undefined);
        this.occupancy.reload();
        this.quote.reload();
        this.hall.reload();
        this.sauna.reload();
      },
    });
  }

  long = dateLong;
  dateTime = dateTimeEkb;
  time = timeEkb;
  state(row: AdminOccupancyItem): string {
    return { booked: 'Бронь', held: 'Удержание', blocked: 'Блокировка' }[row.state];
  }
  duration(hours: number): string {
    const minutes = Math.round(hours * 60);
    return minutes % 60 ? `${minutes} мин` : `${hours} ч`;
  }
}
