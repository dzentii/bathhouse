import { GroupSummary } from '../../shared/group-summary';
import { Guardians } from '../../shared/guardians';
import { agePolicy, groupError, policyText, requiredSeats } from '../../core/family';
import { SeatMap } from '../../shared/seat-map';
import { Staff } from '../../core/api/staff';
import { addDays, daysBetween } from '../../core/format';
import { requireShift } from '../shifts';
import { formatMoney } from '../../core/format';
import { HostListener, resource } from '@angular/core';
import { Order } from '../../core/api/contract';
import { names } from '../workspace';
import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { rxResource, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Observable, map } from 'rxjs';
import { AdminAuth } from '../../core/admin-auth.service';
import { BookingApi } from '../../core/api/booking-api';
import {
  asApiError,
  dateLong,
  dateTimeEkb,
  durationLabel,
  isValidEmail, optionalEmail, isValidPhone,
  normalizePhone,
  timeEkb,
  todayEkb,
  uuidv4,
} from '../../core/format';
import {
  ADMIN_ORDER_PAGE_SIZE,
  AdminOccupancyItem,
  Guests,
  OrderView,
  Selection,
  StaffBookingChannel,
} from '../../core/models';
import { LoadError } from '../../shared/load-error';
import { MoneyPipe } from '../../shared/money.pipe';
import {
  adminErrorHandler,
  adminOrderStatusLabel,
  canChangeStaffBooking,
  canMovePaid,
  catalogResource,
} from '../admin-common';

interface StaffBookingOperation {
  request: Observable<OrderView>;
  quoteKey: string;
  amount: number;
  isMove: boolean;
}

@Component({
  selector: 'app-admin-today',
  imports: [GroupSummary, FormsModule, RouterLink, LoadError, MoneyPipe, SeatMap, Guardians],
  templateUrl: './today.html',
  styleUrl: './today.scss',
})
export class AdminTodayPage {
  private api = inject(BookingApi);
  readonly auth = inject(AdminAuth);
  private router = inject(Router);
  readonly err = adminErrorHandler();
  readonly demo = this.api.isDemo;
  readonly moveId = toSignal(
    inject(ActivatedRoute).queryParamMap.pipe(
      map((params) => (this.auth.can('orders') ? params.get('move') : null)),
    ),
  );
  readonly move = rxResource({
    params: () => this.moveId() || undefined,
    stream: ({ params }) => this.api.adminOrder(this.auth.token, params),
  });
  readonly original = computed(() => (this.move.hasValue() ? this.move.value() : undefined));
  readonly catalog = catalogResource(computed(() => this.moveId() ? this.original() ?? null : undefined));
  readonly mayMove = computed(() => {
    const o = this.original();
    return !!o && (canChangeStaffBooking(o) || canMovePaid(o));
  });

  private staff = inject(Staff);
  readonly entry = inject(ActivatedRoute).snapshot.queryParams;
  readonly bookingOpen = signal(!!this.entry['create'] || !!this.entry['move']);
  readonly more = signal(false);
  readonly places = rxResource({
    params: () =>
      this.more() && this.departmentId() && !this.demo ? this.departmentId() : undefined,
    stream: ({ params }) =>
      this.staff.call<import('../../core/api/contract').Layout>(
        'departments/' + encodeURIComponent(params) + '/resources',
        'GET',
        undefined,
        {},
        true,
      ),
  });
  private saved = JSON.parse(sessionStorage.getItem('sb-staff:today') || '{}');
  readonly bath = signal<string>(
    this.entry['bath_id'] || sessionStorage.getItem('sb-staff:bath') || this.saved.bath || '',
  );
  readonly until = signal<string>(
    this.entry['date'] || this.entry['create'] ? '' : this.saved.until || '',
  );
  readonly resource = signal<string>(
    this.entry['department_id'] || this.entry['create'] || this.saved.bath !== this.bath()
      ? ''
      : this.saved.resource || '',
  );
  readonly valid = computed(
    () =>
      !this.until() ||
      (daysBetween(this.date(), this.until()) >= 0 && daysBetween(this.date(), this.until()) < 31),
  );
  @HostListener('document:visibilitychange') refresh() {
    if (!document.hidden) {
      this.occupancy.reload();
      this.hall.reload();
      this.sauna.reload();
    }
  }
  readonly departmentId = signal('');
  readonly date = signal<string>(
    this.entry['date'] || (this.entry['create'] ? todayEkb() : this.saved.date || todayEkb()),
  );
  readonly offset = signal(0);
  readonly sessionId = signal('');
  readonly seats = signal<string[]>([]);
  readonly minutes = signal<number | undefined>(undefined);
  readonly saunaStart = signal('');
  readonly adults = signal(1);
  readonly childAges = signal('');
  readonly busy = signal(false);
  readonly error = signal('');
  readonly retryOperation = signal<StaffBookingOperation | undefined>(undefined);
  readonly moveNeedsRefresh = signal(false);
  private readonly refreshingMove = signal(false);
  private readonly priceChange = signal<{ quoteKey: string; previousAmount: number } | undefined>(
    undefined,
  );
  readonly seatsRemoved = signal<string[]>([]);
  name = '';
  email = '';
  phone = '';
  reason = '';
  channel: StaffBookingChannel = 'phone';

