import {DestroyRef,HostListener, Component, computed, effect, inject, input, linkedSignal, signal, untracked, viewChild } from '@angular/core';
import { ClosureNotices } from '../../shared/closure-notices';
import { Router, RouterLink } from '@angular/router';
import { rxResource } from '@angular/core/rxjs-interop';
import { of } from 'rxjs';
import { BookingApi } from '../../core/api/booking-api';
import { CheckoutStore } from '../../core/checkout.store';
import { DateStatus, SaunaSelection } from '../../core/models';
import { atMidnightEkb, saunaLastDate, addDays, asApiError, dateLong, dayMonthShort, daysBetween, durationLabel, plural, todayEkb, weekdayShort } from '../../core/format';
import { SiteHeader } from '../../shared/site-header';
import { Notice } from '../../shared/notice';
import { LoadError } from '../../shared/load-error';
import { MoneyPipe } from '../../shared/money.pipe';

const PAGE_DAYS = 31;
const DATE_LABELS: Record<DateStatus, string> = {
  available: 'Есть свободное время', sold_out: 'Всё занято', closed: 'Сауна закрыта',
  out_of_sale: 'Продажи закрыты', unavailable: 'Бронирование недоступно',
};

@Component({
  selector: 'app-sauna',
  imports: [RouterLink, SiteHeader, Notice, LoadError, MoneyPipe, ClosureNotices],
  templateUrl: './sauna.html',
  styleUrl: './sauna.scss',
})
export class SaunaPage {
  private readonly notices = viewChild(ClosureNotices);
  private api = inject(BookingApi);
  private store = inject(CheckoutStore);
  private router = inject(Router);

  readonly banyaId = input.required<string>();
  readonly departmentId = input.required<string>();

  private readonly today = signal(todayEkb());
  private readonly draft = this.store.draft();
  private readonly previous = computed(() => {
    const sel = this.draft?.selection;
    return sel?.kind === 'sauna' && sel.departmentId === this.departmentId() ? sel : null;
  });
  readonly page = linkedSignal(() => {
    const previous = this.previous();
    return previous && previous.date <= this.end()
      ? Math.max(0, Math.floor(daysBetween(this.today(), previous.date) / PAGE_DAYS))
      : 0;
  });
  readonly from = computed(() => addDays(this.today(), this.page() * PAGE_DAYS));
  readonly policy = computed(() => (this.dept.hasValue() ? this.dept.value().department : undefined));
  readonly end = computed(() => saunaLastDate(this.today(), this.policy()?.advanceDays ?? 7));
  readonly to = computed(() => {
    const last = addDays(this.from(), PAGE_DAYS - 1);
    return last < this.end() ? last : this.end();
  });

  private readonly pickedDate = linkedSignal(() => this.previous()?.date ?? null);
  readonly start = linkedSignal(() => this.previous()?.startsAt ?? this.previous()?.start ?? null);
  readonly minutes = linkedSignal(() => this.previous()?.minutes);
  readonly adults = signal(2);
  readonly kids = signal(0);
  readonly flash = signal<string | null>((history.state as { conflict?: string } | null)?.conflict ?? null);

  readonly dept = rxResource({
    params: () => ({ b: this.banyaId(), d: this.departmentId() }),
    stream: ({ params }) => this.api.getDepartment(params.b, params.d),
  });
  readonly dates = rxResource({
    params: () => this.dept.hasValue() && this.from()<=this.to()?{ d: this.departmentId(), from: this.from(), to: this.to(),duration:this.minutes()??this.dept.value().department.minDuration }:undefined,
    stream: ({ params }) => this.api.getSaleDates(params.d, params.from, params.to,params.duration),
  });
  readonly date = computed(() => {
    if (!this.dept.hasValue() || this.dept.isLoading() || !this.dates.hasValue() || this.dates.isLoading()) return null;
    const available = this.dates.value().filter((d) => d.hasSessions);
    return available.find((d) => d.date === this.pickedDate())?.date ?? available[0]?.date ?? null;
  });
  readonly day = rxResource({
    params: () => {
      const date = this.date();
      return date ? { d: this.departmentId(), date, minutes: this.minutes()??(this.dept.hasValue()?this.dept.value().department.minDuration:undefined) } : undefined;
    },
    stream: ({ params }) => this.api.getSaunaDay(params.d, params.date, params.minutes),
  });

