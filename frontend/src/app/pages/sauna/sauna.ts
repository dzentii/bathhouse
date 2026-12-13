import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { rxResource } from '@angular/core/rxjs-interop';
import { of } from 'rxjs';
import { BookingApi } from '../../core/api/booking-api';
import { CheckoutStore } from '../../core/checkout.store';
import { SaunaSelection } from '../../core/models';
import { asApiError, dateLong, dayMonthShort, plural, weekdayShort } from '../../core/format';
import { SiteHeader } from '../../shared/site-header';
import { Notice } from '../../shared/notice';
import { LoadError } from '../../shared/load-error';
import { MoneyPipe } from '../../shared/money.pipe';

@Component({
  selector: 'app-sauna',
  imports: [RouterLink, SiteHeader, Notice, LoadError, MoneyPipe],
  templateUrl: './sauna.html',
  styleUrl: './sauna.scss',
})
export class SaunaPage {
  private api = inject(BookingApi);
  private store = inject(CheckoutStore);
  private router = inject(Router);

  readonly banyaId = input.required<string>();
  readonly departmentId = input.required<string>();

  readonly date = signal<string | null>(null);
  readonly start = signal<string | null>(null);
  readonly duration = signal<number | undefined>(undefined);
  readonly durations = signal<number[]>([]);
  readonly month = signal<string | undefined>(undefined);
  readonly adults = signal(2);
  readonly kids = signal(0);
  readonly flash = signal<string | null>((history.state as { conflict?: string } | null)?.conflict ?? null);

  readonly dept = rxResource({
    params: () => ({ b: this.banyaId(), d: this.departmentId() }),
    stream: ({ params }) => this.api.getDepartment(params.b, params.d),
  });
  readonly dates = rxResource({ params: () => this.departmentId(), stream: ({ params }) => this.api.getSaleDates(params) });
  readonly day = rxResource({
    params: () => {
      const date = this.date();
      return date ? { d: this.departmentId(), date, hours: this.duration() } : undefined;
    },
    stream: ({ params }) => this.api.getSaunaDay(params.d, params.date, params.hours),
  });

  readonly months = computed(() => {
    const dates = this.dates.hasValue() ? this.dates.value() : [];
    return [...new Set(dates.map((d) => d.date.slice(0, 7)))];
  });

  readonly shownMonth = computed(() => this.month() ?? this.date()?.slice(0, 7) ?? this.months()[0]);
  readonly monthDates = computed(() => {
    const dates = this.dates.hasValue() ? this.dates.value() : [];
    return dates.filter((d) => d.date.startsWith(this.shownMonth() ?? ''));
  });
  readonly monthHasAvailability = computed(() => this.monthDates().some((d) => d.hasSessions));
  readonly availableDay = computed(() => {
    return this.day.hasValue() && !this.day.isLoading() ? this.day.value() : undefined;
  });
  readonly hoursCount = computed(() => this.availableDay()?.duration ?? this.duration());

  readonly atMax = computed(() => {
    const max = (this.dept.hasValue() ? this.dept.value() : undefined)?.department.maxGuests;
    return max != null && this.adults() + this.kids() >= max;
  });

  readonly selection = computed<SaunaSelection | null>(() => {
    const day = this.availableDay();
    const date = this.date();
    const slot = day?.slots.find((s) => s.start === this.start() && s.free);
    if (!day || !date || !slot) return null;
    return { kind: 'sauna', banyaId: this.banyaId(), departmentId: this.departmentId(), date, start: slot.start, hours: day.duration, end: slot.end };
  });

  readonly quote = rxResource({
    params: () => (this.selection() ? { sel: this.selection()!, a: this.adults() } : undefined),
    stream: ({ params }) => params ? this.api.quote(params.sel, { adults: params.a, children: [] }) : of(undefined),
  });

  /** Итог без исключения: в состоянии ошибки value() ресурса бросает. */
  readonly q = computed(() => (this.quote.hasValue() ? this.quote.value() : undefined));

  readonly canContinue = computed(() => !!this.selection() && !!this.q() && !this.quote.error() && !this.quote.isLoading());

  constructor() {
    // Прежний выбор этой сауны (например, после конфликта). Входные параметры доступны только после создания,
    // поэтому читаем их в эффекте, а не в конструкторе.
    const d = this.store.draft();
    const prevFor = (id: string) => (d?.selection.kind === 'sauna' && d.selection.departmentId === id ? d.selection : null);
    let restored = false;
    effect(() => {
      const prev = prevFor(this.departmentId());
      if (restored) return;
      restored = true;
      if (prev && d) untracked(() => {
        this.duration.set(prev.hours);
        this.start.set(prev.start);
        this.adults.set(d.guests.adults);
        this.kids.set(d.guests.children.length);
      });
    });
    effect(() => {
      const list = (this.dates.hasValue() ? this.dates.value() : undefined);
      if (!list || untracked(this.date)) return;
      const prev = prevFor(untracked(this.departmentId));
      const pick = prev && list.some((x) => x.date === prev.date && x.hasSessions) ? prev.date : list.find((x) => x.hasSessions)?.date ?? null;
      untracked(() => this.date.set(pick));
    });
    effect(() => {
      const dv = this.availableDay();
      if (!dv) return;
      untracked(() => {
        this.durations.set(dv.durations);
        const selected = this.start();
        if (!dv.slots.some((s) => s.start === selected && s.free)) {
          this.start.set(dv.slots.find((s) => s.free)?.start ?? null);
        }
      });
    });
  }

  pickDate(d: string): void {
    if (d === this.date()) return;
    this.date.set(d);
    this.start.set(null);
    this.durations.set([]);
  }
  pickMonth(month: string): void {
    if (month === this.shownMonth()) return;
    this.month.set(month);
    this.date.set(null);
    this.start.set(null);
    this.durations.set([]);
  }
  monthLabel(month: string): string {
    return new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(month + '-01T12:00:00Z'));
  }
  durationLabel(hours: number): string {
    const minutes = Math.round(hours * 60);
    const fullHours = Math.floor(minutes / 60);
    const remainder = minutes % 60;
    return [fullHours ? `${fullHours} ч` : '', remainder ? `${remainder} мин` : ''].filter(Boolean).join(' ');
  }
  guestsLabel(): string {
    const g = this.adults() + this.kids();
    return `${g} (${this.adults()} ${plural(this.adults(), 'взрослый', 'взрослых', 'взрослых')}${this.kids() ? `, ${this.kids()} ${plural(this.kids(), 'ребёнок', 'ребёнка', 'детей')}` : ''})`;
  }

  continue(): void {
    const sel = this.selection();
    if (!sel) return;
    // Возраст детей спрашиваем при оформлении; уже указанный сохраняем.
    const prevAges = this.store.draft()?.guests.children ?? [];
    this.store.setSelection(sel, { adults: this.adults(), children: Array.from({ length: this.kids() }, (_, i) => prevAges[i] ?? null) });
    this.router.navigate(['/order']);
  }

  wd(d: string): string { return weekdayShort(d); }
  dm(d: string): string { return dayMonthShort(d); }
  long(d: string): string { return dateLong(d); }
  msg(e: unknown): string { return asApiError(e).message; }
}
