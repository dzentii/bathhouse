import { Staff } from '../core/api/staff';
import { effect, inject, Signal } from '@angular/core';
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
    if (order.status === 'held') return 'Ждёт оплаты';
    if (order.status === 'confirmed') return 'Подтверждена';
    if (order.status === 'released') return 'Отменена';
  }
  if(order.paymentStatus==='partially_paid' && !order.fullyReturned)return 'Частично оплачено';
  return STATUS_LABEL[order.status];
}

export function canChangeStaffBooking(order: OrderView): boolean {
  if (!isStaffBooking(order) || !order.version) return false;
  const held = order.status === 'held' && order.department.mode === 'sauna' &&
    !!order.holdExpiresAt && Date.parse(order.holdExpiresAt) > Date.now();
  return (order.status === 'confirmed' || held) && beforeVisit(order);
}

export function canMovePaid(order: OrderView): boolean {
  return !order.pendingMove && (order.bookingSource === 'web' || order.bookingSource === 'cashier') &&
    order.status === 'confirmed' && !!order.version && !!order.ticketToken &&
    order.department.mode !== 'info' && !order.balanceDue && !order.closureDue &&
    !order.fullyReturned && !order.returnedSeats?.length && !order.refunded &&
    !order.enteredSeats?.length && (!order.cancelledAt || !!order.reviewedAt) && beforeVisit(order);
}

function beforeVisit(order: OrderView) {
  const today = todayEkb();
  const visit = order.selection;
  return visit.date > today || (visit.date === today && toMinutes(visit.start) > nowEkbMinutes());
}

/** Справочник бань и отделений для фильтров админки. */
export function catalogResource(fixedOrder?: Signal<OrderView | null | undefined>) {
  const api = inject(BookingApi);
  const staff = inject(Staff);
  const auth = inject(AdminAuth);
  // A move stays within the order's department. Avoid loading every bath
  // while waiting for the order and reuse the location from its quote.
  return rxResource<CatalogEntry[], { employee: ReturnType<typeof auth.employee>; order?: OrderView | null }>({
    params: () => ({ employee: auth.employee(), order: fixedOrder?.() }),
    stream: ({ params }) => {
      const order = params.order;
      if (order === null) return of([]);
      if (order) return of([{ banya: order.banya, departments: [order.department] }]);
      if (!api.isDemo) return staff.catalog();
      return api.getBanyas().pipe(
        switchMap((bs) => (bs.length ? forkJoin(bs.map((b) => api.getBanya(b.id))) : of([]))),
      );
    },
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

// Keep only a validated selection. Stale IDs never trigger a request for another bath.
export function rememberDepartment(bath: Signal<string>, dep: Signal<string>, list: Signal<Department[]>) {
  effect(() => {
    const id = bath(), selected = dep();
    if (id && list().some(d => d.id === selected)) {
      sessionStorage.setItem('sb-staff:bath', id);
      sessionStorage.setItem('sb-staff:dep:' + id, selected);
    }
  });
}