  readonly selectedInterval = computed(() => {
    if (!this.day.hasValue() || this.day.isLoading()) return null;
    const free = this.day.value().intervals.filter((i) => i.free);
    const start = this.start();
    return free.find((i) => i.startsAt === start || i.start === start) ?? free[0] ?? null;
  });

  readonly atMax = computed(() => {
    const max = (this.dept.hasValue() ? this.dept.value() : undefined)?.department.maxGuests;
    return max != null && this.adults() + this.kids() >= max;
  });

  readonly selection = computed<SaunaSelection | null>(() => {
    const interval = this.selectedInterval();
    const date = this.date();
    if (!this.policy() || this.adults()+this.kids() > (this.policy()?.maxGuests ?? 100)) return null;
    if (!interval || !date || !this.day.hasValue()) return null;
    const { start, end, startsAt, endsAt, resourceId, resourceLabel } = interval;
    return {
      kind: 'sauna', banyaId: this.banyaId(), departmentId: this.departmentId(), date,
      start, end, startsAt, endsAt, resourceId, resourceLabel, minutes: this.day.value().duration,
    };
  });

  readonly quote = rxResource({
    params: () => (this.selection() ? { sel: this.selection()!, a: this.adults() } : undefined),
    stream: ({ params }) => params ? this.api.quote(params.sel, { adults: params.a, children: [] }) : of(undefined),
  });

  /** Итог без исключения: в состоянии ошибки value() ресурса бросает. */
  readonly q = computed(() => (this.quote.hasValue() ? this.quote.value() : undefined));

  readonly canContinue = computed(() => !!this.selection() && !!this.q() && !this.quote.error() && !this.quote.isLoading());

  @HostListener('document:visibilitychange') refresh() {
    if (!document.hidden) {
      this.today.set(todayEkb());
      this.api.clearCache();
      this.dept.reload();
      this.dates.reload();
      this.day.reload();
    }
  }

  constructor() {
    let lastConflict = '';
    effect(() => {
      const error = this.quote.error();
      if (!error || asApiError(error).conflictKind !== 'resource') return;
      const key = JSON.stringify(this.selection());
      this.flash.set(asApiError(error).message);
      if (key === lastConflict) return;
      lastConflict = key;
      untracked(() => {
        this.notices()?.reload();
        this.refresh();
      });
    });
    inject(DestroyRef).onDestroy(atMidnightEkb(() => this.refresh()));
    effect(() => {
      const guests = this.previous() ? this.draft?.guests : undefined;
      untracked(() => {
        this.adults.set(guests?.adults ?? 2);
        this.kids.set(guests?.children.length ?? 0);
      });
    });
  }

  pickDate(d: string): void {
    if (d !== this.date()) {
      this.pickedDate.set(d);
      this.start.set(null);
    }
  }
  changePage(delta: number): void {
    if(delta>0 && this.to()>=this.end())return;
    this.page.update((p) => Math.max(0, p + delta));
    this.start.set(null);
  }
  dateStatus(status: DateStatus | undefined): string { return status ? DATE_LABELS[status] : ''; }
  durationLabel = durationLabel;
  timeLabel(minutes: number): string {
    return `${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}${minutes >= 1440 ? ' следующего дня' : ''}`;
  }
  guestsLabel(): string {
    const g = this.adults() + this.kids();
    return `${g} (${this.adults()} ${plural(this.adults(), 'взрослый', 'взрослых', 'взрослых')}${this.kids() ? `, ${this.kids()} ${plural(this.kids(), 'ребёнок', 'ребёнка', 'детей')}` : ''})`;
  }

  continue(): void {
    const sel = this.selection();
    if (!sel) return;
    // Возраст детей спрашиваем при оформлении; уже указанный сохраняем.
    const prevAges = this.previous() ? this.draft?.guests.children ?? [] : [];
    this.store.setSelection(sel, { adults: this.adults(), children: Array.from({ length: this.kids() }, (_, i) => prevAges[i] ?? null) });
    this.router.navigate(['/order']);
  }

  wd(d: string): string { return weekdayShort(d); }
  dm(d: string): string { return dayMonthShort(d); }
  long(d: string): string { return dateLong(d); }
  msg(e: unknown): string { return asApiError(e).message; }
}
