import { provideRouter } from '@angular/router';
import { AdminAuth, staffInterceptor } from '../admin-auth.service';
import { BookingApi } from './booking-api';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN_ORDER_PAGE_SIZE, OrderView, SaunaSelection } from '../models';
import { saunaLastDate, addDays, todayEkb } from '../format';
import { HttpBookingApi } from './http-booking-api';

describe('HttpBookingApi', () => {
  let api: HttpBookingApi;
  let http: HttpTestingController;
  const department = '/api/v1/departments/sauna';
  const startsAt = '2026-12-17T09:30:00Z';
  const endsAt = '2026-12-17T11:00:00Z';
  const sauna: SaunaSelection = {
    kind: 'sauna', banyaId: '1', departmentId: 'sauna', date: '2026-12-17', start: '14:30', end: '16:00',
    minutes: 90, startsAt, endsAt, resourceId: 'room-1',
  };
  const wireOrder = {
    id: 'staff-order', version: 3, booking_source: 'phone', status: 'confirmed', amount_kopecks: 250000,
    buyer: {}, created_at: startsAt, server_time: startsAt, confirmed_at: startsAt,
    quote: {
      bath_id: 1, bath_name: 'Баня', bath_address: 'Адрес', department_id: 'sauna', department_name: 'Сауна',
      mode: 'sauna', starts_at: startsAt, ends_at: endsAt, resources: [{ id: 'room-1', label: 'Сауна' }],
      guests: [{ category: 'adult', count: 2 }], lines: [], amount_kopecks: 250000, currency: 'RUB', price_hash: 'price-hash',
    },
  };
  const staffOrder: OrderView = {
    id: 'staff-order', version: 3, bookingSource: 'phone', status: 'confirmed',
    banya: { id: '1', name: 'Баня', address: 'Адрес', shortAddress: 'Адрес', description: '' },
    department: { id: 'sauna', banyaId: '1', name: 'Сауна', mode: 'sauna', description: '', tags: [], rules: [] },
    selection: sauna, guests: { adults: 2, children: [] }, buyer: { name: '', phone: '' },
    quote: { total: 250000, lines: [], tariffName: '' }, createdAt: startsAt, history: [],
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]), provideHttpClient(withInterceptors([staffInterceptor])), provideHttpClientTesting(),
        HttpBookingApi, { provide: BookingApi, useExisting: HttpBookingApi },
      ],
    });
    api = TestBed.inject(HttpBookingApi);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('finishes sign-in before cancelling old staff requests and selects the role home', async () => {
    const auth = TestBed.inject(AdminAuth);
    const login = firstValueFrom(auth.login('qa', 'password'));
    http.expectOne('/api/v1/admin/sessions').flush({ access_token: 'new-token' });
    http.expectOne('/api/v1/admin/me').flush({
      employee: { active: true, id: 'id', role: 'cashier', bath_ids: [1] }, session_id: 'new-session',
    });
    try {
      expect(await login).toBe(true);
      expect(auth.home()).toBe('cashier');
    } finally {
      sessionStorage.removeItem('sb-admin-session');
    }
  });

  it('uses the Ekaterinburg month boundary and inclusive advance window', () => {
    const before = todayEkb(new Date('2027-01-24T18:59:59Z'));
    const after = todayEkb(new Date('2027-01-24T19:00:00Z'));
    expect(saunaLastDate(before,7)).toBe('2027-01-31');
    expect(saunaLastDate(after,7)).toBe('2027-02-28');
    expect(saunaLastDate('2027-12-31',1)).toBe('2028-01-31');
    expect(saunaLastDate('2028-02-29',1)).toBe('2028-03-31');
  });
  it('splits the longest inclusive sale period without losing day 31', async()=>{
    const start='2026-12-15';
    const result=firstValueFrom(api.getSaleDates('hall',start));
    const path='/api/v1/departments/hall';
    http.expectOne(path).flush({id:'hall',mode:'session'});
    http.expectOne(path+'/booking-config').flush({advance_days:31});
    const pages=http.match(r=>r.url===path+'/availability-calendar');
    expect(pages.map(p=>[p.request.params.get('from'),p.request.params.get('to')])).toEqual([
      [start,'2027-01-14'],['2027-01-15','2027-01-15']]);
    for(const page of pages)page.flush({items:[{date:page.request.params.get('to'),status:'available'}]});
    expect(await result).toHaveLength(2);
  });
  it('applies reserve only to blocked counter seats and stops at the exact server deadline',async()=>{
    const path='/api/v1/departments/hall';
    const read=(now:string,initial:boolean)=>{
      const result=firstValueFrom(api.getSessionAvailability('hall','2026-12-17',startsAt+'|'+endsAt));
      const resources=[{id:'a',label:'1', state:'blocked'},{id:'b',label:'2',state:'booked'},{id:'c',label:'3',state:'blocked'}];
      if(initial){
        http.expectOne(path+'/booking-config').flush({counter_resource_ids:['a','b'],release_before_minutes:10,layout_publish_at:'2026-12-17T09:25:00Z'});
        http.expectOne(path+'/resources').flush({resources,version:1,width:100,height:100});
      }
      http.expectOne(r=>r.url===path+'/availability').flush({server_time:now,items:[{starts_at:startsAt,ends_at:endsAt,resources}]});
      return result;
    };
    const t=Date.now();
    const before=await read('2026-12-17T09:19:59Z',true);
    expect(before.seats).toEqual({1:'counter',2:'occupied',3:'blocked'});
    expect(before.refreshAt!).toBeGreaterThanOrEqual(t+1000);
    const after=await read('2026-12-17T09:20:00Z',false);
    expect(after.seats['1']).toBe('blocked');
    expect(after.refreshAt!).toBeGreaterThanOrEqual(t+300000);
  });
  it('separates the end of payment from processing and disallows a new POST', async()=>{
    const o={...wireOrder,id:'deadline',booking_source:'web',status:'held',held_at:'2026-12-17T09:16:00Z',
      expires_at:startsAt,processing_until:'2026-12-17T09:31:00Z'};
    const path='/api/v1/orders/deadline';
    const payment=firstValueFrom(api.payTest(o.id,'secret','success','k'));
    http.expectOne(path).flush(o);
    const view=await payment;
    expect(view.holdSeconds).toBe(840);
    expect(Date.parse(view.processingUntil!)-Date.parse(view.holdExpiresAt!)).toBe(60000);
    http.expectNone({method:'POST',url:path+'/payments'});
    const read=firstValueFrom(api.checkPayment(o.id,'secret'));
    http.expectOne(r=>r.url===path+'/payments').flush({items:[{id:'p'}]});
    http.expectOne(path+'/payments/p').flush({id:'p',status:'pending'});
    http.expectOne(path).flush(o);
    expect((await read).result).toBe('pending');
  });
  it('uses original indices after refunds, suppresses group QR and closes fully returned tickets',async()=>{
    const visit={...wireOrder.quote,mode:'session',resources:[{id:'b',label:'20'},{id:'a',label:'3'}]};
    const ticket=firstValueFrom(api.getTicket('opaque'));
    http.expectOne('/api/v1/tickets/opaque').flush({order_id:'paid',paid_at:startsAt,visit,returned_seats:[1],verification_code:'old',
      seat_passes:[{seat_index:1,label:'20',verification_code:'returned'},{seat_index:2,label:'3',verification_code:'current'}]});
    expect(await ticket).toMatchObject({returnedLabels:['20'],fullyReturned:false,verificationCode:undefined,
      seatPasses:[{seat_index:2,label:'3',verification_code:'current'}]});
    const read=firstValueFrom(api.getOrder('paid','secret'));
    http.expectOne('/api/v1/orders/paid').flush({...wireOrder,id:'paid',quote:visit,returned_seats:[2,1],refunded_kopecks:5000,ticket_url:'/ticket/old'});
    expect(await read).toMatchObject({status:'confirmed',fullyReturned:true,ticketToken:undefined,refunded:5000,canRequest:false});
  });

  it('opens the historical ticket without requesting the current catalog', async () => {
    const ticket = firstValueFrom(api.getTicket('ticket-token'));
    http.expectOne('/api/v1/tickets/ticket-token').flush({
      order_id: 'order',
      paid_at: '2026-12-13T07:00:00Z',
      visit: {
        bath_id: 2,
        bath_name: 'Историческое название бани',
        bath_address: 'Екатеринбург, Адрес',
        department_id: 'sauna',
        department_name: 'Архивная сауна',
        mode: 'sauna',
        starts_at: '2026-12-13T12:30:00Z',
        ends_at: '2026-12-13T14:00:00Z',
        resources: [],
        guests: [{ category: 'adult', count: 2 }],
        lines: [],
        amount_kopecks: 150000,
      },
    });

    expect(await ticket).toMatchObject({
      banya: { name: 'Историческое название бани', address: 'Екатеринбург, Адрес' },
      department: { name: 'Архивная сауна' },
      selection: { kind: 'sauna', start: '17:30', end: '19:00', minutes: 90, startsAt: '2026-12-13T12:30:00Z' },
    });
  });

  it('asks the server for exact availability for a selected duration', async () => {
    const result = firstValueFrom(api.getSaunaDay('sauna', '2026-12-13', 90));
    http.expectOne(department + '/booking-config').flush({
      min_duration_minutes: 60,
      duration_step_minutes: 30,
      start_step_minutes: 30,
      buffer_minutes: 15,
      schedule: { exceptions: { '2026-12-13': [{ start: '17:30', end: '21:30' }] }, week: {} },
    });
    const request = http.expectOne((r) => r.url === department + '/availability');
    expect(request.request.params.get('duration_minutes')).toBe('90');
    request.flush({ items: [
      { starts_at: '2026-12-13T12:30:00Z', ends_at: '2026-12-13T14:00:00Z', resources: [{ state: 'free' }] },
      { starts_at: '2026-12-13T13:00:00Z', ends_at: '2026-12-13T14:30:00Z', resources: [{ state: 'blocked' }] },
    ] });

    expect(await result).toMatchObject({ duration: 90, close: 21 * 60 + 30, step: 30, buffer: 15, intervals: [
      { start: '17:30', end: '19:00', startsAt: '2026-12-13T12:30:00Z', free: true },
      { start: '18:00', end: '19:30', free: false },
    ] });
  });

  it('reads the next calendar page and preserves the server statuses', async () => {
    const today = todayEkb();
    const first = firstValueFrom(api.getSaleDates('sauna'));
    http.expectOne(department).flush({ id: 'sauna', mode: 'sauna' });
    const calendar = department + '/availability-calendar';
    http.expectOne((r) => r.url === calendar && r.params.get('from') === today && r.params.get('to') === addDays(today, 30))
      .flush({ items: [{ date: addDays(today, 30), status: 'available' }] });
    expect(await first).toEqual([{ date: addDays(today, 30), status: 'available', hasSessions: true }]);
    const next = firstValueFrom(api.getSaleDates('sauna', addDays(today, 31), addDays(today, 61)));
    http.expectOne((r) => r.url === calendar && r.params.get('from') === addDays(today, 31) && r.params.get('to') === addDays(today, 61))
      .flush({ items: [{ date: addDays(today, 31), status: 'closed' }, { date: addDays(today, 32), status: 'out_of_sale' }] });
    expect(await next).toEqual([
      { date: addDays(today, 31), status: 'closed', hasSessions: false },
      { date: addDays(today, 32), status: 'out_of_sale', hasSessions: false },
    ]);
  });

  it('releases only the selected seat and the time overlap with an identical retry', async () => {
    const from = '2026-12-13T12:30:00Z';
    const until = '2026-12-13T13:30:00Z';
    const pending = firstValueFrom(api.adminPlanRelease('staff-token', 'hall', '2026-12-13', from + '|' + until, ['7']));
    http.expectOne('/api/v1/departments/hall/resources').flush({ resources: [{ id: 'seat-7', label: '7' }, { id: 'seat-8', label: '8' }] });
    const blockEnd = '2026-12-13T13:00:00Z';
    http.expectOne((r) => r.url === '/api/v1/admin/resource-blocks').flush({
      limit: 100,
      items: [{ id: 'block', version: 3, active: true, resource_ids: ['seat-7', 'seat-8'], starts_at: '2026-12-13T12:00:00Z', ends_at: blockEnd }],
    });
    const plan = await pending;
    const url = '/api/v1/admin/resource-blocks/block/release';
    const result = firstValueFrom(api.adminRelease('staff-token', plan));
    const original = http.expectOne({ method: 'POST', url });
    expect(original.request.headers.get('X-Idempotency-Key')).toBe(plan[0].key);
    expect(original.request.body).toEqual({ version: 3, resource_ids: ['seat-7'], starts_at: from, ends_at: blockEnd });
    original.error(new ProgressEvent('error'));
    const { failed } = await result;
    const retry = firstValueFrom(api.adminRelease('staff-token', failed.map(({ request }) => request)));
    const repeated = http.expectOne({ method: 'POST', url });
    expect(repeated.request.headers.get('X-Idempotency-Key')).toBe(original.request.headers.get('X-Idempotency-Key'));
    expect(repeated.request.body).toEqual(original.request.body);
    repeated.flush({ original: {}, remaining: [], released: original.request.body });
    expect((await retry).released).toEqual(plan);
  });

  it('filters by bath before pagination and keeps phone search in the request body', async () => {
    const page = firstValueFrom(api.adminOrders('staff-token', { banyaId: '2', offset: ADMIN_ORDER_PAGE_SIZE }));
    const list = http.expectOne((r) => r.method === 'GET' && r.url === '/api/v1/admin/orders');
    expect(list.request.params.get('bath_id')).toBe('2');
    expect(list.request.params.get('offset')).toBe(String(ADMIN_ORDER_PAGE_SIZE));
    list.flush({ items: [] });
    expect(await page).toEqual({ items: [], hasNext: false });

    const search = firstValueFrom(api.adminOrders('staff-token', { phone: '+79000000043', offset: 0 }));
    const request = http.expectOne({ method: 'POST', url: '/api/v1/admin/orders/search' });
    expect(request.request.body.phone).toBe('+79000000043');
    request.flush({ items: [] });
    await search;
  });

  it('creates a staff booking with an agreed price and does not present its confirmation as payment', async () => {
    const starts = '2026-12-17T13:00:00Z';
    const ends = '2026-12-17T14:00:00Z';
    const selection = {
      kind: 'session' as const, banyaId: '1', departmentId: 'hall', date: '2026-12-17',
      sessionId: starts + '|' + ends, start: '18:00', end: '19:00', seats: ['7'],
    };
    const guests = { adults: 1, children: [] };
    const buyer = { name: 'Проверка', phone: '+79000000043' };
    const operation = api.createStaffBooking('staff', selection, guests, buyer, 'phone', 120000, 'staff-key');
    const first = firstValueFrom(operation);
    http.expectOne('/api/v1/departments/hall/resources').flush({ resources: [{ id: 'seat-7', label: '7' }] });
    const request = http.expectOne({ method: 'POST', url: '/api/v1/admin/orders/staff-bookings' });
    expect(request.request.headers.get('X-Idempotency-Key')).toBe('staff-key');
    expect(request.request.body).toMatchObject({
      channel: 'phone', expected_amount_kopecks: 120000,
      selection: { starts_at: starts, ends_at: ends, resource_ids: ['seat-7'] },
    });
    const lost = expect(first).rejects.toMatchObject({ code: 'network' });
    request.error(new ProgressEvent('error'));
    await lost;
    const result = firstValueFrom(operation);
    http.expectNone('/api/v1/departments/hall/resources');
    const repeated = http.expectOne({ method: 'POST', url: '/api/v1/admin/orders/staff-bookings' });
    expect(repeated.request.headers.get('X-Idempotency-Key')).toBe('staff-key');
    expect(repeated.request.body).toEqual(request.request.body);
    repeated.flush({
      id: 'staff-order',
      booking_source: 'phone',
      status: 'confirmed',
      amount_kopecks: 120000,
      version: 1,
      buyer,
      confirmed_at: '2026-12-13T10:00:00Z',
      server_time: '2026-12-13T10:00:00Z',
      created_at: '2026-12-13T10:00:00Z',
      selection: request.request.body.selection,
      quote: {
        bath_id: 1, bath_name: 'Баня №1', bath_address: 'Екатеринбург, Адрес',
        department_id: 'hall', department_name: 'Зал', mode: 'session', starts_at: starts, ends_at: ends,
        resources: [{ label: '7' }], guests: [{ category: 'adult', count: 1 }], lines: [],
        amount_kopecks: 120000,
      },
    });
    expect(await result).toMatchObject({ bookingSource: 'phone', status: 'confirmed', version: 1, paidAt: undefined, ticketToken: undefined });
  });

  it('keeps actors attached to individual events when other staff names cannot be read', async () => {
    const result = firstValueFrom(api.adminOrder('staff-token', 'staff-order'));
    http.expectOne('/api/v1/admin/orders/staff-order').flush(wireOrder);
    http.expectOne((r) => r.url === '/api/v1/admin/orders/staff-order/history').flush({ items: [
      { id: 'move', action: 'order.staff_rescheduled', actor_id: 'other', created_at: endsAt, details: { reason: 'По просьбе гостя' } },
      { id: 'create', action: 'order.staff_confirmed', actor_id: 'me', created_at: startsAt },
    ] });
    expect((await result).history).toMatchObject([
      { id: 'create', actorId: 'me' },
      { id: 'move', actorId: 'other', text: expect.stringContaining('По просьбе гостя') },
    ]);

    const names = firstValueFrom(api.adminHistoryAuthors('staff-token', ['me', 'other']));
    http.expectOne('/api/v1/admin/me').flush({ employee: { id: 'me', role: 'admin', display_name: 'Анна' } });
    http.expectNone('/api/v1/admin/employees/other');
    expect(await names).toEqual({ me: 'Анна' });
  });

  it('shows no name for a lookup failure and allows owners to read other employees', async () => {
    const names = firstValueFrom(api.adminHistoryAuthors('owner-token', ['one', 'two']));
    http.expectOne('/api/v1/admin/me').flush({ employee: { id: 'owner', role: 'owner' } });
    http.expectOne('/api/v1/admin/employees/one').flush({ id: 'one', display_name: 'Ирина' });
    http.expectOne('/api/v1/admin/employees/two').flush({}, { status: 404, statusText: 'Not Found' });
    expect(await names).toEqual({ one: 'Ирина' });
  });

  it.each(['reschedule', 'cancel'] as const)('retries staff %s with the original body and key and distinguishes version conflicts', async (action) => {
    const reason = 'По просьбе гостя';
    const operation = action === 'cancel'
      ? api.cancelStaffBooking('staff-token', staffOrder, reason, 'same-key')
      : api.rescheduleStaffBooking('staff-token', staffOrder, sauna, reason, 250000, 'same-key');
    const url = `/api/v1/admin/orders/staff-order/${action}`;
    const first = firstValueFrom(operation);
    const original = http.expectOne({ method: 'POST', url });
    expect(original.request.body).toEqual(action === 'cancel' ? { version: 3, reason } : {
      version: 3, reason, placement: { resource_ids: ['room-1'], starts_at: startsAt, ends_at: endsAt, expected_amount_kopecks: 250000 },
    });
    const lost = expect(first).rejects.toMatchObject({ code: 'network' });
    original.error(new ProgressEvent('error'));
    await lost;
    const retry = firstValueFrom(operation);
    const repeated = http.expectOne({ method: 'POST', url });
    expect(repeated.request.headers.get('X-Idempotency-Key')).toBe('same-key');
    expect(repeated.request.body).toEqual(original.request.body);
    const changed = expect(retry).rejects.toMatchObject({ code: 'conflict', conflictKind: 'version' });
    repeated.flush({ error: { code: 'version_conflict', message: 'Бронь изменилась' } }, { status: 409, statusText: 'Conflict' });
    await changed;
  });

  it('distinguishes a new price from a conflicting resource on a move', async () => {
    for (const [serverCode, conflictKind] of [['price_changed', 'price'], ['resource_unavailable', 'resource']]) {
      const request = firstValueFrom(api.rescheduleStaffBooking('staff-token', staffOrder, sauna, 'Причина', 250000, serverCode));
      const checked = expect(request).rejects.toMatchObject({ code: 'conflict', conflictKind });
      http.expectOne('/api/v1/admin/orders/staff-order/reschedule').flush({ error: { code: serverCode } }, { status: 409, statusText: 'Conflict' });
      await checked;
    }
  });

  it('recovers a lost payment response without extending the original reservation', async () => {
    const expires = '2026-12-17T09:40:00Z';
    const webOrder = { ...wireOrder, id: 'web-order', booking_source: 'web', status: 'held', expires_at: expires };
    const url = '/api/v1/orders/web-order';
    sessionStorage.removeItem('sb-payment:web-order');
    try {
      const sent = firstValueFrom(api.payTest('web-order', 'buyer-token', 'lost-decline', 'saved-key'));
      http.expectOne(url).flush(webOrder);
      const original = http.expectOne({ method: 'POST', url: url + '/payments' });
      const lost = expect(sent).rejects.toMatchObject({ code: 'network' });
      original.flush({ id: 'attempt', status: 'pending' }, { status: 202, statusText: 'Accepted' });
      await lost;

      const result = firstValueFrom(api.checkPayment('web-order', 'buyer-token'));
      const repeated = http.expectOne({ method: 'POST', url: url + '/payments' });
      expect(repeated.request.headers.get('X-Idempotency-Key')).toBe('saved-key');
      expect(repeated.request.body).toEqual(original.request.body);
      repeated.flush({ id: 'attempt', status: 'declined' });
      http.expectOne(url + '/payments/attempt').flush({ id: 'attempt', status: 'declined' });
      http.expectOne(url).flush(webOrder);
      expect(await result).toMatchObject({
        paymentId: 'attempt', result: 'declined', order: { status: 'held', serverHoldExpiresAt: expires },
      });
    } finally {
      sessionStorage.removeItem('sb-payment:web-order');
    }
  });

  it('uses the single bath endpoint and follows department pages even on direct entry', async () => {
    const p = firstValueFrom(api.getBanya('120'));
    http.expectOne('/api/v1/baths/120').flush({ id: 120, address: 'Адрес', name: 'Баня' });
    const page = (offset: number) =>
      http.expectOne((r) => r.url === '/api/v1/baths/120/departments' && r.params.get('offset') === String(offset));
    page(0).flush({ items: Array.from({ length: 100 }, (_, id) => ({ id: String(id), mode: 'info' })), limit: 100 });
    page(100).flush({ items: [{ id: 'last', mode: 'info' }], limit: 100 });
    expect((await p).departments.at(-1)?.id).toBe('last');
  });
  it('uses the same duration for sauna calendar filtering', async () => {
    const p = firstValueFrom(api.getSaleDates('sauna', todayEkb(), todayEkb(), 90));
    http.expectOne(department).flush({ id: 'sauna', mode: 'sauna' });
    http
      .expectOne((r) => r.params.get('duration_minutes') === '90' && r.url.endsWith('availability-calendar'))
      .flush({ items: [] });
    await p;
  });
  it('recovers the created order and reuses the hold key after losing the response', async () => {
    const create = () =>
      firstValueFrom(
        api.createHold(sauna, { adults: 1, children: [] }, { name: 'Гость', phone: '79000000000' }, 250000, 'create-key'),
      );
    const url = '/api/v1/orders/staff-order';
    const first = create();
    http.expectOne('/api/v1/orders').flush({ order: { ...wireOrder, status: 'draft' }, order_token: 'guest' });
    const hold = http.expectOne(url + '/hold');
    expect(JSON.parse(sessionStorage.getItem('sb-draft-operation')!).version).toBe(3);
    hold.error(new ProgressEvent('error'));
    await expect(first).rejects.toMatchObject({ code: 'network' });
    const next = create();
    http.expectOne(url).flush({ ...wireOrder, status: 'draft' });
    const retry = http.expectOne(url + '/hold');
    expect(retry.request.headers.get('X-Idempotency-Key')).toBe(hold.request.headers.get('X-Idempotency-Key'));
    retry.flush({ order: { ...wireOrder, status: 'held' } });
    expect((await next).accessToken).toBe('guest');
    expect(sessionStorage.getItem('sb-draft-operation')).toBeNull();
  });
  it('recovers a payment attempt from its list without submitting a payment', async () => {
    const p = firstValueFrom(api.checkPayment('restore', 'guest'));
    const path = '/api/v1/orders/restore';
    http.expectOne((r) => r.url === path + '/payments' && r.params.get('offset') === '0').flush({ items: [{ id: 'a' }] });
    http.expectOne(path + '/payments/a').flush({ id: 'a', status: 'pending' });
    http.expectOne(path).flush({ ...wireOrder, id: 'restore', status: 'held' });
    expect((await p).result).toBe('pending');
  });
  it('blocks another payment while Payment is unavailable, even without a saved attempt', async () => {
    const order = { ...wireOrder, id: 'check', status: 'held', payment: { attempts_unavailable: true } };
    const path = '/api/v1/orders/check';
    const checkout = firstValueFrom(api.checkoutOrder('check', 'guest'));
    http.expectOne(path).flush(order);
    expect((await checkout).paymentAttemptsUnavailable).toBe(true);
    const attempt = firstValueFrom(api.payTest('check', 'guest', 'success', 'test-key'));
    http.expectOne(path).flush(order);
    await expect(attempt).rejects.toHaveProperty('code', 'network');
    http.expectNone({ method: 'POST', url: path + '/payments' });
  });
  it('reports an expired claim as unavailable without dropping the staff session', async () => {
    const p = firstValueFrom(api.claim('id', 'test-secret', 'original-key'));
    http.expectOne('/api/v1/orders/id/claim').flush({ error: { code: 'not_found' } }, { status: 404, statusText: 'Not Found' });
    await expect(p).rejects.toHaveProperty('code', 'not_found');
  });
  it('claims a link without staff auth or a secret in the URL', async () => {
    const p = firstValueFrom(api.claim('id', 'test-secret', 'original-key'));
    const call = http.expectOne('/api/v1/orders/id/claim');
    expect(call.request.headers.has('Authorization')).toBe(false);
    expect(call.request.body).toEqual({ secret: 'test-secret' });
    expect(call.request.headers.get('X-Idempotency-Key')).toBe('original-key');
    call.flush({ order_token: 'guest' });
    expect(await p).toBe('guest');
  });
  it('opens a ticket without seats and uses only its verification code', async () => {
    const p = firstValueFrom(api.getTicket('opaque'));
    http
      .expectOne('/api/v1/tickets/opaque')
      .flush({
        order_id: 'id',
        verification_code: 'verification',
        visit: { ...wireOrder.quote, mode: 'info', resources: [], guests: [{ age: 30, count: 2 }] },
      });
    const result = await p;
    expect(result.verificationCode).toBe('verification');
    expect(result.department.mode).toBe('info');
    expect(result.guests.adults).toBe(2);
  });
});
