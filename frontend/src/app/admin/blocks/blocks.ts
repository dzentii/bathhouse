import { rememberDepartment } from '../admin-common';
import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { rxResource } from '@angular/core/rxjs-interop';
import { switchMap } from 'rxjs';
import { BookingApi } from '../../core/api/booking-api';
import { AdminAuth } from '../../core/admin-auth.service';
import { AdminBlock, AdminSeatState, BlockRelease } from '../../core/models';
import { dateLong, dateTimeEkb, dayMonthShort, sortSeats, uuidv4, weekdayShort } from '../../core/format';
import { Notice } from '../../shared/notice';
import { LoadError } from '../../shared/load-error';
import { adminErrorHandler, catalogResource } from '../admin-common';

@Component({
  selector: 'app-admin-blocks',
  imports: [FormsModule, Notice, LoadError],
  templateUrl: './blocks.html',
  styleUrl: './blocks.scss',
})
export class AdminBlocksPage {
  private api = inject(BookingApi);
  private auth = inject(AdminAuth);
  readonly err = adminErrorHandler();
  readonly catalog = catalogResource();

  private readonly params = inject(ActivatedRoute).snapshot.queryParamMap;
  readonly banyaId = signal(this.params.get('bath_id') || sessionStorage.getItem('sb-staff:bath') || '');
  readonly departmentId = signal(this.params.get('department_id') || '');
  readonly date = signal(this.params.get('date') || '');
  readonly sessionId = signal('');
  readonly picked = signal<string[]>([]);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly done = signal<string | null>(null);
  readonly pending = signal<BlockRelease[]>([]);
  readonly confirmingBlock = signal<AdminBlock | null>(null);
  readonly locked = computed(() => this.busy() || this.pending().length > 0);
  reason = '';
  private lastCreation?: { signature: string; key: string };

  readonly departments = computed(() => ((this.catalog.hasValue() ? this.catalog.value() : undefined) ?? []).find((c) => c.banya.id === this.banyaId())?.departments.filter((d) => d.mode === 'session') ?? []);
  readonly dates = rxResource({ params: () => this.departmentId() || undefined, stream: ({ params }) => this.api.getSaleDates(params) });
  readonly sessions = rxResource({
    params: () => (this.departmentId() && this.date() ? { d: this.departmentId(), date: this.date() } : undefined),
    stream: ({ params }) => this.api.getSessions(params.d, params.date),
  });
  readonly seats = rxResource({
    params: () => (this.departmentId() && this.date() && this.sessionId() ? { d: this.departmentId(), date: this.date(), s: this.sessionId() } : undefined),
    stream: ({ params }) => this.api.adminSeatStates(this.auth.token, params.d, params.date, params.s),
  });
  readonly session = computed(() => (this.sessions.hasValue() ? this.sessions.value() : undefined)?.find((s) => s.id === this.sessionId()) ?? null);
  readonly sorted = computed(() => sortSeats(this.picked()));
  readonly blocks = rxResource({
    params: () => this.sessionId() && this.picked().length
      ? { d: this.departmentId(), date: this.date(), s: this.sessionId(), seats: this.sorted() }
      : undefined,
    stream: ({ params }) => this.api.adminBlocksFor(this.auth.token, params.d, params.date, params.s, params.seats),
  });

  readonly canBlock = computed(() => {
    const seats = this.seats.hasValue() ? this.seats.value().scheme.zones.flatMap(z => z.seats) : [];
    return !this.seats.isLoading() && this.picked().length > 0 &&
      this.picked().every(label => seats.some(s => s.label === label && s.state === 'free'));
  });
  readonly canRelease = computed(() => !!this.pending().length ||
    (!this.blocks.isLoading() && this.blocks.hasValue() && this.blocks.value().length > 0));

  constructor() {
    rememberDepartment(this.banyaId, this.departmentId, this.departments);
    // По умолчанию — первая баня из каталога.
    effect(() => {
      const all = (this.catalog.hasValue() ? this.catalog.value() : undefined);
      if (all?.length && !all.some((c) => c.banya.id === untracked(this.banyaId))) untracked(() => this.banyaId.set(all[0].banya.id));
    });
    effect(() => {
      const list = this.departments();
      if (list.length && !list.some((d) => d.id === untracked(this.departmentId))) untracked(() => this.departmentId.set(list.find(d => d.id === sessionStorage.getItem('sb-staff:dep:' + this.banyaId()))?.id ?? list[0].id));
    });
    effect(() => {
      const list = (this.dates.hasValue() ? this.dates.value() : undefined);
      if (list?.length && !list.some((d) => d.date === untracked(this.date))) untracked(() => this.date.set(list.find((d) => d.hasSessions)?.date ?? list[0].date));
    });
    effect(() => {
      const list = (this.sessions.hasValue() ? this.sessions.value() : undefined);
      if (!list) return;
      untracked(() => { if (!list.some((s) => s.id === this.sessionId())) this.sessionId.set(list[0]?.id ?? ''); this.picked.set([]); });
    });
    effect(() => {
      this.sessionId();
      this.departmentId();
      this.date();
      untracked(() => {
        this.picked.set([]);
        this.confirmingBlock.set(null);
        this.reason = '';
        this.done.set(null);
        this.error.set(null);
      });
    });
  }

