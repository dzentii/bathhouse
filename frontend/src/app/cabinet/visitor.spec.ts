import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VisitorAction, VisitorApi, passwordValid, phoneNumber } from './visitor-api';
import { VisitorCode } from './code';
import { CheckoutStore } from '../core/checkout.store';
import { buyerData, RepeatOrder } from './repeat';
import { HistoryPage } from './history';

describe('Visitor cabinet', () => {
  let http: HttpTestingController;
  let api: VisitorApi;
  const phone = '+79990000001';
  const id = '7d1e0759-866e-43df-ae12-b3a31931a953';
  const session = { id, token: 'visitor-only', recovery_key: 'backup-only' };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        VisitorAction,
      ],
    });
    http = TestBed.inject(HttpTestingController);
    api = TestBed.inject(VisitorApi);
  });
  afterEach(() => {
    api.state.clear();
    vi.useRealTimers();
    http.verify();
  });

  it('normalizes both local phone prefixes before sending requests', () => {
    expect(phoneNumber('8 (999) 000-00-01')).toBe(phone);
    expect(phoneNumber('+7 999 000 00 01')).toBe(phone);
    expect(phoneNumber('+375291234567')).toBe('+375291234567');
  });

  it('counts password bytes in UTF-8', () => {
    expect(passwordValid('я'.repeat(5))).toBe(false);
    expect(passwordValid('я'.repeat(6))).toBe(true);
    expect(passwordValid('я'.repeat(36))).toBe(true);
    expect(passwordValid('я'.repeat(37))).toBe(false);
  });

  it('keeps secrets out of persistent storage and drops checkout state on a remote logout', () => {
    const store = TestBed.inject(CheckoutStore);
    api.state.start(session, phone);
    store.saveAccess('guest', 'guest-only');
    store.useVisitor(id);
    expect(store.access(id)).toBe(session.token);
    expect(store.guestAccess(id)).toBeNull();
    expect(store.access('guest')).toBe('guest-only');
    expect(JSON.stringify(localStorage)).not.toMatch(/guest-only|visitor-only|backup-only/);
    expect(JSON.stringify(sessionStorage)).not.toContain('backup-only');
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'sb-visitor-changed', newValue: 'changed' }),
    );
    expect(api.state.token).toBe('');
    expect(store.access(id)).toBeNull();
    expect(store.access('guest')).toBeNull();
  });

  it('replays a lost request with its frozen body, key and bearer, expiring after three minutes', async () => {
    vi.useFakeTimers();
    api.state.start(session, phone);
    const action = TestBed.inject(VisitorAction);
    const body = { name: 'Мария' };
    const path = '/api/v1/visitor/profile';
    const sent = action.send('visitor/profile', body, vi.fn());
    const req = http.expectOne(path);
    expect(req.request.headers.get('Authorization')).toBe('Bearer visitor-only');
    const key = req.request.headers.get('X-Idempotency-Key');
    expect(key).toMatch(/^[a-f\d]{8}-(?:[a-f\d]{4}-)4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
    req.error(new ProgressEvent('error'));
    await sent;
    body.name = 'Другое имя';
    const retry = action.pending()!();
    const replay = http.expectOne(path);
    expect(replay.request.headers.get('X-Idempotency-Key')).toBe(key);
    expect(replay.request.headers.get('Authorization')).toBe('Bearer visitor-only');
    expect(replay.request.body).toEqual({ name: 'Мария' });
    replay.flush({}, { status: 503, statusText: 'Unavailable', headers: { 'Retry-After': '4' } });
    await retry;
    expect(action.waiting()).toBe(4);
    vi.advanceTimersByTime(180001);
    await action.pending()!();
    http.expectNone(path);
    expect(action.pending()).toBeNull();
  });

  it('scopes proof to the order and purpose, preserves leading zeroes, and expires proof', async () => {
    vi.useFakeTimers();
    api.state.start(session, phone);
    const f = TestBed.createComponent(VisitorCode);
    f.componentRef.setInput('phone', phone);
    f.componentRef.setInput('purpose', 'claim');
    f.componentRef.setInput('orderId', '10000001');
    const code = f.componentInstance;
    const sent = code.send();
    const req = http.expectOne('/api/v1/visitor/codes');
    expect(req.request.headers.get('Authorization')).toBe('Bearer visitor-only');
    expect(req.request.body).toEqual({ phone, purpose: 'claim', order_id: '10000001' });
    req.flush({ challenge_id: id });
    await sent;
    expect(code.wait()).toBe(60);
    code.code = '001234';
    const verify = code.verify();
    const checked = http.expectOne('/api/v1/visitor/verify');
    expect(checked.request.body).toEqual({ challenge_id: id, code: '001234' });
    expect(checked.request.headers.has('Authorization')).toBe(false);
    checked.flush({ proof: 'verified' });
    await verify;
    expect(code.proof()).toBe('verified');
    f.componentRef.setInput('orderId', 'another');
    expect(code.proof()).toBe('');
    f.componentRef.setInput('orderId', '10000001');
    vi.advanceTimersByTime(180000);
    expect(code.proof()).toBe('');
    expect(code.wait()).toBe(0);
    const resend = code.send();
    const next = http.expectOne('/api/v1/visitor/codes');
    expect(next.request.headers.get('X-Idempotency-Key')).not.toBe(
      req.request.headers.get('X-Idempotency-Key'),
    );
    next.flush({ challenge_id: 'new' });
    await resend;
  });

  it('distinguishes a failed proof from an expired session', async () => {
    api.state.start(session, phone);
    const request = api.request('visitor/phone', 'POST', {}, 'key');
    http.expectOne('/api/v1/visitor/phone').flush({}, { status: 401, statusText: 'Unauthorized' });
    await Promise.resolve();
    http.expectOne('/api/v1/visitor/me').flush({
      id,
      name: '',
      phone,
      sessions: [
        { id: 'active', current: true, expires_at: new Date(Date.now() + 3600000).toISOString() },
      ],
    });
    await expect(request).rejects.toMatchObject({ status: 401 });
    expect(api.state.token).toBe(session.token);
    const expired = api.me();
    http.expectOne('/api/v1/visitor/me').flush({}, { status: 401, statusText: 'Unauthorized' });
    await expect(expired).rejects.toMatchObject({ status: 401 });
    expect(api.state.current()).toBeNull();
  });

  it('accepts optional buyer mail and rejects a malformed address', () => {
    expect(buyerData('Иван', phone, ' ')).toEqual({ name: 'Иван', phone });
    expect(buyerData('Иван', phone, ' guest+visit@example.test ')?.email).toBe('guest+visit@example.test');
    expect(buyerData('Иван', phone, 'a..b@example.test')).toBeFalsy();
    expect(buyerData('Иван', phone, 'a@')).toBeFalsy();
  });

  it('requests a copy from the tickets tab without sending an address', async () => {
    api.state.start(session, phone);
    const f = TestBed.createComponent(HistoryPage);
    const history = f.componentInstance;
    http.expectOne('/api/v1/cabinet/orders?limit=25&offset=0').flush({ items: [], has_more: false });
    await f.whenStable();
    const load = history.load(0, 'tickets');
    const row = {
      order_id: id, status: 'confirmed', version: 1, booking_source: 'web', can_email_ticket: true, at: '2027-01-01T04:05:00Z',
      starts_at: '2027-01-02T05:00:00Z', ends_at: '2027-01-02T06:00:00Z', actions: ['ticket'],
      ticket_url: '/api/v1/tickets/test', amount_kopecks: 70000, kind: 'order',
    };
    http.expectOne('/api/v1/cabinet/tickets?limit=25&offset=0').flush({ items: [row], has_more: false });
    await load;
    f.detectChanges();
    expect(f.nativeElement.textContent).toContain('Отправить билет на почту ещё раз');
    const pending = history.resend(history.page()!.items[0]);
    const req = http.expectOne('/api/v1/cabinet/orders/' + id + '/mail');
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({});
    req.flush({ queued: true }, { status: 202, statusText: 'Accepted' });
    await pending;
    expect(history.notice()).toContain('очередь');
  });

  it('keeps pass dates together after attachment and opens only the next available ticket', async () => {
    api.state.start(session, phone);
    const f = TestBed.createComponent(HistoryPage);
    const history = f.componentInstance;
    const url = '/api/v1/cabinet/orders?limit=25&offset=0';
    http.expectOne(url).flush({ items: [], has_more: false });
    await f.whenStable();
    const added = history.added('10000001');
    const row = {
      order_id: id, pass_id: id, pass_name: 'Декабрь', pass_price_kopecks: 150000,
      pass_seat: '12', status: 'confirmed', version: 1, booking_source: 'cashier',
      starts_at: '2026-12-24T05:00:00Z', ends_at: '2026-12-24T06:00:00Z', actions: [],
    };
    http.expectOne(url + '&order_id=' + '10000001').flush({ items: [row], has_more: false });
    await f.whenStable();
    const items = ['visited', 'returned', 'upcoming'].map((state, index) => ({
      ...row, order_id: id + index, pass_state: state, actions: index === 2 ? ['ticket'] : [],
    }));
    http.expectOne('/api/v1/cabinet/orders?limit=5&offset=0&passes=true')
      .flush({ items, has_more: true });
    await added;
    f.detectChanges();
    expect(history.passes()).toHaveLength(1);
    expect(history.passes()[0].remaining).toBe(1);
    expect(history.passes()[0].next?.order_id).toBe(id + '2');
    expect(f.nativeElement.querySelectorAll('.session button')).toHaveLength(1);
    expect(f.nativeElement.textContent).toContain('Возврат оформлен');
    expect(f.nativeElement.textContent).toContain('Посещение завершено');
    const more = history.load(5);
    http.expectOne('/api/v1/cabinet/orders?limit=5&offset=5&passes=true')
      .flush({ items: [], has_more: false });
    await more;
    expect(history.passes()).toHaveLength(0);
  });

  it('resets filters to the first page and refuses actions on a stale order', async () => {
    api.state.start(session, phone);
    const f = TestBed.createComponent(HistoryPage);
    const history = f.componentInstance;
    const url = '/api/v1/cabinet/orders?limit=25&offset=0';
    http.expectOne(url).flush({ items: [], has_more: true });
    await f.whenStable();
    const next = history.load(25);
    http.expectOne(url.slice(0, -1) + '25').flush({ items: [], has_more: false });
    await next;
    history.department = 'room';
    history.filter();
    expect(history.offset).toBe(0);
    const list = history.load();
    const row = {
      order_id: id,
      status: 'held',
      version: 3,
      booking_source: 'web',
      actions: ['release'],
    };
    http.expectOne(url + '&department_id=room').flush({ items: [row], has_more: false });
    await list;
    const action = history.act(history.page()!.items[0], 'release');
    http
      .expectOne('/api/v1/cabinet/orders?order_id=' + id + '&limit=1&offset=0')
      .flush({ items: [{ ...row, version: 4, actions: [] }], has_more: false });
    await f.whenStable();
    http.expectOne(url + '&department_id=room').flush({ items: [], has_more: false });
    await action;
    http.expectNone((req) => req.method === 'POST');
    expect(history.page()?.items).toHaveLength(0);
  });
  it('displays the public department name without sending a visitor credential', async () => {
    api.state.start(session, phone);
    const f = TestBed.createComponent(HistoryPage);
    const history = f.componentInstance;
    http.expectOne('/api/v1/cabinet/orders?limit=25&offset=0').flush({
      items: [1, 2].map((n) => ({
        order_id: String(n),
        department_id: 'a:b',
        actions: [],
        kind: 'order',
        amount_kopecks: 45000,
        starts_at: '2026-12-18T18:45:00Z',
        ends_at: '2026-12-18T19:15:00Z',
        at: '2026-12-18T15:00:00Z',
      })),
      has_more: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const room = http.expectOne('/api/v1/departments/a%3Ab');
    expect(room.request.headers.has('Authorization')).toBe(false);
    room.flush({ name: 'Большой зал' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(history.rooms()['a:b']).toBe('Большой зал');
    expect(history.sameDay('2026-12-18T18:45:00Z', '2026-12-18T19:15:00Z')).toBe(false);
  });

  it('keeps the overnight interval and uses seat IDs only in the repeat request', async () => {
    api.state.start(session, phone);
    const f = TestBed.createComponent(RepeatOrder);
    for (const [key, value] of Object.entries({
      id,
      department: 'room',
      originalStart: '2026-12-18T18:45:00Z',
      originalEnd: '2026-12-18T19:15:00Z',
    }))
      f.componentRef.setInput(key, value);
    f.detectChanges();
    const repeat = f.componentInstance;
    http
      .expectOne('/api/v1/departments/room/resources')
      .flush({ resources: [{ id: 'seat:3', label: '3' }] });
    expect(repeat.start.endsWith('T23:45')).toBe(true);
    expect(repeat.end.endsWith('T00:15')).toBe(true);
    expect(repeat.end > repeat.start).toBe(true);
    repeat.toggle('seat:3');
    const response = repeat.calculate();
    const req = http.expectOne('/api/v1/cabinet/orders/' + id + '/repeat-quote');
    expect(req.request.body.resource_ids).toEqual(['seat:3']);
    req.flush({}, { status: 409, statusText: 'Conflict' });
    await response;
    expect(repeat.result()).toBeNull();
    repeat.toggle('seat:3');
    expect(repeat.selected).toEqual([]);
  });
});
