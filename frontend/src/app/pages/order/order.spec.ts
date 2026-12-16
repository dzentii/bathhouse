import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { BookingApi } from '../../core/api/booking-api';
import { salesIssue } from '../../core/api/http-booking-api';
import { CheckoutStore } from '../../core/checkout.store';
import { CustomerAuth } from '../../core/customer-auth.service';
import { OrderPage } from './order';

describe('Guest reservation after a sales error', () => {
  it.each([
    [409, 'sales_closed'],
    [409, 'sync_pending'],
    [503, 'catalog_unavailable'],
  ] as const)('keeps the form after %i %s and checks the same room before retrying', async (status, code) => {
    const interval = {
      startsAt: '2099-01-02T05:00:00Z',
      endsAt: '2099-01-02T06:00:00Z',
      free: true,
      resourceId: 'other',
    };
    const api = {
      resumeDraft: () => of(null),
      getDepartment: () => of({ banya: { name: 'Баня' }, department: { name: 'Сауна' } }),
      quote: () => of({ lines: [], total: 50000 }),
      createHold: vi.fn(() => throwError(() => salesIssue(status, code))),
      getSaunaDay: vi.fn(() => of({ intervals: [{ ...interval }] })),
      clearCache: vi.fn(),
    };
    TestBed.configureTestingModule({
      imports: [OrderPage],
      providers: [
        provideRouter([]),
        { provide: BookingApi, useValue: api },
        { provide: CustomerAuth, useValue: { profile: () => null, token: '' } },
      ],
    }).overrideComponent(OrderPage, { set: { template: '', imports: [] } });
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const store = TestBed.inject(CheckoutStore);
    const draft = {
      selection: {
        kind: 'sauna' as const,
        banyaId: '1',
        departmentId: 'd',
        resourceId: 'room',
        date: '2099-01-02',
        start: '10:00',
        end: '11:00',
        minutes: 60,
        startsAt: '2099-01-02T10:00:00+05:00',
        endsAt: '2099-01-02T11:00:00+05:00',
      },
      guests: { adults: 1, children: [] },
      buyer: { name: 'Ирина', phone: '+79000000000' },
    };
    store.draft.set(structuredClone(draft));
    const fixture = TestBed.createComponent(OrderPage);
    const page = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    page.submit();
    await fixture.whenStable();
    expect(page.error()?.salesIssue).toBe(code);
    expect(store.draft()).toEqual(draft);
    expect(api.getSaunaDay).toHaveBeenCalledWith('d', '2099-01-02', 60);
    expect(page.unavailable()).toBe(true);
    page.submit();
    expect(api.createHold).toHaveBeenCalledTimes(1);
    interval.resourceId = 'room';
    page.refreshSelection();
    await fixture.whenStable();
    expect(page.unavailable()).toBe(false);
    expect(api.createHold).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  });
});
