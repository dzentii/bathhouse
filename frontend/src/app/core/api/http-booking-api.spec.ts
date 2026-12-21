import { provideRouter, Router } from '@angular/router';
import { AdminAuth, staffInterceptor } from '../admin-auth.service';
import { BookingApi } from './booking-api';
import { CheckoutStore } from '../checkout.store';
import { HttpClient, HttpErrorResponse, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_ORDER_PAGE_SIZE, OrderView, SaunaSelection } from '../models';
import { saunaLastDate, addDays, todayEkb } from '../format';
import { owesBalance } from '../payments';
import { historyText, HttpBookingApi, toApiError } from './http-booking-api';

describe('Order history and report errors', () => {
  it.each([
    [undefined, 'Завершено просроченное удержание'],
    ['expire_hold', 'Завершено просроченное удержание'],
    ['release_stale', 'Освобождены лишние места'],
    ['retry_refund_check', 'Запрошена повторная сверка возврата'],
    ['other', 'Выполнено исправление по заказу'],
  ] as const)('shows the recovery action for %s', (action, label) => {
    expect(historyText({
      id: 'event:1', source: 'booking', action: 'order.recovered', created_at: '2026-12-17T09:30:00Z',
      details: { action },
    })).toBe(label);
  });

  it.each(['report_limit', 'export_limit'])('explains how to reduce the report on %s', (code) => {
    const error = new HttpErrorResponse({ status: 413, error: { error: { code } } });
    expect(toApiError(error)).toEqual({
      code: 'validation', message: 'Отчёт слишком большой. Сократите период или выберите отделение.',
    });
  });
});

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

  it('uses the owner token only to issue the specified pass and the guest token only to read it', async () => {
    const issued = firstValueFrom(api.shareGuestPass('paid', 3, 'owner'));
    const owner = http.expectOne({ method: 'GET', url: '/api/v1/orders/paid/guest-passes/3' });
    expect(owner.request.headers.get('Authorization')).toBe('Bearer owner');
    expect(owner.request.cache).toBe('no-store');
    owner.flush({ guest_token: 'guest' });
    const read = firstValueFrom(api.readGuestPass(await issued));
    const pass = http.expectOne({ method: 'GET', url: '/api/v1/guest-pass' });
    expect(pass.request.headers.getAll('Authorization')).toEqual(['Bearer guest']);
    expect(pass.request.headers.has('ngsw-bypass')).toBe(true);
    expect(pass.request.cache).toBe('no-store');
    expect(pass.request.credentials).toBe('omit');
    expect(pass.request.redirect).toBe('error');
    pass.flush({ inside: true });
    expect(await read).toMatchObject({ inside: true });
  });

  it('recognises a guest pass conflict for the whole ticket without trying any other index', async () => {
    const request = firstValueFrom(api.shareGuestPass('sauna', 0, 'owner'));
    http.expectOne('/api/v1/orders/sauna/guest-passes/0').flush(
      { error: { code: 'guest_pass_unavailable' } }, { status: 409, statusText: 'Conflict' },
    );
    await expect(request).rejects.toMatchObject({ code: 'conflict', conflictKind: 'guest_pass' });
  });

  it('finishes sign-in before cancelling old staff requests and selects the role home', async () => {
    const auth = TestBed.inject(AdminAuth);
    const login = firstValueFrom(auth.login('qa', 'password'));
    http.expectOne('/api/v1/admin/sessions').flush({ access_token: 'new-token', csrf_token: 'session-csrf' });
    http.expectOne('/api/v1/admin/me').flush({
      employee: { active: true, id: 'id', role: 'cashier', bath_ids: [1] }, session_id: 'new-session',
    });
    try {
      expect(await login).toBe(true);
      expect(auth.home()).toBe('cashier');
      const client = TestBed.inject(HttpClient);
      const write = firstValueFrom(client.post('/api/v1/admin/cashier/holds/id/accept', {}));
      const req = http.expectOne('/api/v1/admin/cashier/holds/id/accept');
      expect(req.request.headers.get('X-CSRF-Token')).toBe('session-csrf');
      req.flush({});
      await write;
      const publicWrite = firstValueFrom(client.post('/api/v1/quotes', {}));
      const quote = http.expectOne('/api/v1/quotes');
      expect(quote.request.headers.has('X-CSRF-Token')).toBe(false);
      quote.flush({});
      await publicWrite;
    } finally {
      sessionStorage.removeItem('sb-admin-session');
    }
  });

  it('keeps the employee signed in when the recovery details are denied by Identity', async () => {
    const auth = TestBed.inject(AdminAuth);
    auth.session.set({ token: 'employee', name: 'Владелец' });
    const url = '/api/v1/admin/visitor-recovery';
    const result = firstValueFrom(TestBed.inject(HttpClient).post(url, {}, {
      headers: { Authorization: 'Bearer employee' },
    }));
    http.expectOne(url).flush({ error: { code: 'visitor_denied' } }, { status: 401, statusText: 'Unauthorized' });
    await expect(result).rejects.toHaveProperty('status', 401);
    expect(auth.token).toBe('employee');
  });

  it('clears the staff session and pending receipt when a blocked cashier loses access', async () => {
    const auth = TestBed.inject(AdminAuth);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    auth.session.set({ token: 'revoked', name: 'Кассир', csrf: 'old-csrf' });
    sessionStorage.setItem('sb-staff:operation', 'pending');
    const client = TestBed.inject(HttpClient);
    const result = firstValueFrom(client.get('/api/v1/admin/cashier/holds/id', {
      headers: { Authorization: 'Bearer revoked' },
    }));
    http.expectOne('/api/v1/admin/cashier/holds/id').flush({}, { status: 401, statusText: 'Unauthorized' });
    await expect(result).rejects.toHaveProperty('status', 401);
    expect(auth.session()).toBeNull();
    expect(sessionStorage.getItem('sb-staff:operation')).toBeNull();
    expect(navigate).toHaveBeenCalledWith(['/admin/login'], { queryParams: { expired: 1 } });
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
  it('reads every public closure page without sending credentials or reusing the response', async () => {
    const read = firstValueFrom(api.getClosures('1', 'hall'));
    const url = '/api/v1/closures?bath_id=1&department_id=hall&limit=100&offset=';
    const first = http.expectOne(url + '0');
    expect(first.request.headers.has('Authorization')).toBe(false);
    expect(first.request.credentials).toBe('omit');
    expect(first.request.cache).toBe('no-store');
    const bath = { bath_id: 1, department_id: '', public_reason: 'Ремонт' };
    const hall = { ...bath, department_id: 'hall', public_reason: 'Проверка' };
    first.flush({ items: [bath], limit: 1 });
    http.expectOne(url + '1').flush({ items: [hall], limit: 100 });
    expect(await read).toEqual([bath, hall]);
    const updated = firstValueFrom(api.getClosures('1'));
    http.expectOne('/api/v1/closures?bath_id=1&limit=100&offset=0').flush({ items: [], limit: 100 });
    expect(await updated).toEqual([]);
  });

  it('invalidates a returned whole pass and keeps the reason and exact desk amount', async () => {
    const read = firstValueFrom(api.getOrder('paid', 'access'));
    const req = http.expectOne('/api/v1/orders/paid');
    expect(req.request.cache).toBe('no-store');
    req.flush({ ...wireOrder, id: 'paid', quote: { ...wireOrder.quote, mode: 'info', resources: [] },
      returned_seats: [1], ticket_url: '/ticket/old', closure_reason: 'Ремонт', closure_due_kopecks: 32101 });
    expect(await read).toMatchObject({
      closureReason: 'Ремонт', closureDue: 32101, fullyReturned: true, ticketToken: undefined, canRequest: false,
    });
  });

  it('keeps a moved sauna ticket valid when only the price difference was refunded', async () => {
    const read = firstValueFrom(api.getOrder('paid', 'access'));
    http.expectOne('/api/v1/orders/paid').flush({
      ...wireOrder, id: 'paid', booking_source: 'web', move_refund_kopecks: 60000,
      deposit_paid_kopecks: 155000, balance_paid_at: startsAt, ticket_url: '/ticket/new',
    });
    const moved = await read;
    expect(moved.moveRefund).toBe(60000);
    expect(moved.fullyReturned).toBeFalsy();
    expect(owesBalance(moved)).toBe(false);
    expect(moved.ticketToken).toBe('new');
  });

  it('does not request the remaining sauna payment after a full emergency refund of the deposit', async () => {
    const read = firstValueFrom(api.getOrder('paid', 'access'));
    http.expectOne('/api/v1/orders/paid').flush({ ...wireOrder, id: 'paid', booking_source: 'web',
      deposit_paid_kopecks: 125000, balance_due_kopecks: 125000, refunded_kopecks: 125000, closure_reason: 'Ремонт' });
    const order = await read;
    expect(order).toMatchObject({ fullyReturned: true, refunded: 125000, ticketToken: undefined });
    expect(owesBalance(order)).toBe(false);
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

  it('keeps individual manual codes separate and never inherits the common code', async () => {
    const read = firstValueFrom(api.getTicket('family'));
    http.expectOne('/api/v1/tickets/family').flush({
      order_id:'paid',paid_at:startsAt,visit:wireOrder.quote,verification_code:'old',manual_code:'common',
      seat_passes:[{seat_index:1,verification_code:'first',manual_code:'one'},{seat_index:2,verification_code:'second'}],
    });
    const ticket = await read;
    expect(ticket.manualCode).toBeUndefined();
    expect(ticket.seatPasses?.map(p=>p.manual_code)).toEqual(['one',undefined]);
  });

  it('reissues with only the order version, bearer and idempotency key', async () => {
    const post = firstValueFrom(api.reissueTicket('paid','owner',3,'request'));
    const req = http.expectOne({method:'POST',url:'/api/v1/orders/paid/reissue-ticket'});
    expect(req.request.body).toEqual({version:3});
    expect(req.request.headers.get('Authorization')).toBe('Bearer owner');
    expect(req.request.headers.get('X-Idempotency-Key')).toBe('request');
    req.flush({error:{code:'reissue_unavailable'}},{status:409,statusText:'conflict'});
    await expect(post).rejects.toMatchObject({conflictKind:'reissue'});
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

  it('keeps contacts and ticket out of list and search rows until an explicit detail request', async () => {
    const details = {...wireOrder, booking_source: 'web', buyer: {name: 'Ирина', phone: '+79000000043'}, ticket_url: '/api/v1/tickets/current'};
    const get = firstValueFrom(api.adminOrders('token', {offset: 0, advanced: {issue: undefined}}));
    http.expectOne(r => r.method === 'GET' && r.url.endsWith('/admin/orders')).flush({items: [wireOrder]});
    expect((await get).items[0]).toMatchObject({ buyer: {name: '', phone: ''}, ticketToken: undefined });
    const search = firstValueFrom(api.adminOrders('token', {offset: 0, phone: details.buyer.phone}));
    http.expectOne('/api/v1/admin/orders/search').flush({items: [details]});
    expect((await search).items[0]).toMatchObject({ buyer: {name: '', phone: ''}, ticketToken: undefined });
    http.expectNone('/api/v1/admin/orders/staff-order');
    const read = firstValueFrom(api.adminOrder('token', 'staff-order'));
    http.expectOne('/api/v1/admin/orders/staff-order').flush(details);
    http.expectOne(r => r.url.endsWith('/history')).flush({ items: [] });
    expect(await read).toMatchObject({buyer: details.buyer, ticketToken: 'current'});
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

  it('maps cashier details and uses server time for a handoff deadline', async () => {
    const result = firstValueFrom(api.adminOrder('staff-token', 'staff-order'));
    const now = Date.now();
    http.expectOne('/api/v1/admin/orders/staff-order').flush({
      ...wireOrder, booking_source: 'cashier', status: 'held', staff_actor_id: 'a', handoff_shift_id: 'next',
      server_time: '2000-01-01T00:00:00Z', expires_at: '2000-01-01T00:02:00Z',
    });
    http.expectOne((r) => r.url.endsWith('/history')).flush({ items: [
      { action: 'order.cashier_offered', created_at: startsAt, details: { reason: 'Перерыв' } },
      { action: 'order.tender_corrected', created_at: endsAt, details: {
        previous_tender: 'cash', test_tender: 'card', reason: 'Ошибка кассира',
      } },
    ] });
    const o = await result;
    expect(o).toMatchObject({ staffActorId: 'a', handoffShiftId: 'next' });
    expect(Date.parse(o.holdExpiresAt!)).toBeGreaterThanOrEqual(now + 120000);
    expect(Date.parse(o.holdExpiresAt!)).toBeLessThanOrEqual(Date.now() + 120000);
    expect(o.history[0].text).toContain('Перерыв');
    expect(o.history[1].text).toContain('наличные → карта · Ошибка кассира');
  });

  it('removes only the corrected entry when checking which passes have been used', async () => {
    const result = firstValueFrom(api.adminOrder('staff-token', 'staff-order'));
    http.expectOne('/api/v1/admin/orders/staff-order').flush(wireOrder);
    http.expectOne((r) => r.url === '/api/v1/admin/orders/staff-order/history').flush({ items: [
      { action: 'visit.undo_enter', created_at: endsAt, details: { correction: { seat_index: 1, reason: 'Ошибка' } } },
      { action: 'visit.enter', created_at: startsAt, details: { seat_index: 2 } },
      { action: 'visit.enter', created_at: startsAt, details: { seat_index: 1 } },
    ] });
    const order = await result;
    expect(order.enteredSeats).toEqual([2]);
    expect(order.history.at(-1)?.text).toContain('Отменён ошибочный вход · Проход №1 · Ошибка');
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

  it.each([['sync_pending', 409], ['sales_closed', 409], ['catalog_unavailable', 503]] as const)(
    'reports %s on a reserve, staff booking and move without starting payment', async (salesIssue, status) => {
      const buyer = { name: 'Гость', phone: '79000000000' };
      const guests = { adults: 1, children: [] };
      const operations = [
        api.createHold(sauna, guests, buyer, 250000, 'key'),
        api.createStaffBooking('staff', sauna, guests, buyer, 'phone', 250000, 'staff-key'),
        api.rescheduleStaffBooking('staff', staffOrder, sauna, 'Причина', 250000, 'move-key'),
      ];
      for (const operation of operations) {
        const request = firstValueFrom<unknown>(operation);
        const checked = expect(request).rejects.toMatchObject({ salesIssue, message: expect.stringMatching(/повторите/i) });
        const error = () => http.expectOne(r => r.method === 'POST' && !r.url.includes('/payments'))
          .flush({ error: { code: salesIssue } }, { status, statusText: salesIssue });
        if (operation === operations[0]) {
          http.expectOne('/api/v1/orders').flush({ order: { ...wireOrder, status: 'draft' }, order_token: 'guest' });
        }
        error();
        await checked;
      }
      sessionStorage.removeItem('sb-draft-operation');
    });

  it('distinguishes a new price from a conflicting resource on a move', async () => {
    for (const [serverCode, conflictKind] of [['price_changed', 'price'], ['resource_unavailable', 'resource'], ['sales_closed', 'resource']]) {
      const request = firstValueFrom(api.rescheduleStaffBooking('staff-token', staffOrder, sauna, 'Причина', 250000, serverCode));
      const checked = expect(request).rejects.toMatchObject({ code: 'conflict', conflictKind });
      http.expectOne('/api/v1/admin/orders/staff-order/reschedule').flush({ error: { code: serverCode } }, { status: 409, statusText: 'Conflict' });
      await checked;
    }
  });

  it('rejects a replaced move offer and charges only the current difference after a full payment', async () => {
    const path = '/api/v1/orders/transfer';
    const order = {
      ...wireOrder, id: 'transfer', status: 'confirmed', booking_source: 'web',
      server_time: '2026-12-17T08:30:00Z', payment: { status: 'accepted' },
      pending_move: {
        price_hash: 'new', difference_kopecks: 20000, expires_at: '2026-12-17T08:40:00Z',
        starts_at: startsAt, ends_at: endsAt, labels: ['1'],
      },
    };
    const pay = (hash: string) => firstValueFrom(api.payTest(order.id, 'token', 'success', hash, 'move', hash));
    const stale = pay('old');
    http.expectOne(path).flush(order);
    await expect(stale).rejects.toMatchObject({ code: 'conflict' });
    http.expectNone(r => r.url === path + '/payments');
    try {
      const current = pay('new');
      http.expectOne(path).flush(order);
      http.expectOne(r => r.url === path + '/payments').flush({
        provider: 'alfa_emulator', items: [{ id: 'original', status: 'accepted', part: 'full' }],
      });
      const post = http.expectOne({ method: 'POST', url: path + '/payments' });
      expect(post.request.body).toEqual({ part: 'move', amount_kopecks: 20000, currency: 'RUB', price_hash: 'new' });
      post.flush({ id: 'move', status: 'pending' });
      await current;
    } finally {
      sessionStorage.removeItem('sb-payment:transfer');
    }
  });

  it('charges only the quoted 5001 deposit, resumes at the bank and accepts a 5000 balance after the hold expired', async () => {
    const path = '/api/v1/orders/sauna-web';
    const payments = path + '/payments';
    const order = {
      ...wireOrder,
      id: 'sauna-web',
      status: 'held',
      booking_source: 'web',
      amount_kopecks: 10001,
      server_time: '2026-12-17T08:30:00Z',
      expires_at: '2026-12-17T08:40:00Z',
      selection: { starts_at: startsAt },
      quote: { ...wireOrder.quote, amount_kopecks: 10001, deposit_kopecks: 5001 },
    };
    const partial = {
      ...order,
      status: 'confirmed',
      server_time: '2026-12-17T08:50:00Z',
      payment: { status: 'partially_paid', paid_kopecks: 5001 },
      deposit_paid_kopecks: 5001,
      balance_due_kopecks: 5000,
    };
    const deposit = { id: 'a', provider: 'alfa_emulator', part: 'deposit', status: 'accepted' };
    const refused = { id: 'b', provider: 'alfa_test', part: 'balance', status: 'declined' };
    const start = async (part: 'balance' | 'deposit', id: string, amount: number, items: unknown[]) => {
      const op = firstValueFrom(api.payTest(order.id, 'token', 'success', id, part));
      http.expectOne(path).flush(part === 'balance' ? partial : order);
      const history = http.expectOne((r) => r.url === payments);
      expect(history.request.headers.get('Authorization')).toBe('Bearer token');
      history.flush({ provider: part === 'balance' ? 'alfa_test' : 'alfa_emulator', items });
      const post = http.expectOne({ method: 'POST', url: payments });
      expect(post.request.body).toEqual({ part, price_hash: 'price-hash', currency: 'RUB', amount_kopecks: amount });
      expect(post.request.headers.get('X-Idempotency-Key')).toBe(id);
      post.flush({ id, status: 'pending' });
      await op;
    };
    const read = async (id: string, attempt: object, state: object) => {
      const result = firstValueFrom(api.checkPayment(order.id, 'token'));
      http.expectOne(payments + '/' + id).flush({ id, ...attempt });
      http.expectOne(path).flush(state);
      return result;
    };
    sessionStorage.removeItem('sb-payment:sauna-web');
    try {
      await start('deposit', 'a', 5001, []);
      const pending = { status: 'pending', outcome: 'unknown', provider: 'alfa_emulator' };
      expect((await read('a', pending, order)).paymentUrl).toBeUndefined();
      const url = 'https://example.test/checkout';
      expect(await read('a', { ...pending, payment_url: url }, order)).toMatchObject({
        result: 'pending',
        paymentUrl: url,
      });
      expect(await read('a', deposit, partial)).toMatchObject({
        result: 'confirmed',
        order: { balanceDue: 5000, depositPaid: 5001, ticketToken: undefined },
      });
      await start('balance', 'b', 5000, [deposit]);
      expect(await read('b', refused, partial)).toMatchObject({ result: 'declined', order: { depositPaid: 5001 } });
      await start('balance', 'c', 5000, [refused, deposit]);
      const paid = { ...partial, balance_due_kopecks: 0, balance_paid_at: startsAt, ticket_url: '/ticket/new' };
      expect(await read('c', { status: 'accepted', part: 'balance' }, paid)).toMatchObject({
        result: 'confirmed',
        order: { ticketToken: 'new', balancePaidAt: startsAt },
      });
      const again = firstValueFrom(api.payTest(order.id, 'token', 'success', 'another', 'balance'));
      http.expectOne(path).flush(paid);
      await again;
      http.expectNone({ method: 'POST', url: payments });
    } finally {
      sessionStorage.removeItem('sb-payment:sauna-web');
    }
  });

  it('recovers a concurrent payment and treats a rejection separately from a refusal', async () => {
    const path = '/api/v1/orders/race';
    const order = { ...wireOrder, id: 'race', status: 'held', booking_source: 'web', expires_at: endsAt };
    const payments = path + '/payments';
    sessionStorage.removeItem('sb-payment:race');
    try {
      const op = firstValueFrom(api.payTest('race', 'token', 'decline', 'id'));
      http.expectOne(path).flush(order);
      http.expectOne((r) => r.url === payments).flush({ provider: 'mock', items: [] });
      const post = http.expectOne({ method: 'POST', url: payments });
      expect(post.request.body).toMatchObject({ part: 'full', outcome: 'declined' });
      post.flush({ error: { code: 'payment_in_progress' } }, { status: 409, statusText: 'conflict' });
      await expect(op).rejects.toMatchObject({ conflictKind: 'payment' });
      const check = firstValueFrom(api.checkPayment('race', 'token'));
      http
        .expectOne((r) => r.url === payments)
        .flush({
          provider: 'mock',
          items: [
            { id: 'old', status: 'declined' },
            { id: 'active', status: 'pending' },
          ],
        });
      http
        .expectOne(payments + '/active')
        .flush({
          id: 'active',
          provider: 'alfa_emulator',
          status: 'rejected',
          refund_target_kopecks: 250000,
          bank_refunded_kopecks: 0,
        });
      http.expectOne(path).flush({ ...order, status: 'expired' });
      expect(await check).toMatchObject({ result: 'rejected', refundTarget: 250000, bankRefunded: 0 });
    } finally {
      sessionStorage.removeItem('sb-payment:race');
    }
  });

  it('retains the child order including repeated ages and uses the server seat order', async () => {
    const selection = {
      kind: 'session' as const,
      departmentId: 'hall',
      banyaId: '1',
      date: '2026-12-17',
      start: '14:30',
      end: '16:00',
      sessionId: startsAt + '|' + endsAt,
      seats: ['B', 'A', 'C'],
    };
    const guests = { adults: 2, children: [12, 7, 7], guardianSeats: [2, 1, 2] };
    const resources = ['A', 'B', 'C'].map((label) => ({ label, id: label }));
    const op = firstValueFrom(api.quote(selection, guests));
    http.expectOne('/api/v1/departments/hall/resources').flush({ resources });
    const quote = http.expectOne('/api/v1/quotes');
    expect(quote.request.body).toMatchObject({
      guardian_seats: [2, 1, 2],
      guests: [
        { category: 'adult', count: 2 },
        { age: 12, count: 1 },
        { age: 7, count: 2 },
      ],
    });
    quote.flush({ ...wireOrder.quote, mode: 'session', resources });
    expect((await op).resourceLabels).toEqual(['A', 'B', 'C']);
    const auto = firstValueFrom(api.quote(selection, { ...guests, guardianSeats: undefined }));
    const req = http.expectOne('/api/v1/quotes');
    expect(req.request.body).not.toHaveProperty('guardian_seats');
    req.flush({ ...wireOrder.quote, mode: 'session', resources });
    await auto;
  });

  it('creates a visitor order without a guest credential, replaying the same request after 503', async () => {
    const store = TestBed.inject(CheckoutStore);
    store.visitor.start({ id: 'owner', token: 'visitor-only' }, '+79990000001');
    const buyer = { name: 'Другой покупатель', phone: '+79990000002' };
    const create = () => firstValueFrom(api.createHold(sauna, { adults: 2, children: [] }, buyer, 250000, 'key', store.visitor.token));
    try {
      const sent = create();
      const original = http.expectOne('/api/v1/cabinet/orders');
      original.flush({}, { status: 503, statusText: 'Unavailable' });
      await expect(sent).rejects.toMatchObject({ code: 'network' });
      const result = create();
      const replay = http.expectOne('/api/v1/cabinet/orders');
      expect(replay.request.body).toEqual(original.request.body);
      expect(replay.request.body.buyer).toEqual(buyer);
      expect(replay.request.headers.get('X-Idempotency-Key')).toBe('key');
      expect(replay.request.headers.get('Authorization')).toBe('Bearer visitor-only');
      replay.flush({ order: { ...wireOrder, id: 'owned', status: 'draft' } });
      const hold = http.expectOne('/api/v1/orders/owned/hold');
      expect(hold.request.headers.get('Authorization')).toBe('Bearer visitor-only');
      hold.flush({ order: { ...wireOrder, id: 'owned', status: 'held' } });
      await result;
      expect(store.isVisitorOrder('owned')).toBe(true);
      expect(store.guestAccess('owned')).toBeNull();
      http.expectNone('/api/v1/orders');
    } finally { store.visitor.clear(); }
  });

  it('checks payment history before replaying an interrupted visitor payment', async () => {
    const store = TestBed.inject(CheckoutStore);
    store.visitor.start({ id: 'me', token: 'visitor' }, '+79990000001');
    store.useVisitor('owned');
    const url = '/api/v1/orders/owned';
    sessionStorage.setItem('sb-payment:owned', JSON.stringify({ key: 'saved', body: {}, previousAttemptId: 'old' }));
    try {
      const checked = firstValueFrom(api.checkPayment('owned', 'visitor'));
      http.expectOne(r => r.method === 'GET' && r.url === url + '/payments')
        .flush({ items: [{ id: 'current', status: 'pending' }] });
      http.expectOne(url + '/payments/current').flush({ id: 'current', status: 'declined' });
      http.expectOne(url).flush({ ...wireOrder, id: 'owned', status: 'held' });
      expect((await checked).paymentId).toBe('current');
      http.expectNone(r => r.method === 'POST');
    } finally { store.visitor.clear(); }
  });

  it('recovers a lost payment response without extending the original reservation', async () => {
    const expires = '2026-12-17T09:40:00Z';
    const webOrder = { ...wireOrder, id: 'web-order', booking_source: 'web', status: 'held', expires_at: expires };
    const url = '/api/v1/orders/web-order';
    sessionStorage.removeItem('sb-payment:web-order');
    try {
      const sent = firstValueFrom(api.payTest('web-order', 'buyer-token', 'lost-decline', 'saved-key'));
      http.expectOne(url).flush(webOrder);
      http.expectOne(r=>r.url===url+'/payments').flush({provider:'mock',items:[]});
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
