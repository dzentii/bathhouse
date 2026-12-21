import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminAuth } from '../core/admin-auth.service';
import { BookingApi } from '../core/api/booking-api';
import { Employee } from '../core/api/contract';
import { Page } from './employees';

const base = '/api/v1/admin/';
const shifts = base + 'cashier/shifts?status=open&actor_id=actor&limit=100&offset=';
const holds = base + 'orders?status=held&cashier_id=actor&limit=100&offset=';
const employee = {
  id: 'actor',
  username: 'test',
  display_name: 'Кассир',
  role: 'cashier',
  active: true,
  bath_ids: null,
  version: 3,
} as Employee;
async function screen() {
  TestBed.configureTestingModule({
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
          session: () => ({}),
          employee: () => ({ role: 'owner' }),
        },
      },
    ],
  });
  const f = TestBed.createComponent(Page);
  const c = f.componentInstance;
  const http = TestBed.inject(HttpTestingController);
  f.detectChanges();
  http.expectOne(base + 'baths?limit=100&offset=0').flush({ items: [{ id: 1, name: 'Баня' }] });
  await f.whenStable();
  http.expectOne(base + 'employees?limit=100&offset=0').flush({ items: [employee] });
  await vi.waitFor(() => expect(c.busy()).toBe(false));
  c.edit(employee);
  http.expectOne(base + 'employees/actor').flush(employee);
  await vi.waitFor(() => expect(c.busy()).toBe(false));
  return { c, f, http };
}

