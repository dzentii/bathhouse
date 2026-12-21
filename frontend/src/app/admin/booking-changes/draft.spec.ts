import { describe, expect, it } from 'vitest';
import type { BookingConfig, ManagedDepartment, Schedule, Tariff } from '../../core/api/contract';
import { allowed } from '../../core/admin-auth.service';
import { addDays } from '../../core/format';
import { basisPoints, ChangeDraft, dayDraftSummary, newSlot } from './draft';
import { comparePlan, compareSchedule, compareTariffs, PlanItem } from './comparison';

const today = '2026-12-16';
const session = { id: 'one', mode: 'session' } as ManagedDepartment;
const other = { ...session, id: 'two' };
const sauna = { ...session, id: 'sauna', mode: 'sauna' } as ManagedDepartment;
const draftForToday = () => {
  const d = new ChangeDraft();
  d.days[0].date = today;
  d.from = today;
  return d;
};

describe('Bulk change date summary', () => {
  it('explains an unchanged date without showing the full editor', () => {
    expect(dayDraftSummary({ date: today, type: '', mode: 'keep', slots: [newSlot()] })).toBe(
      '16.12.2026 · тип дня без изменений · расписание без изменений',
    );
  });

  it('summarizes closures, resets and custom intervals', () => {
    expect(dayDraftSummary({ date: today, type: 'holiday', mode: 'closed', slots: [] })).toBe(
      '16.12.2026 · праздник · закрыть день',
    );
    expect(dayDraftSummary({ date: today, type: '', mode: 'custom', slots: [newSlot()] })).toBe(
      '16.12.2026 · тип дня без изменений · 1 интервал',
    );
  });
});

