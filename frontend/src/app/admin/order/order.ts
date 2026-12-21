import { OrderSupport } from '../support';
import { viewChild, HostListener, Component, computed, effect, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { rxResource } from '@angular/core/rxjs-interop';
import { map, Observable } from 'rxjs';
import { hasBathAccess } from '../../core/staff-access';
import { BookingApi } from '../../core/api/booking-api';
import { AdminAuth } from '../../core/admin-auth.service';
import { OrderView } from '../../core/models';
import { asApiError, childrenText, dateLong, durationLabel, dateTimeEkb, uuidv4 } from '../../core/format';
import { MoneyPipe } from '../../shared/money.pipe';
import { LoadError } from '../../shared/load-error';
import { adminErrorHandler, adminOrderStatusLabel, canChangeStaffBooking, canMovePaid, isStaffBooking } from '../admin-common';

@Component({
  selector: 'app-admin-order',
  imports: [OrderSupport,RouterLink, FormsModule, MoneyPipe, LoadError],
  templateUrl: './order.html',
  styleUrl: './order.scss',
})
export class AdminOrderPage {
  readonly api = inject(BookingApi);
  private auth = inject(AdminAuth);
  readonly err = adminErrorHandler();
  private readonly query = inject(ActivatedRoute).snapshot.queryParams;
  readonly listParams = {
    bath_id: this.query['bath_id'],
    department_id: this.query['department_id'],
    from: this.query['from'],
    to: this.query['to'],
    issue: this.query['issue'],
  };
  readonly orderId = input.required<string>();
  readonly order = rxResource({
    params: () => this.orderId(),
    stream: ({ params }) => this.api.adminOrder(this.auth.token, params).pipe(
      map((order) => {
        const employee = this.auth.employee();
        if (order.id !== params || (employee && !hasBathAccess(employee, Number(order.banya.id))))
          throw { code: 'not_found', message: 'Заказ недоступен. Проверьте номер и доступ к бане.' };
        return order;
      }),
    ),
  });
  private readonly actorIds = computed(() => {
    const history = this.order.hasValue() ? this.order.value().history : [];
    return [...new Set(history.flatMap((event) => event.actorId && !event.actorName ? [event.actorId] : []))].sort();
  }, { equal: (a, b) => a.length === b.length && a.every((id, i) => id === b[i]) });
  private readonly authors = rxResource({
    params: () => this.actorIds().length ? this.actorIds() : undefined,
    stream: ({ params }) => this.api.adminHistoryAuthors(this.auth.token, params),
  });
  readonly cancellation = signal(false);
  readonly saving = signal(false);
  readonly actionError = signal('');
  readonly actionDone = signal(false);
  readonly needsRefresh = signal(false);
  readonly retryCancellation = signal<Observable<OrderView> | undefined>(undefined);
  private readonly refreshing = signal(false);
  reason = '';

  private support = viewChild(OrderSupport);
  retainsAccess(ids: number[]) {
    return this.order.hasValue() && ids.includes(Number(this.order.value().banya.id));
  }
  dirty(): boolean {
    const support = this.support();
    const cash = support?.cash();
    return !!((this.cancellation() && this.reason.trim()) || support?.comment.trim() || support?.text.trim() ||
      support?.reason.trim() || cash?.reason.trim() || cash?.pending || cash?.busy());
  }
  @HostListener('window:beforeunload', ['$event']) leave(e: BeforeUnloadEvent) {
    if (this.dirty()) e.preventDefault();
  }

  constructor() {
    effect(() => {
      if (!this.refreshing() || this.order.status() !== 'resolved') return;
      this.refreshing.set(false);
      this.needsRefresh.set(false);
      this.actionError.set('Карточка обновлена. Проверьте текущее состояние брони.');
    });
  }

  @HostListener('document:visibilitychange') refresh(){if(!document.hidden&&!this.dirty()&&!this.saving()&&!this.retryCancellation())this.order.reload()}
  kids(o: OrderView): string { return childrenText(o.guests.children); }
  label = adminOrderStatusLabel;
  duration = durationLabel;
  long(d: string): string { return dateLong(d); }
  time(iso: string): string { return dateTimeEkb(iso); }
  isStaff = isStaffBooking;
  canChange = canChangeStaffBooking;
  canMovePaid = canMovePaid;
  readonly moved = this.query['moved'] === '1';
  author(event: OrderView['history'][number]): string | undefined {
    if (event.actorName) return event.actorName;
    if (!event.actorId) return undefined;
    const names = this.authors.hasValue() ? this.authors.value() : {};
    return names[event.actorId] ?? `Сотрудник · ID ${event.actorId}`;
  }

  cancelBooking(o: OrderView): void {
    const reason = this.reason.trim();
    if (!reason || this.saving() || this.retryCancellation() || this.needsRefresh() || this.order.isLoading() || !this.canChange(o)) return;
    this.sendCancellation(this.api.cancelStaffBooking(this.auth.token, o, reason, uuidv4()));
  }

  repeatCancellation(): void {
    const request = this.retryCancellation();
    if (request && !this.saving()) this.sendCancellation(request);
  }

  reloadOrder(): void {
    if (this.needsRefresh()) this.refreshing.set(true);
    this.order.reload();
  }

  private sendCancellation(request: Observable<OrderView>): void {
    this.saving.set(true);
    this.actionError.set('');
    request.subscribe({
      next: (cancelled) => {
        const history = this.order.hasValue() ? this.order.value().history : [];
        this.order.set({ ...cancelled, history });
        this.order.reload();
        this.retryCancellation.set(undefined);
        this.reason = '';
        this.cancellation.set(false);
        this.saving.set(false);
        this.actionDone.set(true);
      },
      error: (e: unknown) => {
        this.saving.set(false);
        const error = asApiError(e);
        this.retryCancellation.set(error.code === 'network' || error.code === 'unknown' ? request : undefined);
        this.needsRefresh.set(error.conflictKind === 'version' || error.code === 'expired');
        this.actionError.set(this.err(e));
      },
    });
  }
  payText(o: OrderView): string {
    if (o.bookingSource === 'cashier' && o.status === 'confirmed' && o.testTender) {
      if (o.fullyReturned) return 'Полный возврат на кассе';
      const method = o.testTender === 'cash' ? 'наличными' : 'картой';
      return 'Оплачено на кассе ' + method + (o.returnedSeats?.length ? ' · частичный возврат' : '');
    }
    if (!o.paymentStatus) return 'Нет данных об оплате';
    return {
      partially_paid:'Частично оплачено', none: 'Платёж не проводился', pending: 'Результат уточняется', accepted: 'Успешно',
      declined: 'Отказ', rejected: 'Отклонена', unavailable: 'Данные временно недоступны',
    }[o.paymentStatus];
  }
}
