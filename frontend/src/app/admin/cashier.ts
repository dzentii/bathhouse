import { Component, signal } from '@angular/core';
import { Workspace, controls } from './workspace';
import { shifts, ownShift } from './shifts';
import { StaffError } from '../core/api/staff';
import {
  Shift,
  Order,
  WalkStatus,
  Guest,
  Availability,
  BookingConfig,
  OccupancyItem,
  Selection,
  Quote,
  PaymentLink,
  Ticket,
  TestVisit,
  Layout,
} from '../core/api/contract';
import { uuidv4, isValidPhone, normalizePhone } from '../core/format';
import { SeatMap } from '../shared/seat-map';
import { Scanner } from './scanner';

type Sale = { key: string; path: string; body: object; bath: number };
@Component({ imports: [...controls, Scanner, SeatMap], templateUrl: './cashier.html' })
export class Page extends Workspace {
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
  slots: Availability['items'] = [];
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
  quote?: Quote;
  signature = '';
  link?: PaymentLink;
  holds: Order[] = [];
  private sale?: Order;
  deadline = 0;
  remaining = 0;
  get order() {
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
  ticket?: Ticket;
  code = '';
  pending?: Sale;
  private key = 'sb-staff:operation';
  constructor() {
    super();
    const timer = setInterval(() => {
      if (this.remaining && this.deadline) {
        this.tick();
        this.cd.markForCheck();
        if (!this.remaining && !document.hidden) this.refresh();
      }
    }, 1000);
    this.life.onDestroy(() => clearInterval(timer));
    this.run(async () => {
      await this.initScope();
      if (!this.bath) return;
      this.pending = JSON.parse(sessionStorage.getItem(this.key) || 'null') ?? undefined;
      await this.load();
    });
  }
  get count() {
    return this.guests.reduce((n, g) => n + g.count, 0);
  }
  get validGroup() {
    return (
      this.count > 0 &&
      this.count <= 100 &&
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
  get selection(): Selection | undefined {
    const i = this.slot;
    if (!i || !this.resources.length || !this.validGroup) return;
    return {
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
    return this.order?.ticket_url?.split('/').pop();
  }
  get ticketPdf() {
    return '/api/v1/tickets/' + encodeURIComponent(this.ticketToken || '') + '/pdf';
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
        this.shift = await this.api.send<Shift>(shifts, {
          bath_id: this.bath,
          opening_kopecks: Math.round(this.opening * 100),
        });
      },
      () => this.loadShift(),
    );
  }
  async loadHolds() {
    this.holds = (await this.api.all<Order>('cashier/holds')).filter((o) => o.quote.bath_id === this.bath);
    this.cd.markForCheck();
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
    this.duration = this.config.min_duration_minutes;
    this.cd.markForCheck();
    if (this.config.online_sales_enabled) {
      this.layout = await this.api.get<Layout>(this.base + '/resources', {}, true);
      await this.times();
    }
  }
  change() {
    this.name = this.phone = '';
    this.guests = [{ age: 30, count: 1 }];
    this.order = undefined;
    this.link = undefined;
    this.ticket = undefined;
    this.code = '';
    this.shift = undefined;
    this.holds = [];
    this.run(() => this.load());
  }
  async times() {
    const slot = this.slot,
      selected = this.resources;
    this.index = -1;
    this.resources = [];
    this.slots = [];
    this.quote = undefined;
    if (!this.day) return;
    const [a, occ] = await Promise.all([
      this.api.get<Availability>(
        this.base + '/availability',
        { date: this.day, duration_minutes: this.config?.mode === 'sauna' ? this.duration : undefined },
        true,
      ),
      this.api.all<OccupancyItem>(this.base + '/occupancy', {
        from: this.day + 'T00:00:00+05:00',
        until: new Date(Date.parse(this.day + 'T00:00:00+05:00') + 86400000).toISOString(),
      }),
    ]);
    this.occupancy = occ;
    this.slots = a.items;
    this.index = this.slots.findIndex((i) => i.starts_at === slot?.starts_at && i.ends_at === slot?.ends_at);
    this.resources = selected.filter((id) => this.slot?.resources.some((r) => r.id === id && r.state === 'free'));
  }
  updateDay() {
    this.run(() => this.times());
  }
  async review(id: string) {
    this.order = await this.api.get<Order>('cashier/holds/' + encodeURIComponent(id));
  }
  restore(id: string) {
    this.run(() => this.review(id));
  }
  override refresh() {
    if (this.bath)
      this.run(async () => {
        await this.loadShift();
        await this.loadHolds();
        if (this.order?.status === 'held') await this.review(this.order.id);
        if (this.walk) this.walk = await this.api.get<WalkStatus>(this.walkPath);
        else if (this.config?.online_sales_enabled) await this.times();
      });
  }
  price() {
    const s = this.selection;
    if (s)
      this.run(
        async () => {
          this.quote = await this.api.send<Quote>('quotes', s, 'POST', {}, true);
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
    this.submit(
      this.mode === 'link' ? 'orders/payment-links' : 'cashier/holds',
      this.mode === 'link' ? data : { ...data, hold_minutes: this.minutes },
    );
  }
  finish(o: Order, release: boolean) {
    if (!release && (!this.shift || !this.remaining)) return;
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
    if (!this.walk || !this.shift || !this.validGroup || this.order?.status === 'confirmed') return;
    const p = this.walk.policy;
    this.submit(this.walkPath + '/sales', {
      version: p.version,
      shift_id: this.shift.id,
      test_tender: this.tender,
      guests: this.guests,
      expected_amount_kopecks: p.unit_kopecks * this.count,
    });
  }
  submit(path: string, body: object) {
    if (this.pending || this.busy()) return;
    this.pending = { key: uuidv4(), path, body: structuredClone(body), bath: this.bath };
    this.retry();
  }
  clearPending() {
    this.pending = undefined;
    sessionStorage.removeItem(this.key);
  }
  retry() {
    const op = this.pending;
    if (!op || op.bath !== this.bath) return;
    const id = op.path.startsWith('cashier/holds/') ? op.path.split('/')[2] : '';
    this.run(
      async () => {
        sessionStorage.setItem(this.key, JSON.stringify(op));
        try {
          if (op.path === 'orders/payment-links') {
            this.link = await this.api.send<PaymentLink>(op.path, op.body, 'POST', {}, false, op.key);
            this.order = undefined;
          } else this.order = await this.api.send<Order>(op.path, op.body, 'POST', {}, false, op.key);
        } catch (e) {
          if (e instanceof StaffError && !e.uncertain) this.clearPending();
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
  verify(code: string) {
    if (this.busy()) return;
    this.code = code.trim();
    this.ticket = undefined;
    this.run(async () => {
      const neutral = new Error('Билет недоступен. Проверьте код и выбранную баню.');
      if (!/^BAN1\.[\da-f-]{36}\.[\w-]+$/i.test(this.code)) throw neutral;
      try {
        const t = await this.api.send<Ticket>('tickets/verify', { code: this.code });
        if (t.visit.bath_id !== this.bath) throw neutral;
        this.ticket = t;
      } catch (e) {
        if (e instanceof StaffError && [400, 403, 404, 410].includes(e.status)) throw neutral;
        throw e;
      }
    });
  }
  visit(action: 'enter' | 'exit') {
    if (!this.ticket) return;
    this.run(async () => {
      const v = await this.api.send<TestVisit>('tickets/visit', { code: this.code, bath_id: this.bath, action });
      this.ticket = undefined;
      this.code = '';
      this.note.set((action === 'enter' ? 'Вход' : 'Выход') + ' зарегистрирован · ' + v.guests + ' чел.');
      if (this.walk) this.walk = await this.api.get<WalkStatus>(this.walkPath);
    });
  }
}
