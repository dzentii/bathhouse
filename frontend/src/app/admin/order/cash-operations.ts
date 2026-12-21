import { Component, Input, OnChanges, SimpleChanges, output } from '@angular/core';
import { HandoffResult, Order, Shift, ShiftSale } from '../../core/api/contract';
import { StaffError } from '../../core/api/staff';
import { OrderView } from '../../core/models';
import { uuidv4 } from '../../core/format';
import { Workspace, controls } from '../workspace';
import { shifts, shiftMoney, verifySales } from '../shifts';

type Handoff = {
  action: 'offer' | 'withdraw';
  version: number;
  shift_id: string;
  reason: string;
};
type Correction = {
  version: number;
  shift_id: string;
  shift_version: number;
  expected_amount_kopecks: number;
  test_tender: 'cash' | 'card';
  reason: string;
};
type Request = { key: string; path: string; body: Handoff | Correction };
const restriction = 'Исправить можно только тестовую продажу билета в открытой смене без возвратов.';

export function validCashReason(value: string) {
  const size = Array.from(value.trim()).length;
  return size >= 3 && size <= 500 && !/[\p{Cc}\p{Zl}\p{Zp}@]|(?:\d[\s()+-]*){7}/u.test(value);
}

@Component({
  selector: 'cash-operations',
  imports: controls,
  templateUrl: './cash-operations.html',
})
export class CashOperations extends Workspace implements OnChanges {
  @Input({ required: true }) order!: OrderView;
  @Input() blocked = false;
  readonly reload = output<'order' | 'tender'>();
  readonly shiftMoney = shiftMoney;
  remaining = 0;
  targets?: Shift[];
  selected = '';
  shift?: Shift;
  correction?: Omit<Correction, 'reason'>;
  journal = '';
  reason = '';
  loading = false;
  loadError = false;
  awaitingOrder = false;
  pending?: Request;
  private timer?: ReturnType<typeof setInterval>;
  private correctedShift?: Shift;

  constructor() {
    super();
    this.life.onDestroy(() => clearInterval(this.timer));
  }

