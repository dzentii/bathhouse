import { describe, it, expect } from 'vitest';
import { accessLabel, accessState, effectiveBaths, nextBoundary, validateTemporary } from './staff-access';
import { Employee } from './api/contract';
import { employeeChanges } from '../admin/employees';

const t = { starts_at: '2027-01-02T01:00:00+05:00', ends_at: '2027-01-02T09:00:00+05:00', bath_ids: [2] };
const from = Date.parse(t.starts_at);
const end = Date.parse(t.ends_at);
const user = {
  active: true,
  role: 'manager',
  version: 3,
  bath_ids: [1],
  temporary_access: t,
  effective_bath_ids: [1, 2],
} as Employee;

describe('Temporary bath assignments', () => {
  it('distinguishes unlimited and empty assignments and never copies a temporary bath into the permanent list', () => {
    expect(accessLabel(null)).toBe('Все бани');
    expect(accessLabel([])).toBe('Нет доступа к баням');
    expect(effectiveBaths({ ...user, effective_bath_ids: null })).toBeNull();
    expect(effectiveBaths({ ...user, effective_bath_ids: [] })).toEqual([]);
    expect(effectiveBaths({ ...user, effective_bath_ids: undefined })).toEqual([1]);
    expect(employeeChanges(user, { ...user, display_name: 'Новое имя' })).toEqual({
      version: 3,
      display_name: 'Новое имя',
    });
  });
  it('starts inclusively, ends exclusively and keeps an expired assignment visible', () => {
    expect(accessState(t, from - 1)).toBe('Запланировано');
    expect(nextBoundary(t, from - 1)).toBe(from);
    expect(accessState(t, from)).toBe('Действует');
    expect(nextBoundary(t, from)).toBe(end);
    expect(accessState(t, end)).toBe('Истекло');
    expect(nextBoundary(t, end)).toBe(Infinity);
  });
  it('only accepts additional distinct baths for an active restricted employee, at most 100 total', () => {
    for (const bath_ids of [[], [1], [2, 2], Array.from({ length: 100 }, (_, i) => i + 2)])
      expect(() => validateTemporary(user, { ...t, bath_ids }, from)).toThrow();
    for (const changes of [{ active: false }, { role: 'owner' as const }, { bath_ids: null }])
      expect(() => validateTemporary({ ...user, ...changes }, t, from)).toThrow();
    expect(validateTemporary({ ...user, bath_ids: [] }, t, from)).toEqual(t);
    expect(
      validateTemporary(user, { ...t, bath_ids: Array.from({ length: 99 }, (_, i) => i + 2) }, from).bath_ids,
    ).toHaveLength(99);
    expect(() => validateTemporary(user, t, end)).toThrow();
    expect(() => validateTemporary(user, { ...t, starts_at: t.ends_at }, from)).toThrow();
  });
});
