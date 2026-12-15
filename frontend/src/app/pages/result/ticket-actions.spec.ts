import { describe, expect, it } from 'vitest';
import type { OrderView } from '../../core/models';
import { eligibleForReissue } from './ticket-actions';

describe('Ticket replacement', () => {
  const now = Date.parse('2026-12-01T10:00:00Z');
  const order = {
    version: 1,
    status: 'confirmed',
    bookingSource: 'web',
    paymentStatus: 'accepted',
    ticketToken: 'ticket',
    visitDeadline: new Date(now + 60000).toISOString(),
  } as OrderView;

  it('allows fully paid web orders before the end of the visit', () => {
    expect(eligibleForReissue(order, now)).toBe(true);
    expect(eligibleForReissue({ ...order, returnedSeats: [2] }, now)).toBe(true);
    expect(eligibleForReissue(order, now + 60000)).toBe(false);
  });

  it.each([
    { bookingSource: 'cashier' },
    { bookingSource: 'phone' },
    { status: 'held' },
    { fullyReturned: true },
    { balanceDue: 100 },
    { paymentStatus: 'partially_paid' },
    { enteredSeats: [0] },
    { ticketToken: undefined },
  ] as Partial<OrderView>[])('does not offer replacement for %j', (change) => {
    expect(eligibleForReissue({ ...order, ...change }, now)).toBe(false);
  });
});
