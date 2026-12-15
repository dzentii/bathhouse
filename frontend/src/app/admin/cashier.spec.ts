import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting, HttpTestingController } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { Subject } from 'rxjs';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AdminAuth } from '../core/admin-auth.service';
import { BookingApi } from '../core/api/booking-api';
import { Staff } from '../core/api/staff';
import { Order, Shift } from '../core/api/contract';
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
        { provide: BookingApi, useValue: { clearCache() {} } },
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
    sessionStorage.removeItem('sb-staff:operation');
    http.verify();
  });
  async function screen() {
    const fixture = TestBed.createComponent(Page);
    fixture.detectChanges();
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
    c.walk.policy.full_from_age=10;
    c.walk.policy.child_from_age=5;
    c.walk.policy.max_minors_per_adult=2;
    expect(c.walkTotal).toBe(10000);
    expect(c.validGroup).toBe(false);
    c.walk.policy.max_minors_per_adult=0;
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
