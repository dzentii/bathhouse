import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it, vi } from 'vitest';
import { AdminAuth } from '../../core/admin-auth.service';
import { Staff, StaffError } from '../../core/api/staff';
import { OrderView } from '../../core/models';
import { OrderSupport } from '../support';
import { validCashReason } from './cash-operations';

const hold = {
  id: 'h',
  version: 3,
  bookingSource: 'cashier',
  status: 'held',
  staffActorId: 'old',
  banya: { id: '1' },
  department: { mode: 'session' },
  guests: { children: [] },
  history: [],
  quote: { total: 24000 },
} as unknown as OrderView;
const sale: OrderView = {
  ...hold,
  status: 'confirmed',
  testTender: 'cash',
  shiftId: 's',
  ticketToken: 'ticket',
};
const shift = {
  id: 's',
  bath_id: 1,
  actor_id: 'target',
  actor_name: 'Кассир',
  version: 5,
  test_mode: true,
  opened_at: '2026-01-01T10:00:00Z',
  count: 1,
  cash_kopecks: 24000,
  card_kopecks: 0,
  expected_kopecks: 24000,
};
const raw = {
  id: 'h',
  status: 'confirmed',
  booking_source: 'cashier',
  version: 3,
  test_tender: 'cash',
  shift_id: 's',
  amount_kopecks: 24000,
};
const active = () => ({ ...hold, holdExpiresAt: new Date(Date.now() + 60000).toISOString() });

async function screen(order: OrderView, role = 'admin', initialShift = shift) {
  const api = {
    all: vi.fn(async (path: string) => {
      if (path === 'cashier/shifts')
        return [
          shift,
          { ...shift, id: 'own', actor_id: 'old' },
          { ...shift, id: 'other', bath_id: 9 },
          { ...shift, id: 'closed', closed_at: '2026-01-01T20:00:00Z' },
        ];
      if (path.endsWith('/sales'))
        return [{ order_id: 'h', kind: 'ticket', test_tender: 'card', amount_kopecks: 24000 }];
      return [];
    }),
    get: vi.fn(async (path: string) => {
      if (path.endsWith('/settlement')) return { refund_enabled: true, state: 'paid', quoted_kopecks: 24000 };
      if (path === 'orders/h') return raw;
      if (path === 'cashier/shifts/s') return initialShift;
      throw new Error(path);
    }),
    send: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: Staff, useValue: api },
      { provide: AdminAuth, useValue: { employee: () => ({ role }), can: () => ['owner', 'admin'].includes(role) } },
    ],
  });
  const f = TestBed.createComponent(OrderSupport);
  const support = f.componentInstance;
  const reload = vi.fn();
  support.reload.subscribe(reload);
  const update = async (value: OrderView) => {
    f.componentRef.setInput('order', value);
    f.detectChanges();
    await vi.waitFor(() => expect(support.busy()).toBe(false));
    await f.whenStable();
    f.detectChanges();
  };
  await update(order);
  return { f, api, cash: support.cash()!, reload, support, update };
}

