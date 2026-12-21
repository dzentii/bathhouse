import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminAuth } from '../core/admin-auth.service';
import { Staff, StaffError } from '../core/api/staff';
import type { Shift, ShiftSale } from '../core/api/contract';
import { Page, hasBreakdown, shiftMoney, verifySales } from './shifts';

const shift: Shift = {
  id: 's',
  actor_id: 'cashier',
  actor_name: 'Кассир',
  bath_id: 3,
  version: 4,
  count: 4,
  opened_at: '2026-03-20T14:00:00Z',
  open_since_previous_day: true,
  closed_at: null,
  closed_by: null,
  actual_kopecks: null,
  difference_kopecks: null,
  comment: '',
  test_mode: true,
  cash_ticket_kopecks: 55000,
  card_ticket_kopecks: 20000,
  cash_overtime_kopecks: 0,
  card_overtime_kopecks: 755,
  cash_refund_kopecks: 5000,
  card_refund_kopecks: 0,
  cash_kopecks: 50000,
  card_kopecks: 20755,
  opening_kopecks: 3500,
  expected_kopecks: 53500,
};
const sales = [
  { test_tender: 'cash', kind: 'ticket', amount_kopecks: 55000 },
  { test_tender: 'card', kind: 'ticket', amount_kopecks: 20000 },
  { test_tender: 'card', kind: 'overtime', amount_kopecks: 755 },
  { test_tender: 'cash', kind: 'refund', amount_kopecks: -5000 },
].map((row, i) => ({ ...row, order_id: String(i), confirmed_at: shift.opened_at })) as ShiftSale[];

async function screen(role = 'cashier') {
  const api = {
    get: vi
      .fn()
      .mockResolvedValue({ items: [shift, { ...shift, id: 'other', actor_id: 'other' }] }),
    all: vi.fn().mockImplementation(async (path: string) => (path.endsWith('/sales') ? sales : [])),
    send: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: Staff, useValue: api },
      {
        provide: AdminAuth,
        useValue: { employee: () => ({ id: role, role }), can: () => role !== 'accountant' },
      },
    ],
  });
  const f = TestBed.createComponent(Page);
  const p = f.componentInstance;
  await vi.waitFor(() => expect(p.busy()).toBe(false));
  return { api, p, f };
}

