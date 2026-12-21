import { PurchaseRules } from '../../shared/purchase-rules';
import { GroupSummary } from '../../shared/group-summary';
import { agePolicy, policyText, groupError } from '../../core/family';
import { Guardians } from '../../shared/guardians';
import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { rxResource } from '@angular/core/rxjs-interop';
import { map, of } from 'rxjs';
import { BookingApi } from '../../core/api/booking-api';
import { CheckoutStore } from '../../core/checkout.store';
import { ApiError, Guests } from '../../core/models';
import { ageText, asApiError, dateLong, guestsCount, isValidEmail, optionalEmail, isValidPhone, normalizePhone, resourcesText, uuidv4 } from '../../core/format';
import { CustomerAuth } from '../../core/customer-auth.service';
import { SiteHeader } from '../../shared/site-header';
import { Notice } from '../../shared/notice';
import { MoneyPipe } from '../../shared/money.pipe';

@Component({
  selector: 'app-order',
  imports: [PurchaseRules, GroupSummary, Guardians, FormsModule, RouterLink, SiteHeader, Notice, MoneyPipe],
  templateUrl: './order.html',
  styleUrl: './order.scss',
})
export class OrderPage {
  readonly api = inject(BookingApi);
  private store = inject(CheckoutStore);
  private router = inject(Router);
  readonly customer = inject(CustomerAuth);

  readonly draft = this.store.draft;

  readonly restored=signal<import('../../core/models').OrderView|null>(null);
  constructor() {
    this.resume();
    effect(() => {
      const error = this.quote.error();
      if (!error) return;
      const err = asApiError(error);
      if (!this.checkSelection() && !err.salesIssue && (err.conflictKind === 'resource' || err.conflictKind === 'capacity'))
        this.reselect(err);
    });
  }
  private reselect(err: ApiError) {
    this.api.clearCache();
    void this.router.navigate(this.backLink(), {
      state: { conflict: err.message, conflictSeats: err.conflictSeats ?? [] },
    });
  }

  private resume(){
    this.api.resumeDraft().subscribe({next:o=>{
      if(o?.status==='held'||o?.status==='confirmed')void this.router.navigate(['/payment',o.id],{replaceUrl:true});
      else this.restored.set(o?.status==='draft'?o:null);
    },error:e=>this.error.set(asApiError(e))})
    // Вошедшему покупателю подставляем имя и телефон из кабинета, если поля ещё пустые.
    const p = this.customer.profile();
    const d = this.draft();
    if (p && d && !d.buyer.name.trim() && !d.buyer.phone.trim()) {
      this.store.update({ buyer: { ...d.buyer, name: [p.firstName, p.lastName].filter(Boolean).join(' '), phone: p.phone } });
    }
  }
  readonly busy = signal(false);
  readonly showErrors = signal(false);
  readonly error = signal<ApiError | null>(null);
  private idemKey: { payload: string; key: string } | null = null;

  private readonly departmentParams = computed(
    () => {
      const s = this.draft()?.selection;
      return s ? { b: s.banyaId, d: s.departmentId } : undefined;
    },
    { equal: (a, b) => a?.b === b?.b && a?.d === b?.d },
  );
  readonly dept = rxResource({
    params: () => this.departmentParams(),
    stream: ({ params }) => this.api.getDepartment(params.b, params.d),
  });

