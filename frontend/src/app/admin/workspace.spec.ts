import { describe, it, expect } from 'vitest';
import { allowed } from '../core/admin-auth.service';
import { ownShift, verifySales } from './shifts';
import { layoutDelta } from './hall';
import { intersection } from './closures';
import { employeeChanges } from './employees';
import { csvCell, reportingRange } from './reports';
import { changes } from './logs';
import { Shift, ShiftSale, Layout, Block, Employee } from '../core/api/contract';
import { captureClaim, readClaim, forgetClaim } from '../core/claim';

describe('Staff operations', () => {
  it('restricts direct routes and global bath creation', () => {
    for (const role of ['manager', 'cashier', 'accountant', 'controller'] as const) {
      expect(allowed(role, 'issues', true)).toBe(false);
      expect(allowed(role, 'orders/:orderId', true)).toBe(false);
      expect(allowed(role, 'employees', true)).toBe(false);
      expect(allowed(role, 'visitor-recovery', true)).toBe(false);
    }
    for (const role of ['owner', 'admin'] as const) {
      expect(allowed(role, 'issues', false)).toBe(true);
      expect(allowed(role, 'reports', false)).toBe(true);
    }
    expect(allowed('accountant', 'reports', false)).toBe(true);
    expect(allowed('controller', 'visits', false)).toBe(true);
    expect(allowed('controller', 'cashier', true)).toBe(false);
    expect(allowed('controller', 'reports', true)).toBe(false);
    expect(allowed('admin', 'baths/new', false)).toBe(false);
    expect(allowed('owner', 'employees', true)).toBe(true);
    expect(allowed('owner', 'visitor-recovery', true)).toBe(true);
    expect(allowed('admin', 'visitor-recovery', true)).toBe(false);
    expect(allowed('manager', 'departments', false)).toBe(true);
    expect(allowed('cashier', 'schedule', false)).toBe(true);
    expect(allowed('accountant', 'shifts', false)).toBe(true);
    expect(allowed('accountant', 'cashier', true)).toBe(false);
  });
  it('keeps global, empty and unchanged scopes distinct', () => {
    const e = { role: 'cashier', version: 2, bath_ids: [1] } as Employee;
    expect(employeeChanges(e, e)).toEqual({ version: 2 });
    expect(employeeChanges(e, { ...e, bath_ids: [] }).bath_ids).toEqual([]);
    expect(employeeChanges(e, { ...e, role: 'owner' }).bath_ids).toBeNull();
  });
  it('retains the actor’s open shift across midnight and reconciles each tender', () => {
    const s = {
      actor_id: 'A',
      bath_id: 3,
      opened_at: '2025-01-01',
      count: 2,
      cash_kopecks: 500,
      card_kopecks: 700,
    } as Shift;
    expect(
      ownShift([{ ...s, bath_id: 4 }, { ...s, actor_id: 'B' }, { ...s, closed_at: '2025-03-10' }, s], 'A', 3),
    ).toBe(s);
    const rows = [
      { test_tender: 'cash', amount_kopecks: 500 },
      { test_tender: 'card', amount_kopecks: 700 },
    ] as ShiftSale[];
    expect(verifySales(rows, s)).toBe(true);
    const extra = [
      { kind: 'overtime', test_tender: 'cash', amount_kopecks: 150 },
      { kind: 'refund', test_tender: 'card', amount_kopecks: -300 },
    ] as ShiftSale[];
    expect(verifySales([...rows, ...extra], { ...s, count: 4, cash_kopecks: 650, card_kopecks: 400 })).toBe(true);
    expect(verifySales(rows, { ...s, count: 1 })).toBe(false);
  });
  it('preserves revision and sends only edited layout data and removed new IDs', () => {
    const published: Layout = {
      version: 6,
      width: 1000,
      height: 1000,
      elements: [],
      resources: [{ id: '1', label: '1', row: 'A', x: 10, y: 15, width: 32, height: 20, rotation: 0 }],
    };
    const plan = structuredClone(published);
    plan.resources.push({ ...plan.resources[0], id: '2', label: '2' });
    const state = { published, draft: { revision: 7, plan } };
    const edited = structuredClone(published);
    edited.resources[0].rotation = 90;
    expect(layoutDelta(state, edited)).toEqual({
      version: 6,
      revision: 7,
      resources: edited.resources,
      remove_new_ids: ['2'],
    });
  });
  it('uses the exact block intersection and one version', () => {
    const b = {
      resource_ids: ['A', 'B'],
      version: 6,
      starts_at: '2026-03-10T09:00:00Z',
      ends_at: '2026-03-10T11:00:00Z',
    } as Block;
    expect(intersection(b, ['A', 'C'], '2026-03-10T08:30:00Z', '2026-03-10T10:00:00Z')).toEqual({
      resource_ids: ['A'],
      version: 6,
      starts_at: b.starts_at,
      ends_at: '2026-03-10T10:00:00Z',
    });
    expect(intersection(b, ['A'], b.ends_at, '2026-03-10T12:00:00Z')).toBeUndefined();
  });
  it('counts calendar days inclusively and escapes CSV formula cells', () => {
    expect(reportingRange('2026-12-19', '2027-01-01')).toBe(true);
    expect(reportingRange('2026-12-19', '2027-01-02')).toBe(false);
    expect(reportingRange('2026-02-29', '2026-03-01')).toBe(false);
    expect(reportingRange('2026-03-01', '2026-02-28')).toBe(false);
    expect(reportingRange('', '')).toBe(false);
    expect(csvCell('=1+1')).toContain("'=1+1");
  });
  it('excludes credentials and raw payloads from audit differences', () => {
    expect(
      changes({ active: false }, { active: true, password: 'ignored', token: 'ignored', unknown: { secret: 1 } }),
    ).toEqual(['Активность · нет → да']);
  });
  it('removes claim from the URL before routing and reuses its key in this tab', () => {
    const url = '/payment/abcd#claim=one';
    history.replaceState(null, '', url);
    captureClaim();
    expect(location.hash).toBe('');
    const c = readClaim('abcd');
    expect(c?.secret).toBe('one');
    history.replaceState(null, '', url);
    captureClaim();
    expect(readClaim('abcd')).toEqual(c);
    forgetClaim('abcd');
    history.replaceState(null, '', '/');
  });
});
