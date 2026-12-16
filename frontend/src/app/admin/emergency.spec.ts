import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminAuth, allowed } from '../core/admin-auth.service';
import { Staff, StaffError } from '../core/api/staff';
import { ClosureAdmin, ClosureOrder, ClosurePlan, Schedule } from '../core/api/contract';
import { closurePeriod, closureReasonValid, overlapsVisit } from '../core/closures';
import { refundReason } from '../core/finance';
import { Page } from './emergency';

const day = '2099-12-19';
const row: ClosureAdmin = {
  bath_id: 1,
  department_id: '',
  resource_id: '',
  mode: 'cancel',
  starts_at: day + 'T09:00:00+05:00',
  ends_at: day + 'T12:00:00+05:00',
  public_reason: 'Ремонт',
  closure_id: 'incident',
  version: 3,
  created_at: '2026-01-01T10:00:00Z',
  actor_id: 'admin',
  resumed_at: null,
  resumed_by: null,
  resume_reason: null,
  affected: 1,
  desk_due_kopecks: 32101,
  pending_contacts: 1,
};
const item: ClosureOrder = {
  order_id: 'order',
  version: 7,
  department_id: 'hall',
  starts_at: row.starts_at,
  state: 'desk_due',
  method: 'cash',
  seat_indices: [1, 2],
  refund_kopecks: 32101,
  inside_guests: 2,
  buyer_name: 'Тестовый клиент',
  phone: 'не публиковать',
  contact: 'pending',
  contacted_at: null,
  contacted_by: null,
  refund_id: null,
  reconciliation_pending: null,
};
const plan: ClosurePlan = {
  items: [item],
  refund_kopecks: 32101,
  web_kopecks: 0,
  desk_kopecks: 32101,
  inside_guests: 2,
  preview_hash: 'hash',
};
const orders = 'closures/incident/orders';
const conflict = (code: string) => new StaffError(409, code, code, false);
const shifts = [
  { id: 'foreign', actor_id: 'other', bath_id: 1 },
  { id: 'other-bath', actor_id: 'me', bath_id: 2 },
  { id: 'mine', actor_id: 'me', bath_id: 1, expected_kopecks: 50000 },
];

async function screen(role = 'admin', target = '') {
  const data = { rows: [row], items: [item] };
  const api = {
    all: vi.fn(async (path: string, query?: { filter?: string }) => {
      if (path === 'baths') return [{ id: 1, name: 'Баня' }];
      if (path === 'baths/1/departments') return [{ id: 'hall', name: 'Зал', mode: 'session' }];
      if (path === 'closures') return data.rows;
      if (path === orders)
        return data.items.filter((r) =>
          query?.filter === 'desk_due'
            ? r.state === 'desk_due'
            : query?.filter === 'contact'
              ? ['pending', 'retry'].includes(r.contact)
              : query?.filter === 'inside'
                ? !!r.inside_guests
                : true,
        );
      if (path === 'cashier/shifts') return shifts;
      throw new Error(path);
    }),
    get: vi.fn(async (path: string) => {
      if (path === 'cashier/shifts/mine') return shifts[2];
      if (path === 'orders/order/settlement') return { order_id: 'order', refunded_kopecks: 32101 };
      if (path === 'schedules/hall')
        return {
          schedule: {
            week: {},
            calendar: {},
            exceptions: { [day]: [{ start: '22:17', end: '24:00', gender: 'mixed' }] },
          } as Schedule,
        };
      if (path === 'departments/hall/layout') return { published: { resources: [{ id: 'bench', label: '12' }] } };
      throw new Error(path);
    }),
    send: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: Staff, useValue: api },
      { provide: ActivatedRoute, useValue: { snapshot: { queryParams: { bath_id: 1, order_id: target } } } },
      {
        provide: AdminAuth,
        useValue: {
          employee: () => ({ role, id: 'me' }),
          can: (path: string) => path === 'cashier' || role !== 'cashier',
        },
      },
    ],
  });
  const f = TestBed.createComponent(Page);
  const c = f.componentInstance;
  const ready = async () => {
    await vi.waitFor(() => expect(c.busy()).toBe(false));
    await f.whenStable();
    f.detectChanges();
  };
  await ready();
  const create = async () => {
    c.show('new');
    await ready();
    c.from = day + 'T09:00';
    c.until = day + 'T12:00';
    c.reason = '  Ремонт  ';
  };
  const dialog = vi.spyOn(window, 'confirm').mockReturnValue(true);
  return { c, f, api, data, ready, create, dialog };
}