  readonly departments = computed(() =>
    this.catalog.hasValue()
      ? (this.catalog
          .value()
          .find((b) => b.banya.id === this.bath())
          ?.departments.filter((d) => d.mode !== 'info') ?? [])
      : [],
  );
  readonly department = computed(() =>
    this.departments().find((d) => d.id === this.departmentId()),
  );

  readonly occupancy = rxResource({
    params: () =>
      !this.demo && this.department() && this.date() && this.valid()
        ? {
            departmentId: this.departmentId(),
            date: this.date(),
            offset: this.offset(),
            resource: this.resource(),
            until: this.until(),
          }
        : undefined,
    stream: ({ params }) =>
      this.api.adminOccupancy(
        this.auth.token,
        params.departmentId,
        params.date,
        params.offset,
        params.resource,
        params.until,
      ),
  });
  readonly occupancyPage = computed(() => this.offset() / ADMIN_ORDER_PAGE_SIZE + 1);
  readonly channels = rxResource({
    params: () =>
      !this.occupancy.isLoading() &&
      this.occupancy.hasValue() &&
      this.occupancy.value().items.some((row) => row.order_id) &&
      this.auth.can('orders') &&
      !this.demo &&
      this.department() &&
      this.valid() &&
      this.date()
        ? {
            bath_id: this.bath(),
            department_id: this.departmentId(),
            from: this.date() + 'T00:00:00+05:00',
            until: addDays(this.until() || this.date(), 1) + 'T00:00:00+05:00',
          }
        : undefined,
    stream: ({ params }) =>
      this.staff
        .pages<Order>('orders', params)
        .pipe(
          map((rows) =>
            Object.fromEntries(rows.map((o) => [o.id, names[o.booking_source || 'web']])),
          ),
        ),
  });
  readonly sessions = rxResource({
    params: () =>
      (this.bookingOpen() || this.moveId() || this.retryOperation()) &&
      !this.demo &&
      this.auth.can('orders') &&
      this.department()?.mode === 'session' &&
      this.date()
        ? { departmentId: this.departmentId(), date: this.date() }
        : undefined,
    stream: ({ params }) => this.api.getSessions(params.departmentId, params.date),
  });
  readonly hall = rxResource({
    params: () =>
      this.department()?.mode === 'session' && this.sessionId() && this.date()
        ? { departmentId: this.departmentId(), date: this.date(), sessionId: this.sessionId() }
        : undefined,
    stream: ({ params }) =>
      this.api.getSessionAvailability(params.departmentId, params.date, params.sessionId, true),
  });
  readonly sauna = rxResource({
    params: () =>
      (this.bookingOpen() || this.moveId() || this.retryOperation()) &&
      !this.demo &&
      this.auth.can('orders') &&
      this.department()?.mode === 'sauna' &&
      this.date()
        ? { departmentId: this.departmentId(), date: this.date(), minutes: this.minutes() }
        : undefined,
    stream: ({ params }) => this.api.getSaunaDay(params.departmentId, params.date, params.minutes, true),
  });
  readonly saunaDurations = signal<number[]>([]);

