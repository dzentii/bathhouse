import type { AgeConfig, AgePolicy, AdmissionGroup } from './api/extended';
import type { Guests } from './models';

export function agePolicy(config: AgeConfig | undefined, date: string): AgePolicy {
  const change = config?.age_schedule
    ?.filter((row) => row.valid_from <= date)
    .sort((a, b) => b.valid_from.localeCompare(a.valid_from))[0];
  const rule = change ?? config;
  return {
    child_from_age: rule?.child_from_age ?? 3,
    full_from_age: rule?.full_from_age ?? 8,
    max_minors_per_adult: rule?.max_minors_per_adult ?? 0,
  };
}

export function validSchedule(rows: NonNullable<AgeConfig['age_schedule']>, today: string) {
  return (
    rows.length <= 32 &&
    rows.every((r, i) => {
      const date = Date.parse(r.valid_from + 'T00:00:00Z');
      return (
        validAges(r) &&
        /^\d{4}-\d{2}-\d{2}$/.test(r.valid_from) &&
        Number.isFinite(date) &&
        new Date(date).toISOString().slice(0, 10) === r.valid_from &&
        r.valid_from > (i ? rows[i - 1].valid_from : today)
      );
    })
  );
}

export function validAges(p: Partial<AgePolicy>) {
  const { child_from_age: child, full_from_age: full, max_minors_per_adult: limit } = p;
  return (
    child != null &&
    full != null &&
    limit != null &&
    [child, full, limit].every(Number.isInteger) &&
    child >= 1 &&
    child < full &&
    full <= 18 &&
    limit >= 0 &&
    limit <= 1000
  );
}

export function policyText(p: AgePolicy) {
  return (
    'До ' +
    p.child_from_age +
    ' лет бесплатно, далее детский тариф без места. С ' +
    p.full_from_age +
    ' лет полный тариф и отдельное место. Сопровождающий от 18 лет.' +
    (p.max_minors_per_adult ? ' На одного взрослого до ' + p.max_minors_per_adult + ' детей младше 18 лет.' : '')
  );
}

export function requiredSeats(g: Guests, p: AgePolicy) {
  return g.adults + g.children.filter((age) => age != null && age >= p.full_from_age).length;
}

export function groupError(g: Guests, p: AgePolicy, remaining?: number, seats?: number) {
  if (remaining != null && g.adults + g.children.length > remaining)
    return 'Доступно гостей с детьми — ' + remaining + '. Выберите другой сеанс или измените состав.';
  if (g.adults < 1) return 'Нужен взрослый от 18 лет.';
  const limit = p.max_minors_per_adult;
  const assigned = g.guardianSeats;
  if (
    assigned &&
    (assigned.length !== g.children.length || assigned.some((i) => !Number.isInteger(i) || i < 1 || i > g.adults))
  )
    return 'Проверьте сопровождающего для каждого ребёнка.';
  if (
    limit &&
    (g.children.length > limit * g.adults || assigned?.some((i) => assigned.filter((x) => x === i).length > limit))
  )
    return 'На каждого взрослого допускается до ' + limit + ' детей младше 18 лет.';
  if (seats != null && !g.children.includes(null) && requiredSeats(g, p) !== seats)
    return 'Для группы нужно мест — ' + requiredSeats(g, p) + '. Измените состав или выбор мест.';
  return '';
}

export function groupText(group: AdmissionGroup, labels: string[]) {
  return (
    'Места ' +
    group.seat_indices.map((i) => labels[i - 1] ?? '№' + i).join(', ') +
    ' · Гостей ' +
    group.guests +
    (group.minor_ages?.length ? ' · Возраст детей (лет) ' + group.minor_ages.join(', ') : '')
  );
}
