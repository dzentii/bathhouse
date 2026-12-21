import { expect, it } from 'vitest';
import { OrderView } from '../core/models';
import { canChangeStaffBooking, canMovePaid } from './admin-common';

const paid = {
  status: 'confirmed',
  version: 3,
  ticketToken: 'ticket',
  bookingSource: 'web',
  department: { mode: 'session' },
  selection: { date: '2099-12-20', start: '11:00' },
} as OrderView;

it('offers a paid transfer without exposing manual cancellation or checkout', () => {
  for (const bookingSource of ['web', 'cashier'] as const) {
    const order = { ...paid, bookingSource };
    expect(canMovePaid(order)).toBe(true);
    expect(canChangeStaffBooking(order)).toBe(false);
  }
  const manual = { ...paid, bookingSource: 'phone' as const, ticketToken: undefined };
  expect(canMovePaid(manual)).toBe(false);
  expect(canChangeStaffBooking(manual)).toBe(true);
});

it('hides transfer for unpaid, returned, used or disputed tickets', () => {
  for (const patch of [
    { balanceDue: 50000 }, { ticketToken: undefined }, { returnedSeats: [1] },
    { enteredSeats: [0] }, { closureDue: 100 }, { cancelledAt: '2026-12-20' },
    { fullyReturned: true }, { refunded: 100 },
  ]) expect(canMovePaid({ ...paid, ...patch })).toBe(false);
});

it('allows changes only while the manual sauna reservation is active', () => {
  const order: OrderView = {
    ...paid, bookingSource: 'phone', status: 'held', ticketToken: undefined,
    department: { ...paid.department, mode: 'sauna' },
    holdExpiresAt: new Date(Date.now() + 60000).toISOString(),
  };
  expect(canChangeStaffBooking(order)).toBe(true);
  expect(canChangeStaffBooking({ ...order, bookingSource: 'front_desk' })).toBe(true);
  expect(canChangeStaffBooking({ ...order, bookingSource: 'web' })).toBe(false);
  expect(canChangeStaffBooking({ ...order, holdExpiresAt: undefined })).toBe(false);
  expect(canChangeStaffBooking({ ...order, holdExpiresAt: new Date().toISOString() })).toBe(false);
  expect(canMovePaid(order)).toBe(false);
});
