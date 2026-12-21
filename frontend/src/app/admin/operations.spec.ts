import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { of } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminAuth, allowed } from '../core/admin-auth.service';
import { BookingApi } from '../core/api/booking-api';
import { HttpBookingApi } from '../core/api/http-booking-api';
import type { OperationCounts } from '../core/api/contract';
import { Staff, StaffError } from '../core/api/staff';
import { ADMIN_ORDER_PAGE_SIZE } from '../core/models';
import { AdminOrdersPage } from './orders/orders';
import { Page } from './operations';

const numbers = { bath_id: 3, balance_due: 5, balance_overdue: 2 };
const overdue = 'Начало посещения наступило, есть остаток';
const balances = 'a[href*="issue=balance_overdue"]';

async function summary(items: Partial<OperationCounts>[] = [numbers]) {
  const api = {
    all: vi.fn().mockResolvedValue([
      { id: 3, name: 'Баня' },
      { id: 8, name: 'Другая баня' },
    ]),
    get: vi.fn().mockResolvedValue({ items }),
    catalog: () => of([]),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([
        { path: 'admin/operations', component: Page },
        { path: 'admin/orders', component: AdminOrdersPage },
      ]),
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: BookingApi, useClass: HttpBookingApi },
      { provide: Staff, useValue: api },
      {
        provide: AdminAuth,
        useValue: {
          token: 'staff',
          can: (path: string) => allowed('admin', path, false),
          employee: () => ({ role: 'admin', bath_ids: [3] }),
        },
      },
    ],
  });
  const harness = await RouterTestingHarness.create();
  const page = await harness.navigateByUrl('/admin/operations', Page);
  const idle = async () => {
    await vi.waitFor(() => expect(page.busy()).toBe(false));
    harness.detectChanges();
  };
  await idle();
  return { page, harness, api, idle, el: harness.routeNativeElement! };
}

describe('Sauna balances in the operations summary', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.removeItem('sb-staff:bath');
  });

  it('limits the summary to owners and administrators', () => {
    for (const role of ['owner', 'admin'] as const) expect(allowed(role, 'operations', false)).toBe(true);
    for (const role of ['manager', 'cashier', 'controller', 'accountant'] as const)
      expect(allowed(role, 'operations', true)).toBe(false);
  });

  it('shows the server subset separately and follows it with the original bath and no date range', async () => {
    const { el, harness } = await summary([numbers, { bath_id: 8, balance_due: 77, balance_overdue: 70 }]);
    expect(el.querySelectorAll('section')).toHaveLength(1);
    expect(el.querySelector('a[href*="issue=balance_due"] strong')?.textContent).toBe('5');
    const link = el.querySelector<HTMLAnchorElement>(balances)!;
    expect(link.textContent).toContain(overdue);
    expect(link.querySelector('strong')?.textContent).toBe('2');
    const orders = await harness.navigateByUrl(link.getAttribute('href')!, AdminOrdersPage);
    const http = TestBed.inject(HttpTestingController);
    for (const offset of [0, ADMIN_ORDER_PAGE_SIZE]) {
      if (offset) {
        orders.goPage(1);
        harness.detectChanges();
      }
      const req = http.expectOne({ method: 'POST', url: '/api/v1/admin/orders/search' });
      expect(req.request.headers.get('Authorization')).toBe('Bearer staff');
      expect(JSON.parse(req.request.serializeBody() as string)).toEqual({
        issue: 'balance_overdue',
        bath_id: 3,
        limit: ADMIN_ORDER_PAGE_SIZE + 1,
        offset,
      });
      req.flush({ items: [] });
      await harness.fixture.whenStable();
    }
    http.verify();
    expect(orders.advanced().issue).toBe('balance_overdue');
    expect(orders.page()).toBe(2);
    expect(TestBed.inject(Router).url).toContain('bath_id=3');
  });

  it('carries list dates and scope through the order link without customer data', async () => {
    const { harness } = await summary();
    const orders = await harness.navigateByUrl(
      '/admin/orders?bath_id=3&department_id=hall&from=2026-12-15&to=2026-12-18',
      AdminOrdersPage,
    );
    orders.searchText = '+79991234567';
    expect(orders.cardParams()).toEqual({
      bath_id: '3', department_id: 'hall', from: '2026-12-15', to: '2026-12-18', issue: undefined,
    });
    const http = TestBed.inject(HttpTestingController);
    http.match(() => true).forEach(req => req.flush({ items: [] }));
  });

  it('distinguishes an omitted field from zero and refreshes on return', async () => {
    const { api, el, idle } = await summary([{ bath_id: 3 }]);
    expect(el.textContent).not.toContain(overdue);
    expect(el.querySelector('a[href*="issue=balance_due"] strong')?.textContent).toBe('—');
    api.get
      .mockResolvedValueOnce({ items: [{ ...numbers, balance_overdue: 0 }] })
      .mockResolvedValueOnce({ items: [numbers] });
    window.dispatchEvent(new Event('focus'));
    await idle();
    expect(el.querySelector(balances + ' strong')?.textContent).toBe('0');
    document.dispatchEvent(new Event('visibilitychange'));
    await idle();
    expect(el.querySelector(balances + ' strong')?.textContent).toBe('2');
  });

  it('shows a calm all clear state when every attention count is zero', async () => {
    const { el } = await summary([
      {
        bath_id: 3,
        balance_due: 0,
        balance_overdue: 0,
        refund_overdue: 0,
        expired_hold: 0,
        allocation_mismatch: 0,
        payment_mismatch: 0,
        cancellation_requested: 0,
      },
    ]);
    expect(el.querySelector('.attention.clear')?.textContent).toContain('Срочных проблем нет');
    expect(el.querySelector('.attention-list a')).toBeNull();
  });

  it.each([401, 403, 404, 503])('hides the previous snapshot on status %i', async (status) => {
    const { page, api, el, idle } = await summary();
    expect(el.querySelector(balances)).not.toBeNull();
    api.get.mockRejectedValueOnce(new StaffError(status, '', 'Ошибка', false));
    await page.refresh();
    await idle();
    expect(page.rows).toEqual([]);
    expect(el.querySelector('section')).toBeNull();
    expect(el.textContent).not.toContain('Нет данных');
    expect(el.querySelector('[role=alert]')?.textContent).toContain(
      status === 503 ? 'Сводка не обновилась' : 'Нет доступа',
    );
    await page.refresh();
    await idle();
    expect(el.querySelector(balances)).not.toBeNull();
  });
});