  get locked() {
    return this.busy() || this.awaitingOrder || !!this.pending;
  }
  get disabled() {
    return this.blocked || this.locked || this.loading;
  }
  get validReason() {
    return validCashReason(this.reason);
  }
  get target() {
    return this.targets?.find((s) => s.id === (this.order.handoffShiftId || this.selected));
  }
  get ticketSale() {
    const o = this.order;
    return (
      this.admin &&
      o.bookingSource === 'cashier' &&
      o.status === 'confirmed' &&
      !!o.shiftId &&
      !!o.testTender &&
      o.quote.total > 0 &&
      !o.refunded &&
      !o.closureDue &&
      !o.fullyReturned &&
      !o.returnedSeats?.length
    );
  }
  get canCorrect() {
    return (
      this.ticketSale &&
      !this.order.hasMoveAdjustment &&
      this.shift?.id === this.order.shiftId &&
      this.shift?.test_mode &&
      !this.shift.closed_at &&
      this.shift.bath_id === Number(this.order.banya.id)
    );
  }
  private seconds() {
    const o = this.order;
    if (!this.admin || o.bookingSource !== 'cashier' || o.status !== 'held' || !o.holdExpiresAt) return 0;
    // holdExpiresAt is already adjusted to the server clock in the HTTP adapter.
    return Math.max(0, Math.ceil((Date.parse(o.holdExpiresAt) - Date.now()) / 1000));
  }
  ngOnChanges(changes: SimpleChanges) {
    if (!changes['order']) return;
    const previous: OrderView | undefined = changes['order'].previousValue;
    if (previous?.id !== this.order.id || previous?.refunded !== this.order.refunded) {
      this.pending = undefined;
      this.correctedShift = undefined;
      this.error.set('');
      this.note.set('');
      this.journal = '';
    }
    this.awaitingOrder = false;
    this.resetForm();
    clearInterval(this.timer);
    this.remaining = this.seconds();
    if (this.remaining) {
      this.timer = setInterval(() => {
        this.remaining = this.seconds();
        if (!this.remaining) {
          clearInterval(this.timer);
          this.resetForm();
        }
        this.cd.markForCheck();
      }, 1000);
    }
    if (this.correctedShift && this.correctedShift.id === this.order.shiftId) {
      this.shift = this.correctedShift;
      this.correctedShift = undefined;
    } else {
      this.journal = '';
      void this.readShifts();
    }
  }
  resetForm() {
    this.correction = undefined;
    this.selected = '';
    this.reason = '';
  }
  private async readShifts() {
    const o = this.order;
    this.targets = undefined;
    this.shift = undefined;
    this.loadError = false;
    this.loading = true;
    try {
      if (this.remaining && o.staffActorId) {
        const bath = Number(o.banya.id);
        const rows = await this.api.all<Shift>(shifts, { status: 'open', bath_id: bath });
        if (this.order === o)
          this.targets = rows.filter((s) => !s.closed_at && s.bath_id === bath && s.actor_id !== o.staffActorId);
      } else if (this.ticketSale && o.shiftId) {
        const shift = await this.api.get<Shift>(shifts + '/' + encodeURIComponent(o.shiftId));
        if (this.order === o) this.shift = shift;
      }
    } catch {
      if (this.order === o) this.loadError = true;
    } finally {
      if (this.order === o) {
        this.loading = false;
        this.cd.markForCheck();
      }
    }
  }
  handoff() {
    const o = this.order;
    const shift_id = o.handoffShiftId || this.target?.id;
    if (this.disabled || !this.seconds() || !this.validReason || !o.staffActorId || !o.version || !shift_id) return;
    return this.submit({
      key: uuidv4(),
      path: 'cashier/holds/' + encodeURIComponent(o.id) + '/handoff',
      body: {
        action: o.handoffShiftId ? 'withdraw' : 'offer',
        version: o.version,
        shift_id,
        reason: this.reason.trim(),
      },
    });
  }
  prepareCorrection() {
    if (this.disabled || !this.canCorrect) return;
    const o = this.order;
    return this.run(async () => {
      const [sale, shift] = await Promise.all([
        this.api.get<Order>('orders/' + encodeURIComponent(o.id)),
        this.api.get<Shift>(shifts + '/' + encodeURIComponent(o.shiftId!)),
      ]);
      if (this.order !== o) return;
      this.shift = shift;
      if (
        !this.canCorrect ||
        sale.id !== o.id ||
        sale.booking_source !== 'cashier' ||
        sale.status !== 'confirmed' ||
        sale.shift_id !== shift.id ||
        sale.returned_seats?.length ||
        sale.refunded_kopecks
      ) {
        this.reloadOrder();
        throw new Error(restriction);
      }
      if (sale.version !== o.version || sale.amount_kopecks !== o.quote.total || sale.test_tender !== o.testTender) {
        this.reloadOrder();
        throw new Error('Продажа изменилась. Проверьте сумму и способ расчёта заново.');
      }
      this.correction = {
        version: sale.version,
        shift_id: shift.id,
        shift_version: shift.version,
        expected_amount_kopecks: sale.amount_kopecks,
        test_tender: sale.test_tender === 'cash' ? 'card' : 'cash',
      };
    });
  }
  correct() {
    if (this.disabled || !this.canCorrect || !this.validReason || !this.correction) return;
    return this.submit({
      key: uuidv4(),
      path: 'orders/' + encodeURIComponent(this.order.id) + '/tender-correction',
      body: { ...this.correction, reason: this.reason.trim() },
    });
  }
  reloadOrder(kind: 'order' | 'tender' = 'order') {
    this.resetForm();
    this.awaitingOrder = true;
    this.reload.emit(kind);
  }
  retry() {
    if (this.blocked || !this.pending) return;
    return this.submit(this.pending);
  }
  private submit(request: Request) {
    const o = this.order;
    return this.run(async () => {
      const { path, body, key } = request;
      let result: HandoffResult | Shift;
      this.pending = request;
      try {
        result = await this.api.send<HandoffResult | Shift>(path, body, 'POST', {}, false, key);
      } catch (e) {
        if (e instanceof StaffError && !e.uncertain) {
          this.pending = undefined;
          if (e.status === 404 || e.status === 409) {
            this.reloadOrder();
            if (e.code === 'tender_unavailable') throw new Error(restriction);
            if (e.code === 'insufficient_cash')
              throw new Error('Исправление невозможно. Остаток наличных в смене стал бы отрицательным.');
            throw new Error('Данные изменились. Проверьте заказ и смены перед повтором.');
          }
        }
        throw e;
      }
      this.pending = undefined;
      if (this.order.id !== o.id) return;
      if ('action' in result) {
        this.note.set(result.action === 'offer' ? 'Передача предложена.' : 'Передача отозвана.');
        this.reloadOrder();
        return;
      }
      this.shift = result;
      this.correctedShift = result;
      this.note.set('Способ расчёта исправлен. Билет сохранён, повторная печать и оплата не нужны.');
      this.journal = '';
      try {
        const rows = await this.api.all<ShiftSale>(shifts + '/' + encodeURIComponent(result.id) + '/sales');
        const ticket = rows.find((r) => r.order_id === o.id && (r.kind ?? 'ticket') === 'ticket');
        this.journal =
          ticket && verifySales(rows, result)
            ? 'В журнале смены · билет · ' + this.money(ticket.amount_kopecks) + ' · ' + this.names[ticket.test_tender]
            : 'Проверьте журнал и итоги смены.';
      } catch {
        this.journal = 'Не удалось обновить журнал. Проверьте операции в карточке смены.';
      }
      this.reloadOrder('tender');
    });
  }
}
