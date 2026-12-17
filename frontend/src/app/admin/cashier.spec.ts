import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting, HttpTestingController } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { of, Subject, throwError } from 'rxjs';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AdminAuth } from '../core/admin-auth.service';
import { BookingApi } from '../core/api/booking-api';
import { Staff } from '../core/api/staff';
import { Order, Shift } from '../core/api/contract';
import { IncomingHold } from '../core/api/extended';
import { Page } from './cashier';

describe('Cashier screen', () => {
  let http: HttpTestingController;
  const base = '/api/v1/admin/';
  beforeEach(() => {
    sessionStorage.removeItem('sb-staff:operation');
    TestBed.configureTestingModule({
      imports: [Page],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: BookingApi, useValue: { clearCache() {}, getClosures: vi.fn() } },
        {
          provide: AdminAuth,
          useValue: {
            token: 'staff',
            ended: new Subject<void>(),
            session: () => ({ profile: { session_id: 's' } }),
            employee: () => ({ id: 'actor', role: 'cashier' }),
            can: (path: string) => path === 'cashier',
          },
        },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.removeItem('sb-staff:operation');
    http.verify();
  });
  const inbox = base + 'cashier/handoffs?limit=20&offset=0';
  const assigned: IncomingHold = {
    order_id: 'incoming',
    version: 3,
    shift_id: 'mine',
    bath_id: 1,
    department_id: 'hall',
    expires_at: '2026-01-01T00:05:00Z',
    amount_kopecks: 24000,
  };
  const accepted = {
    id: 'incoming',
    status: 'held',
    version: 4,
    amount_kopecks: 24000,
    department_id: 'hall',
    server_time: '2026-01-01T00:00:00Z',
    expires_at: assigned.expires_at,
    quote: {
      bath_id: 1,
      department_name: 'Зал',
      starts_at: '2026-01-02T00:00:00Z',
      ends_at: '2026-01-02T01:00:00Z',
      resources: [],
      guests: [],
    },
  };
  function refreshOwn(items: unknown[] = []) {
    http.expectOne(base + 'cashier/holds?limit=100&offset=0').flush({ items, limit: 100 });
    http.expectOne(base + 'cashier/shifts?bath_id=1&status=open&limit=100&offset=0').flush({ items: [], limit: 100 });
  }
  async function screen(incoming: IncomingHold[] = []) {
    const fixture = TestBed.createComponent(Page);
    fixture.detectChanges();
    http.expectOne(inbox).flush({ items: incoming, limit: 20 });
    http.expectOne(base + 'baths?limit=100&offset=0').flush({ items: [{ id: 1, name: 'Баня' }], limit: 100 });
    await fixture.whenStable();
    http.expectOne(base + 'baths/1/departments?limit=100&offset=0').flush({ items: [], limit: 100 });
    await fixture.whenStable();
    http.expectOne(base + 'cashier/shifts?bath_id=1&status=open&limit=100&offset=0').flush({
      items: [
        { id: 'other', actor_id: 'peer', bath_id: 1 },
        {
          id: 'mine',
          actor_id: 'actor',
          bath_id: 1,
          opened_at: '2026-01-01T00:00:00Z',
          count: 0,
          cash_kopecks: 0,
          card_kopecks: 0,
          opening_kopecks: 0,
          expected_kopecks: 0,
        },
      ],
      limit: 100,
    });
    http.expectOne(base + 'cashier/holds?limit=100&offset=0').flush({ items: [], limit: 100 });
    await fixture.whenStable();
    await Promise.resolve();
    await fixture.whenStable();
    return fixture;
  }
  it.each([
    ['cashier/holds', 'sales_closed', 409],
    ['cashier/holds', 'catalog_unavailable', 503],
    ['orders/payment-links', 'sync_pending', 409],
    ['orders/payment-links', 'catalog_unavailable', 503],
  ] as const)('keeps the buyer and refreshes availability after %s returns %s', async (path, code, status) => {
    const c = (await screen()).componentInstance;
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    const read = vi.spyOn(c, 'times').mockResolvedValue();
    c.name = 'Ирина';
    c.phone = '79000000000';
    c.submit(path, { buyer: { name: c.name } });
    http.expectOne({ method: 'POST', url: base + path }).flush({ error: { code } }, { status, statusText: code });
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    expect(read).toHaveBeenCalledOnce();
    expect(c.name).toBe('Ирина');
    expect(c.phone).toBe('79000000000');
    expect(c.error()).toMatch(/повторите/i);
    expect(c.pending).toBeUndefined();
    expect(c.order).toBeUndefined();
    expect(c.link).toBeUndefined();
  });
  it('never unlocks a counter seat under an overlapping closure or when closures cannot be checked', async () => {
    const c = (await screen()).componentInstance;
    c.dep = 'hall';
    c.day = '2099-12-19';
    c.config = { counter_resource_ids: ['a', 'b'] } as NonNullable<Page['config']>;
    const times = { starts_at: c.day + 'T09:00:00+05:00', ends_at: c.day + 'T11:00:00+05:00' };
    const closure = { ...times, bath_id: 1, mode: 'pause' as const, public_reason: 'Ремонт', department_id: 'hall', resource_id: 'a' };
    const get = vi.mocked(TestBed.inject(BookingApi).getClosures);
    get.mockReturnValueOnce(of([closure, { ...closure, department_id: '', resource_id: '' }]))
      .mockReturnValueOnce(of([closure, { ...closure, resource_id: '', starts_at: times.ends_at, ends_at: c.day + 'T12:00:00+05:00' }]))
      .mockReturnValueOnce(throwError(() => new Error('offline')));
    const read = async () => {
      const request = c.times();
      http.expectOne(r => r.url.startsWith('/api/v1/departments/hall/availability?')).flush({
        server_time: '2099-12-18T10:00:00Z',
        items: [{ ...times, resources: ['a','b'].map(id => ({ id, state: 'blocked' })) }],
      });
      http.expectOne(r => r.url.startsWith(base + 'departments/hall/occupancy?')).flush({ items: [], limit: 100 });
      await request;
      return c.slots[0].resources.map(r => r.state);
    };
    expect(await read()).toEqual(['blocked', 'blocked']);
    expect(get).toHaveBeenCalledWith('1', 'hall');
    expect(await read()).toEqual(['blocked', 'free']);
    expect(await read()).toEqual(['blocked', 'blocked']);
    expect(c.counterCheckFailed).toBe(true);
  });
  it('accepts the earliest hold only after confirmation, replays a lost reply and never takes payment', async () => {
    const f = await screen([{ ...assigned, order_id: 'later', expires_at: '2026-01-01T00:09:00Z' }, assigned]);
    const c = f.componentInstance;
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    expect(c.incoming[0]).toEqual(assigned);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    const url = base + 'cashier/holds/incoming/accept';
    c.accept(c.incoming[0]);
    http.expectNone(url);
    c.accept(c.incoming[0]);
    c.accept(c.incoming[0]);
    expect(confirm).toHaveBeenCalledTimes(2);
    const first = http.expectOne({ method: 'POST', url });
    expect(first.request.body).toEqual({ action: 'accept', version: 3, shift_id: 'mine' });
    first.error(new ProgressEvent('offline'));
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    c.retry();
    const retry = http.expectOne(url);
    expect(retry.request.headers.get('X-Idempotency-Key')).toBe(first.request.headers.get('X-Idempotency-Key'));
    retry.flush({ action: 'accept', version: 4, order_id: 'incoming' });
    await f.whenStable();
    http.expectOne(inbox).flush({ items: [] });
    http.expectOne(base + 'cashier/holds/incoming').flush(accepted);
    await f.whenStable();
    refreshOwn([accepted]);
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    expect(c.order?.status).toBe('held');
    expect(c.remaining).toBeGreaterThan(290);
    expect(c.incoming).toEqual([]);
    expect(c.pending).toBeUndefined();
    http.expectNone(base + 'cashier/holds/incoming/confirm');
  });
  it.each([404, 409])('refreshes both lists after a competing accept (%s)', async (status) => {
    const f = await screen([assigned]);
    const c = f.componentInstance;
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    c.accept(c.incoming[0]);
    http
      .expectOne(base + 'cashier/holds/incoming/accept')
      .flush({ error: { code: 'handoff_unavailable' } }, { status, statusText: 'Conflict' });
    await f.whenStable();
    http.expectOne(inbox).flush({ items: [] });
    refreshOwn([accepted]);
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    expect(c.incoming).toEqual([]);
    expect(c.holds[0].id).toBe('incoming');
    expect(c.pending).toBeUndefined();
    expect(c.error()).toContain('Назначение');
  });
  it('switches to the assigned bath and uses its shift when accepting from another bath', async () => {
    const f = await screen([{ ...assigned, bath_id: 2, shift_id: 'there' }]);
    const c = f.componentInstance;
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    c.accept(c.incoming[0]);
    const req = http.expectOne(base + 'cashier/holds/incoming/accept');
    expect(req.request.body.shift_id).toBe('there');
    expect(c.pending?.bath).toBe(2);
    req.flush({ action: 'accept', version: 4, order_id: 'incoming' });
    await f.whenStable();
    const other = { ...accepted, quote: { ...accepted.quote, bath_id: 2 } };
    http.expectOne(inbox).flush({ items: [] });
    http.expectOne(base + 'cashier/holds/incoming').flush(other);
    await f.whenStable();
    http.expectOne(base + 'baths/2/departments?limit=100&offset=0').flush({ items: [] });
    await f.whenStable();
    http
      .expectOne(base + 'cashier/shifts?bath_id=2&status=open&limit=100&offset=0')
      .flush({ items: [{ id: 'there', actor_id: 'actor', bath_id: 2, opened_at: other.server_time }] });
    http.expectOne(base + 'cashier/holds?limit=100&offset=0').flush({ items: [other] });
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    expect(c.bath).toBe(2);
    expect(c.shift?.id).toBe('there');
    expect(c.order?.id).toBe('incoming');
  });
  it.each([403, 404])('clears a previous card if a different hold returns %i', async (status) => {
    const f = await screen();
    const c = f.componentInstance;
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    c.order = { ...accepted, buyer: { name: 'Ирина' } } as unknown as Order;
    c.holds = [{ ...accepted, id: 'another' } as unknown as Order];
    expect(c.contacts).toBe('Ирина');
    c.restore('another');
    expect(c.order).toBeUndefined();
    http.expectOne(base + 'cashier/holds/another').flush({}, { status, statusText: 'Denied' });
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    expect(c.contacts).toBe('');
    expect(c.holds).toEqual([]);
    expect(c.error()).toContain('недоступно');
  });
  it('keeps only own holds in the current bath and requests contacts on demand', async () => {
    const f = await screen();
    const c = f.componentInstance;
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    const refresh = c.loadHolds();
    const mine = { ...accepted, staff_actor_id: 'actor', buyer: {}, booking_source: 'cashier' };
    http.expectOne(base + 'cashier/holds?limit=100&offset=0').flush({ items: [
      mine, { ...mine, id: 'peer', staff_actor_id: 'other' },
      { ...mine, id: 'outside', quote: { ...mine.quote, bath_id: 2 } },
    ] });
    await refresh;
    expect(c.holds.map((o) => o.id)).toEqual(['incoming']);
    http.expectNone(base + 'cashier/holds/incoming');
    c.restore('incoming');
    http.expectOne(base + 'cashier/holds/incoming').flush({ ...mine, buyer: { name: 'Ирина', phone: '+79000000043' } });
    await vi.waitFor(() => expect(c.contacts).toContain('Ирина'));
    c.bath = 2;
    expect(c.order).toBeUndefined();
    expect(c.contacts).toBe('');
  });
  it('refreshes on tab return even with unsaved buyer input and removes a transferred card', async () => {
    const f = await screen();
    const c = f.componentInstance;
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    c.name = 'Тест';
    c.dirty = true;
    c.order = accepted as unknown as Order;
    document.dispatchEvent(new Event('visibilitychange'));
    http.expectOne(inbox).flush({ items: [assigned] });
    refreshOwn();
    await f.whenStable();
    http.expectOne(base + 'cashier/holds/incoming').flush({}, { status: 404, statusText: 'Not Found' });
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    expect(c.order).toBeUndefined();
    expect(c.incoming).toHaveLength(1);
    expect(c.name).toBe('Тест');
  });
  it('drops the old hold and the pending create receipt on hold_transferred', async () => {
    const f = await screen();
    const c = f.componentInstance;
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    c.order = accepted as unknown as Order;
    c.submit('cashier/holds', { hold_minutes: 10 });
    const url = base + 'cashier/holds';
    http.expectOne(url).error(new ProgressEvent('offline'));
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    c.retry();
    http.expectOne(url).flush({ error: { code: 'hold_transferred' } }, { status: 409, statusText: 'Conflict' });
    await f.whenStable();
    http.expectOne(inbox).flush({ items: [] });
    http.expectOne(url + '?limit=100&offset=0').flush({ items: [] });
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    c.retry();
    expect(c.pending).toBeUndefined();
    expect(c.order).toBeUndefined();
    expect(c.error()).toContain('другому кассиру');
    http.expectNone(url);
  });
  it('prices children only with a child tariff and counts every guest towards capacity', async () => {
    const c = (await screen()).componentInstance;
    c.walk = {
      active: true,
      occupied: 0,
      available: 4,
      test_mode: true,
      policy: { capacity: 4, version: 1, enabled: true, duration_minutes: 60, unit_kopecks: 10000 },
    };
    c.guests = [2, 7, 8, 18].map((age) => ({ age, count: 1 }));
    expect(c.walkTotal).toBe(40000);
    c.walk.policy.child_kopecks = 4000;
    expect(c.walkTotal).toBe(24000);
    c.walk.policy.child_kopecks = 0;
    expect(c.walkTotal).toBe(20000);
    expect(c.validGroup).toBe(true);
    c.walk.policy.full_from_age = 10;
    c.walk.policy.child_from_age = 5;
    c.walk.policy.max_minors_per_adult = 2;
    expect(c.walkTotal).toBe(10000);
    expect(c.validGroup).toBe(false);
    c.walk.policy.max_minors_per_adult = 0;
    expect(c.validGroup).toBe(true);
    c.walk.available = 3;
    expect(c.validGroup).toBe(false);
    c.guests.pop();
    expect(c.validGroup).toBe(false);
  });
  it('pays a known booking at its quoted amount with the original id and shift', async () => {
    const f = await screen(),
      c = f.componentInstance;
    c.bookingNumber = 'known';
    c.findBooking();
    const path = base + 'orders/known/checkout';
    http.expectOne({ method: 'GET', url: path }).flush({
      version: 4,
      quote: {
        bath_id: 1,
        resources: [],
        starts_at: new Date(Date.now() + 3600000).toISOString(),
        ends_at: new Date(Date.now() + 7200000).toISOString(),
        amount_kopecks: 12500,
      },
    });
    await f.whenStable();
    c.tender = 'card';
    c.payBooking();
    c.payBooking();
    const req = http.expectOne({ method: 'POST', url: path });
    expect(req.request.body).toEqual({
      version: 4,
      test_tender: 'card',
      shift_id: 'mine',
      expected_amount_kopecks: 12500,
    });
    const key = req.request.headers.get('X-Idempotency-Key');
    expect(key).toBeTruthy();
    req.error(new ProgressEvent('offline'));
    await f.whenStable();
    c.retry();
    const again = http.expectOne(path);
    expect(again.request.headers.get('X-Idempotency-Key')).toBe(key);
    again.flush({}, { status: 404, statusText: 'Not Found' });
    await f.whenStable();
    expect(c.error()).toContain('номер, баню и статус');
    expect(c.checkout).toBeUndefined();
  });
  it('shows only own shift, locks a double click and never changes the shift of a retry', async () => {
    const f = await screen(),
      c = f.componentInstance;
    expect(c.shift?.id).toBe('mine');
    expect(f.nativeElement.textContent).toContain('Сверить и закрыть');
    const held = {
      id: 'h',
      version: 4,
      amount_kopecks: 10000,
      status: 'held',
      server_time: '2026-01-01T00:00:00Z',
      expires_at: '2026-01-01T00:10:00Z',
      quote: {
        bath_id: 1,
        department_name: 'Зал',
        starts_at: '2026-01-02T00:00:00Z',
        ends_at: '2026-01-02T01:00:00Z',
        resources: [],
        guests: [],
      },
    } as unknown as Order;
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    c.order = held;
    c.finish(held, false);
    c.finish(held, false);
    const request = http.expectOne(base + 'cashier/holds/h/confirm');
    expect(request.request.body).toEqual({
      shift_id: 'mine',
      version: 4,
      expected_amount_kopecks: 10000,
      test_tender: 'cash',
    });
    const key = request.request.headers.get('X-Idempotency-Key');
    expect(key).toMatch(/^[\da-f-]{14}4[\da-f-]+$/);
    request.error(new ProgressEvent('error'));
    await f.whenStable();
    http.expectOne(base + 'cashier/holds/h').flush(held);
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    await f.whenStable();
    c.shift = { ...c.shift, id: 'another' } as Shift;
    c.tender = 'card';
    c.retry();
    const retry = http.expectOne(base + 'cashier/holds/h/confirm');
    expect(retry.request.body).toEqual(request.request.body);
    expect(retry.request.headers.get('X-Idempotency-Key')).toBe(key);
    retry.flush({ error: { code: 'bad_request' } }, { status: 400, statusText: 'invalid' });
    await f.whenStable();
    http.expectOne(base + 'cashier/holds/h').flush(held);
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    await f.whenStable();
    c.finish(held, true);
    const release = http.expectOne(base + 'cashier/holds/h/release');
    expect(release.request.body).toEqual({ version: 4 });
    release.flush({ ...held, status: 'released' });
    await f.whenStable();
    http.expectOne(base + 'cashier/holds?limit=100&offset=0').flush({ items: [], limit: 100 });
    await f.whenStable();
  });
  it('recovers the original walk-in receipt after reload with Catalog down and a 503 retry', async () => {
    const path = 'walkins/info/sales';
    const op = {
      path, key: 'original-key', actor: 'actor', bath: 1,
      body: { shift_id: 'mine', version: 1, guests: [{ age: 30, count: 1 }], test_tender: 'cash', expected_amount_kopecks: 10000 },
    };
    sessionStorage.setItem('sb-staff:operation', JSON.stringify(op));
    const f = TestBed.createComponent(Page);
    const page = f.componentInstance;
    f.detectChanges();
    http.expectOne(inbox).flush({ items: [], limit: 20 });
    http.expectOne(base + 'baths?limit=100&offset=0').flush({}, { status: 503, statusText: 'Unavailable' });
    await vi.waitFor(() => expect(page.busy()).toBe(false));
    expect(page.canRetry).toBe(true);
    page.retry();
    const first = http.expectOne(base + path);
    first.flush({}, { status: 503, statusText: 'Unavailable' });
    await vi.waitFor(() => expect(page.busy()).toBe(false));
    page.submit(path, { shift_id: 'wrong' });
    http.expectNone(base + path);
    page.retry();
    const replay = http.expectOne(base + path);
    for (const req of [first.request, replay.request]) {
      expect(req.headers.get('X-Idempotency-Key')).toBe(op.key);
      expect(req.headers.get('Authorization')).toBe('Bearer staff');
      expect(req.body).toEqual(op.body);
    }
    replay.flush({ ...accepted, status: 'confirmed', id: 'walk-in', ticket_url: '/tickets/one', shift_id: 'mine' });
    await f.whenStable();
    http.expectOne(base + 'cashier/shifts/mine').flush({
      id: 'mine', count: 1, opened_at: accepted.server_time,
      opening_kopecks: 0, cash_kopecks: 10000, card_kopecks: 0, expected_kopecks: 10000,
    });
    await f.whenStable();
    http.expectOne(base + 'cashier/holds?limit=100&offset=0').flush({ items: [], limit: 100 });
    await f.whenStable();
    expect(page.ticketToken).toBe('one');
    expect(page.shift?.count).toBe(1);
    expect(sessionStorage.getItem('sb-staff:operation')).toBeNull();
  });
  it('never sends a public ticket token to verification', async () => {
    const f = await screen();
    f.componentInstance.verify('https://localhost/ticket/bearer');
    await f.whenStable();
    http.expectNone(base + 'tickets/verify');
    expect(f.componentInstance.error()).toContain('Билет недоступен');
  });
  it('retries an uncertain write with the original key but allocates another for changed input', async () => {
    const service = TestBed.inject(Staff);
    const post = (n: number) => service.send('cashier/shifts', { bath_id: 1, opening_kopecks: n });
    const first = post(0),
      req = http.expectOne(base + 'cashier/shifts');
    req.error(new ProgressEvent('error'));
    await expect(first).rejects.toHaveProperty('uncertain', true);
    const second = post(0),
      again = http.expectOne(base + 'cashier/shifts');
    expect(again.request.headers.get('X-Idempotency-Key')).toBe(req.request.headers.get('X-Idempotency-Key'));
    again.error(new ProgressEvent('error'));
    await expect(second).rejects.toHaveProperty('uncertain', true);
    const changed = post(100),
      different = http.expectOne(base + 'cashier/shifts');
    expect(different.request.headers.get('X-Idempotency-Key')).not.toBe(req.request.headers.get('X-Idempotency-Key'));
    different.flush({});
    await changed;
  });
});