describe('Booking changes', () => {
  it('only allows managers, owners and administrators to open the route', () => {
    for (const role of ['owner', 'admin', 'manager'] as const)
      expect(allowed(role, 'booking-changes', false)).toBe(true);
    for (const role of ['controller', 'cashier', 'accountant'] as const)
      expect(allowed(role, 'booking-changes', true)).toBe(false);
  });

  it('separates type overrides, closure, custom intervals and reset without leaking hidden fields', () => {
    const d = draftForToday(),
      day = d.days[0];
    const build = () => d.build([session, sauna], undefined, today);
    expect(build).toThrow();
    day.type = 'weekend';
    expect(build()).toEqual({ department_ids: ['one', 'sauna'], days: [{ date: today, day_type: 'weekend' }] });
    day.type = '';
    day.mode = 'closed';
    expect(build().days).toEqual([{ date: today, slots: [] }]);
    day.type = 'default';
    day.mode = 'reset';
    expect(build().days).toEqual([{ date: today, day_type: 'default', reset_slots: true }]);
    day.mode = 'custom';
    day.type = 'holiday';
    day.slots.push({ start: '22:00', end: '24:00', gender: 'female' });
    const body = build();
    expect(body.days).toEqual([{ date: today, day_type: 'holiday', slots: day.slots }]);
    day.slots[0].start = '08:30';
    expect(body.days?.[0].slots?.[0]).toEqual(newSlot());
    day.slots[0].end = '22:01';
    expect(build).toThrow();
    day.slots = [];
    expect(build).toThrow();
  });

  it('validates unique future or current dates and distinct department limits', () => {
    const d = draftForToday();
    d.days[0].type = 'weekday';
    const build = () => d.build([session], undefined, today);
    for (const date of ['2026-12-15', '2027-02-29', '', '2026-13-01']) {
      d.days[0].date = date;
      expect(build).toThrow();
    }
    d.days = Array.from({ length: 90 }, (_, i) => ({ ...d.days[0], date: addDays(today, i) }));
    expect(build().days).toHaveLength(90);
    d.addDay();
    expect(build).toThrow();
    d.days.pop();
    d.days[1].date = today;
    expect(build).toThrow();
    d.days.pop();
    d.days.shift();
    const targets = Array.from({ length: 20 }, (_, i) => ({ ...session, id: String(i) }));
    expect(d.build(targets, undefined, today).department_ids).toHaveLength(20);
    for (const invalid of [[], [session, session], [...targets, session]]) {
      expect(() => d.build(invalid, undefined, today)).toThrow();
    }
  });

  it('accepts localized percentage points with no rounding of excess digits', () => {
    expect(basisPoints('+12,50')).toBe(1250);
    expect(basisPoints('−99.99')).toBe(-9999);
    expect(basisPoints('1000')).toBe(100000);
    expect(basisPoints('0.01')).toBe(1);
    for (const invalid of ['-100', '1000.01', '1e2', '1.234', '', '0', '-0,00']) expect(basisPoints(invalid)).toBe(0);
  });

  it('restricts price fields by mode and omits the optional end date', () => {
    const d = draftForToday();
    d.action = 'price';
    d.percent = '12,50';
    d.fields.add('adult');
    const build = () => d.build([session], undefined, today);
    expect(build()).toEqual({
      department_ids: ['one'],
      price_change: {
        valid_from: today,
        fields: ['adult'],
        basis_points: 1250,
      },
    });
    d.until = today;
    expect(build).toThrow();
    d.until = addDays(today, 1);
    d.from = addDays(today, -1);
    expect(build).toThrow();
    d.from = today;
    expect(() => d.build([sauna], undefined, today)).toThrow();
    expect(() => d.build([session, sauna], undefined, today)).toThrow();
    d.fields = new Set(['hourly', 'extra_hourly']);
    expect(d.build([sauna], undefined, today).price_change).toEqual({
      valid_from: today,
      valid_until: d.until,
      fields: ['hourly', 'extra_hourly'],
      basis_points: 1250,
    });
  });

  it('copies only from a separate same-mode source and restores only a single target', () => {
    const d = draftForToday();
    d.action = 'copy';
    d.source = other.id;
    expect(() => d.build([session], other)).toThrow();
    d.parts.add('policy');
    d.parts.add('exceptions');
    expect(() => d.build([other], other)).toThrow();
    expect(() => d.build([sauna], other)).toThrow();
    expect(d.build([session], other)).toEqual({
      department_ids: ['one'],
      source_department_id: 'two',
      copy: ['policy', 'exceptions'],
    });
    d.action = 'restore';
    d.restore = 'booking-audit:0';
    expect(() => d.build([session])).toThrow();
    d.restore = 'booking-audit:123';
    expect(() => d.build([session, other])).toThrow();
    expect(d.build([session], other)).toEqual({ department_ids: ['one'], restore_before: d.restore });
  });

  it('compares server schedule, prices and future ages, rejecting mismatched versions', () => {
    const schedule: Schedule = { week: {}, calendar: {}, exceptions: {} };
    expect(compareSchedule(schedule, { ...schedule, exceptions: { [today]: [] } })[0]).toMatchObject({
      before: 'По неделе',
      after: 'Закрыто',
    });
    const rule = {
      id: 'a',
      valid_from: today,
      valid_until: '2027-01-01',
      day_types: ['weekday'],
      start_minute: 0,
      end_minute: 1440,
      duration_minutes: 60,
      adult_kopecks: 101,
      child_kopecks: 0,
    } as Tariff;
    const diff = compareTariffs({ rules: [rule] }, { rules: [{ ...rule, adult_kopecks: 114 }] }, false);
    expect(diff[0].after).toContain('1,14 ₽');
    expect(diff[0].after).toContain('до 2027-01-01');
    const versions = { schedule_version: 1, tariff_version: 1, policy_version: 1 };
    const cfg = { ...versions, id: session.id } as BookingConfig;
    const row = {
      ...versions,
      department_id: session.id,
      proposed_policy: {
        age_schedule: [{ valid_from: '2027-01-01', child_from_age: 4, full_from_age: 9 }],
      },
    } as PlanItem;
    expect(comparePlan(cfg, row)[0].after).toContain('2027-01-01 · детский с 4');
    expect(() => comparePlan({ ...cfg, policy_version: 2 }, row)).toThrow();
  });
});