  readonly guardians = signal<number[] | undefined>(undefined);
  readonly policyText = policyText;
  readonly config = rxResource({
    params: () =>
      this.department()?.mode === 'session'
        ? { b: this.bath(), d: this.departmentId() }
        : undefined,
    stream: ({ params }) => this.api.getDepartment(params.b, params.d),
  });
  readonly rule = computed(() =>
    agePolicy(
      this.config.hasValue() ? this.config.value().department.ageConfig : undefined,
      this.date(),
    ),
  );
  readonly familyError = computed(() => {
    const g = this.guests();
    if (!g || this.department()?.mode !== 'session') return '';
    if (!this.config.hasValue())
      return this.config.error() ? 'Не удалось получить правила отделения.' : 'Проверяем правила…';
    return groupError(
      g,
      this.rule(),
      this.hall.hasValue() ? this.hall.value().remainingGuests : undefined,
      this.seats().length || undefined,
    );
  });
  readonly requiredSeats = requiredSeats;
  readonly guests = computed<Guests | undefined>(() => {
    if (this.moveId()) return this.original()?.guests;
    const adults = this.adults();
    const raw = this.childAges().trim();
    const ages = raw ? raw.split(',').map((age) => age.trim()) : [];
    if (
      !Number.isInteger(adults) ||
      adults < 1 ||
      adults > 100 ||
      ages.some((age) => !/^\d{1,2}$/.test(age) || Number(age) > 17)
    )
      return undefined;
    return {
      adults,
      children: ages.map(Number),
      guardianSeats: this.department()?.mode === 'session' ? this.guardians() : undefined,
    };
  });
  readonly selection = computed<Selection | undefined>(() => {
    const d = this.department();
    const date = this.date();
    if (!d || !date || this.familyError()) return undefined;
    const base = { banyaId: this.bath(), departmentId: d.id, date };
    if (
      d.mode === 'session' &&
      this.sessions.hasValue() &&
      this.hall.hasValue() &&
      !this.hall.isLoading()
    ) {
      const session = this.sessions.value().find((s) => s.id === this.sessionId());
      const seats = this.seats();
      const availableSeats = this.hall.value().seats;
      if (session && seats.length && seats.every((seat) => availableSeats[seat] === 'free')) {
        return {
          kind: 'session',
          ...base,
          sessionId: session.id,
          start: session.start,
          end: session.end,
          seats,
        };
      }
    }
    if (d.mode === 'sauna' && this.sauna.hasValue() && !this.sauna.isLoading()) {
      const day = this.sauna.value();
      const slot = day.intervals.find((s) => s.startsAt === this.saunaStart() && s.free);
      if (slot) {
        const { start, end, startsAt, endsAt, resourceId, resourceLabel } = slot;
        return {
          kind: 'sauna',
          ...base,
          start,
          end,
          startsAt,
          endsAt,
          resourceId,
          resourceLabel,
          minutes: day.duration,
        };
      }
    }
    return undefined;
  });
  readonly preview = rxResource({
    params: () =>
      this.original() && this.selection()
        ? { o: this.original()!, s: this.selection()! }
        : undefined,
    stream: ({ params }) => this.api.previewMove(this.auth.token, params.o, params.s),
  });
  readonly adjustment = computed(() => {
    const o = this.original();
    const p = this.preview.hasValue() ? this.preview.value() : undefined;
    if (!p?.manual_move_allowed || !p.price_difference_kopecks || !o || (o.bookingSource !== 'cashier' && o.bookingSource !== 'web')) return;
    const online = o.bookingSource === 'web';
    const higher = online && p.price_difference_kopecks > 0;
    return {
      bath: Number(o.banya.id), online, higher, method: online ? 'web' as const : o.testTender, diff: p.price_difference_kopecks,
      amount: Math.abs(p.price_difference_kopecks),
      action: higher ? 'Запросить доплату' : p.price_difference_kopecks > 0 ? 'Принять доплату' : 'Вернуть разницу',
      tender: higher ? 'онлайн' : online ? 'на исходный онлайн-платёж' : o.testTender === 'cash' ? 'наличными' : p.price_difference_kopecks > 0 ? 'картой' : 'на карту',
    };
  });
  readonly moveShift = resource({
    params: () => this.adjustment()?.online ? undefined : this.adjustment(),
    loader: ({ params }) => requireShift(this.staff, this.auth.employee()!.id, params.bath),
  });
  readonly quote = rxResource({
    params: () => {
      const selection = this.selection();
      const guests = this.guests();
      return !this.moveId() && selection && guests ? { selection, guests } : undefined;
    },
    stream: ({ params }) => this.api.quote(params.selection, params.guests),
  });
  private readonly quoteKey = computed(() => JSON.stringify([this.selection(), this.guests()]));
  readonly previousAmount = computed(() => {
    const change = this.priceChange();
    return change?.quoteKey === this.quoteKey() ? change.previousAmount : undefined;
  });

  retainsAccess(ids: number[]) {
    const original = this.original();
    return (
      ids.includes(Number(this.bath())) && (!original || ids.includes(Number(original.banya.id)))
    );
  }

