import { GroupSummary } from '../shared/group-summary';
import { Guardians } from '../shared/guardians';
import { agePolicy, policyText, groupError } from '../core/family';
import { BookingConfig, IncomingHold, WalkStatus, QuoteDetails } from '../core/api/extended';
import { Component, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { BookingApi } from '../core/api/booking-api';
import { overlapsVisit } from '../core/closures';
import { controls } from './workspace';
import { shifts, ownShift, hasBreakdown, shiftMoney } from './shifts';
import { StaffError } from '../core/api/staff';
import { hasBathAccess } from '../core/staff-access';
import { salesIssue } from '../core/api/http-booking-api';
import {
  ManagedBath,
  Shift,
  HandoffResult,
  Order,
  Guest,
  Availability,
  OccupancyItem,
  Selection,
  Quote,
  PaymentLink,
  Layout,
} from '../core/api/contract';
import { uuidv4, isValidPhone, normalizePhone } from '../core/format';
import { SeatMap } from '../shared/seat-map';
import { Admission, TicketCheck } from './admission';
import { CashVisitorCode } from './visitor-code';
type Checkout = Pick<Order, 'version' | 'quote'> & { id: string };

type Sale = { key: string; path: string; body: object; bath: number; actor?: string };
@Component({ imports: [GroupSummary, ...controls, TicketCheck, SeatMap, Guardians, CashVisitorCode], templateUrl: './cashier.html' })
export class Page extends Admission {
  private readonly booking = inject(BookingApi);
  counterCheckFailed = false;
  refreshFailed = false;
  readonly shiftMoney = shiftMoney;
  private activeShift = signal<Shift | undefined>(undefined);
  get shift() {
    return this.activeShift();
  }
  set shift(s: Shift | undefined) {
    this.activeShift.set(s);
  }
  opening = 0;
  walk?: WalkStatus;
  config?: BookingConfig;
  day = this.params['date'] || this.today;
  duration = 60;
  slots: (Availability['items'][number] & { remaining_guests?: number })[] = [];
  index = -1;
  resources: string[] = [];
  occupancy: OccupancyItem[] = [];
  layout?: Layout;
  guests: Guest[] = [{ age: 30, count: 1 }];
  name = '';
  phone = '';
  minutes = 10;
  mode = this.admin && this.params['link'] ? 'link' : 'sale';
  tender: 'cash' | 'card' = 'cash';
  quote?: Quote & QuoteDetails;
  signature = '';
  link?: PaymentLink;
  holds: Order[] = [];
  incoming: IncomingHold[] = [];
  incomingOffset = 0;
  incomingError = false;
  incomingLoading = false;
  private incomingRequest = 0;
  private incomingDeadline = 0;
  private sale?: Order;
  deadline = 0;
  remaining = 0;
  get order() {
    if (this.sale && !this.ownHold(this.sale)) return undefined;
    return this.sale;
  }
  set order(value: Order | undefined) {
    this.sale = value;
    this.cd.markForCheck();
    this.deadline =
      value?.expires_at && value.status === 'held'
        ? Date.now() + Date.parse(value.expires_at) - Date.parse(value.server_time)
        : 0;
    this.tick();
  }
  tick() {
    this.remaining = Math.max(0, Math.ceil((this.deadline - Date.now()) / 1000));
  }
  bookingNumber = '';
  checkout?: Checkout;
  pending?: Sale;
  private key = 'sb-staff:operation';
  constructor() {
    super();
    const timer = setInterval(() => {
      if (this.incomingDeadline && Date.now() >= this.incomingDeadline && !document.hidden && !this.busy()) {
        void this.loadIncoming();
      }
      if (this.checkout && !this.busy() && Date.parse(this.checkout.quote.starts_at) <= Date.now()) {
        this.checkout = undefined;
        this.error.set('Начало посещения уже наступило. Проверьте статус брони.');
      }
      if (this.remaining && this.deadline) {
        this.tick();
        this.cd.markForCheck();
        if (!this.remaining && !document.hidden) this.refresh();
      }
    }, 1000);
    this.life.onDestroy(() => clearInterval(timer));
    void this.loadIncoming();
    this.run(async () => {
      // Replaying a committed walk-in sale must not depend on Catalog availability.
      const saved: Sale | null = JSON.parse(sessionStorage.getItem(this.key) || 'null');
      if (saved && (!saved.actor || saved.actor === this.me.id) && hasBathAccess(this.me, saved.bath)) {
        this.pending = saved;
        if (saved.path.startsWith('walkins/')) this.bath = saved.bath;
      }
      await this.initScope();
      if (!this.bath) return;
      await this.load();
    });
  }
  get count() {
    return this.guests.reduce((n, g) => n + g.count, 0);
  }
  guardians?: number[];
  readonly policyText = policyText;
  get ages() {
    return agePolicy(this.walk?.policy ?? this.config, this.day);
  }
  get family() {
    const children: number[] = [];
    let adults = 0;
    for (const g of this.guests) {
      if (!Number.isInteger(g.count) || g.count < 1 || g.count > 100) continue;
      if (g.age! >= 18) adults += g.count;
      else for (let j = 0; j < g.count; j++) children.push(g.age!);
    }
    return { adults, children, guardianSeats: this.config?.mode === 'session' ? this.guardians : undefined };
  }
  get familyError() {
    if (this.config?.mode === 'sauna') return '';
    return groupError(
      this.family,
      this.ages,
      this.slot?.remaining_guests,
      this.config?.mode === 'session' ? this.resources.length : undefined,
    );
  }
  get quotedLabels() {
    return this.quoted?.resources.map((r) => r.label);
  }
  get validGroup() {
    return (
      !this.familyError &&
      this.count > 0 &&
      this.count <= Math.min(100, this.walk?.available ?? this.config?.max_guests ?? 100) &&
      this.guests.some((g) => g.age! >= 18) &&
      this.guests.every(
        (g) => Number.isInteger(g.age) && g.age! >= 0 && g.age! <= 120 && Number.isInteger(g.count) && g.count > 0,
      )
    );
  }
  get walkPath() {
    return 'walkins/' + encodeURIComponent(this.dep);
  }
  get slot() {
    return this.slots[this.index];
  }
  get selection(): (Selection & { guardian_seats?: number[] }) | undefined {
    const i = this.slot;
    if (
      !i ||
      !this.resources.length ||
      !this.validGroup ||
      this.resources.length > (this.config?.max_order_seats ?? 100)
    )
      return;
    return {
      ...(this.family.guardianSeats && this.family.children.length ? { guardian_seats: this.guardians } : {}),
      department_id: this.dep,
      starts_at: i.starts_at,
      ends_at: i.ends_at,
      resource_ids: this.resources,
      guests: this.guests.map((g) =>
        g.age! < 18 ? { ...g, category: 'child' } : { count: g.count, category: 'adult' },
      ),
    };
  }
  get quoted() {
    return this.signature === JSON.stringify(this.selection) ? this.quote : undefined;
  }
  get url() {
    return this.link ? location.origin + '/' + this.link.payment_path.replace(/^\//, '') : '';
  }
  get ticketToken() {
    const o = this.order;
    if (o?.status !== 'confirmed' || o.balance_due_kopecks || (o.quote.mode === 'info' && o.returned_seats?.includes(1))) return undefined;
    if (o?.quote.resources.length && o.quote.resources.every((_, i) => o.returned_seats?.includes(i + 1)))
      return undefined;
    return o.ticket_url?.replace(/\/+$/, '').split('/').pop();
  }
  get contacts() {
    const buyer = this.order?.buyer;
    return [buyer?.name, buyer?.phone].filter((v) => typeof v === 'string' && v.trim()).join(' · ');
  }
  get ticketPdf() {
    const count = this.order?.returned_seats?.length;
    return (
      '/api/v1/tickets/' + encodeURIComponent(this.ticketToken || '') + '/pdf' + (count ? '?revision=' + count : '')
    );
  }
  get state() {
    return Object.fromEntries((this.slot?.resources || []).map((r) => [r.label, r.state || 'free']));
  }
  get labels() {
    return this.slot?.resources.filter((r) => this.resources.includes(r.id)).map((r) => r.label) ?? [];
  }
  toggle(label: string) {
    const r = this.slot?.resources.find((r) => r.label === label);
    if (!r || r.state !== 'free') return;
    if (
      this.config?.mode === 'session' &&
      !this.resources.includes(r.id) &&
      this.resources.length >= (this.config.max_order_seats ?? 100)
    ) {
      this.error.set('Достигнут лимит мест в заказе.');
      return;
    }
    this.error.set('');
    this.resources = this.resources.includes(r.id)
      ? this.resources.filter((id) => id !== r.id)
      : this.config?.mode === 'sauna'
        ? [r.id]
        : [...this.resources, r.id];
  }
  async loadShift() {
    this.shift = ownShift(
      await this.api.all<Shift>(shifts, { bath_id: this.bath, status: 'open' }),
      this.me.id,
      this.bath,
    );
  }
  open() {
    this.run(
      async () => {
        const opened = await this.api.send<Shift>(shifts, {
          bath_id: this.bath,
          opening_kopecks: Math.round(this.opening * 100),
        });
        if (hasBreakdown(opened)) this.shift = opened;
        else await this.loadShift();
      },
      () => this.loadShift(),
    );
  }
  private ownHold(o: Order, bath = this.bath) {
    const employee = this.auth.employee();
    return !!employee && hasBathAccess(employee, bath) && o.quote.bath_id === bath &&
      (!o.staff_actor_id || o.staff_actor_id === employee.id) && (!o.booking_source || o.booking_source === 'cashier');
  }
  async loadHolds() {
    try {
      this.holds = (await this.api.all<Order>('cashier/holds'))
        .filter((o) => this.ownHold(o))
        .map((o) => ({ ...o, buyer: {}, ticket_url: undefined }));
    } catch (error) {
      if (error instanceof StaffError && [403, 404].includes(error.status)) {
        this.holds = [];
        this.order = undefined;
      }
      throw error;
    }
    this.cd.markForCheck();
  }
  override retainsAccess(ids: number[]) {
    return super.retainsAccess(ids) && !this.busy() &&
      (!this.pending || ids.includes(this.pending.bath)) &&
      (!this.order || ids.includes(this.order.quote.bath_id)) &&
      (!this.checkout || ids.includes(this.checkout.quote.bath_id));
  }
  override updateBaths(rows: ManagedBath[]) {
    super.updateBaths(rows);
    if (!this.scopeReady) return;
    this.incoming = this.incoming.filter((hold) => this.baths.some((b) => b.id === hold.bath_id));
    void this.loadIncoming(this.incomingOffset);
  }
  async loadIncoming(offset = 0) {
    const request = ++this.incomingRequest;
    this.incomingDeadline = 0;
    this.incomingLoading = true;
    this.incomingError = false;
    try {
      const { items } = await this.api.get<{ items: IncomingHold[] }>('cashier/handoffs', { limit: 20, offset });
      if (request !== this.incomingRequest) return;
      const employee = this.auth.employee();
      this.incoming = items.filter(h => employee && hasBathAccess(employee, h.bath_id))
        .sort((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at));
      // The inbox has no server_time. Use the local clock to schedule a read only.
      this.incomingDeadline = this.incoming.map((h) => Date.parse(h.expires_at)).find((t) => t > Date.now()) ?? 0;
      this.incomingOffset = offset;
    } catch {
      if (request !== this.incomingRequest) return;
      this.incoming = [];
      this.incomingError = true;
    } finally {
      if (request === this.incomingRequest) {
        this.incomingLoading = false;
        this.cd.markForCheck();
      }
    }
  }
  accept(h: IncomingHold) {
    if (this.busy() || this.pending || this.incomingLoading || !this.incoming.includes(h)) return;
    const prompt =
      'Принять оформление ' +
      h.order_id +
      ' · ' +
      this.bathName(h.bath_id) +
      ' · ' +
      this.money(h.amount_kopecks) +
      '? Оплата выполняется отдельно.';
    if (!confirm(prompt + (this.dirty && this.bath !== h.bath_id ? ' Ввод в текущей бане будет сброшен.' : ''))) return;
    this.submit(
      'cashier/holds/' + encodeURIComponent(h.order_id) + '/accept',
      {
        action: 'accept',
        version: h.version,
        shift_id: h.shift_id,
      },
      h.bath_id,
    );
  }
  private async acceptRequest(op: Sale, id: string) {
    try {
      await this.api.send<HandoffResult>(op.path, op.body, 'POST', {}, false, op.key);
    } catch (e) {
      if (!(e instanceof StaffError) || e.uncertain) throw e;
      this.clearPending();
      await Promise.all([this.loadIncoming(), this.loadHolds(), this.loadShift()]);
      if (e.status === 404 || e.status === 409)
        throw new Error('Назначение изменилось или смена закрыта. Проверьте входящие и свои удержания.');
      throw e;
    }
    this.clearPending();
    this.note.set('Оформление принято. Оплата выполняется отдельно.');
    const incoming = this.loadIncoming();
    let order: Order;
    try {
      this.order = undefined;
      order = await this.api.get<Order>('cashier/holds/' + id);
      if (order.id !== id || !this.ownHold(order, op.bath)) throw new Error('Оформление больше недоступно.');
    } catch (e) {
      await Promise.all([incoming, this.loadHolds(), this.loadShift()]);
      throw e;
    }
    if (this.bath !== order.quote.bath_id) {
      this.resetForm();
      this.dirty = false;
      this.bath = order.quote.bath_id;
      this.dep = order.department_id;
      this.deps = [];
      this.order = order;
      await this.loadDeps(true);
      await this.load();
    } else {
      this.order = order;
      await Promise.all([this.loadHolds(), this.loadShift()]);
    }
    await incoming;
  }
  async load() {
    this.config = undefined;
    this.walk = undefined;
    this.layout = undefined;
    this.slots = [];
    this.index = -1;
    this.resources = [];
    this.quote = undefined;
    await Promise.all([this.loadShift(), this.loadHolds()]);
    const d = this.current;
    if (!d?.active || d.sync_status !== 'ready') return;
    if (d.mode === 'info') {
      this.walk = await this.api.get<WalkStatus>(this.walkPath);
      return;
    }
    this.config = await this.api.get<BookingConfig>(this.base + '/booking-config', {}, true);
    this.minutes = this.config.cash_hold_minutes ?? 10;
    this.duration = this.config.min_duration_minutes;
    this.cd.markForCheck();
    if (this.config.online_sales_enabled) {
      this.layout = await this.api.get<Layout>(this.base + '/resources', {}, true);
      await this.times();
    }
  }
  change() {
    this.resetForm();
    this.run(() => this.load());
  }
  private resetForm() {
    this.refreshFailed = false;
    this.name = this.phone = '';
    this.guests = [{ age: 30, count: 1 }];
    this.order = undefined;
    this.link = undefined;
    this.clearCode();
    this.guardians = undefined;
    this.checkout = undefined;
    this.bookingNumber = '';
    this.shift = undefined;
    this.holds = [];
    this.config = undefined;
    this.walk = undefined;
  }
  async times() {
    const slot = this.slot,
      selected = this.resources;
    this.index = -1;
    this.resources = [];
    this.slots = [];
    this.quote = undefined;
    this.counterCheckFailed = false;
    if (!this.day) return;
    const cfg = this.config;
    const [a, occ, closures] = await Promise.all([
      this.api.get<Availability>(
        this.base + '/availability',
        { date: this.day, duration_minutes: this.config?.mode === 'sauna' ? this.duration : undefined },
        true,
      ),
      this.api.all<OccupancyItem>(this.base + '/occupancy', {
        from: this.day + 'T00:00:00+05:00',
        until: new Date(Date.parse(this.day + 'T00:00:00+05:00') + 86400000).toISOString(),
      }),
      cfg?.counter_resource_ids?.length
        ? firstValueFrom(this.booking.getClosures(String(this.bath), this.dep)).catch(() => undefined)
        : [],
    ]);
    this.occupancy = occ;
    // Occupancy excludes emergency closures. Only release counter seats after both checks succeed.
    this.counterCheckFailed = !closures;
    this.slots = a.items.map((i) => ({
      ...i,
      resources: i.resources.map((r) => {
        if (
          r.state !== 'blocked' ||
          !cfg?.counter_resource_ids?.includes(r.id) ||
          Date.parse(a.server_time) >= Date.parse(i.starts_at) - (cfg.release_before_minutes ?? 0) * 60000 ||
          (cfg.layout_publish_at && Date.parse(i.ends_at) > Date.parse(cfg.layout_publish_at)) ||
          !closures ||
          closures.some((c) => (!c.resource_id || c.resource_id === r.id) && overlapsVisit(c, i.starts_at, i.ends_at)) ||
          occ.some(
            (x) =>
              x.resource_id === r.id &&
              Date.parse(x.starts_at) < Date.parse(i.ends_at) &&
              Date.parse(x.ends_at) > Date.parse(i.starts_at),
          )
        )
          return r;
        return { ...r, state: 'free' as const };
      }),
    }));
    this.index = this.slots.findIndex((i) => i.starts_at === slot?.starts_at && i.ends_at === slot?.ends_at);
    this.resources = selected.filter((id) => this.slot?.resources.some((r) => r.id === id && r.state === 'free'));
    this.refreshFailed = false;
  }
  updateDay() {
    this.run(() => this.times());
  }
  async review(id: string) {
    const bath = this.bath;
    if (this.order?.id !== id) this.order = undefined;
    try {
      const current = await this.api.get<Order>('cashier/holds/' + encodeURIComponent(id));
      if (this.bath !== bath || this.life.destroyed) return;
      if (current.id !== id || !this.ownHold(current))
        throw new StaffError(404, 'not_found', 'Оформление недоступно.', false);
      this.order = current;
    } catch (e) {
      if (e instanceof StaffError && [403, 404].includes(e.status)) {
        this.order = undefined;
        this.holds = this.holds.filter((o) => o.id !== id);
        throw new Error('Оформление больше недоступно. Проверьте свои удержания.');
      }
      throw e;
    }
  }
  restore(id: string) {
    if (!this.holds.some((h) => h.id === id && this.ownHold(h))) return;
    this.run(() => this.review(id));
  }
  override visible() {
    if (document.hidden || !this.auth.token) return;
    if (this.busy()) void this.loadIncoming();
    else this.refresh(this.dirty);
  }
  override refresh(preserveDraft = false) {
    void this.loadIncoming();
    if (this.bath)
      this.run(async () => {
        await Promise.all([this.loadShift(), this.loadHolds()]);
        if (this.order && ['held', 'confirmed'].includes(this.order.status)) await this.review(this.order.id);
        if (preserveDraft) return;
        if (this.walk) this.walk = await this.api.get<WalkStatus>(this.walkPath);
        else if (this.config?.online_sales_enabled) await this.times();
      });
  }
  price() {
    if (this.refreshFailed) return;
    const s = this.selection;
    if (s)
      this.run(
        async () => {
          this.quote = await this.api.send<Quote & QuoteDetails>('quotes', s, 'POST', {}, true);
          this.signature = JSON.stringify(s);
        },
        () => this.times(),
      );
  }
  create() {
    const buyer = { name: this.name.trim(), phone: normalizePhone(this.phone) };
    if (!buyer.name || !isValidPhone(buyer.phone)) {
      this.error.set('Укажите имя и телефон покупателя');
      return;
    }
    if (!this.quoted || !this.selection) return;
    const data = { selection: this.selection, buyer, expected_amount_kopecks: this.quoted.amount_kopecks };
    this.link = undefined;
    this.order = undefined;
    this.submit(
      this.mode === 'link' ? 'orders/payment-links' : 'cashier/holds',
      this.mode === 'link' ? data : { ...data, hold_minutes: this.minutes },
    );
  }
  finish(o: Order, release: boolean) {
    this.tick();
    if (this.order !== o || o.status !== 'held' || !this.remaining || (o.staff_actor_id && o.staff_actor_id !== this.me.id)) return;
    if (!release && (!this.shift || this.shift.actor_id !== this.me.id || this.shift.bath_id !== this.bath || this.shift.closed_at)) return;
    this.submit(
      'cashier/holds/' + o.id + (release ? '/release' : '/confirm'),
      release
        ? { version: o.version }
        : {
            version: o.version,
            expected_amount_kopecks: o.amount_kopecks,
            test_tender: this.tender,
            shift_id: this.shift!.id,
          },
    );
  }
  walkSale() {
    if (
      !this.walk?.active ||
      !this.walk.policy.enabled ||
      !this.shift ||
      !this.validGroup ||
      this.order?.status === 'confirmed'
    )
      return;
    const p = this.walk.policy;
    this.submit(this.walkPath + '/sales', {
      version: p.version,
      shift_id: this.shift.id,
      test_tender: this.tender,
      guests: this.guests,
      expected_amount_kopecks: this.walkTotal,
    });
  }
  submit(path: string, body: object, bath = this.bath) {
    if (this.pending || this.busy()) return;
    this.pending = { key: uuidv4(), path, body: structuredClone(body), bath, actor: this.me.id };
    this.retry();
  }
  clearPending() {
    this.pending = undefined;
    sessionStorage.removeItem(this.key);
  }
  get canRetry() {
    const employee = this.auth.employee();
    return !!this.pending && !!employee && (!this.pending.actor || this.pending.actor === employee.id) &&
      hasBathAccess(employee, this.pending.bath) && (this.pending.bath === this.bath || this.pending.path.endsWith('/accept'));
  }
  retry() {
    const op = this.pending;
    if (!op || !this.canRetry) return;
    const id = op.path.startsWith('cashier/holds/') ? op.path.split('/')[2] : '';
    this.run(
      async () => {
        sessionStorage.setItem(this.key, JSON.stringify(op));
        if (op.path.endsWith('/accept')) return this.acceptRequest(op, id);
        try {
          if (op.path === 'orders/payment-links') {
            this.link = await this.api.send<PaymentLink>(op.path, op.body, 'POST', {}, false, op.key);
            this.order = undefined;
          } else this.order = await this.api.send<Order>(op.path, op.body, 'POST', {}, false, op.key);
        } catch (e) {
          if (e instanceof StaffError && (op.path === 'cashier/holds' || op.path === 'orders/payment-links')) {
            const issue = salesIssue(e.status, e.code);
            if (issue) {
              this.clearPending();
              this.booking.clearCache();
              const { slots, index, resources } = this;
              try {
                await this.times();
              } catch {
                Object.assign(this, { slots, index, resources });
                this.refreshFailed = true;
              }
              throw new Error(issue.message);
            }
          }
          if (e instanceof StaffError && !e.uncertain) {
            this.clearPending();
            if (e.code === 'hold_transferred' && op.path === 'cashier/holds') {
              this.order = undefined;
              this.holds = [];
              this.quote = undefined;
              this.resources = [];
              this.name = this.phone = '';
              this.dirty = false;
              await Promise.all([this.loadHolds(), this.loadIncoming()]);
              throw new Error('Оформление передано другому кассиру. Новый заказ не создан.');
            }
            if (id && [403, 404].includes(e.status)) {
              if (this.order?.id === id) this.order = undefined;
              this.holds = this.holds.filter((o) => o.id !== id);
              await this.loadHolds();
              throw new Error('Оформление больше недоступно. Проверьте свои удержания.');
            }
            if (op.path.endsWith('/checkout')) {
              this.checkout = undefined;
              if (e.status === 404) throw new Error('Проверьте номер, баню и статус брони.');
            }
          }
          if (e instanceof StaffError && e.code === 'shift_required')
            this.note.set('Оформление сохранено. Проверьте текущую смену и подтвердите оплату заново.');
          if (id) {
            try {
              await this.review(id);
              if (this.order?.status !== 'held') {
                this.clearPending();
                await this.loadShift();
                await this.loadHolds();
                return;
              }
            } catch {}
          }
          throw e;
        }
        this.clearPending();
        if (op.path.startsWith('walkins/') && this.order?.status === 'confirmed') {
          this.note.set('Продажа подтверждена. Билет по заказу ' + this.order.id + ' доступен в карточке. Повторять продажу не нужно.');
        }
        if (op.path.endsWith('/checkout')) {
          this.checkout = undefined;
          this.bookingNumber = this.order?.id ?? this.bookingNumber;
          this.note.set('Бронь оплачена. Билет доступен в заказе ' + this.bookingNumber);
        }
        this.resources = [];
        this.quote = undefined;
        this.dirty = false;
        this.phone = '';
        this.name = '';
        if (this.order?.status === 'confirmed' && this.order.shift_id) {
          const updated = await this.api.get<Shift>(shifts + '/' + this.order.shift_id);
          if (!updated.closed_at) this.shift = updated;
          else await this.loadShift();
        }
        await this.loadHolds();
        if (this.walk) this.walk = await this.api.get<WalkStatus>(this.walkPath);
        else if (this.config) await this.times();
      },
      async () => {
        await this.loadShift();
        await this.loadHolds();
        if (this.walk) this.walk = await this.api.get<WalkStatus>(this.walkPath);
        else if (this.config) await this.times();
        if (id) await this.review(id);
      },
    );
  }
  copy() {
    this.run(async () => {
      await navigator.clipboard.writeText(this.url);
      this.note.set('Ссылка скопирована');
    });
  }
  protected async afterVisit() {
    if (this.walk) this.walk = await this.api.get<WalkStatus>(this.walkPath);
  }
  get walkTotal() {
    const p = this.walk?.policy;
    return !p
      ? 0
      : this.guests.reduce((n, g) => {
          const price =
            p.child_kopecks == null || g.age! >= this.ages.full_from_age
              ? p.unit_kopecks
              : g.age! < this.ages.child_from_age
                ? 0
                : p.child_kopecks;
          return n + price * g.count;
        }, 0);
  }
  findBooking() {
    const id = this.bookingNumber.trim();
    if (!id || this.busy()) return;
    this.checkout = undefined;
    this.run(async () => {
      const missing = new Error('Бронь недоступна. Проверьте номер, баню и статус брони.');
      try {
        const c = await this.api.get<Checkout>('orders/' + encodeURIComponent(id) + '/checkout');
        if (c.quote.bath_id !== this.bath) throw missing;
        this.checkout = { ...c, id };
      } catch (e) {
        if (e instanceof StaffError && [400, 403, 404].includes(e.status)) throw missing;
        throw e;
      }
    });
  }
  payBooking() {
    const c = this.checkout;
    if (
      !c ||
      c.id !== this.bookingNumber.trim() ||
      Date.parse(c.quote.starts_at) <= Date.now() ||
      !this.shift ||
      c.quote.bath_id !== this.bath ||
      this.shift.bath_id !== this.bath
    )
      return;
    this.submit('orders/' + encodeURIComponent(c.id) + '/checkout', {
      version: c.version,
      shift_id: this.shift.id,
      test_tender: this.tender,
      expected_amount_kopecks: c.quote.amount_kopecks,
    });
  }
}
