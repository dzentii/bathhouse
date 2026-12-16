import type { Employee, ManagedBath, TemporaryAccess } from './api/contract';

export function effectiveBaths(e: Employee) {
  return e.effective_bath_ids === undefined ? e.bath_ids : e.effective_bath_ids;
}

export function hasBathAccess(employee: Employee, id: number) {
  const ids = effectiveBaths(employee);
  return ids == null || ids.includes(id);
}

export function accessLabel(ids: Employee['bath_ids'], baths: ManagedBath[] = []) {
  if (ids == null) return 'Все бани';
  if (!ids.length) return 'Нет доступа к баням';
  return ids.map((id) => baths.find((b) => b.id === id)?.name ?? 'Баня №' + id).join(', ');
}

export function accessState(t: TemporaryAccess, now = Date.now()) {
  if (now < Date.parse(t.starts_at)) return 'Запланировано';
  return now < Date.parse(t.ends_at) ? 'Действует' : 'Истекло';
}

export function nextBoundary(t?: TemporaryAccess, now = Date.now()) {
  if (!t) return Infinity;
  const start = Date.parse(t.starts_at),
    end = Date.parse(t.ends_at);
  return start > now ? start : end > now ? end : Infinity;
}

export function validateTemporary(employee: Employee, grant: TemporaryAccess, now = Date.now()) {
  const ids = grant.bath_ids;
  if (!employee.active || employee.role === 'owner' || employee.bath_ids == null)
    throw new Error('Временный доступ возможен только для активного сотрудника с ограниченным списком бань.');
  if (!ids.length || new Set(ids).size !== ids.length || ids.some((id) => employee.bath_ids!.includes(id)))
    throw new Error('Выберите дополнительные бани без повторов и пересечений с постоянным списком.');
  if (ids.length + employee.bath_ids.length > 100) throw new Error('Суммарно можно назначить до 100 бань.');
  const start = Date.parse(grant.starts_at),
    end = Date.parse(grant.ends_at);
  if (!(start < end && end > now))
    throw new Error('Укажите начало и конец периода. Конец должен быть в будущем и позже начала.');
  return grant;
}
