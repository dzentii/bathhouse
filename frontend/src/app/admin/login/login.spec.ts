import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminAuth, staffInterceptor } from '../../core/admin-auth.service';
import { BookingApi } from '../../core/api/booking-api';
import { HttpBookingApi } from '../../core/api/http-booking-api';
import { validStaffPassword } from '../../core/staff-password';
import { AdminLoginPage } from './login';

describe('Staff password recovery', () => {
  const sessions = '/api/v1/admin/sessions';
  const me = '/api/v1/admin/me';
  const temporary = 'пароль';
  const personal = 'личный-пароль';
  let http: HttpTestingController;
  let page: AdminLoginPage;
  let auth: AdminAuth;
  beforeEach(() => {
    sessionStorage.removeItem('sb-admin-session');
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([staffInterceptor])),
        provideHttpClientTesting(),
        { provide: BookingApi, useClass: HttpBookingApi },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    auth = TestBed.inject(AdminAuth);
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    page = TestBed.createComponent(AdminLoginPage).componentInstance;
    page.login = 'worker';
    page.password = temporary;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.removeItem('sb-admin-session');
    http.verify();
  });
  function begin() {
    page.submit();
    const first = http.expectOne({ method: 'POST', url: sessions });
    expect(first.request.body).toEqual({ username: 'worker', password: temporary });
    first.flush({ error: { code: 'password_change_required' } }, { status: 403, statusText: 'Forbidden' });
    expect(page.recovering()).toBe(true);
    expect(auth.session()).toBeNull();
    http.expectNone(me);
    return first.request.headers.get('X-Idempotency-Key');
  }
  function finish() {
    page.newPassword = page.repeat = personal;
    page.submit();
    page.submit();
    const request = http.expectOne({ method: 'POST', url: sessions });
    expect(request.request.body).toEqual({ username: 'worker', password: temporary, new_password: personal });
    return request;
  }
  it('only accepts 12–72 UTF-8 bytes and requires a distinct matching password', () => {
    expect(validStaffPassword('я'.repeat(6))).toBe(true);
    expect(validStaffPassword('я'.repeat(36))).toBe(true);
    expect(validStaffPassword('я'.repeat(37))).toBe(false);
    expect(validStaffPassword('я'.repeat(5))).toBe(false);
    begin();
    for (const [next, repeat] of [
      [temporary, temporary],
      [personal, 'different'],
      ['short', 'short'],
    ]) {
      page.newPassword = next;
      page.repeat = repeat;
      page.submit();
      expect(page.error()).toBeTruthy();
      http.expectNone(sessions);
    }
    page.cancel();
    expect([page.login, page.password, page.newPassword, page.repeat]).toEqual(['', '', '', '']);
    expect(page.recovering()).toBe(false);
  });
  it('uses a fresh UUID and only loads the profile after a successful change', () => {
    const first = begin();
    const change = finish();
    const key = change.request.headers.get('X-Idempotency-Key');
    for (const value of [first, key])
      expect(value).toMatch(/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i);
    expect(key).not.toBe(first);
    change.flush({ access_token: 'fresh' }, { status: 201, statusText: 'Created' });
    const profile = http.expectOne(me);
    expect(profile.request.headers.get('Authorization')).toBe('Bearer fresh');
    profile.flush({ session_id: 'new', employee: { active: true, username: 'worker', role: 'cashier' } });
    expect(auth.token).toBe('fresh');
    expect(TestBed.inject(Router).navigate).toHaveBeenCalledWith(['/admin', 'cashier']);
    expect([page.password, page.newPassword, page.repeat]).toEqual(['', '', '']);
    expect(sessionStorage.getItem('sb-admin-session')).not.toContain(temporary);
    expect(sessionStorage.getItem('sb-admin-session')).not.toContain(personal);
  });
  it('does not open recovery on an unrelated 403', () => {
    page.submit();
    http.expectOne(sessions).flush({ error: { code: 'forbidden' } }, { status: 403, statusText: 'Forbidden' });
    expect(page.recovering()).toBe(false);
    expect(page.password).toBe('');
    expect(page.error()).toContain('Вход запрещён');
  });
  it('handles a second browser using an invalidated temporary password', () => {
    begin();
    finish().flush({}, { status: 401, statusText: 'Unauthorized' });
    expect(page.recovering()).toBe(false);
    expect(page.error()).toContain('временный пароль больше не действует');
    expect(auth.session()).toBeNull();
  });
  it('never retries a lost reply and offers a normal sign-in', () => {
    begin();
    const req = finish();
    req.error(new ProgressEvent('offline'));
    http.expectNone(sessions);
    expect(page.error()).toContain('обычный вход с личным паролем');
    expect(page.recovering()).toBe(false);
    expect([page.password, page.newPassword, page.repeat]).toEqual(['', '', '']);
    page.password = personal;
    page.submit();
    const next = http.expectOne(sessions);
    expect(next.request.body).toEqual({ username: 'worker', password: personal });
    expect(next.request.headers.get('X-Idempotency-Key')).not.toBe(req.request.headers.get('X-Idempotency-Key'));
    next.flush({}, { status: 401, statusText: 'Unauthorized' });
  });
});