describe('Employee access', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    TestBed.inject(HttpTestingController).verify();
  });
  it('returns to the filtered directory and discards an edit only with consent', async () => {
    const { c, http } = await screen();
    http.expectOne(shifts + 0).flush({ items: [] });
    http.expectOne(holds + 0).flush({ items: [] });
    c.search = ' TEST ';
    c.roleFilter = 'cashier';
    c.dirty = true;
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    c.closeEditor();
    expect(c.form).toBeDefined();
    c.closeEditor();
    expect(c.form).toBeUndefined();
    expect(c.listOpen).toBe(true);
    expect(c.visibleEmployees).toEqual([employee]);
    c.roleFilter = 'manager';
    expect(c.visibleEmployees).toEqual([]);
  });

  it('re-reads a conflicting reset and requires new confirmation with the latest version', async () => {
    const { c, http } = await screen();
    http.expectOne(shifts + 0).flush({ items: [] });
    http.expectOne(holds + 0).flush({ items: [] });
    const prompt = vi.spyOn(window, 'confirm').mockReturnValue(true);
    c.temporaryPassword = 'temporary-test';
    c.issuePassword();
    const url = base + 'employees/actor';
    const first = http.expectOne({ method: 'PATCH', url });
    expect(first.request.body).toEqual({ version: 3, password: 'temporary-test' });
    expect(prompt.mock.calls[0][0]).toMatch(/30 минут.*все сеансы/);
    first.flush({ error: { code: 'version_conflict' } }, { status: 409, statusText: 'Conflict' });
    const updated = { ...employee, version: 4, password_reset_until: '2021-01-01T01:00:00Z' };
    await vi.waitFor(() => http.expectOne({ method: 'GET', url }).flush(updated));
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    expect(c.resetExpired(updated.password_reset_until)).toBe(true);
    expect(c.original?.version).toBe(4);
    expect(c.temporaryPassword).toBe('');
    http.expectNone(url);
    c.temporaryPassword = 'another-test';
    c.issuePassword();
    const second = http.expectOne({ method: 'PATCH', url });
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(second.request.body).toEqual({ version: 4, password: 'another-test' });
    expect(second.request.headers.get('X-Idempotency-Key')).not.toBe(first.request.headers.get('X-Idempotency-Key'));
    const result = { ...updated, version: 5, password_reset_until: '2099-01-01T01:00:00Z' };
    second.flush(result);
    await vi.waitFor(() => http.expectOne(base + 'employees?limit=100&offset=0').flush({ items: [result] }));
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    expect(c.temporaryPassword).toBe('');
    expect(c.currentAccess?.password_reset_until).toBe(result.password_reset_until);
  });
  it('never sends a reset for a disabled employee, the current user or a cancelled confirmation', async () => {
    const { c, http } = await screen();
    http.expectOne(shifts + 0).flush({ items: [] });
    http.expectOne(holds + 0).flush({ items: [] });
    const prompt = vi.spyOn(window, 'confirm').mockReturnValue(false);
    c.temporaryPassword = 'temporary-test';
    c.original = { ...employee, active: false };
    c.issuePassword();
    c.original = { ...employee, id: c.me.id };
    c.issuePassword();
    expect(prompt).not.toHaveBeenCalled();
    c.original = employee;
    c.issuePassword();
    expect(prompt).toHaveBeenCalledOnce();
    expect(c.temporaryPassword).toBe('');
    http.expectNone(base + 'employees/actor');
  });
  it('explains why the last permanent owner must be kept', async () => {
    const { c, http } = await screen();
    http.expectOne(shifts + 0).flush({ items: [] });
    http.expectOne(holds + 0).flush({ items: [] });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    c.temporaryPassword = 'temporary-test';
    c.issuePassword();
    http
      .expectOne(base + 'employees/actor')
      .flush({ error: { code: 'last_owner' } }, { status: 409, statusText: 'Conflict' });
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    expect(c.error()).toContain('с постоянным паролем');
    expect(c.temporaryPassword).toBe('');
  });
  it('warns across all baths and pages, then keeps links available after blocking', async () => {
    const { c, f, http } = await screen();
    const shift = { id: 's', bath_id: 1, opened_at: '2026-01-01T10:00:00Z' };
    const hold = { id: 'h', amount_kopecks: 25000, quote: { bath_id: 1 } };
    http.expectOne(shifts + 0).flush({ items: [shift], limit: 1 });
    http.expectOne(shifts + 1).flush({ items: [{ ...shift, id: 's2', bath_id: 2 }], limit: 100 });
    http.expectOne(holds + 0).flush({ items: [hold], limit: 1 });
    http.expectOne(holds + 1).flush({ items: [{ ...hold, id: 'h2' }], limit: 100 });
    await f.whenStable();
    c.workBath = 1;
    expect(c.openShifts).toHaveLength(1);
    const dialog = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    c.save({ ...employee, role: 'manager' });
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    c.save({ ...employee, bath_ids: [1] });
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    c.save({ ...employee, active: false });
    expect(dialog).toHaveBeenCalledTimes(3);
    for (const [message] of dialog.mock.calls) expect(message).toContain('смен — 2, незавершённых оформлений — 2');
    const req = http.expectOne({ method: 'PATCH', url: base + 'employees/actor' });
    expect(req.request.body).toEqual({ version: 3, active: false });
    const updated = { ...employee, version: 4, active: false };
    req.flush(updated);
    await f.whenStable();
    http.expectOne(shifts + 0).flush({ items: [shift] });
    http.expectOne(holds + 0).flush({ items: [hold] });
    http.expectOne(base + 'employees?limit=100&offset=0').flush({ items: [updated] });
    await f.whenStable();
    f.detectChanges();
    expect(c.form?.active).toBe(false);
    expect(f.nativeElement.querySelector('a[href="/admin/orders/h"]')).toBeTruthy();
    expect(f.nativeElement.querySelector('a[href*="shift=s"]')).toBeTruthy();
  });
  it('permits emergency blocking with one failed and one pending list', async () => {
    const { c, f, http } = await screen();
    http.expectOne(holds + 0).error(new ProgressEvent('offline'));
    const delayed = http.expectOne(shifts + 0);
    await f.whenStable();
    f.detectChanges();
    expect(f.nativeElement.textContent).toContain('Данные о резервах недоступны');
    const dialog = vi.spyOn(window, 'confirm').mockReturnValue(true);
    c.save({ ...employee, active: false });
    expect(dialog.mock.calls[0][0]).toContain('неизвестно');
    http.expectOne(base + 'employees/actor').flush({ ...employee, active: false });
    await f.whenStable();
    http.expectOne(holds + 0).flush({ items: [] });
    http.expectOne(shifts + 0).flush({ items: [] });
    http.expectOne(base + 'employees?limit=100&offset=0').flush({ items: [] });
    delayed.flush({ items: [{ id: 'stale' }] });
    await f.whenStable();
    expect(c.openShifts).toEqual([]);
  });
});
