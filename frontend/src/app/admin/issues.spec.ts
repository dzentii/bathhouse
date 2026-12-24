import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminAuth } from '../core/admin-auth.service';
import type { IntegrityIssues } from '../core/api/contract';
import { Staff, StaffError } from '../core/api/staff';
import { Page } from './issues';

const row: IntegrityIssues['items'][number] = {
  bath_id: 3,
  department_id: 'hall',
  order_id: 'test-order',
  version: 4,
  code: 'expired_hold',
  action: 'expire_hold',
};
const empty = { scanned: 1, items: [], complete: true };
const first = { ...empty, items: [row] };
const card = { id: row.order_id, version: 5, status: 'expired' };

async function screen(...pages: IntegrityIssues[]) {
  const api = {
    all: vi.fn().mockResolvedValue([{ id: 3, name: 'Баня' }]),
    get: vi.fn(),
    send: vi.fn(),
  };
  for (const page of pages) api.get.mockResolvedValueOnce(page);
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: Staff, useValue: api },
      { provide: AdminAuth, useValue: { employee: () => ({ role: 'admin', bath_ids: [3] }) } },
    ],
  });
  const f = TestBed.createComponent(Page);
  const p = f.componentInstance;
  const idle = async () => {
    await vi.waitFor(() => expect(p.busy()).toBe(false));
    f.detectChanges();
  };
  await idle();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  return { p, api, idle, confirm, el: f.nativeElement as HTMLElement };
}

