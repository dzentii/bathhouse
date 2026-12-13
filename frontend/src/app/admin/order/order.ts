import { Component, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { rxResource } from '@angular/core/rxjs-interop';
import { BookingApi } from '../../core/api/booking-api';
import { AdminAuth } from '../../core/admin-auth.service';
import { OrderStatus, OrderView } from '../../core/models';
import { STATUS_LABEL, childrenText, dateLong, timeEkb, todayEkb, nowEkbMinutes, toMinutes, uuidv4 } from '../../core/format';
import { MoneyPipe } from '../../shared/money.pipe';
import { LoadError } from '../../shared/load-error';
import { adminErrorHandler } from '../admin-common';

@Component({
  selector: 'app-admin-order',
  imports: [RouterLink, FormsModule, MoneyPipe, LoadError],
  templateUrl: './order.html',
  styleUrl: './order.scss',
})
export class AdminOrderPage {
  private api = inject(BookingApi);
  private auth = inject(AdminAuth);
  readonly err = adminErrorHandler();
  readonly orderId = input.required<string>();
  readonly order = rxResource({ params: () => this.orderId(), stream: ({ params }) => this.api.adminOrder(this.auth.token, params) });
  readonly cancellation = signal(false);
  readonly saving = signal(false);
  readonly actionError = signal('');
  readonly actionDone = signal(false);
  reason = '';
  private lastCancellation?: { signature: string; key: string };

  kids(o: OrderView): string { return childrenText(o.guests.children); }
  label(s: OrderStatus): string { return STATUS_LABEL[s]; }
  long(d: string): string { return dateLong(d); }
  time(iso: string): string { return timeEkb(iso); }
  isStaff(o: OrderView): boolean { return o.bookingSource === 'phone' || o.bookingSource === 'front_desk'; }
  canChange(o: OrderView): boolean {
    const today = todayEkb();
    return this.isStaff(o) && o.status === 'confirmed' && (o.selection.date > today ||
      o.selection.date === today && toMinutes(o.selection.start) > nowEkbMinutes());
  }
  cancelBooking(o: OrderView): void {
    const reason = this.reason.trim();
    if (!reason || this.saving() || !this.canChange(o)) return;
    const signature = JSON.stringify([o.id, o.version, reason]);
    if (this.lastCancellation?.signature !== signature) this.lastCancellation = { signature, key: uuidv4() };
    this.saving.set(true);
    this.actionError.set('');
    this.api.cancelStaffBooking(this.auth.token, o, reason, this.lastCancellation.key).subscribe({
      next: (cancelled) => {
        this.order.set({ ...cancelled, history: o.history });
        this.order.reload();
        this.lastCancellation = undefined;
        this.reason = '';
        this.cancellation.set(false);
        this.saving.set(false);
        this.actionDone.set(true);
      },
      error: (e: unknown) => {
        this.saving.set(false);
        this.actionError.set(this.err(e));
      },
    });
  }
  payText(s: OrderStatus): string {
    return ({ draft: 'Не выполнялась — выбор не удержан', confirmed: 'Успешно', declined: 'Отказ', held: 'Ожидает оплаты', expired: 'Не выполнена — удержание истекло', released: 'Не выполнена — выбор изменён', pending: 'Результат уточняется' } as Record<OrderStatus, string>)[s];
  }
}
