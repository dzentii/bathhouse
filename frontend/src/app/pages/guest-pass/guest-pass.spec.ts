import { afterEach, describe, expect, it } from 'vitest';
import { captureGuestLink, guestLink, takeGuestToken } from '../../core/guest-link';
import type { OrderView } from '../../core/models';
import { canTransfer, passGuestCount } from '../ticket/ticket';

describe('Guest link', () => {
  const token = 'guest.' + 'x'.repeat(64);
  afterEach(() => {
    history.replaceState(null, '', '/');
    takeGuestToken();
  });

  it('removes the secret immediately and hands it off exactly once without browser storage', () => {
    const storage = () => JSON.stringify([localStorage, sessionStorage]);
    const before = storage();
    expect(guestLink(token)).toBe(location.origin + '/guest-pass#' + token);
    history.replaceState({ marker: 1 }, '', guestLink(token));
    captureGuestLink();
    expect(location.href).toBe(location.origin + '/guest-pass');
    expect(history.state).toEqual({ marker: 1 });
    expect(takeGuestToken()).toBe(token);
    expect(takeGuestToken()).toBeUndefined();
    expect(storage()).toBe(before);
  });

  it('ignores other routes and discards malformed guest fragments', () => {
    history.replaceState(null, '', '/payment/id#claim=one');
    captureGuestLink();
    expect(location.hash).toBe('#claim=one');
    history.replaceState(null, '', '/guest-pass#%xx');
    captureGuestLink();
    expect(location.hash).toBe('');
    expect(takeGuestToken()).toBeUndefined();
  });

  const order = {
    status: 'confirmed',
    ticketToken: 'current',
    bookingSource: 'web',
    guests: { adults: 2, children: [5, 9] },
    quote: { admission_groups: [{ guardian_seat: 2, guests: 3, seat_indices: [2, 3], amount_kopecks: 8000 }] },
  } as OrderView;
  it('counts each pass using the original guardian index, and all guests for index zero', () => {
    expect(passGuestCount(order, 2)).toBe(3);
    expect(passGuestCount(order, 1)).toBe(1);
    expect(passGuestCount(order, 0)).toBe(4);
  });
  it('offers transfer only for the current fully paid web ticket', () => {
    expect(canTransfer(order, 'current')).toBe(true);
    expect(canTransfer(order, 'old')).toBe(false);
    expect(canTransfer({ ...order, bookingSource: 'cashier' }, 'current')).toBe(false);
    expect(canTransfer({ ...order, status: 'held' }, 'current')).toBe(false);
    expect(canTransfer({ ...order, balanceDue: 100 }, 'current')).toBe(false);
    expect(canTransfer({ ...order, fullyReturned: true }, 'current')).toBe(false);
    expect(canTransfer({ ...order, visitDeadline: '2020-01-01T10:00:00Z' }, 'current')).toBe(false);
  });
});
