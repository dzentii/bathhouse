import { orderNumber } from '../core/numbers';
import { OrderMail } from './order-mail';
import { Extras } from './extras';
import { WalkPrices } from '../shared/walk-prices';
import { NgTemplateOutlet } from '@angular/common';
import { rxResource } from '@angular/core/rxjs-interop';
import type { CashPick, ShiftSale } from '../core/api/contract';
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
import { addDays, dateLong, saunaLastDate, uuidv4, isValidEmail, optionalEmail, isValidPhone, normalizePhone } from '../core/format';
import { SeatMap } from '../shared/seat-map';
import { Admission, TicketCheck } from './admission';
import { CashVisitorCode } from './visitor-code';
type Checkout = Pick<Order, 'version' | 'quote'> & { id: string; expires_at?: string };

type Sale = { key: string; path: string; body: object; bath: number; actor?: string };
@Component({ imports: [Extras, WalkPrices, NgTemplateOutlet, GroupSummary, ...controls, TicketCheck, SeatMap, Guardians, CashVisitorCode, OrderMail], templateUrl: './cashier.html', styleUrl: './cashier.scss' })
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
  task: 'sale' | 'check' | 'booking' | 'extras' | '' = (this.admin && this.params['link']) || this.params['department_id'] ? 'sale' : '';
  readonly recent = rxResource({
    params: () => {
      const shift = this.activeShift();
      return shift?.count && shift.actor_id === this.me.id ? shift : undefined;
    },
    stream: ({ params }) => this.api.call<{ items: ShiftSale[] }>(
      shifts + '/' + encodeURIComponent(params.id) + '/sales', 'GET', undefined,
      { limit: 5, offset: Math.max(0, params.count - 5) },
    ),
  });
  departmentName(id: string) {
    return this.deps.find(d => d.id === id)?.name || id;
  }
  register: number | null = null;
  get validRegister() {
    return this.register == null || (Number.isInteger(this.register) && this.register >= 1 && this.register <= 9999);
  }
  opening: number | null = 0;
  get validOpening() {
    const n = this.opening;
    return n != null && n >= 0 && n <= 1e10 && Math.round(n * 100) / 100 === n;
  }
  get otherHolds() {
    return this.holds.filter(h => h.id !== this.order?.id);
  }
  walk?: WalkStatus;
  config?: BookingConfig;
  day = this.params['date'] || this.today;
  readonly dateLong = dateLong;
  get lastSaleDate() {
    const advance = this.config?.advance_days ?? 7;
    return this.config?.mode === 'sauna' ? saunaLastDate(this.today, advance) : addDays(this.today, advance);
  }
  get onlineDay() {
    return this.slots.length > 0 && this.slots.every(s => s.channel === 'online');
  }
  get nextScheduledDay() {
    const schedule = this.config?.schedule;
    if (!schedule || !this.day || this.day < this.today) return;
    const end = this.lastSaleDate;
    for (let date = this.day; date < end;) {
      date = addDays(date, 1);
      const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
      const slots = schedule.exceptions?.[date] ?? schedule.week[String(weekday)];
      if (slots?.some(s => s.channel !== 'online')) return date;
    }
    return;
  }
  duration = 60;
  slots: (Availability['items'][number] & { remaining_guests?: number })[] = [];
  index = -1;
  resources: string[] = [];
  occupancy: OccupancyItem[] = [];
  layout?: Layout;
  guests: Guest[] = [{ age: 30, count: 1 }];
  name = '';
  email = '';
  phone = '';
  minutes = 10;
  mode = this.admin && this.params['link'] ? 'link' : 'sale';
  readonly methods = ['cash', 'card'] as const;
  private readonly tenders: Record<'booking' | 'sale', 'cash' | 'card'> = {
    booking: 'cash',
    sale: 'cash',
  };
  get tender() {
    return this.tenders[this.task === 'booking' ? 'booking' : 'sale'];
  }
  set tender(value: 'cash' | 'card') {
    this.tenders[this.task === 'booking' ? 'booking' : 'sale'] = value;
  }
  quote?: Quote & QuoteDetails;
  benefitNames: string[] = [];
  benefitsChecked = false;
  get benefitSeats() {
    if (this.mode !== 'sale') return [];
    return this.benefitNames.flatMap((name, i) => name ? [{ seat_index: i + 1, name }] : []);
  }
  get saleAmount() {
    const q = this.quoted;
    if (!q) return 0;
    return this.benefitSeats.reduce((total, seat) => {
      const rate = q.benefits?.find(b => b.name === seat.name);
      return rate ? total - q.lines[0].rate_kopecks + rate.price_kopecks : total;
    }, q.amount_kopecks);
  }
  benefitDocument(q: Quote, name: string) {
    return q.benefits?.find(b => b.name === name)?.document;
  }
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
    this.benefitsChecked = false;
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
  bookingNumber = typeof this.params['booking'] === 'string' ? this.params['booking'] : '';
  checkout?: Checkout;
  pending?: Sale;
  private key = 'sb-staff:operation';
  constructor() {
    super();
    const timer = setInterval(() => {
      if (this.pick && !this.busy() && !this.pending) {
        this.tickPick();
        this.cd.markForCheck();
      }
      if (this.incomingDeadline && Date.now() >= this.incomingDeadline && !document.hidden && !this.busy()) {
        void this.loadIncoming();
      }
      if (this.checkout && !this.busy() && Date.parse(this.checkout.expires_at ?? this.checkout.quote.starts_at) <= Date.now()) {
        this.checkout = undefined;
        this.error.set('Срок оплаты истёк. Проверьте статус брони.');
      }
      if (this.remaining && this.deadline) {
        this.tick();
        this.cd.markForCheck();
        if (!this.remaining && !document.hidden) this.refresh();
      }
    }, 1000);
    const availability = setInterval(() => void this.pollAvailability(), 15000);
    this.life.onDestroy(() => {
      clearInterval(timer);
      clearInterval(availability);
      if (!this.pending) this.leavePick();
    });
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
      if (this.bookingNumber && !this.pending && this.bath === Number(this.params['bath_id'])) {
        this.task = 'booking';
        await this.loadBooking(this.bookingNumber);
      }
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
      !this.pick ||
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
    return [buyer?.name, buyer?.phone, buyer?.email].filter((v) => typeof v === 'string' && v.trim()).join(' · ');
  }
  get ticketPdf() {
    const count = this.order?.returned_seats?.length;
    return (
      '/api/v1/tickets/' + encodeURIComponent(this.ticketToken || '') + '/pdf' + (count ? '?revision=' + count : '')
    );
  }
  get onlineLabels() {
    return this.slot?.resources.filter((r) => this.config?.online_resource_ids?.includes(r.id)).map((r) => r.label) ?? [];
  }
  get state() {
    return Object.fromEntries((this.slot?.resources || []).map((r) => [r.label, this.config?.online_resource_ids?.includes(r.id) && r.state === 'blocked' ? 'online' : r.state || 'free']));
  }
  get labels() {
    return this.slot?.resources.filter((r) => this.resources.includes(r.id)).map((r) => r.label) ?? [];
  }
  pick?: CashPick & { dep: string; deadline: number };
  pickTime = '';
  private tickPick() {
    if (!this.pick) return;
    const seconds = Math.ceil((this.pick.deadline - Date.now()) / 1000);
    if (seconds <= 0) {
      this.forgetPick();
      this.note.set('Время выбора истекло. Данные покупателя сохранены. Выберите места заново.');
      void this.pollAvailability();
      return;
    }
    this.pickTime = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }
  private forgetPick() {
    this.pick = undefined;
    this.resources = [];
    this.quote = undefined;
    this.guardians = undefined;
    this.pickTime = '';
    this.availabilityRequest++;
  }
  private async releasePick(dep: string, id: string) {
    try {
      await this.api.send('cashier/picks', { department_id: dep, previous_id: id, resource_ids: [] });
    } catch (e) {
      if (!this.life.destroyed && !(e instanceof StaffError && e.code === 'pick_expired'))
        this.error.set('Не удалось подтвердить снятие выбора. Временный резерв истечёт автоматически.');
    }
  }
  leavePick() {
    const current = this.pick;
    if (!current) return;
    this.forgetPick();
    void this.releasePick(current.dep, current.id);
  }
  private reserve(ids: string[]) {
    const slot = this.slot;
    if (!slot || this.busy() || this.pending) return;
    const dep = this.dep;
    const previous = this.pick;
    const body = {
      department_id: dep, previous_id: previous?.id, resource_ids: ids,
      starts_at: slot.starts_at, ends_at: slot.ends_at,
    };
    this.availabilityRequest++;
    this.run(async () => {
      const sent = Date.now();
      let result: CashPick | { released: true };
      try {
        result = await this.api.send('cashier/picks', body);
      } catch (e) {
        if (e instanceof StaffError && e.code === 'pick_expired') this.forgetPick();
        throw e;
      }
      if (this.life.destroyed || this.dep !== dep || this.slot !== slot) {
        if ('id' in result) void this.releasePick(dep, result.id);
        return;
      }
      this.forgetPick();
      if ('id' in result) {
        const deadline = sent + Date.parse(result.expires_at) - Date.parse(result.server_time);
        this.pick = { ...result, dep, deadline };
        this.resources = ids;
        this.tickPick();
      }
    }, () => this.times());
  }
  clearSelection() {
    if (this.pick) this.reserve([]);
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
    const next = this.resources.includes(r.id)
      ? this.resources.filter((id) => id !== r.id)
      : this.config?.mode === 'sauna'
        ? [r.id]
        : [...this.resources, r.id];
    this.reserve(next);
  }
  async loadShift() {
    this.shift = ownShift(
      await this.api.all<Shift>(shifts, { bath_id: this.bath, status: 'open' }),
      this.me.id,
      this.bath,
    );
  }
  open() {
    if (!this.validOpening || !this.validRegister || this.shift) return;
    const opening = Math.round(this.opening! * 100);
    this.run(
      async () => {
        const opened = await this.api.send<Shift>(shifts, {
          bath_id: this.bath,
          opening_kopecks: opening,
          ...(this.register != null ? { register_number: this.register } : {}),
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
      h.order_number +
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
    this.leavePick();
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
    this.register = null;
    this.resetForm();
    this.run(() => this.load());
  }
  newSale() {
    if (this.busy() || this.pending || !this.order) return;
    this.order = this.link = this.checkout = undefined;
    this.bookingNumber = this.email = this.phone = this.name = '';
    this.guests = [{ age: 30, count: 1 }];
    this.guardians = this.quote = undefined;
    this.resources = [];
    this.index = -1;
    this.task = this.mode = 'sale';
    this.refresh();
  }
  private resetForm() {
    this.leavePick();
    this.refreshFailed = false;
    this.name = this.email = this.phone = '';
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
  private polling = false;
  private availabilityRequest = 0;
  availabilityStale = false;
  private canPoll() {
    return !this.life.destroyed && !document.hidden && !this.busy() && this.task === 'sale' &&
      !!this.config && !!this.day && !this.order && !this.pending && !this.checkout;
  }
  async pollAvailability() {
    if (this.polling || !this.canPoll()) return;
    this.polling = true;
    const config = this.config;
    try {
      await this.times(true);
    } catch {
      if (config === this.config && this.canPoll()) this.availabilityStale = true;
    } finally {
      this.polling = false;
      if (!this.life.destroyed) this.cd.markForCheck();
    }
  }
  async times(background = false) {
    const request = ++this.availabilityRequest;
    const previousSlot = this.slot;
    const previousSelection = this.resources;
    if (!background) {
      this.index = -1;
      this.slots = [];
      this.resources = [];
      this.quote = undefined;
    }
    const initial = this.config;
    const date = this.day;
    const duration = this.duration;
    const current = () => request === this.availabilityRequest && initial === this.config &&
      date === this.day && duration === this.duration && (!background || this.canPoll());
    if (!this.day) return;
    const cfg = background
      ? await this.api.get<BookingConfig>(this.base + '/booking-config', {}, true)
      : initial;
    if (!current()) return;
    if (background && !cfg?.online_sales_enabled) {
      this.leavePick();
      this.config = cfg;
      this.quote = undefined;
      this.slots = [];
      this.resources = [];
      this.index = -1;
      return;
    }
    const [a, occ, closures, layout] = await Promise.all([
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
      background && (!this.layout || cfg?.scheme_version !== initial?.scheme_version)
        ? this.api.get<Layout>(this.base + '/resources', {}, true)
        : this.layout,
    ]);
    if (!current()) return;
    this.layout = layout;
    const slot = background ? this.slot : previousSlot;
    const selected = background ? this.resources : previousSelection;
    const changed = cfg?.scheme_version !== initial?.scheme_version || cfg?.policy_version !== initial?.policy_version ||
      cfg?.tariff_version !== initial?.tariff_version || cfg?.schedule_version !== initial?.schedule_version;
    this.config = cfg;
    this.availabilityStale = false;
    this.occupancy = occ;
    // Occupancy excludes emergency closures. Only release counter seats after both checks succeed.
    this.counterCheckFailed = !closures && a.items.some(i => i.counter_available_ids == null);
    const online = new Set(cfg?.online_resource_ids);
    const owned = new Set(occ.filter((x) => this.pick && x.id === 'pick:' + this.pick.id + ':' + x.resource_id)
      .map((x) => x.resource_id));
    this.slots = a.items.map((i) => ({
      ...i,
      remaining_guests: i.remaining_guests != null && slot?.starts_at === i.starts_at
        ? i.remaining_guests + owned.size : i.remaining_guests,
      resources: i.resources.map((r) => {
        if (i.channel === 'online') return { ...r, state: 'blocked' as const };
        if (r.state === 'held' && slot?.starts_at === i.starts_at && slot.ends_at === i.ends_at &&
          owned.has(r.id) && !online.has(r.id)) return { ...r, state: 'free' as const };
        // New servers distinguish counter inventory from actual closures and full sessions.
        if (r.state === 'blocked' && i.counter_available_ids != null) {
          return !online.has(r.id) && i.counter_available_ids.includes(r.id) ? { ...r, state: 'free' as const } : r;
        }
        if (online.has(r.id) && r.state === 'free') return { ...r, state: 'blocked' as const };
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
    if (this.slot?.channel === 'online') this.index = -1;
    this.resources = selected.filter((id) => this.slot?.resources.some((r) => r.id === id && r.state === 'free'));
    if (this.pick && (owned.size !== selected.length || selected.length !== this.resources.length)) {
      this.leavePick();
    }
    if (!background || changed || selected.length !== this.resources.length || !this.slot) {
      this.quote = undefined;
      if (background && selected.length !== this.resources.length)
        this.note.set('Доступность изменилась. Проверьте оставшиеся места перед продажей.');
      else if (background && changed) this.note.set('Правила продажи изменились. Проверьте стоимость заново.');
    }
    this.refreshFailed = false;
  }
  updateDay(reset = false) {
    if (reset) this.leavePick();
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
    this.leavePick();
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
        else if (this.config) {
          const cfg = await this.api.get<BookingConfig>(this.base + '/booking-config', {}, true);
          if (cfg.online_sales_enabled && (!this.layout || cfg.scheme_version !== this.config.scheme_version))
            this.layout = await this.api.get<Layout>(this.base + '/resources', {}, true);
          this.config = cfg;
          if (cfg.online_sales_enabled) await this.times();
        }
      });
  }
  price() {
    if (this.refreshFailed) return;
    const s = this.selection;
    if (s)
      this.run(
        async () => {
          this.quote = await this.api.send<Quote & QuoteDetails>('quotes', s, 'POST', {}, true);
          this.benefitNames = [];
          this.signature = JSON.stringify(s);
        },
        () => this.times(),
      );
  }
  create() {
    const buyer = { name: this.name.trim(), phone: normalizePhone(this.phone), ...optionalEmail(this.email) };
    if (!isValidEmail(this.email)) { this.error.set('Проверьте адрес почты покупателя'); return; }
    if (!buyer.name || !isValidPhone(buyer.phone)) {
      this.error.set('Укажите имя и телефон покупателя');
      return;
    }
    this.tickPick();
    if (!this.pick || !this.quoted || !this.selection) return;
    const data = {
      pick_id: this.pick.id, selection: this.selection, buyer, expected_amount_kopecks: this.saleAmount,
      ...(this.benefitSeats.length ? { benefit_seats: this.benefitSeats, benefit_quote_hash: this.quoted.price_hash } : {}),
    };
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
    if (!release && o.quote.benefit_seats?.length && !this.benefitsChecked) return;
    if (!release && (!this.shift || this.shift.actor_id !== this.me.id || this.shift.bath_id !== this.bath || this.shift.closed_at)) return;
    this.submit(
      'cashier/holds/' + o.id + (release ? '/release' : '/confirm'),
      release
        ? { version: o.version }
        : {
            version: o.version,
            expected_amount_kopecks: o.amount_kopecks,
            ...(o.quote.benefit_seats?.length ? { benefits_checked: this.benefitsChecked } : {}),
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
            if (e.code === 'pick_expired') this.forgetPick();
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
              this.name = this.email = this.phone = '';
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
        if (op.path === 'cashier/holds' || op.path === 'orders/payment-links') this.forgetPick();
        if (op.path.startsWith('walkins/') && this.order?.status === 'confirmed') {
          this.note.set('Продажа подтверждена. Билет по заказу ' + this.order.order_number + ' доступен в карточке. Повторять продажу не нужно.');
        }
        if (op.path.endsWith('/checkout')) {
          this.checkout = undefined;
          this.bookingNumber = this.order?.order_number ?? this.bookingNumber;
          this.note.set('Бронь оплачена. Билет доступен в заказе ' + this.bookingNumber);
        }
        this.resources = [];
        this.quote = undefined;
        this.dirty = false;
        this.email = this.phone = '';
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
  private groupPrice(full: number, child?: number) {
    const ages = this.ages;
    return this.guests.reduce((sum, g) => {
      const rate = child == null || g.age! >= ages.full_from_age
        ? full
        : g.age! < ages.child_from_age ? 0 : child;
      return sum + rate * g.count;
    }, 0);
  }
  get walkTotal() {
    const p = this.walk?.policy;
    return p ? this.groupPrice(p.unit_kopecks, p.child_kopecks) : 0;
  }
  get walkOvertime() {
    const p = this.walk?.policy;
    const full = p?.overtime_kopecks ?? 0;
    return p?.child_overtime_kopecks == null ? full : this.groupPrice(full, p.child_overtime_kopecks);
  }
  findBooking() {
    const id = this.bookingNumber.trim();
    if (!id || this.busy()) return;
    this.checkout = undefined;
    this.run(() => this.loadBooking(id));
  }
  private async loadBooking(id: string) {
    const missing = new Error('Бронь недоступна. Проверьте номер, баню и статус брони.');
    try {
      if (!orderNumber.test(id)) throw missing;
      const c = await this.api.get<Checkout>('orders/' + encodeURIComponent(id) + '/checkout');
      if (c.quote.bath_id !== this.bath) throw missing;
      this.checkout = { ...c, id };
    } catch (e) {
      if (e instanceof StaffError && [400, 403, 404].includes(e.status)) throw missing;
      throw e;
    }
  }
  payBooking() {
    const c = this.checkout;
    if (
      !c ||
      c.id !== this.bookingNumber.trim() ||
      Date.parse(c.expires_at ?? c.quote.starts_at) <= Date.now() ||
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
