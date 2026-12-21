import { describe, it, expect } from 'vitest';
import { agePolicy, groupError, requiredSeats, validAges, validSchedule } from './family';

describe('session policies', () => {
  const base = { child_from_age: 3, full_from_age: 8, max_minors_per_adult: 0 };
  const dated = {
    valid_from: '2027-01-01',
    child_from_age: 4,
    full_from_age: 12,
    max_minors_per_adult: 2,
  };
  it('selects the most recent policy on the local date of the visit', () => {
    const cfg = {
      ...base,
      age_schedule: [{ ...dated, valid_from: '2027-02-01', full_from_age: 13 }, dated],
    };
    const g = { adults: 1, children: [8, 12] };
    expect(requiredSeats(g, agePolicy(cfg, '2026-12-31'))).toBe(3);
    expect(requiredSeats(g, agePolicy(cfg, '2027-01-01'))).toBe(2);
    expect(requiredSeats(g, agePolicy(cfg, '2027-02-10'))).toBe(1);
  });
  it('counts all minors for guardians and includes infants in capacity even when seats are free', () => {
    const g = { adults: 2, children: [0] };
    expect(groupError(g, base, 2, 2)).toContain('другой сеанс');
    expect(groupError(g, base, 0, 2)).toContain('другой сеанс');
    expect(groupError(g, base, undefined, 2)).toBe('');
    const family = { adults: 2, children: [0, 12, 17], guardianSeats: [1, 1, 1] };
    expect(groupError(family, base, 5)).toBe('');
    expect(groupError(family, base, 5, 0)).toContain('нужно мест');
    expect(groupError(family, base, 5, 4)).toBe('');
    expect(groupError(family, dated, 5, 4)).toContain('до 2');
    expect(groupError({ ...family, guardianSeats: [1, 1, 2] }, dated, 5, 4)).toBe('');
  });
  it('accepts clearing the schedule but rejects duplicates, invalid dates and missing limits', () => {
    expect(validSchedule([], dated.valid_from)).toBe(true);
    expect(validSchedule([dated, dated], '2026-01-01')).toBe(false);
    expect(validSchedule([{ ...dated, valid_from: '2027-02-29' }], '2026-01-01')).toBe(false);
    expect(validSchedule([dated], dated.valid_from)).toBe(false);
    expect(validAges({ ...dated, child_from_age: 12 })).toBe(false);
    expect(validAges({ ...dated, max_minors_per_adult: undefined })).toBe(false);
  });
});
