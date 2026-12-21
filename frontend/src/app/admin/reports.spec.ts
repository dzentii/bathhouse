import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminAuth } from '../core/admin-auth.service';
import { Accounting } from '../core/api/accounting';
import { Staff } from '../core/api/staff';
import { Page, operationCountLabel, reportDepartmentLabel } from './reports';

const period = { from: '2026-12-14', to: '2026-12-14' };
const summary = { ...period, totals: { test_paid_kopecks: 0 }, departments: [], days: [] };
const attendance = {
  expected_guests: 4,
  entered_guests: 3,
  inside_guests: 2,
  late_guests: 1,
  no_show_guests: 1,
  overtime_guest_seconds: 90,
  reserved_resources: 2,
  released_orders: 3,
  expired_holds: 5,
  staff_cancellations: 2,
  facility_orders: 1,
};
const performance = {
  calculated_at: '2026-12-14T19:05:00Z',
  turnover: {
    gross_kopecks: 10000,
    refunded_kopecks: 12015,
    net_kopecks: -2015,
    withheld_kopecks: 300,
    web_net_kopecks: -2015,
    card_net_kopecks: 0,
    cash_net_kopecks: 0,
    overtime_kopecks: 0,
    shift_net_kopecks: 0,
    unmatched_count: 2,
    unmatched_net_kopecks: 0,
  },
  movements: [
    {
      date: period.from,
      bath_id: 1,
      department_id: 'a',
      shift_id: '',
      valid_shift: true,
      method: 'web',
      kind: 'deposit',
      reason: '',
      count: 1,
      gross_kopecks: 10000,
      refunded_kopecks: 0,
      withheld_kopecks: 0,
    },
    {
      date: period.from,
      bath_id: 1,
      department_id: 'b',
      shift_id: '',
      valid_shift: false,
      method: 'cash',
      kind: 'refund',
      reason: 'customer_request',
      count: 1,
      gross_kopecks: 0,
      refunded_kopecks: 500,
      withheld_kopecks: 0,
    },
  ],
  closed_shifts: [
    {
      bath_id: 1,
      shift_id: 'shift',
      closed_at: '2026-12-13T19:15:00Z',
      expected_kopecks: 10000,
      actual_kopecks: 9900,
      difference_kopecks: -100,
    },
  ],
  attendance,
  sessions: [
    {
      ...attendance,
      bath_id: 1,
      department_id: 'a',
      mode: 'session',
      starts_at: '2026-12-14T11:00:00Z',
      ends_at: '2026-12-14T12:00:00Z',
      reference_resources: 10,
    },
    {
      ...attendance,
      bath_id: 1,
      department_id: 'b',
      mode: 'info',
      starts_at: '2026-12-13T19:00:00Z',
      ends_at: '2026-12-14T19:00:00Z',
      reserved_resources: 0,
      reference_resources: 0,
    },
  ],
};

