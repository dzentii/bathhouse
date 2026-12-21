import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminAuth } from '../core/admin-auth.service';
import { Staff, StaffError } from '../core/api/staff';
import { OrderView } from '../core/models';
import { TestVisit, RefundPreview } from '../core/api/contract';
import { OrderSupport } from './support';
import { Page as Visits } from './visits';

describe('Refund and admission controls', () => {
  const order = {
    id: 'o',
    version: 7,
    status: 'confirmed',
    department: { mode: 'session' },
    banya: { id: '3' },
    originalSeats: ['20', '3', '12'],
    returnedSeats: [1],
    guests: { adults: 3, children: [] },
    history: [],
  } as unknown as OrderView;
  const preview: RefundPreview = {
    version: 7,
    seat_indices: [2],
    base_kopecks: 5000,
    withheld_kopecks: 0,
    refund_kopecks: 5000,
    method: 'web',
    test_mode: true,
  };
  const api = { send: vi.fn(), get: vi.fn(), all: vi.fn() };
  const shift = { actor_id: 'employee', bath_id: 3, id: 'mine' };
  beforeEach(() => {
    vi.resetAllMocks();
    api.get.mockResolvedValue({ order_id: 'o', version: 7, refund_enabled: true, quoted_kopecks: 15000 });
    api.all.mockImplementation(async (path: string) => (path === 'cashier/shifts' ? [shift] : []));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: Staff, useValue: api },
        { provide: AdminAuth, useValue: { employee: () => ({ id: 'employee', role: 'admin' }), can: () => true } },
      ],
    });
  });
  afterEach(() => vi.restoreAllMocks());
  async function card() {
    const f = TestBed.createComponent(OrderSupport);
    f.componentRef.setInput('order', order);
    f.detectChanges();
    await vi.waitFor(() => expect(f.componentInstance.busy()).toBe(false));
    return f;
  }
  it('keeps entered places out of late refunds and requires both document references', async () => {
    api.get.mockResolvedValue({ order_id: 'o', version: 7, refund_enabled: false, late_refund_enabled: true });
    const f = await card();
    f.componentRef.setInput('order', { ...order, enteredSeats: [3] });
    f.detectChanges();
    const p = f.componentInstance;
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(p.availableSeats.map((s) => s.index)).toEqual([2]);
    p.toggleSeat(2);
    api.send.mockResolvedValueOnce({ ...preview, manual_review: 'after_start' });
    p.estimate();
    await vi.waitFor(() => expect(p.preview?.manual_review).toBe('after_start'));
    p.comment = 'Решение по заявлению';
    p.statement = 'З-1';
    p.confirmRefund();
    expect(api.send).toHaveBeenCalledTimes(1);
    p.receipt = 'Ч-2';
    p.confirmRefund();
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(api.send).toHaveBeenLastCalledWith('orders/o/refund', expect.objectContaining({
      seat_indices: [2], manual_review: 'after_start', statement_ref: 'З-1', receipt_ref: 'Ч-2',
    }));
    expect(p.receipt).toBe('');
  });
  it('never sends an empty partial refund, then confirms exactly the web preview', async () => {
    const p = (await card()).componentInstance;
    p.part = true;
    p.estimate();
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(api.send).not.toHaveBeenCalled();
    p.toggleSeat(2);
    api.send.mockResolvedValueOnce(preview);
    p.estimate();
    await vi.waitFor(() => expect(p.preview).toEqual(preview));
    expect(api.send).toHaveBeenCalledWith('orders/o/refund-preview', { version: 7, seat_indices: [2] });
    p.confirmRefund();
    p.confirmRefund();
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(api.send).toHaveBeenCalledTimes(2);
    expect(api.send).toHaveBeenLastCalledWith('orders/o/refund', {
      version: 7,
      seat_indices: [2],
      expected_amount_kopecks: 5000,
      reason: 'customer_request',
      comment: '',
    });
  });
  it('only previews complete unused groups and validates the comment before confirmation', async () => {
    const f = await card(),
      p = f.componentInstance;
    const groups = [
      { guardian_seat: 1, seat_indices: [1], guests: 1, amount_kopecks: 5000 },
      { guardian_seat: 2, seat_indices: [2, 3], guests: 3, minor_ages: [7, 12], amount_kopecks: 10000 },
    ];
    f.componentRef.setInput('order', {
      ...order,
      returnedSeats: [],
      enteredSeats: [1],
      guests: { adults: 2, children: [7, 12] },
      quote: { admission_groups: groups },
    });
    f.detectChanges();
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(p.availableGroups).toEqual([groups[1]]);
    p.indices = [2];
    p.estimate();
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(api.send).not.toHaveBeenCalled();
    p.indices = [];
    p.toggleGroup(groups[1]);
    p.refundReason = 'other';
    p.comment = '   ';
    api.send.mockResolvedValueOnce({ ...preview, seat_indices: [2, 3] });
    p.estimate();
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(api.send).toHaveBeenLastCalledWith('orders/o/refund-preview', { seat_indices: [2, 3], version: 7 });
    p.confirmRefund();
    expect(api.send).toHaveBeenCalledTimes(1);
    p.comment = 'Проверили состав';
    p.confirmRefund();
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(api.send).toHaveBeenLastCalledWith('orders/o/refund', {
      version: 7,
      seat_indices: [2, 3],
      expected_amount_kopecks: 5000,
      reason: 'other',
      comment: 'Проверили состав',
    });
  });
  it.each([5001, 10001])(
    'returns the entire sauna once using the server calculation on %i kopecks',
    async (paid) => {
      const f = await card(),
        p = f.componentInstance;
      f.componentRef.setInput('order', {
        ...order,
        originalSeats: ['Сауна'],
        returnedSeats: [],
        paidAmount: paid,
        depositPaid: 5001,
        balanceDue: 10001 - paid,
        department: { mode: 'sauna' },
      });
      f.detectChanges();
      await vi.waitFor(() => expect(p.busy()).toBe(false));
      api.send.mockResolvedValueOnce({
        ...preview,
        seat_indices: [1],
        base_kopecks: paid,
        withheld_kopecks: 1250,
        refund_kopecks: paid - 1250,
      });
      p.estimate();
      await vi.waitFor(() => expect(p.busy()).toBe(false));
      expect(api.send).toHaveBeenLastCalledWith('orders/o/refund-preview', { version: 7 });
      p.confirmRefund();
      p.confirmRefund();
      await vi.waitFor(() => expect(p.busy()).toBe(false));
      expect(api.send).toHaveBeenCalledTimes(2);
      expect(api.send).toHaveBeenLastCalledWith(
        'orders/o/refund',
        expect.objectContaining({ expected_amount_kopecks: paid - 1250 }),
      );
    },
  );
  it('uses the original cash shift after losing a response, and explains insufficient funds', async () => {
    const p = (await card()).componentInstance;
    p.preview = { ...preview, method: 'cash' };
    api.send
      .mockRejectedValueOnce(new StaffError(0, 'offline', 'offline', true))
      .mockRejectedValueOnce(new StaffError(409, 'insufficient_cash', 'conflict', false));
    p.confirmRefund();
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(p.pendingRefund?.shift_id).toBe('mine');
    api.all.mockResolvedValueOnce([{ ...shift, id: 'new' }]);
    p.retryRefund();
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(api.send.mock.calls[0]).toEqual(api.send.mock.calls[1]);
    expect(p.error()).toContain('недостаточно наличных');
  });
  it('refreshes a stale preview without silently confirming the new amount', async () => {
    const f = await card(),
      p = f.componentInstance;
    p.preview = preview;
    const updated = { ...preview, version: 8, refund_kopecks: 4500 };
    api.send
      .mockRejectedValueOnce(new StaffError(409, 'refund_changed', 'conflict', false))
      .mockResolvedValueOnce(updated);
    const reload = vi.fn();
    p.reload.subscribe(reload);
    p.confirmRefund();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    f.componentRef.setInput('order', { ...order, version: 8 });
    f.detectChanges();
    await vi.waitFor(() => expect(p.preview).toEqual(updated));
    expect(api.send).toHaveBeenLastCalledWith('orders/o/refund-preview', { version: 8 });
    expect(window.confirm).toHaveBeenCalledOnce();
    expect(p.canSplit).toBe(true);
    p.order = { ...order, guests: { adults: 2, children: [5] } };
    expect(p.canSplit).toBe(false);
    p.order = { ...order, department: { ...order.department, mode: 'sauna' } };
    expect(p.canSplit).toBe(false);
  });
  it('distinguishes seat passes, verifies without entering, exits manually by index and only then takes overtime', async () => {
    api.get.mockResolvedValue({ items: [] });
    const f = TestBed.createComponent(Visits),
      p = f.componentInstance;
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    p.bath = 3;
    p.dep = 'hall';
    const code = 'BAN2.00000000-0000-0000-0000-000000000001.2.test';
    const row = { seat_index: 2, order_id: 'o', bath_id: 3, overtime_kopecks: 650 } as TestVisit;
    expect(p.key(row)).not.toBe(p.key({ ...row, seat_index: 0 }));
    api.send
      .mockResolvedValueOnce({
        seat_index: 2,
        admission_state: 'available',
        visit: {
          department_id: 'hall',
          bath_id: 3,
          resources: [{ label: '20' }, { label: '3' }, { label: '12' }],
          admission_groups: [
            { guardian_seat: 1, seat_indices: [1], guests: 1 },
            { guardian_seat: 2, seat_indices: [2, 3], guests: 3, minor_ages: [7, 12] },
          ],
          starts_at: '2027-01-01T10:00:00Z',
          ends_at: '2027-01-01T11:00:00Z',
        },
      })
      .mockResolvedValueOnce({ ...row, guests: 1 });
    p.verify(code);
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(api.send).toHaveBeenCalledTimes(1);
    expect(api.send).toHaveBeenCalledWith(
      'tickets/verify',
      { code, bath_id: 3, department_id: 'hall' },
      'POST',
      {},
      false,
      expect.any(String),
    );
    expect(p.groups(p.ticket!)).toEqual(['Места 3, 12 · Гостей 3 · Возраст детей (лет) 7, 12']);
    expect(p.groups({ ...p.ticket!, seat_index: undefined })).toHaveLength(2);
    p.visit('enter');
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(api.send).toHaveBeenLastCalledWith(
      'tickets/visit',
      {
        code,
        bath_id: 3,
        department_id: 'hall',
        action: 'enter',
      },
      'POST',
      {},
      false,
      expect.any(String),
    );
    expect(p.canCollect(row)).toBe(false);
    p.reason = 'Без кода';
    p.exit(row);
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(api.send).toHaveBeenLastCalledWith('orders/o/manual-exit', {
      seat_index: 2,
      bath_id: 3,
      action: 'exit',
      department_id: 'hall',
      reason: 'Без кода',
    });
    row.exited_at = '2027-01-01T11:01:00Z';
    p.collect(row);
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    expect(api.send).toHaveBeenLastCalledWith('orders/o/overtime', {
      seat_index: 2,
      shift_id: 'mine',
      test_tender: 'cash',
      expected_amount_kopecks: 650,
    });
    expect(p.canCollect({ ...row, overtime_paid: true })).toBe(false);
  });
});