  toggle(l: string): void {
    if (this.locked()) return;
    this.done.set(null);
    this.error.set(null);
    this.confirmingBlock.set(null);
    this.picked.update((p) => (p.includes(l) ? p.filter((x) => x !== l) : [...p, l]));
  }

  applyBlock(): void {
    if (this.locked() || !this.session() || !this.canBlock()) return;
    this.busy.set(true);
    this.error.set(null);
    this.done.set(null);
    const seats = this.sorted();
    const reason = this.reason.trim();
    const signature = JSON.stringify([this.departmentId(), this.date(), this.sessionId(), seats, reason]);
    if (this.lastCreation?.signature !== signature) this.lastCreation = { signature, key: uuidv4() };
    this.api.adminSetBlock(this.auth.token, this.departmentId(), this.date(), this.sessionId(), seats, reason, this.lastCreation.key).subscribe({
      next: () => {
        this.lastCreation = undefined;
        this.busy.set(false);
        this.done.set(`Места ${seats.join(', ')} закрыты для продажи.`);
        this.picked.set([]);
        this.seats.reload();
      },
      error: (e: unknown) => { this.busy.set(false); this.error.set(this.err(e)); },
    });
  }

  releaseSelected(): void {
    if (this.busy() || !this.session() || !this.picked().length || !this.canRelease()) return;
    this.busy.set(true);
    this.error.set(null);
    this.confirmingBlock.set(null);
    const pending = this.pending();
    const token = this.auth.token;
    if (!pending.length) this.done.set(null);
    const release = pending.length
      ? this.api.adminRelease(token, pending)
      : this.api.adminPlanRelease(token, this.departmentId(), this.date(), this.sessionId(), this.sorted()).pipe(
        switchMap((plan) => this.api.adminRelease(token, plan)),
      );
    release.subscribe({
      next: ({ released, failed }) => {
        this.pending.set(failed.filter(({ error }) => error.code === 'network' || error.code === 'unknown').map(({ request }) => request));
        if (released.length) this.done.set(`Снятие применено к записям: ${released.length}.`);
        if (failed.length) {
          const errors = failed.map(({ request, error }) => `Места ${request.seats.join(', ')}, ${this.at(request.startsAt)} – ${this.at(request.endsAt)}: ${this.err(error)}`);
          const action = this.pending().length ? 'Повторите запросы без подтверждённого результата.' : 'Список обновляется. Проверьте выбор и повторите действие.';
          this.error.set(`Не удалось подтвердить снятие для записей: ${failed.length}. ${errors.join(' ')} ${action}`);
        } else if (!released.length) {
          this.error.set('Для выбранных мест и времени нет действующих блокировок.');
        }
        this.busy.set(false);
        this.refresh();
      },
      error: (e: unknown) => {
        this.error.set(this.err(e));
        this.busy.set(false);
        this.refresh();
      },
    });
  }

  removeWholeBlock(): void {
    const block = this.confirmingBlock();
    if (!block || this.locked()) return;
    this.busy.set(true);
    this.error.set(null);
    this.done.set(null);
    this.api.adminRemoveBlock(this.auth.token, block).subscribe({
      next: () => {
        this.done.set('Блокировка снята со всех мест на весь период.');
        this.finishWholeBlock();
      },
      error: (e: unknown) => {
        this.error.set(this.err(e));
        this.finishWholeBlock();
      },
    });
  }

  private finishWholeBlock(): void {
    this.confirmingBlock.set(null);
    this.busy.set(false);
    this.refresh();
  }

  private refresh(): void {
    this.seats.reload();
    this.blocks.reload();
  }

  at = dateTimeEkb;

  aria(s: AdminSeatState): string {
    const st = s.state === 'sold' ? `продано или удержано${s.orderId ? ', заказ ' + s.orderId : ''}` : s.state === 'blocked' ? 'заблокировано' : 'свободно';
    return `Место ${s.label}, ${st}`;
  }
  label(d: string): string { return `${weekdayShort(d)}, ${dayMonthShort(d)}`; }
  long(d: string): string { return dateLong(d); }
}
