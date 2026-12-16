import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, Subject } from 'rxjs';
import { expect, it, vi } from 'vitest';
import { BookingApi } from '../../core/api/booking-api';
import { CheckoutStore } from '../../core/checkout.store';
import { TicketPage } from './ticket';

it('hides the old QR during a refresh and only offers the updated ticket and PDF for remaining seats', async () => {
  const original = {
    id: 'order',
    ticketToken: 'pass',
    status: 'confirmed',
    banya: {},
    department: { mode: 'session' },
    buyer: {},
    guests: { adults: 2, children: [] },
    quote: { total: 25000, lines: [] },
    selection: { kind: 'session', date: '2099-12-19', seats: ['1', '2'] },
    originalSeats: ['1', '2'],
    verificationCode: 'old',
    returnedSeats: [],
  };
  const partial = {
    ...original,
    returnedSeats: [1],
    returnedLabels: ['1'],
    verificationCode: undefined,
    seatPasses: [{ seat_index: 2, label: '2', verification_code: 'current' }],
  };
  const pending = new Subject<typeof partial>();
  const api = {
    getBanyas: () => of([]),
    ticketPdfUrl: () => '/tickets/pass/pdf',
    getTicket: vi.fn().mockReturnValueOnce(of(original)).mockReturnValueOnce(pending).mockReturnValue(of(partial)),
    getOrder: vi
      .fn()
      .mockReturnValueOnce(of(original))
      .mockReturnValueOnce(of(partial))
      .mockReturnValue(of({ ...partial, ticketToken: undefined, fullyReturned: true, closureReason: 'Ремонт' })),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: BookingApi, useValue: api },
      { provide: CheckoutStore, useValue: { access: () => 'owner' } },
    ],
  });
  const f = TestBed.createComponent(TicketPage);
  const el: HTMLElement = f.nativeElement;
  const refresh = () => f.componentInstance.onStorage(new StorageEvent('storage', { key: 'sb-refund' }));
  f.componentRef.setInput('token', 'pass');
  await f.whenStable();
  expect(f.componentInstance.code()).toBe('old');
  refresh();
  f.detectChanges();
  expect(el.querySelector('img')).toBeNull();
  pending.next(partial);
  pending.complete();
  await f.whenStable();
  expect(f.componentInstance.code()).toBe('current');
  expect(el.querySelector('a[href*="/pdf"]')?.getAttribute('href')).toBe('/tickets/pass/pdf?revision=1');
  refresh();
  await f.whenStable();
  expect(el.querySelector('img, a[href*="/pdf"]')).toBeNull();
  expect(el.textContent).toContain('Ремонт');
});
