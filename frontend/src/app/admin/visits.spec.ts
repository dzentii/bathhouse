import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it, vi } from 'vitest';
import { AdminAuth } from '../core/admin-auth.service';
import { Staff, StaffError } from '../core/api/staff';
import type { TestVisit } from '../core/api/contract';
import { Page } from './visits';

const id = '11111111-2222-4333-a444-555555555555';
const row: TestVisit = {
  bath_id: 3,
  department_id: 'hall',
  order_number: '10000001',
  order_id: id,
  visit_revision: '22222222-3333-4444-a555-666666666666',
  entered_at: '2026-03-20T14:00:00Z',
  scheduled_end: '2099-03-20T15:00:00Z',
  exited_at: null,
  test_mode: true,
  guests: 2,
  overtime_seconds: 0,
};

async function screen(role = 'admin') {
  const api = {
    all: vi.fn().mockResolvedValue([]),
    get: vi
      .fn()
      .mockImplementation(async (path: string) =>
        path === 'operations' ? { items: [{ inside_guests: 3 }] } : { items: [row] },
      ),
    send: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: Staff, useValue: api },
      {
        provide: AdminAuth,
        useValue: { employee: () => ({ role }), can: () => role === 'admin' || role === 'owner' },
      },
    ],
  });
  const f = TestBed.createComponent(Page);
  const p = f.componentInstance;
  await vi.waitFor(() => expect(p.busy()).toBe(false));
  p.bath = 3;
  p.dep = 'hall';
  p.cd.markForCheck();
  return { api, p, f };
}