describe('Cash shift reconciliation', () => {
  afterEach(() => vi.restoreAllMocks());
  it('shows a closed-cash discrepancy separately from a consistent operations journal', async () => {
    const { p, f } = await screen('owner');
    p.selected = {
      ...shift,
      closed_at: '2026-03-20T15:00:00Z',
      actual_kopecks: 112300,
      difference_kopecks: 112300,
      expected_kopecks: 0,
      count: 0,
    };
    p.sales = [];
    p.matches = true;
    p.cd.markForCheck();
    f.detectChanges();
    expect(f.nativeElement.textContent).toContain('Список операций сходится со сводкой смены.');
    expect(f.nativeElement.textContent).toMatch(/Излишек \+1\s123,00 ₽/);
    expect(f.nativeElement.textContent).toContain(
      'Пересчитанная сумма отличается от суммы по операциям.',
    );
  });

  it('requires an explicit count and comment for an owner closing another employee’s shift', async () => {
    const { p, api } = await screen('owner');
    api.get.mockResolvedValueOnce(shift);
    p.open(shift);
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(p.actual).toBeNull();
    expect(p.canClose(shift)).toBe(true);
    p.actual = shift.expected_kopecks / 100;
    expect(p.validClose(shift)).toBe(false);
    p.comment = 'После блокировки';
    expect(p.validClose(shift)).toBe(true);
  });
  it('verifies signed journal entries against gross amounts and net totals by tender', () => {
    expect(verifySales(sales, shift)).toBe(true);
    expect(verifySales(sales.map(row => ({
      ...row, kind: row.kind === 'refund' ? 'move_refund' : row.kind === 'ticket' ? 'move_charge' : row.kind,
    })), shift)).toBe(true);
    expect(
      verifySales(sales, { ...shift, card_ticket_kopecks: 20755, card_overtime_kopecks: 0 }),
    ).toBe(false);
    expect(verifySales(sales, { ...shift, cash_kopecks: 45000 })).toBe(false);
    expect(shiftMoney(50000)).toBe('500,00 ₽');
    expect(shiftMoney(-755)).toBe('−7,55 ₽');
    expect(shiftMoney(undefined)).toBe('—');
    expect(hasBreakdown({ ...shift, cash_overtime_kopecks: undefined })).toBe(false);
  });
  it('filters to own shifts and refuses another cashier’s detail', async () => {
    const { api, p } = await screen();
    expect(p.rows).toEqual([shift]);
    api.get.mockResolvedValueOnce({ ...shift, actor_id: 'other' });
    await expect(p.detail('other')).rejects.toThrow('недоступна');
    expect(api.all).not.toHaveBeenCalledWith(expect.stringContaining('/sales'));
  });
  it('resets the page for a new filter while retaining the bath and page size', async () => {
    const { p, api } = await screen('accountant');
    p.bath = 3;
    p.off = 40;
    const filter = document.createElement('select');
    filter.add(new Option('С расхождением', 'discrepancy'));
    p.list(0, filter);
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(api.get).toHaveBeenLastCalledWith('cashier/shifts', {
      status: 'discrepancy',
      bath_id: 3,
      limit: 20,
      offset: 0,
    });
  });
  it('refreshes old receipts once and permits an accountant to inspect but not close', async () => {
    const { p, api } = await screen('accountant');
    api.get
      .mockResolvedValueOnce({ ...shift, cash_ticket_kopecks: undefined })
      .mockResolvedValueOnce(shift);
    await p.detail('s');
    expect(api.get.mock.calls.filter(([url]) => url === 'cashier/shifts/s')).toHaveLength(2);
    expect(p.selected).toEqual(shift);
    expect(p.matches).toBe(true);
    expect(p.canClose(shift)).toBe(false);
    expect(p.difference(5)).toContain('+0,05');
  });
  it('requires a new count after a concurrent sale and never posts an updated version automatically', async () => {
    const { p, api } = await screen();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const updated = {
      ...shift,
      version: 5,
      count: 5,
      expected_kopecks: 60000,
      cash_kopecks: 56500,
      cash_ticket_kopecks: 61500,
    };
    p.selected = shift;
    p.actual = 535;
    api.send.mockRejectedValueOnce(new StaffError(409, 'version_conflict', '', false));
    api.get.mockResolvedValueOnce(updated);
    await p.close(shift);
    expect(p.previous).toBe(shift);
    expect(p.selected).toBe(updated);
    expect(p.actual).toBeNull();
    expect(p.error()).toContain('Пересчитайте');
    await p.close(updated);
    p.actual = 599;
    await p.close(updated);
    expect(api.send).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledOnce();
    expect(p.validClose(updated)).toBe(false);
    p.comment = 'Не хватает рубля';
    expect(p.validClose(updated)).toBe(true);
  });
  it('blocks stale closure if the conflict refresh fails', async () => {
    const { p, api } = await screen();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    p.selected = shift;
    p.actual = 535;
    api.send.mockRejectedValueOnce(new StaffError(409, 'version_conflict', '', false));
    api.get.mockRejectedValueOnce(new Error('offline'));
    await p.close(shift);
    p.actual = 535;
    expect(p.validClose(shift)).toBe(false);
    expect(api.send).toHaveBeenCalledOnce();
  });
});

it('сверяет товары и абонементы отдельно от посещений', () => {
  const row: ShiftSale = { ...sales[0], kind: 'pass', amount_kopecks: 150000, item: 'Месяц × 1' };
  const full = { ...shift, count: 5, cash_kopecks: 200000, cash_extra_kopecks: 150000, card_extra_kopecks: 0 };
  expect(verifySales([...sales, row], full)).toBe(true);
  expect(verifySales([...sales, { ...row, kind: 'ticket' }], full)).toBe(false);
});