  /** Пересчёт только при изменении выбора или гостей, а не при вводе имени/телефона. */
  private readonly quoteParams = computed(
    () => { const d = this.draft(); return d && this.guestsValid() ? { s: d.selection, g: d.guests } : undefined; },
    { equal: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  );

  readonly quote = rxResource({
    params: () => this.quoteParams(),
    stream: ({ params }) => params ? this.api.quote(params.s, params.g) : of(undefined),
  });

  /** Итог без исключения: в состоянии ошибки value() ресурса бросает. */
  readonly q = computed(() => (this.quote.hasValue() ? this.quote.value() : undefined));
  readonly deptName = computed(() => { const v = this.dept.hasValue() ? this.dept.value() : undefined; return v ? `${v.banya.name} · ${v.department.name}` : ''; });

  readonly seatCount = computed(() => { const s = this.draft()?.selection; return s?.kind === 'session' ? s.seats.length : 0; });
  /** Возраст ребёнка 0–17 полных лет (контракт API). */
  readonly ages = Array.from({ length: 18 }, (_, i) => i);
  readonly missingAges = computed(() => (this.draft()?.guests.children ?? []).some((a) => a == null));
  readonly policy = computed(() => (this.dept.hasValue() ? this.dept.value().department : undefined));
  readonly maxGuests = computed(() => this.policy()?.maxGuests ?? null);
  readonly policyText = policyText;
  readonly ageRule = computed(() => agePolicy(this.policy()?.ageConfig, this.draft()?.selection.date ?? ''));
  readonly availability = rxResource({
    params: () => {
      const s = this.draft()?.selection;
      return s?.kind === 'session' ? s : undefined;
    },
    stream: ({ params }) => this.api.getSessions(params.departmentId, params.date),
  });
  private readonly checkSelection = signal(false);
  readonly recheck = rxResource({
    params: () => this.checkSelection() ? this.draft()?.selection : undefined,
    stream: ({ params: s }) => s.kind === 'session'
      ? this.api.getSessionAvailability(s.departmentId, s.date, s.sessionId).pipe(
          map(a => s.seats.every(label => a.seats[label] === 'free')))
      : this.api.getSaunaDay(s.departmentId, s.date, s.minutes).pipe(
          map(day => day.intervals.some(i => {
            if (!i.free || (s.resourceId && i.resourceId !== s.resourceId)) return false;
            return s.startsAt && s.endsAt
              ? Date.parse(i.startsAt) === Date.parse(s.startsAt) && Date.parse(i.endsAt) === Date.parse(s.endsAt)
              : i.start === s.start && i.end === s.end;
          }))),
  });
  readonly unavailable = computed(() => this.checkSelection() &&
    (this.recheck.isLoading() || !this.recheck.hasValue() || !this.recheck.value()));
  refreshSelection() {
    this.api.clearCache();
    if (this.checkSelection()) this.recheck.reload();
    else this.checkSelection.set(true);
    this.availability.reload();
    this.dept.reload();
    this.quote.reload();
  }
  readonly groupError = computed(() => {
    const d = this.draft();
    if (!d) return '';
    if (guestsCount(d.guests) > (this.maxGuests() ?? Infinity))
      return 'Вместимость с учётом детей — ' + this.maxGuests() + ' чел.';
    if (d.selection.kind === 'session') {
      if (this.seatCount() > (this.policy()?.maxOrderSeats ?? 100))
        return 'Превышен лимит мест в заказе. Измените выбор.';
      if (this.availability.error()) return 'Не удалось проверить вместимость.';
      if (!this.availability.hasValue()) return 'Проверяем вместимость…';
      const id = d.selection.sessionId;
      const slot = this.availability.value().find((s) => s.id === id);
      if (!slot) return 'Выберите другой сеанс.';
      return groupError(d.guests, this.ageRule(), slot.remainingGuests, this.seatCount());
    }
    return '';
  });
  readonly guestsValid = computed(
    () => !!this.policy() && (this.draft()?.guests.adults ?? 0) >= 1 && !this.missingAges() && !this.groupError(),
  );

  readonly adultsAtMax = computed(() => {
    const d = this.draft();
    if (!d) return true;
    if (d.selection.kind === 'session' && d.guests.adults >= this.seatCount()) return true;
    const max = this.maxGuests();
    return max != null && guestsCount(d.guests) >= max;
  });
  readonly childrenAtMax = computed(() => {
    const d = this.draft();
    if (!d) return true;
    const max = this.maxGuests();
    return d.guests.children.length >= 99 || (max != null && guestsCount(d.guests) >= max);
  });
  readonly resources = computed(() => { const d = this.draft(); return d ? resourcesText(d.selection) : ''; });
  readonly backLink = computed(() => {
    const s = this.draft()?.selection;
    return s ? ['/banya', s.banyaId, s.departmentId, s.kind === 'session' ? 'seans' : 'sauna'] : ['/'];
  });

  readonly nameError = computed(() => (this.draft()?.buyer.name.trim() ? null : 'Укажите имя'));
  readonly emailError = computed(() => !isValidEmail(this.draft()?.buyer.email));
  readonly phoneError = computed(() => (isValidPhone(this.draft()?.buyer.phone ?? '') ? null : 'Введите номер телефона полностью'));

  fieldError(field: string): string | null { const e = this.error(); return e?.field === field ? e.message : null; }

  setGuardians(guardianSeats?: number[]) {
    const d = this.draft();
    if (d) this.setGuests({ ...d.guests, guardianSeats });
  }
  private setGuests(g: Guests): void {
    if (
      g.guardianSeats &&
      (g.guardianSeats.length !== g.children.length || g.guardianSeats.some((i) => i > g.adults))
    )
      g.guardianSeats = undefined;
    this.error.set(null);
    this.store.update({ guests: g });
  }

  setAdults(n: number): void { const d = this.draft(); if (d) this.setGuests({ ...d.guests, adults: Math.max(1, n) }); }
  addChild(): void { const d = this.draft(); if (d) this.setGuests({ ...d.guests, children: [...d.guests.children, null] }); }
  removeChild(i: number): void { const d = this.draft(); if (d) this.setGuests({ ...d.guests, children: d.guests.children.filter((_, j) => j !== i) }); }
  focusAge(): void {
    const index = this.draft()?.guests.children.findIndex(age => age == null);
    if (index != null && index >= 0) document.getElementById('child-' + index)?.focus();
  }
  setChildAge(i: number, age: number | null): void {
    const d = this.draft();
    if (d) this.setGuests({ ...d.guests, children: d.guests.children.map((a, j) => (j === i ? age : a)) });
  }
  ageLabel(a: number): string { return a === 0 ? 'до 1 года' : ageText(a); }

  setBuyer(patch: Partial<{ name: string; phone: string; email: string }>): void {
    const d = this.draft();
    if (!d) return;
    this.store.update({ buyer: { ...d.buyer, ...patch } });
  }

  normalize(p: string): string { return normalizePhone(p); }

  submit(): void {
    const d = this.draft();
    const q = this.q();
    this.showErrors.set(true);
    if (!d || !q || this.busy() || this.unavailable() || this.quote.isLoading()) return;
    if (!this.guestsValid() || this.nameError() || this.phoneError() || this.emailError()) {
      setTimeout(() => document.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    const buyer = { ...optionalEmail(d.buyer.email), name: d.buyer.name.trim(), phone: normalizePhone(d.buyer.phone) };
    // Один ключ на одно и то же содержимое: повторное нажатие или сетевой повтор не создаст второе удержание.
    const payload = JSON.stringify([d.selection, d.guests, buyer, q.total]);
    if (this.idemKey?.payload !== payload) this.idemKey = { payload, key: uuidv4() };

    this.busy.set(true);
    this.error.set(null);
    this.api.createHold(d.selection, d.guests, buyer, q.total, this.idemKey.key, this.customer.token || undefined).subscribe({
      next: (r) => {
        if (!this.customer.isLoggedIn() || this.api.isDemo) this.store.saveAccess(r.order.id, r.accessToken);
        this.router.navigate(['/payment', r.order.id]);
      },
      error: (e: unknown) => {
        this.busy.set(false);
        const err = asApiError(e);
        if (err.salesIssue) {
          this.error.set(err);
          this.refreshSelection();
          return;
        }
        if (err.code === 'conflict' && err.conflictKind !== 'version' && err.conflictKind !== 'idempotency') {
          // Ничего не удержано — возвращаем к выбору с объяснением.
          this.reselect(err);
          return;
        }
        if(err.conflictKind==='version')this.resume();
        if (err.conflictKind === 'idempotency') this.idemKey = null;
        this.error.set(err);
      },
    });
  }

  long(d: string): string { return dateLong(d); }
  msg(e: unknown): string { return asApiError(e).message; }
}
