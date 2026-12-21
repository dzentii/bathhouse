import { expect, it } from 'vitest';
import { passDays } from './extras';
import type { BookingConfig } from '../core/api/contract';

it('оставляет только совпадающие кассовые сеансы выбранного месяца', () => {
  const slot = { start: '10:00', end: '11:00', gender: 'mixed' };
  const cfg = { schedule: { week: Object.fromEntries(Array.from({ length: 7 }, (_, i) => [i, [slot]])),
    exceptions: {
      '2028-02-25': [],
      '2028-02-26': [{ ...slot, channel: 'online' }],
      '2028-02-27': [{ ...slot, end: '12:00' }],
      '2028-02-28': [{ ...slot, channel: 'counter' }],
    },
  } } as unknown as BookingConfig;
  expect(passDays(cfg, '2028-02-24', '10:00', '11:00')).toEqual(['2028-02-24', '2028-02-28', '2028-02-29']);
});