  dirty(): boolean {
    return !!(
      this.name.trim() ||
      this.phone.trim() ||
      this.reason.trim() ||
      this.seats().length ||
      this.saunaStart() ||
      this.retryOperation()
    );
  }
  @HostListener('window:beforeunload', ['$event']) leave(e: BeforeUnloadEvent) {
    if (this.dirty()) e.preventDefault();
  }

  constructor() {
    effect(() => {
      const failure = this.quote.error() ?? this.preview.error();
      if (failure && asApiError(failure).conflictKind === 'capacity')
        untracked(() => {
          this.error.set(asApiError(failure).message);
          this.setSession('');
          this.sessions.reload();
        });
    });
    effect(() => {
      if (!this.catalog.hasValue() || this.moveId()) return;
      const catalog = this.catalog.value();
      const selected = untracked(this.bath);
      const match = catalog.find((c) => c.banya.id === selected);
      if (match) {
        if (!untracked(this.department) && match.departments.some((d) => d.mode !== 'info'))
          untracked(() =>
            this.selectDepartment(
              this.departments().find(
                (d) =>
                  d.id ===
                  (this.entry['department_id'] ||
                    sessionStorage.getItem('sb-staff:dep:' + selected) ||
                    this.saved.dep),
              )?.id ||
                this.departments()[0]?.id ||
                '',
            ),
          );
      } else {
        const first = catalog.find((b) => b.departments.some((d) => d.mode !== 'info'));
        if (first) untracked(() => this.selectBath(first.banya.id));
      }
    });
    effect(() => {
      if (this.department() && !this.moveId() && this.auth.token)
        sessionStorage.setItem(
          'sb-staff:today',
          JSON.stringify({
            bath: this.bath(),
            dep: this.departmentId(),
            date: this.date(),
            until: this.until(),
            resource: this.resource(),
          }),
        );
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
        this.until.set('');
        this.resource.set('');
        this.date.set(original.selection.date);
        if (original.selection.kind === 'sauna') this.minutes.set(original.selection.minutes);
      });
    });
    effect(() => {
      if (this.sauna.hasValue() && !this.sauna.isLoading())
        this.saunaDurations.set(this.sauna.value().durations);
    });
    effect(() => {
      if (!this.hall.hasValue() || this.hall.isLoading()) return;
      const availability = this.hall.value().seats;
      const previous = untracked(this.seats);
      const removed = previous.filter((seat) => availability[seat] !== 'free');
      if (removed.length) {
        this.seatsRemoved.set(removed);
        this.seats.set(previous.filter((seat) => availability[seat] === 'free'));
      }
    });
    effect(() => {
      if (!this.refreshingMove() || this.move.status() !== 'resolved') return;
      this.refreshingMove.set(false);
      this.moveNeedsRefresh.set(false);
      this.error.set('Данные брони обновлены. Проверьте текущий визит перед переносом.');
    });
  }

  private resetSelection(): void {
    this.sessionId.set('');
    this.seats.set([]);
    this.minutes.set(undefined);
    this.saunaDurations.set([]);
    this.saunaStart.set('');
    this.offset.set(0);
    this.seatsRemoved.set([]);
    if (!this.moveNeedsRefresh()) this.error.set('');
  }

  selectBath(id: string): void {
    if (this.busy()) return;
    this.bath.set(id);
    this.resource.set('');
    this.selectDepartment(this.departments()[0]?.id ?? '');
  }

  selectDepartment(id: string): void {
    if (this.departmentId() && this.departmentId() !== id) this.resource.set('');
    this.departmentId.set(id);
    if (id && this.bath()) {
      sessionStorage.setItem('sb-staff:bath', this.bath());
      sessionStorage.setItem('sb-staff:dep:' + this.bath(), id);
    }
    this.resetSelection();
  }

  selectDate(date: string): void {
    this.date.set(date);
    this.until.set('');
    this.resetSelection();
  }

  setSession(id: string): void {
    this.sessionId.set(id);
    this.seats.set([]);
    this.seatsRemoved.set([]);
  }

  toggleSeat(seat: string): void {
    this.seatsRemoved.set([]);
    this.seats.update((seats) =>
      seats.includes(seat) ? seats.filter((x) => x !== seat) : [...seats, seat],
    );
  }

  page(delta: number): void {
    this.offset.update((n) => Math.max(0, n + delta * ADMIN_ORDER_PAGE_SIZE));
  }

  submit(): void {
    const selection = this.selection();
    const guests = this.guests();
    const original = this.original();
    if (!this.auth.can('orders') || this.busy() || this.retryOperation() || !selection || !guests)
      return;
    if (
      original
        ? this.preview.isLoading() ||
          !this.preview.hasValue() ||
          !this.preview.value().manual_move_allowed
        : this.quote.isLoading() || !this.quote.hasValue()
    )
      return;
    if (this.moveId() && (!this.mayMove() || this.moveNeedsRefresh() || this.move.isLoading()))
      return;
    const buyer = { name: this.name.trim(), phone: normalizePhone(this.phone), ...optionalEmail(this.email) };
    const reason = this.reason.trim();
    if (!original && !isValidEmail(this.email)) { this.error.set('Проверьте адрес почты покупателя'); return; }
    if (original ? !reason : !buyer.name || !isValidPhone(this.phone)) {
      this.error.set(original ? 'Укажите причину переноса.' : 'Укажите имя и телефон покупателя.');
      return;
    }
    const amount = original
      ? this.preview.value()!.proposed_quote.amount_kopecks
      : this.quote.value()!.total;
    const key = uuidv4();
    const adj = this.adjustment();
    const shift = this.moveShift.hasValue() ? this.moveShift.value() : undefined;
    if (adj) {
      if (!adj.method || (!adj.online && (!shift || this.moveShift.isLoading()))) return;
      const note = adj.online
        ? 'Зачисление может занять время. Кассовая смена не требуется.'
        : 'Операция будет записана в вашу тестовую смену.';
      if (!confirm(adj.action + ' ' + formatMoney(adj.amount) + ' ' + adj.tender +
          (adj.higher ? '? До подтверждения оплаты действует прежний билет.' : ' и перевыпустить билет? ' + note))) return;
    }
    const settlement = adj?.method ? {
      ...(!adj.online ? { shift_id: shift } : {}),
      test_tender: adj.method, difference_kopecks: adj.diff,
    } : undefined;
    const request = original
      ? this.api.rescheduleStaffBooking(this.auth.token, original, selection, reason, amount, key, settlement)
      : this.api.createStaffBooking(
          this.auth.token,
          selection,
          guests,
          buyer,
          this.channel,
          amount,
          key,
        );
    this.send({ request, quoteKey: this.quoteKey(), amount, isMove: !!original });
  }

  retry(): void {
    const operation = this.retryOperation();
    if (operation && !this.busy()) this.send(operation);
  }

  refreshMove(): void {
    if (this.moveNeedsRefresh()) this.refreshingMove.set(true);
    this.move.reload();
  }

  private send(operation: StaffBookingOperation): void {
    this.error.set('');
    this.busy.set(true);
    operation.request.subscribe({
      next: (o) => {
        this.retryOperation.set(undefined);
        this.busy.set(false);
        this.name = this.email = this.phone = this.reason = '';
        this.resetSelection();
        void this.router.navigate(['/admin/orders', o.id], {
          queryParams: operation.isMove && o.ticketToken && !o.pendingMove ? { moved: 1 } : undefined,
        });
      },
      error: (e: unknown) => {
        this.busy.set(false);
        const error = asApiError(e);
        const uncertain =
          !error.salesIssue && (error.code === 'network' || error.code === 'unknown');
        this.retryOperation.set(uncertain ? operation : undefined);
        const message = this.err(e);
        this.error.set(message);
        if (uncertain) return;
        if (this.adjustment()) this.moveShift.reload();
        if (error.salesIssue) {
          if (operation.isMove) this.error.set(message + ' Исходная бронь сохранена.');
          this.api.clearCache();
          this.occupancy.reload();
          this.sessions.reload();
          this.hall.reload();
          this.sauna.reload();
        } else if (error.conflictKind === 'price') {
          this.priceChange.set({ quoteKey: operation.quoteKey, previousAmount: operation.amount });
          this.quote.reload();
          this.preview.reload();
        } else if (
          operation.isMove &&
          (error.conflictKind === 'version' || error.code === 'expired')
        ) {
          this.moveNeedsRefresh.set(true);
        } else if (error.conflictKind === 'capacity') {
          this.setSession('');
          this.sessions.reload();
        } else if (error.conflictKind === 'resource') {
          if (operation.isMove) this.error.set(`${message} Исходная бронь сохранена.`);
          this.occupancy.reload();
          this.sessions.reload();
          this.hall.reload();
          this.sauna.reload();
        }
      },
    });
  }

  long = dateLong;
  dateTime = dateTimeEkb;
  time = timeEkb;
  state(row: AdminOccupancyItem): string {
    return { booked: 'Бронь', held: 'Удержание', blocked: 'Блокировка' }[row.state];
  }
  duration = durationLabel;
  orderStatus = adminOrderStatusLabel;
}
