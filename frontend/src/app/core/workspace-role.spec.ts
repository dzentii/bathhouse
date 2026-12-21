import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { Router } from '@angular/router';
import { expect, it, vi } from 'vitest';
import { AdminAuth, allowed } from './admin-auth.service';
import { BookingApi } from './api/booking-api';
import { Profile } from './api/contract';

it('changes owner navigation while retaining the authenticated actor and handles a cancelled navigation', async () => {
  const navigateByUrl = vi.fn().mockResolvedValue(true);
  TestBed.configureTestingModule({ providers: [
    { provide: BookingApi, useValue: { isDemo: false } },
    { provide: HttpClient, useValue: {} },
    { provide: Router, useValue: { navigateByUrl } },
  ] });
  const auth = TestBed.inject(AdminAuth);
  const profile = { employee: { role: 'owner', id: 'original' } } as Profile;
  auth.session.set({ token: 'test', name: 'Owner', profile });
  for (const role of ['cashier', 'manager', 'admin', 'accountant', 'controller', 'owner'] as const) {
    await auth.switchWorkspace(role);
    expect(auth.employee()).toBe(profile.employee);
    expect(auth.role()).toBe(role);
    expect(auth.can('employees')).toBe(role === 'owner');
    expect(auth.can('hall')).toBe(role === 'manager' || role === 'owner');
    expect(navigateByUrl).toHaveBeenLastCalledWith('/admin/' + auth.home());
  }
  navigateByUrl.mockResolvedValueOnce(false);
  await auth.switchWorkspace('manager');
  expect(auth.role()).toBe('owner');
  auth.session.set({ token: 'other', name: 'Admin', profile: { employee: { role: 'admin' } } as Profile });
  await auth.switchWorkspace('owner');
  expect(auth.role()).toBe('admin');
  expect(allowed('admin', 'hall', true)).toBe(false);
});
