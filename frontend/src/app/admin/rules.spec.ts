import { describe, expect, it } from 'vitest';
import { scheduleDaySummary, tariffSummary, tariffMinute } from './rules';

describe('tariff summary', () => {
  const rule = {
    id: 'hidden-id',
    valid_from: '2026-09-30',
    valid_until: '2100-01-01',
    day_types: ['weekday', 'weekend'] as Array<'weekday' | 'weekend' | 'holiday'>,
    start_minute: 0,
    end_minute: 1440,
    duration_minutes: 90,
    adult_kopecks: 32000,
    child_kopecks: 22000,
    hourly_kopecks: 0,
    extra_hourly_kopecks: 0,
  };

  it('shows the conditions and prices without exposing identifiers', () => {
    const summary = tariffSummary(rule);
    expect(summary).toContain('Будни, Выходные · весь день');
    expect(summary).toContain('с 30.09.2026 до 01.01.2100 (не включая)');
    expect(summary).toContain('90 мин · взрослый 320 ₽ · ребёнок 220 ₽');
    expect(summary).not.toContain('hidden-id');
  });

  it('shows a partial day as clock time', () => {
    expect(tariffSummary({ ...rule, start_minute: 510, end_minute: 765 })).toContain(
      '08:30–12:45',
    );
  });
});

describe('schedule day summary', () => {
  it('states when the bath is closed', () => {
    expect(scheduleDaySummary('Понедельник', [])).toBe('Понедельник · закрыто');
  });

  it('summarizes intervals without hiding the time span', () => {
    expect(
      scheduleDaySummary('Суббота', [
        { start: '09:00', end: '11:00', gender: 'mixed' },
        { start: '11:30', end: '13:00', gender: 'female' },
      ]),
    ).toBe('Суббота · 2 интервала · 09:00–13:00');
  });
});

it('converts clock inputs to tariff boundaries without losing midnight', () => {
  expect(tariffMinute('00:00')).toBe(0);
  expect(tariffMinute('00:00', true)).toBe(1440);
  expect(tariffMinute('08:30')).toBe(510);
  expect(tariffMinute('23:59', true)).toBe(1439);
  expect(tariffMinute('', true)).toBe(-1);
});