describe('Visit journal', () => {
  it('shows the participant summary once and keeps the order number in details', async () => {
    const { f } = await screen();
    f.detectChanges();
    const text = f.nativeElement.textContent as string;
    expect(text.match(/Вся группа/g)).toHaveLength(1);
    expect(text).toContain('Номер заказа');
    expect(text).toContain('10000001');
  });

  it('shows order links only to staff who can open them', async () => {
    const { f } = await screen('cashier');
    f.detectChanges();
    expect(f.nativeElement.querySelector('a[href*="/admin/orders/"]')).toBeNull();
    expect(f.nativeElement.textContent).toContain('10000001');
  });

  it('formats elapsed time in readable units', async () => {
    const { p } = await screen();
    expect(p.elapsed(0)).toBe('нет');
    expect(p.elapsed(59)).toBe('59 с');
    expect(p.elapsed(3660)).toBe('1 ч 1 мин');
    expect(p.elapsed(90000)).toBe('1 д 1 ч');
  });

  it.each(['controller', 'manager', 'cashier'])('hides corrections from %s', async (role) => {
    const { p, f, api } = await screen(role);
    f.detectChanges();
    expect(f.nativeElement.textContent).not.toContain('Отменить ошибочный');
    expect(p.canCheck).toBe(role !== 'manager');
    await p.beginCorrection(row);
    expect(p.correction).toBeUndefined();
    expect(api.get).not.toHaveBeenCalledWith('operations', expect.anything());
  });

  it('refetches missing revisions, trims reasons, never applies an old confirmation to a new entry', async () => {
    const { p, api } = await screen('owner');
    await p.beginCorrection({ ...row, visit_revision: '' });
    expect(p.correction?.row.visit_revision).toBe(row.visit_revision);
    for (const text of ['   ', 'а'.repeat(301)]) {
      p.correction!.reason = text;
      await p.confirmCorrection();
      expect(api.send).not.toHaveBeenCalled();
    }
    const next = { ...row, visit_revision: '33333333-4444-4555-a666-777777777777' };
    p.correction!.reason = '  Ошибка  ';
    api.send.mockRejectedValueOnce(new StaffError(409, 'visit_changed', '', false));
    api.get.mockResolvedValueOnce({ items: [next] });
    await p.confirmCorrection();
    expect(api.send).toHaveBeenCalledWith('orders/' + id + '/visit-correction', {
      bath_id: 3,
      department_id: 'hall',
      seat_index: 0,
      visit_revision: row.visit_revision,
      action: 'undo_enter',
      reason: 'Ошибка',
    });
    expect(p.error()).toContain('уже изменена');
    expect(p.correction?.reason).toBe('  Ошибка  ');
    await p.confirmCorrection();
    expect(api.send).toHaveBeenCalledTimes(1);
    await p.beginCorrection(p.rows[0]);
    expect(p.correction?.row.visit_revision).toBe(next.visit_revision);
    expect(api.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    [409, 'walkin_capacity', 'недостаточно'],
    [409, 'overtime_paid', 'уже оплачена'],
    [404, 'not_found', 'не найдена'],
  ] as const)('shows failed corrections %i %s and keeps input', async (status, code, label) => {
    const { p, api } = await screen();
    const closed = { ...row, seat_index: 2, exited_at: row.entered_at };
    expect(p.correctable({ ...closed, overtime_paid: true })).toBe(false);
    expect(p.correctable({ ...row, scheduled_end: row.entered_at })).toBe(false);
    await p.beginCorrection(closed);
    p.correction!.reason = 'Ошибка выхода';
    api.send.mockRejectedValueOnce(new StaffError(status, code, '', false));
    await p.confirmCorrection();
    expect(api.send).toHaveBeenCalledWith(
      'orders/' + id + '/visit-correction',
      expect.objectContaining({ seat_index: 2, action: 'undo_exit' }),
    );
    expect(p.error()).toContain(label);
    expect(p.correction?.reason).toBe('Ошибка выхода');
  });

  it('preserves filters for overdue visits, refreshes the actual amount and headcount on undo_exit', async () => {
    const { p, api } = await screen();
    p.status = 'overdue';
    p.off = 25;
    const past = { ...row, scheduled_end: '2026-03-20T17:00:00Z' };
    const earlier = { ...past, scheduled_end: '2026-03-19T17:00:00Z', seat_index: 1 };
    api.get.mockResolvedValueOnce({ items: [past, earlier] });
    await p.fetch();
    expect(api.get).toHaveBeenCalledWith('visits', {
      bath_id: 3,
      department_id: 'hall',
      status: 'overdue',
      limit: 25,
      offset: 25,
    });
    expect(p.rows[0]).toEqual(earlier);
    p.status = 'exited';
    await p.beginCorrection({ ...past, exited_at: past.scheduled_end, visit_revision: 'previous' });
    p.correction!.reason = 'Неверный выход';
    api.get.mockResolvedValueOnce({ items: [{ ...past, overtime_kopecks: 500 }] });
    await p.confirmCorrection();
    expect(p.status).toBe('inside');
    expect(p.inside).toBe(3);
    expect(p.rows[0]).toMatchObject({ visit_revision: row.visit_revision, overtime_kopecks: 500 });
    expect(p.correction).toBeUndefined();
  });

  it('rejects UUID, does not admit by order number and clears a lookup after changes', async () => {
    const { p, api } = await screen('controller');
    p.changeNumber(id);
    await p.lookup();
    expect(api.send).not.toHaveBeenCalled();
    p.changeNumber('10000001');
    api.send.mockResolvedValueOnce({ order_id: id });
    await p.lookup();
    expect(api.send).toHaveBeenCalledWith('tickets/lookup', {
      order_id: '10000001',
      bath_id: 3,
      department_id: 'hall',
    });
    expect(p.found).toBeDefined();
    await p.visit('enter');
    expect(api.send).toHaveBeenCalledTimes(1);
    p.changeNumber('1000000');
    expect(p.found).toBeUndefined();
    p.changeNumber('10000001');
    api.send.mockRejectedValueOnce(new StaffError(404, 'not_found', '', false));
    await p.lookup();
    expect(p.error()).toContain('номер заказа, баню и отделение');
  });

  it.each([
    ['012345-6789ab cdefgh jkmnpq', false],
    ['BAN3.' + id + '.2.1.qr', true],
    ['future-qr', true],
  ] as const)(
    'preserves input through verification and a retried visit (%s)',
    async (code, scan) => {
      const { p, api } = await screen('controller');
      const body = { code, bath_id: 3, department_id: 'hall' };
      api.send
        .mockResolvedValueOnce({ admission_state: 'available', visit: body })
        .mockRejectedValueOnce(new StaffError(0, 'offline', '', true))
        .mockResolvedValueOnce(row);
      await p.verify(code, scan);
      await p.visit('enter');
      await p.visit('enter');
      expect(api.send.mock.calls[0].slice(0, 2)).toEqual(['tickets/verify', body]);
      expect(api.send.mock.calls[1].slice(0, 2)).toEqual([
        'tickets/visit',
        { ...body, action: 'enter' },
      ]);
      expect(api.send.mock.calls[1]).toEqual(api.send.mock.calls[2]);
      expect(api.send.mock.calls[1][5]).not.toBe(api.send.mock.calls[0][5]);
      expect(p.ticket).toBeUndefined();
      expect(p.code).toBe('');
    },
  );
});