describe('Cashier order actions', () => {
  it('validates single-line explanations and rejects contact details', () => {
    for (const reason of [' аб ', 'первая\nвторая', 'a@b.ru', '+7 (999) 000-00-00', 'я'.repeat(501)])
      expect(validCashReason(reason)).toBe(false);
    expect(validCashReason('я'.repeat(500))).toBe(true);
    expect(validCashReason(' Сбой ')).toBe(true);
  });

  it('offers only to a different open actor in the same bath, retries exactly, and withdraws a closed target', async () => {
    const { cash, api, reload, update, f } = await screen(active(), 'owner');
    expect(api.all).toHaveBeenCalledWith('cashier/shifts', { status: 'open', bath_id: 1 });
    expect(cash.targets).toEqual([shift]);
    cash.reason = '  Другая касса  ';
    cash.selected = 'other';
    await cash.handoff();
    expect(api.send).not.toHaveBeenCalled();
    cash.selected = 's';
    api.send
      .mockRejectedValueOnce(new StaffError(0, '', 'offline', true))
      .mockResolvedValueOnce({ order_id: 'h', version: 4, action: 'offer' });
    await cash.handoff();
    expect(cash.pending).toBeDefined();
    await f.whenStable();
    await cash.retry();
    expect(api.send.mock.calls[0]).toEqual(api.send.mock.calls[1]);
    expect(api.send.mock.calls[0]).toEqual([
      'cashier/holds/h/handoff',
      { version: 3, action: 'offer', shift_id: 's', reason: 'Другая касса' },
      'POST',
      {},
      false,
      expect.stringMatching(/^[0-9a-f-]{36}$/),
    ]);
    expect(reload).toHaveBeenCalledOnce();
    await update({ ...active(), version: 4, handoffShiftId: 'closed' });
    expect(f.nativeElement.textContent).toContain('Ожидает принятия');
    expect(f.nativeElement.textContent).toContain('Отзовите передачу');
    cash.selected = 's';
    cash.reason = 'Смена закрылась';
    api.send.mockResolvedValueOnce({ order_id: 'h', action: 'withdraw', version: 5 });
    await cash.handoff();
    expect(api.send.mock.calls[2][1]).toEqual({
      version: 4,
      action: 'withdraw',
      shift_id: 'closed',
      reason: 'Смена закрылась',
    });
    expect(api.send.mock.calls[2][5]).not.toBe(api.send.mock.calls[0][5]);
    await update({ ...active(), version: 5 });
    expect(cash.selected).toBe('');
    expect(cash.targets).toEqual([shift]);
  });

  it.each(['version_conflict', 'handoff_unavailable', 'not_found'])(
    'reloads and discards stale handoff input on %s',
    async (code) => {
      const { api, cash, reload, update } = await screen(active());
      cash.reason = 'Передать';
      cash.selected = 's';
      api.send.mockRejectedValueOnce(new StaffError(code === 'not_found' ? 404 : 409, code, '', false));
      await cash.handoff();
      expect(reload).toHaveBeenCalledOnce();
      await update({ ...active(), version: 9 });
      expect(api.all.mock.calls.filter(([url]) => url === 'cashier/shifts')).toHaveLength(2);
      expect(cash.selected).toBe('');
      expect(cash.reason).toBe('');
      expect(api.send).toHaveBeenCalledOnce();
    },
  );

  it('checks expiry again immediately before sending', async () => {
    const { api, cash } = await screen(active());
    cash.selected = 's';
    cash.reason = 'Закрытие';
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
    try {
      await cash.handoff();
      expect(api.send).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('uses the reread versions, updated shift, sales journal and new refund method', async () => {
    const { cash, support, api, reload, update } = await screen(sale);
    api.get.mockResolvedValueOnce(raw).mockResolvedValueOnce({ ...shift, version: 6 });
    await cash.prepareCorrection();
    expect(api.get).toHaveBeenCalledWith('orders/h');
    expect(api.get).toHaveBeenLastCalledWith('cashier/shifts/s');
    cash.reason = 'Ошибочно указаны наличные';
    const corrected = { ...shift, version: 7, card_kopecks: 24000, cash_kopecks: 0, expected_kopecks: 0 };
    api.send.mockResolvedValueOnce(corrected).mockResolvedValueOnce({
      method: 'card',
      seat_indices: [],
      version: 4,
      refund_kopecks: 24000,
      base_kopecks: 24000,
      withheld_kopecks: 0,
    });
    await cash.correct();
    expect(api.send.mock.calls[0][0]).toBe('orders/h/tender-correction');
    expect(api.send.mock.calls[0][1]).toEqual({
      version: 3,
      shift_id: 's',
      shift_version: 6,
      test_tender: 'card',
      expected_amount_kopecks: 24000,
      reason: 'Ошибочно указаны наличные',
    });
    expect(api.all).toHaveBeenCalledWith('cashier/shifts/s/sales');
    expect(reload).toHaveBeenCalledOnce();
    await update({ ...sale, version: 4, testTender: 'card' });
    expect(cash.shift).toEqual(corrected);
    expect(cash.journal).toContain('Карта');
    expect(support.preview?.method).toBe('card');
    expect(support.note()).not.toContain('подтвердите возврат');
    expect(api.send).toHaveBeenLastCalledWith('orders/h/refund-preview', { version: 4 });
    expect(api.send).toHaveBeenCalledTimes(2);
  });

  it.each(['version_conflict', 'price_changed', 'insufficient_cash', 'tender_unavailable'])(
    'handles %s without another correction',
    async (code) => {
      const { cash, api, reload } = await screen(sale);
      await cash.prepareCorrection();
      cash.reason = 'Ошибка';
      api.send.mockRejectedValueOnce(new StaffError(409, code, '', false));
      await cash.correct();
      expect(reload).toHaveBeenCalledOnce();
      expect(cash.correction).toBeUndefined();
      expect(api.send).toHaveBeenCalledOnce();
      if (code === 'insufficient_cash') expect(cash.error()).toContain('отрицательным');
      if (code === 'tender_unavailable') expect(cash.error()).toContain('без возвратов');
    },
  );

  it.each([
    { order: sale, role: 'cashier' },
    { order: { ...sale, returnedSeats: [1] }, role: 'owner' },
    { order: { ...sale, refunded: 123 }, role: 'admin' },
    { order: { ...sale, bookingSource: 'web' as const }, role: 'owner' },
    { order: sale, role: 'owner', closed: true },
  ])('does not expose ineligible corrections %#', async ({ order, role, closed }) => {
    const s = { ...shift, closed_at: closed ? '2026-12-01T00:00:00Z' : null };
    const { f, cash, api } = await screen(order, role, s);
    expect(f.nativeElement.textContent).not.toContain('Исправить способ расчёта');
    await cash?.prepareCorrection();
    expect(api.send).not.toHaveBeenCalled();
  });
});
