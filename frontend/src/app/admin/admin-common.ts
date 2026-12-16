import { Staff } from '../core/api/staff';
import { inject } from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';
import { forkJoin, of, switchMap } from 'rxjs';
import { BookingApi } from '../core/api/booking-api';
import { AdminAuth } from '../core/admin-auth.service';
import { Banya, Department, OrderView } from '../core/models';
import { STATUS_LABEL, asApiError, nowEkbMinutes, todayEkb, toMinutes } from '../core/format';

export interface CatalogEntry {
  banya: Banya;
  departments: Department[];
}

export function isStaffBooking(order: OrderView): boolean {
  return order.bookingSource === 'phone' || order.bookingSource === 'front_desk';
}

export function adminOrderStatusLabel(order: OrderView): string {
  if (isStaffBooking(order)) {
    if (order.status === 'confirmed') return 'Подтверждена';
    if (order.status === 'released') return 'Отменена';
  }
  if(order.paymentStatus==='partially_paid' && !order.fullyReturned)return 'Частично оплачено';
  return STATUS_LABEL[order.status];
}

export function canChangeStaffBooking(order: OrderView): boolean {
  if (!isStaffBooking(order) || order.status !== 'confirmed' || !order.version) return false;
  const today = todayEkb();
  const visit = order.selection;
  return visit.date > today || (visit.date === today && toMinutes(visit.start) > nowEkbMinutes());
}

/** Справочник бань и отделений для фильтров админки. */
export function catalogResource() {
  const api = inject(BookingApi);
  const staff = inject(Staff);
  const auth = inject(AdminAuth);
  return rxResource<CatalogEntry[], { employee: ReturnType<typeof auth.employee> }>({
    params: () => ({ employee: auth.employee() }),
    stream: () =>
      !api.isDemo
        ? staff.catalog()
        : api.getBanyas().pipe(switchMap((bs) => (bs.length ? forkJoin(bs.map((b) => api.getBanya(b.id))) : of([])))),
  });
}

/** Обработка ошибки закрытого запроса: при потере доступа — на страницу входа. */
export function adminErrorHandler() {
  const auth = inject(AdminAuth);
  return (e: unknown): string => {
    const err = asApiError(e);
    if (err.code === 'unauthorized') auth.expired();
    if (err.code === 'forbidden') return 'Недостаточно прав. Проверьте доступ к бане или обратитесь к владельцу.';
    return err.message;
  };
}