describe('Staff diagnostics', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([true, false])(
    'keeps only the overdue balance for one order across pages (overdue first %s)',
    async (overdueFirst) => {
      const due = { ...row, code: 'balance_due', action: 'review' } as const;
      const overdue = { ...row, code: 'balance_overdue', action: 'review' } as const;
      const other = { ...due, order_id: 'other' };
      const { p, el, api, idle } = await screen(
        { ...empty, items: [overdueFirst ? overdue : due, row, other], next_after_id: 'next' },
        { ...empty, items: [overdueFirst ? due : overdue] },
      );
      expect(p.rows).toEqual([overdue, row, other]);
      const card = el.querySelector('article')!;
      expect(card.textContent).toContain('Только просмотр');
      expect(card.querySelector('a[href="/admin/orders/test-order"]')).not.toBeNull();
      expect(card.querySelector('button')).toBeNull();
      api.get.mockResolvedValueOnce({ ...empty, items: [due] });
      p.refresh();
      await idle();
      expect(p.rows).toEqual([due]);
      expect(el.textContent).not.toContain('balance_overdue');
      expect(api.send).not.toHaveBeenCalled();
    },
  );

  it('does not expose previous findings when the next page is forbidden', async () => {
    const { p, api, el, idle } = await screen(first);
    api.get
      .mockResolvedValueOnce({ ...first, next_after_id: 'next' })
      .mockRejectedValueOnce(new StaffError(403, '', 'Нет доступа', false));
    p.refresh();
    await idle();
    expect(p.rows).toEqual([]);
    expect(el.querySelector('article')).toBeNull();
    expect(el.textContent).not.toContain('Проблем нет');
    expect(p.next).toBeUndefined();
  });

  it('follows empty pages, accumulates scanned objects and remembers a partial payment check', async () => {
    const { p, api, el, idle } = await screen(
      { ...empty, complete: false, scanned: 50, next_after_id: 'cursor' },
      empty,
    );
    expect(api.get).toHaveBeenLastCalledWith(
      'operations/issues',
      expect.objectContaining({ scope: 'orders', limit: 50, after_id: 'cursor' }),
    );
    expect(p.scanned).toBe(51);
    expect(el.textContent).toContain('Сверка неполная');
    expect(el.textContent).not.toContain('Проблем нет');
    api.get.mockResolvedValueOnce(empty);
    p.orderId = '10000001';
    p.refresh();
    await idle();
    const query = api.get.mock.lastCall![1];
    expect(query.order_id).toBe('10000001');
    expect(query).not.toHaveProperty('after_id');
    expect(p.scanned).toBe(1);
    expect(el.textContent).toContain('Проблем нет');
  });

  it('uses only allowed filters and keeps multiple and unknown findings read-only', async () => {
    const unknown = { ...row, code: 'new_code' } as unknown as typeof row;
    const { p, api, el, idle } = await screen({ ...empty, items: [unknown, { ...row, action: 'review' }] });
    expect(el.querySelectorAll('article')).toHaveLength(2);
    expect(el.textContent).toContain('new_code');
    expect(el.querySelector('article button')).toBeNull();
    p.bath = 3;
    p.dep = 'hall';
    api.get.mockResolvedValueOnce({
      ...empty,
      items: [
        { bath_id: 3, shift_id: 's', difference_kopecks: -7, code: 'cash_discrepancy', action: 'review' },
      ],
    });
    p.changeScope('shifts');
    await idle();
    expect(api.get.mock.lastCall![1]).toEqual({ scope: 'shifts', bath_id: 3, limit: 50 });
    expect(el.textContent).toContain('−0,07 ₽');
    expect(el.textContent).not.toContain('new_code');
    p.bath = 0;
    p.changeScope('catalog');
    expect(p.rows).toHaveLength(0);
    expect(p.canScan).toBe(false);
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it('requires a valid reason, confirmation and an unchanged action on the same version', async () => {
    const { p, api, confirm } = await screen(first);
    p.edit(row);
    for (const invalid of [' ', 'x'.repeat(301)]) {
      p.reason = invalid;
      await p.submit();
    }
    expect(confirm).not.toHaveBeenCalled();
    p.reason = 'Проверили оплату';
    confirm.mockReturnValueOnce(false);
    await p.submit();
    expect(api.get).toHaveBeenCalledTimes(1);
    api.get
      .mockResolvedValueOnce({ ...first, items: [{ ...row, version: 5 }] })
      .mockResolvedValueOnce(card)
      .mockResolvedValueOnce(empty);
    await p.submit();
    expect(api.send).not.toHaveBeenCalled();
    expect(p.order).toEqual(card);
    expect(p.rows).toEqual([]);
  });

  it.each([
    ['expire_hold', 'expired_hold'],
    ['retry_refund_check', 'refund_overdue'],
    ['release_stale', 'allocation_mismatch'],
  ] as const)(
    'replays %s with the same UUID and body without reapplying a stale check',
    async (action, code) => {
      const issue = { ...row, action, code };
      const page = { ...first, items: [issue] };
      const { p, api } = await screen(page);
      api.get.mockResolvedValueOnce(page).mockResolvedValueOnce(card).mockResolvedValueOnce(empty);
      api.send.mockRejectedValueOnce(new StaffError(0, '', 'Сеть', true)).mockResolvedValueOnce({});
      p.edit(issue);
      p.reason = '  Сверили  ';
      await Promise.all([p.submit(), p.submit()]);
      expect(api.send).toHaveBeenCalledTimes(1);
      const args = api.send.mock.calls[0];
      expect(args[0]).toBe('orders/test-order/recover');
      expect(args[1]).toEqual({ version: 4, action, reason: 'Сверили' });
      expect(args[5]).toMatch(/^[a-f0-9-]{36}$/);
      expect(p.pending).toBeDefined();
      p.reason = 'changed';
      await p.retry();
      expect(api.send.mock.calls[1]).toEqual(args);
      expect(p.pending).toBeUndefined();
      expect(api.get).toHaveBeenCalledWith('orders/test-order');
      expect(p.order).toEqual(card);
      expect(p.finished).toBe(true);
      if (action === 'retry_refund_check') expect(p.note()).toContain('не подтверждает зачисление');
    },
  );

  it.each([404, 409, 503])('handles %s without automatically posting another repair', async (status) => {
    const { p, api } = await screen(first);
    api.get.mockResolvedValueOnce(first).mockResolvedValueOnce(card).mockResolvedValueOnce(empty);
    api.send.mockRejectedValueOnce(new StaffError(status, '', 'Ошибка', status === 503));
    p.edit(row);
    p.reason = 'Сверили';
    await p.submit();
    expect(api.send).toHaveBeenCalledTimes(1);
    if (status === 503) {
      expect(p.error()).toContain('позже');
      expect(p.pending).toBeDefined();
    } else {
      expect(p.rows).toEqual([]);
      expect(p.order).toEqual(status === 409 ? card : undefined);
      expect(p.finished).toBe(status === 409);
    }
  });

  it.each(['ready', 'error'])('polls the department until %s after a single sync request', async (status) => {
    const { p, api, idle } = await screen(empty);
    const issue = {
      bath_id: 3,
      department_id: 'hall',
      action: 'sync_retry',
      code: 'sync_error',
      version: 7,
    } as const;
    const catalog = { ...first, items: [issue] };
    p.bath = 3;
    api.get
      .mockResolvedValueOnce(catalog)
      .mockResolvedValueOnce(catalog)
      .mockResolvedValueOnce({ sync_status: 'pending' })
      .mockResolvedValueOnce({ sync_status: status, sync_error: 'Сбой' })
      .mockResolvedValueOnce(empty);
    p.changeScope('catalog');
    await idle();
    expect(api.get.mock.lastCall![1]).toStrictEqual({
      scope: 'catalog',
      bath_id: 3,
      department_id: undefined,
    });
    p.edit(issue);
    p.reason = 'Проверили схему';
    vi.useFakeTimers();
    const submitted = p.submit();
    await vi.advanceTimersByTimeAsync(2000);
    await submitted;
    expect(api.send.mock.calls[0].slice(0, 2)).toEqual([
      'departments/hall/sync-retry',
      { version: 7, reason: 'Проверили схему' },
    ]);
    expect(api.get.mock.calls.filter(([url]) => url === 'departments/hall')).toHaveLength(2);
    expect(p.syncing).toBe(false);
    if (status === 'ready') expect(p.note()).toContain('завершена');
    else expect(p.error()).toContain('Сбой');
  });
});