describe('Period report and accounting CSV', () => {
  it('uses the department name and labels an unavailable name as a code', () => {
    const departments = [{ id: 'a', name: 'Женское общее' }];
    expect(reportDepartmentLabel('a', departments)).toBe('Женское общее');
    expect(reportDepartmentLabel('missing', departments)).toBe('Код отделения: missing');
  });

  it('uses the right Russian form for operation counts', () => {
    expect([1, 2, 5, 21].map(operationCountLabel)).toEqual([
      '1 операция',
      '2 операции',
      '5 операций',
      '21 операция',
    ]);
  });

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: AdminAuth,
          useValue: { token: 'staff', employee: () => ({ role: 'accountant' }), can: () => false },
        },
        {
          provide: Staff,
          useValue: {
            all: vi.fn().mockResolvedValue([{ id: 1 }]),
            get: vi.fn().mockResolvedValue({ ...summary, performance }),
            send: vi.fn(),
          },
        },
      ],
    });
  });

  async function screen() {
    const f = TestBed.createComponent(Page);
    const p = f.componentInstance;
    const idle = async () => {
      await vi.waitFor(() => expect(p.busy()).toBe(false));
      f.detectChanges();
    };
    await idle();
    return {
      p,
      el: f.nativeElement as HTMLElement,
      idle,
      get: vi.mocked(p.api.get),
      send: vi.mocked(p.api.send),
    };
  }

  it('uses the entire last day for reconciliation, including month boundaries', async () => {
    const { p } = await screen();
    p.from = '2026-12-25';
    p.to = '2026-12-31';
    p.useSummaryDates();
    expect(p.start).toBe('2026-12-25T00:00');
    expect(p.end).toBe('2027-01-01T00:00');
    expect(p.saleRange).toBe(true);
  });

  it('uses the period endpoint for one day, preserves signed values, guest counts and zero capacity', async () => {
    const { p, get, el } = await screen();
    expect(get).toHaveBeenCalledWith(
      'reports/period',
      expect.objectContaining({ from: p.today, to: p.today }),
    );
    expect(el.textContent).toContain('15.12.2026, 00:05');
    expect(el.textContent).toContain('−20,15 ₽');
    expect(el.querySelector('[role=alert]')?.textContent).toContain('операций 2 · итог 0 ₽');
    expect(el.querySelectorAll('tr.invalid')).toHaveLength(1);
    expect(el.querySelector('tr.invalid')?.textContent).toContain('По просьбе клиента');
    expect(el.textContent).toContain('Недостача −1 ₽');
    expect(el.querySelector('a[href*="shift=shift"]')).toBeTruthy();
    const rows = el.querySelectorAll('table[aria-label="Посещения и загрузка"] tbody tr');
    expect([...rows[0].querySelectorAll('td')].slice(2, 10).map((x) => x.textContent?.trim())).toEqual([
      '2',
      '10',
      '4',
      '3',
      '2',
      '1',
      '1',
      '1,5',
    ]);
    expect(rows[1].textContent).toContain('2026-12-14');
    expect(rows[1].textContent).not.toMatch(/NaN|Infinity|%/);
  });

  it('keeps archive data separate, hides drawer totals for a department and never exports operations from a snapshot', async () => {
    const { p, get, send, el, idle } = await screen();
    const snapshot = { id: 'old', bath_ids: [1], saved_at: performance.calculated_at, department_id: 'a' };
    get.mockResolvedValueOnce({ snapshot, report: summary });
    p.show('old');
    await idle();
    const archived = () => el.querySelector('section')!;
    expect(archived().textContent).toContain('Детализация отсутствует');
    expect(archived().textContent).not.toContain('Оборот');
    expect(archived().textContent).not.toContain('Скачать операции CSV');
    send.mockResolvedValueOnce(snapshot);
    const before = {
      ...performance,
      turnover: { ...performance.turnover, net_kopecks: 10000, refunded_kopecks: 0 },
    };
    get
      .mockResolvedValueOnce({ snapshot, report: { ...summary, performance: before } })
      .mockResolvedValueOnce({ items: [snapshot] });
    p.save();
    await idle();
    expect(send).toHaveBeenCalledWith('reports/snapshots', p.filter);
    expect(archived().querySelector('.net')?.textContent).toContain('100 ₽');
    expect(archived().textContent).not.toContain('Закрытые смены');
    expect(el.querySelectorAll('.net')[1].textContent).toContain('−20,15 ₽');
    expect(el.textContent?.match(/Скачать операции CSV/g)).toHaveLength(1);
  });

  it('limits rendered movement rows and resets pagination for a new report', async () => {
    const { p, get, el, idle } = await screen();
    const movements = Array.from({ length: 51 }, (_, n) => ({
      ...performance.movements[0],
      department_id: 'hall-' + n,
    }));
    get.mockResolvedValueOnce({ ...summary, performance: { ...performance, movements } });
    p.refresh();
    await idle();
    const rows = () => el.querySelectorAll('table[aria-label="Группы операций"] tbody tr');
    expect(rows()).toHaveLength(50);
    el.querySelector<HTMLButtonElement>('report-pager button:last-child')!.click();
    await idle();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('hall-50');
    p.refresh();
    await idle();
    expect(rows()).toHaveLength(2);
  });

  function download() {
    const result = TestBed.inject(Accounting).csv({ ...period, bath_id: 3, department_id: 'hall' });
    const http = TestBed.inject(HttpTestingController);
    const req = http.expectOne((r) => r.url === '/api/v1/admin/reports/accounting.csv');
    expect(req.request.method).toBe('GET');
    expect(req.request.headers.get('Authorization')).toBe('Bearer staff');
    expect(req.request.params.get('bath_id')).toBe('3');
    expect(req.request.params.get('department_id')).toBe('hall');
    expect(req.request.params.get('from')).toBe(period.from);
    expect(req.request.params.get('to')).toBe(period.to);
    return { result, req };
  }

  it('passes through the exact CSV Blob and the server filename', async () => {
    const { result, req } = download();
    const blob = new Blob(['\uFEFFДата;Сумма\r\n2026-12-14;-2015'], { type: 'text/csv' });
    req.flush(blob, {
      headers: {
        'Content-Disposition': 'attachment; filename="operations.csv"',
        'Content-Type': 'text/csv; charset=utf-8',
      },
    });
    const file = await result;
    expect(file.name).toBe('operations.csv');
    expect(file.blob).toBe(blob);
  });

  it.each([200, 413])('rejects JSON instead of saving it on HTTP %s', async (status) => {
    const { result, req } = download();
    req.flush(new Blob(['{}'], { type: 'application/json' }), { status, statusText: 'test' });
    await expect(result).rejects.toThrow(status === 413 ? 'Сократите период' : 'не вернул CSV');
  });
});