describe('Emergency closures', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.removeItem('sb-closures');
    localStorage.removeItem('sb-refund');
  });
  it('distinguishes overlapping and resumed restrictions with exclusive ends', () => {
    const start = Date.parse(row.starts_at),
      end = Date.parse(row.ends_at);
    expect([start - 1, start, end].map((t) => closurePeriod(row, t))).toEqual([1, 0, 2]);
    expect(closurePeriod({ ...row, resumed_at: row.created_at }, start)).toBe(3);
    expect(overlapsVisit(row, row.ends_at, day + 'T13:00:00+05:00')).toBe(false);
    expect(overlapsVisit(row, day + 'T08:00:00+05:00', row.starts_at)).toBe(false);
    expect(overlapsVisit(row, day + 'T08:00:00+05:00', day + 'T09:01:00+05:00')).toBe(true);
    for (const text of [' аб ', 'строим\nснова', 'я'.repeat(301), 'test@example.org', '+7 (999) 000-00-00'])
      expect(closureReasonValid(text)).toBe(false);
    expect(closureReasonValid('я'.repeat(300))).toBe(true);
    expect(refundReason('facility_closure')).toBe('Отмена по инициативе бани');
  });
  it('defaults to pause and omits optional fields, rejecting expired, oversized and changed requests', async () => {
    const { c, create, api } = await screen('owner');
    await create();
    const start = c.from;
    c.from = '2097-01-01T10:00';
    expect(c.request).toBeUndefined();
    c.from = start;
    c.until = '2000-01-01T10:00';
    expect(c.request).toBeUndefined();
    c.until = day + 'T12:00';
    api.send.mockResolvedValueOnce(plan);
    await c.inspect();
    expect(api.send.mock.calls[0][1]).toEqual({
      bath_id: 1,
      mode: 'pause',
      starts_at: row.starts_at,
      ends_at: row.ends_at,
      public_reason: 'Ремонт',
    });
    c.reason = 'Плановая проверка';
    await c.apply();
    expect(api.send).toHaveBeenCalledOnce();
    c.invalidate();
    expect(c.preview).toBeUndefined();
  });
  it('takes an exact session from a calendar exception and drops it when the schedule changes', async () => {
    const { c, ready, create, api } = await screen();
    await create();
    c.dep = 'hall';
    c.scopeChanged();
    await ready();
    c.resource = 'bench';
    c.mode = 'session';
    c.sessionDate = day;
    c.modeChanged();
    await ready();
    expect(c.request).toBeUndefined();
    c.slot = 0;
    expect(c.request).toMatchObject({
      department_id: 'hall',
      resource_id: 'bench',
      starts_at: day + 'T22:17:00+05:00',
      ends_at: '2099-12-20T00:00:00+05:00',
    });
    api.send.mockRejectedValueOnce(conflict('session_changed'));
    await c.inspect();
    expect(c.slot).toBe(-1);
    expect(api.get.mock.calls.filter(([url]) => url === 'schedules/hall')).toHaveLength(2);
  });
  it('requires a new decision after a concurrent change and preserves the exact receipt on a lost reply', async () => {
    const { c, create, api, dialog } = await screen();
    await create();
    c.mode = 'cancel';
    api.send
      .mockResolvedValueOnce(plan)
      .mockRejectedValueOnce(conflict('closure_changed'))
      .mockResolvedValueOnce({ ...plan, preview_hash: 'new' })
      .mockRejectedValueOnce(new StaffError(0, '', 'offline', true))
      .mockResolvedValueOnce({ closure_id: 'incident', version: 1, affected: 1, refund_kopecks: 32101 });
    await c.inspect();
    await c.apply();
    expect(c.preview?.plan.preview_hash).toBe('new');
    expect(api.send).toHaveBeenCalledTimes(3);
    expect(dialog.mock.calls[0][0]).toContain('Внутри — 2');
    expect(api.send.mock.calls[1][1]).toEqual({ ...api.send.mock.calls[0][1], preview_hash: 'hash' });
    await c.apply();
    expect(c.pending).toBeDefined();
    await c.apply();
    expect(api.send).toHaveBeenCalledTimes(4);
    await c.retry();
    expect(api.send.mock.calls[4]).toEqual(api.send.mock.calls[3]);
    expect(api.send.mock.calls[4][1].preview_hash).toBe('new');
    expect(new Set(api.send.mock.calls.map((call) => call[5])).size).toBe(4);
    expect(c.created?.closure_id).toBe('incident');
    expect(c.section).toBe('journal');
    expect(c.pending).toBeUndefined();
  });
  it.each(['closure_limit', 'group_review', 'payment_mismatch', 'allocation_mismatch', 'duplicate_closure'])(
    'handles %s safely',
    async (code) => {
      const { c, create, api } = await screen();
      await create();
      api.send.mockRejectedValueOnce(conflict(code));
      await c.inspect();
      expect(c.preview).toBeUndefined();
      if (code === 'duplicate_closure') expect(c.section).toBe('journal');
      else expect(c.error()).toContain(code === 'closure_limit' ? '500' : 'проверка');
    },
  );
  it('resumes one future closure while the department restriction remains in force', async () => {
    const { c, api, data } = await screen();
    await c.open(row);
    c.resumeReason = 'Работы завершены';
    data.rows = [
      { ...row, resumed_at: row.created_at, resumed_by: 'me', version: 4 },
      { ...row, closure_id: 'other', department_id: 'hall' },
    ];
    api.send.mockResolvedValueOnce({ closure_id: 'incident', version: 4 });
    await c.resume(row);
    expect(api.send.mock.calls[0].slice(0, 2)).toEqual([
      'closures/incident/resume',
      { version: 3, reason: 'Работы завершены' },
    ]);
    expect(c.group(1).map((r) => r.closure_id)).toEqual(['other']);
    expect(c.group(3).map((r) => r.closure_id)).toEqual(['incident']);
    expect(c.canResume(c.selected!)).toBe(false);
  });
  it('keeps cashier tasks private and uses only the current cashier shift for a single payout', async () => {
    const { c, f, data, api } = await screen('cashier', 'order');
    expect(allowed('controller', 'closures', true)).toBe(false);
    expect(allowed('cashier', 'closures', true)).toBe(true);
    expect(c.section).toBe('orders');
    expect(c.items[0].phone).toBeNull();
    expect(f.nativeElement.textContent).not.toContain('Тестовый клиент');
    expect(c.canResume(row)).toBe(false);
    const task = c.items[0];
    await c.contact(task, 'retry');
    expect(api.send).not.toHaveBeenCalled();
    api.send.mockImplementationOnce(async () => {
      data.items = [{ ...item, state: 'desk_paid', version: 8 }];
      data.rows = [{ ...row, desk_due_kopecks: 0 }];
      return { order_id: 'order', version: 8 };
    });
    await c.settle(task);
    expect(api.send.mock.calls[0].slice(0, 2)).toEqual([
      orders + '/order/settle',
      { version: 7, shift_id: 'mine', expected_amount_kopecks: 32101 },
    ]);
    expect(c.selected?.desk_due_kopecks).toBe(0);
    expect(c.shift?.id).toBe('mine');
    expect(c.items).toHaveLength(0);
    await c.settle(task);
    expect(api.send).toHaveBeenCalledOnce();
  });
  it('replays a timed out payout exactly once even after rate limiting and a failed follow-up read', async () => {
    const { c, api, data, dialog } = await screen();
    await c.open(row, 'desk_due');
    api.send
      .mockRejectedValueOnce(new StaffError(408, '', 'timeout', false))
      .mockRejectedValueOnce(new StaffError(429, '', 'wait', false))
      .mockImplementationOnce(async () => {
        data.items = [{ ...item, state: 'desk_paid', version: 8 }];
        data.rows = [{ ...row, desk_due_kopecks: 0 }];
        api.get.mockRejectedValueOnce(new Error('offline'));
        return { order_id: item.order_id, version: 8 };
      });
    await c.settle(item);
    await c.retry();
    expect(c.pending).toBeDefined();
    await c.retry();
    expect(c.pending).toBeUndefined();
    expect(c.error()).toContain('offline');
    expect(c.note()).toContain('зарегистрирован');
    await c.retry();
    expect(api.send).toHaveBeenCalledTimes(3);
    expect(api.send.mock.calls[2]).toEqual(api.send.mock.calls[0]);
    expect(api.send.mock.calls[1]).toEqual(api.send.mock.calls[0]);
    expect(dialog).toHaveBeenCalledOnce();
  });
  it('refreshes the shared row version after a call and rejects a stale payout', async () => {
    const { c, api, data } = await screen();
    await c.open(row, 'contact');
    api.send.mockImplementationOnce(async () => {
      data.items = [{ ...item, contact: 'retry', contacted_at: row.created_at, contacted_by: 'me', version: 8 }];
      return { order_id: 'order', version: 8 };
    });
    await c.contact(c.items[0], 'retry');
    expect(api.send.mock.calls[0][1]).toEqual({ version: 7, contact: 'retry' });
    expect(c.items[0].version).toBe(8);
    expect(c.note()).toContain('me');
    data.items = [{ ...item, version: 9 }];
    await c.settle(c.items[0]);
    expect(api.send).toHaveBeenCalledOnce();
    expect(c.items[0].version).toBe(9);
  });
  it.each(['insufficient_cash', 'version_conflict', 'refund_changed'])('keeps the task open on %s', async (code) => {
    const { c, api } = await screen();
    await c.open(row, 'desk_due');
    api.send.mockRejectedValueOnce(conflict(code));
    await c.settle(item);
    expect(c.items).toEqual([item]);
    expect(c.error()).toContain(code === 'insufficient_cash' ? 'недостаточно наличных' : 'Проверьте');
    expect(c.pending).toBeUndefined();
  });
  it('checks a queued web refund via settlement without offering cash', async () => {
    const { c, api, data } = await screen();
    data.items = [{ ...item, state: 'web_queued', method: 'web', reconciliation_pending: true }];
    await c.open(row);
    await c.checkPayment(c.items[0]);
    await c.settle(c.items[0]);
    expect(api.get).toHaveBeenCalledWith('orders/order/settlement');
    expect(api.send).not.toHaveBeenCalled();
  });
  it('polls for actual exits and stops when the last guest leaves, without posting any exit', async () => {
    const { c, api, data } = await screen();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await c.open(row, 'inside');
      data.items = [];
      await vi.advanceTimersByTimeAsync(15000);
      expect(c.items).toEqual([]);
      const count = api.all.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30000);
      expect(api.all).toHaveBeenCalledTimes(count);
      expect(api.send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
