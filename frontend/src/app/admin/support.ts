import { OrderMail } from './order-mail';
import { Component, Input, output, OnChanges, viewChild } from '@angular/core';
import { CashOperations } from './order/cash-operations';
import { CashVisitorCode } from './visitor-code';
import { Workspace, controls } from './workspace';
import { StaffError } from '../core/api/staff';
import { requireShift } from './shifts';
import { Refund, RefundReason, reasons, OrderSettlement, Operation } from '../core/finance';
import { AdmissionGroup } from '../core/api/extended';
import { groupText } from '../core/family';
import { ReconciliationView } from './reconciliation';
import { RefundPreview, History } from '../core/api/contract';
import { OrderView } from '../core/models';
import { historyText } from '../core/api/http-booking-api';
import { WHistoryEntry } from '../core/api/wire';
@Component({
  selector: 'order-support',
  imports: [...controls, ReconciliationView, CashOperations, CashVisitorCode, OrderMail],
  templateUrl: './support.html',
})
export class OrderSupport extends Workspace implements OnChanges {
  @Input({ required: true }) order!: OrderView;
  reload = output<void>();
  readonly cash = viewChild(CashOperations);
  cashChanged(kind: 'order' | 'tender') {
    this.recalculate = kind === 'tender' || !!this.preview;
    this.preview = undefined;
    this.reload.emit();
  }
  balance?: OrderSettlement;
  refundReason: RefundReason = 'customer_request';
  comment = '';
  statement = '';
  receipt = '';
  reasons = reasons;
  reasonKeys = Object.keys(reasons) as RefundReason[];
  parts = { full: 'Полная оплата', deposit: 'Аванс', balance: 'Доплата', move: 'Доплата за перенос' };
  groupText = groupText;
  get commentRequired() {
    return !!this.preview?.manual_review || this.refundReason === 'staff_error' || this.refundReason === 'other';
  }
  get validReason() {
    const manual = this.preview?.manual_review;
    if (manual && (!this.statement.trim() || !this.receipt.trim() || this.statement.length > 60 || this.receipt.length > 60)) return false;
    return this.comment.length <= (manual ? 300 : 500) && (!this.commentRequired || !!this.comment.trim());
  }
  get groups() {
    return this.order.department.mode === 'session' ? (this.order.quote?.admission_groups ?? []) : [];
  }
  get availableGroups() {
    return this.groups.filter(
      (g) =>
        !this.order.enteredSeats?.includes(g.guardian_seat) &&
        !g.seat_indices.some((i) => this.order.returnedSeats?.includes(i)),
    );
  }
  toggleGroup(group: AdmissionGroup) {
    this.preview = undefined;
    this.indices = this.indices.includes(group.guardian_seat)
      ? this.indices.filter((i) => !group.seat_indices.includes(i))
      : Array.from(new Set([...this.indices, ...group.seat_indices])).sort((a, b) => a - b);
  }
  part = false;
  indices: number[] = [];
  preview?: RefundPreview;
  pendingRefund?: Refund;
  private recalculate = false;
  private currentId = '';
  get closureDue() {
    return this.balance?.closure_due_kopecks ?? this.order.closureDue ?? 0;
  }
  get refundable() {
    const entered = this.order.enteredSeats ?? [];
    const legacyFamily = !this.groups.length && this.order.guests.children.length > 0;
    return (
      this.admin &&
      !this.closureDue &&
      !entered.includes(0) &&
      !(legacyFamily && entered.length) &&
      this.balance?.state !== 'review' &&
      this.balance?.state !== 'returned' &&
      (this.balance?.refund_enabled || this.balance?.late_refund_enabled) &&
      this.order.status === 'confirmed' &&
      !this.order.fullyReturned
    );
  }
  get availableSeats() {
    return (this.order.originalSeats ?? [])
      .map((label, i) => ({ label, index: i + 1 }))
      .filter((s) => !this.order.returnedSeats?.includes(s.index) && !this.order.enteredSeats?.includes(s.index));
  }
  get canSplit() {
    return (
      this.order.department.mode === 'session' &&
      !this.order.guests.children.length &&
      (this.availableSeats.length > 1 || !!this.order.enteredSeats?.length)
    );
  }
  toggleSeat(index: number) {
    this.preview = undefined;
    this.indices = this.indices.includes(index)
      ? this.indices.filter((i) => i !== index)
      : [...this.indices, index].sort((a, b) => a - b);
  }
  private async calculate() {
    this.preview = undefined;
    if (!this.refundable || !this.order.version || this.pendingRefund) return;
    if (this.groups.length) {
      const selected = this.availableGroups.filter((g) => this.indices.includes(g.guardian_seat));
      const seats = new Set(selected.flatMap((g) => g.seat_indices));
      if (!seats.size || seats.size !== this.indices.length || !this.indices.every((i) => seats.has(i)))
        throw new Error('Выберите неиспользованную группу целиком.');
    }
    if (!this.groups.length && this.part && (!this.indices.length || !this.canSplit))
      throw new Error('Проверьте состав возврата.');
    this.preview = await this.api.send<RefundPreview>(this.path + '/refund-preview', {
      version: this.order.version,
      ...(this.balance?.late_refund_enabled ? { manual_review: 'after_start' } : {}),
      ...(this.groups.length || this.part ? { seat_indices: this.indices } : {}),
    });
  }
  private async refundRequest(fn: () => Promise<void>) {
    try {
      await fn();
    } catch (e) {
      if (e instanceof StaffError && !e.uncertain) {
        this.pendingRefund = undefined;
        if (e.code === 'closure_refund_due') {
          this.preview = undefined;
          await this.router.navigate(['/admin/closures'], {
            queryParams: { bath_id: this.order.banya.id, order_id: this.order.id },
          });
          throw new Error('Сначала завершите назначенный возврат в аварийных закрытиях.');
        }
        if (e.code === 'family_group_required' || e.code === 'group_review') {
          this.preview = undefined;
          throw new Error(
            e.code === 'family_group_required'
              ? 'Выберите группу целиком.'
              : 'Требуется проверка состава группы перед возвратом.',
          );
        }
        if (e.code === 'insufficient_cash') throw new Error('В смене недостаточно наличных для возврата.');
        if (e.status === 409) {
          this.preview = undefined;
          this.recalculate = ['refund_changed', 'version_conflict'].includes(e.code);
          this.reload.emit();
        }
      }
      throw e;
    }
  }
  estimate() {
    if (this.cash()?.locked) return;
    this.run(() => this.refundRequest(() => this.calculate()));
  }
  confirmRefund() {
    const preview = this.preview;
    if (!this.refundable || !this.validReason || !preview || this.busy() || this.pendingRefund || this.cash()?.locked)
      return;
    if (
      !confirm(
        'Вернуть ' +
          this.money(preview.refund_kopecks) +
          ' · ' +
          this.names[preview.method] +
          ' по заказу ' +
          this.order.id +
          '?',
      )
    )
      return;
    this.run(() =>
      this.refundRequest(async () => {
        const shift_id =
          preview.method === 'web'
            ? undefined
            : await requireShift(this.api, this.me.id, Number(this.order.banya.id));
        if (this.life.destroyed || this.preview !== preview || !this.validReason || !this.refundable) return;
        this.pendingRefund = {
          ...(preview.manual_review ? {
            manual_review: preview.manual_review,
            statement_ref: this.statement.trim(),
            receipt_ref: this.receipt.trim(),
          } : {}),
          reason: this.refundReason,
          comment: this.comment.trim(),
          version: preview.version,
          seat_indices: preview.seat_indices,
          expected_amount_kopecks: preview.refund_kopecks,
          ...(shift_id ? { shift_id } : {}),
        };
        await this.submitRefund();
      }),
    );
  }
  retryRefund() {
    if (this.admin && this.pendingRefund) this.run(() => this.refundRequest(() => this.submitRefund()));
  }
  private async submitRefund() {
    await this.api.send(this.path + '/refund', this.pendingRefund);
    this.pendingRefund = undefined;
    this.preview = undefined;
    this.part = false;
    this.refundReason = 'customer_request';
    this.statement = this.receipt = this.comment = '';
    this.indices = [];
    try {
      localStorage.setItem('sb-refund', String(Date.now()));
    } catch {}
    this.reload.emit();
  }
  attempts: Operation[] = [];
  unavailable = false;
  reason = '';
  text = '';
  replaces?: number;
  older: OrderView['history'] = [];
  cursor?: OrderView['historyCursor'];
  partial = false;
  states = {
    partially_paid: 'Частично оплачено',
    returned: 'Возвращено',
    paid: 'Оплачено',
    manual_unrecorded: 'Ручная бронь без записи платежа. Долг не установлен',
    no_sale: 'Продажи нет',
    review: 'Нужна сверка',
  };
  statuses = { accepted: 'Принято', rejected: 'Отклонено', declined: 'Отказ', pending: 'Ожидание' };
  links: Record<string, string> = {
    pending: 'Ожидает открытия',
    claimed: 'Открыта',
    revoked: 'Отозвана',
    expired: 'Истекла',
  };
  get path() {
    return 'orders/' + encodeURIComponent(this.order.id);
  }
  get places() {
    const s = this.order.selection;
    return s.kind === 'sauna' ? s.resourceLabel : s.seats.join(', ');
  }
  get expired() {
    const o = this.order;
    return (
      this.params['issue'] === 'expired_hold' &&
      ['held', 'pending', 'declined'].includes(o.status) &&
      !!o.serverHoldExpiresAt &&
      Date.parse(o.serverHoldExpiresAt) <= Date.parse(o.serverTime!)
    );
  }
  get notes() {
    return [...this.older, ...this.order.history].filter((h) => h.noteId);
  }
  replaced(id?: number) {
    return this.notes.some((h) => h.replaces === id);
  }
  ngOnChanges() {
    if (this.currentId !== this.order.id) {
      this.currentId = this.order.id;
      this.refundReason = 'customer_request';
      this.statement = this.receipt = this.comment = '';
      this.indices = [];
      this.part = false;
      this.recalculate = false;
      this.pendingRefund = undefined;
    }
    this.preview = undefined;
    if (!this.canSplit && !this.recalculate) this.part = false;
    if (this.canSplit && this.order.enteredSeats?.length) this.part = true;
    this.indices = this.indices.filter((i) => !this.order.returnedSeats?.includes(i) && !this.order.enteredSeats?.includes(i));
    if (this.groups.length)
      this.indices = this.indices.filter((i) => this.availableGroups.some((g) => g.seat_indices.includes(i)));
    this.cursor = this.order.historyCursor;
    this.older = [];
    this.partial = false;
    this.balance = undefined;
    this.attempts = [];
    this.refresh();
  }
  override refresh() {
    if (this.cash()?.locked && !this.cash()?.awaitingOrder) return;
    this.run(async () => {
      this.unavailable = false;
      await Promise.all([
        this.api.get<OrderSettlement>(this.path + '/settlement').then((b) => (this.balance = b)),
        this.api
          .all<Operation>(this.path + '/payments')
          .then((a) => (this.attempts = a))
          .catch(() => (this.unavailable = true)),
      ]);
      if (this.recalculate) {
        this.recalculate = false;
        if (
          this.refundable &&
          (this.groups.length ? this.indices.length : !this.part || (this.canSplit && this.indices.length))
        ) {
          await this.calculate();
          this.note.set('Расчёт возврата обновлён. Сверьте сумму и способ возврата.');
        } else if (this.indices.length || this.part) {
          this.part = false;
          this.indices = [];
          this.note.set('Состав заказа изменился. Проверьте доступные места.');
        }
      }
    });
  }
  more() {
    this.run(async () => {
      const h = await this.api.get<History>(this.path + '/history', { ...this.cursor, limit: 100 });
      this.partial = !!h.payment_history_unavailable;
      if (this.partial) throw new Error('Платежи временно недоступны. Повторите эту страницу.');
      this.older.unshift(
        ...h.items.reverse().map((e) => {
          const w = e as WHistoryEntry;
          return {
            id: e.id,
            at: e.created_at,
            actorId: e.actor_id,
            actorName: e.actor_name,
            text: historyText(w),
            noteId: w.details?.note_id,
            content: w.details?.text,
            replaces: w.details?.replaces,
          };
        }),
      );
      this.cursor =
        h.next_before && h.next_before_id ? { before: h.next_before, before_id: h.next_before_id } : undefined;
    });
  }
  action(name: string) {
    if (this.cash()?.locked) return;
    if (name === 'recover') {
      if (!this.expired || !this.reason.trim() || this.reason.length > 300) return;
      if (!confirm('Завершить резерв ' + this.order.order_number + '?')) return;
    }
    if (name === 'revoke-link' && !confirm('Отозвать ссылку на заказ ' + this.order.order_number + '?')) return;
    this.run(
      async () => {
        await this.api.send(
          this.path + '/' + name,
          name === 'notes'
            ? { text: this.text.trim(), replaces: this.replaces }
            : {
                version: this.order.version,
                ...(name === 'recover' ? { action: 'expire_hold', reason: this.reason.trim() } : {}),
              },
        );
        if (name === 'recover') this.reason = '';
        if (name === 'notes') {
          this.text = '';
          this.replaces = undefined;
        }
        this.reload.emit();
      },
      async () => this.reload.emit(),
    );
  }
}
