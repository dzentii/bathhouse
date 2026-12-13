import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN_ORDER_PAGE_SIZE } from '../models';
import { addDays, todayEkb } from '../format';
import { HttpBookingApi } from './http-booking-api';

describe('HttpBookingApi', () => {
  let api: HttpBookingApi;
  let http: HttpTestingController;
  const department = '/api/v1/departments/sauna';

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting(), HttpBookingApi],
    });
    api = TestBed.inject(HttpBookingApi);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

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
      selection: { kind: 'sauna', start: '17:30', end: '19:00', hours: 1.5 },
    });
  });

  it('asks the server for exact availability for a selected duration', async () => {
    const result = firstValueFrom(api.getSaunaDay('sauna', '2026-12-13', 1.5));
    http.expectOne(department + '/booking-config').flush({
      min_duration_minutes: 60,
      duration_step_minutes: 30,
      schedule: { exceptions: { '2026-12-13': [{ start: '17:30', end: '19:00' }] }, week: {} },
    });
    const request = http.expectOne((r) => r.url === department + '/availability');
    expect(request.request.params.get('duration_minutes')).toBe('90');
    request.flush({ items: [
      { starts_at: '2026-12-13T12:30:00Z', ends_at: '2026-12-13T14:00:00Z', resources: [{ state: 'free' }] },
      { starts_at: '2026-12-13T13:00:00Z', ends_at: '2026-12-13T14:30:00Z', resources: [{ state: 'blocked' }] },
    ] });

    expect(await result).toEqual({ duration: 1.5, durations: [1, 1.5], slots: [
      { start: '17:30', end: '19:00', free: true },
      { start: '18:00', end: '19:30', free: false },
    ] });
  });

  it('reads past the first 31 calendar days when the next month is open', async () => {
    const today = todayEkb();
    const result = firstValueFrom(api.getSaleDates('sauna'));
    http.expectOne(department).flush({ id: 'sauna', mode: 'sauna' });
    const calendar = department + '/availability-calendar';
    http.expectOne((r) => r.url === calendar && r.params.get('from') === today && r.params.get('to') === addDays(today, 30))
      .flush({ items: [{ date: addDays(today, 30), status: 'available' }] });
    http.expectOne((r) => r.url === calendar && r.params.get('from') === addDays(today, 31))
      .flush({ items: [{ date: addDays(today, 31), status: 'closed' }, { date: addDays(today, 32), status: 'out_of_sale' }] });
    expect(await result).toEqual([
      { date: addDays(today, 30), hasSessions: true },
      { date: addDays(today, 31), hasSessions: false },
    ]);
  });

  it('releases the selected seats and session with one idempotent API request', async () => {
    const from = '2026-12-13T12:30:00Z';
    const until = '2026-12-13T13:30:00Z';
    const result = firstValueFrom(api.adminSetBlock('staff-token', 'hall', '2026-12-13', from + '|' + until, ['7'], false, '', 'operation-key'));
    http.expectOne('/api/v1/departments/hall/resources').flush({ resources: [{ id: 'seat-7', label: '7' }, { id: 'seat-8', label: '8' }] });
    const request = http.expectOne({ method: 'POST', url: '/api/v1/admin/resource-blocks/release' });
    expect(request.request.headers.get('X-Idempotency-Key')).toBe('operation-key');
    expect(request.request.body).toEqual({ department_id: 'hall', resource_ids: ['seat-7'], starts_at: from, ends_at: until });
    request.flush({ released_blocks: 2 });
    await result;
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
    const result = firstValueFrom(api.createStaffBooking('staff', selection, guests, buyer, 'phone', 120000, 'staff-key'));
    http.expectOne('/api/v1/departments/hall/resources').flush({ resources: [{ id: 'seat-7', label: '7' }] });
    const request = http.expectOne({ method: 'POST', url: '/api/v1/admin/orders/staff-bookings' });
    expect(request.request.headers.get('X-Idempotency-Key')).toBe('staff-key');
    expect(request.request.body).toMatchObject({
      channel: 'phone', expected_amount_kopecks: 120000,
      selection: { starts_at: starts, ends_at: ends, resource_ids: ['seat-7'] },
    });
    request.flush({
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
});
