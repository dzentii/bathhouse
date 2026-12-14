import { Component, Input, output, OnChanges } from '@angular/core';
import { Workspace, controls } from './workspace';
import { Settlement, Attempt, History } from '../core/api/contract';
import { OrderView } from '../core/models';
import { historyText } from '../core/api/http-booking-api';
import { WHistoryEntry } from '../core/api/wire';
@Component({ selector: 'order-support', imports: controls, templateUrl: './support.html' })
export class OrderSupport extends Workspace implements OnChanges {
  @Input({ required: true }) order!: OrderView;
  reload = output<void>();
  balance?: Settlement;
  attempts: Attempt[] = [];
  unavailable = false;
  reason = '';
  text = '';
  replaces?: number;
  older: OrderView['history'] = [];
  cursor?: OrderView['historyCursor'];
  partial = false;
  states = {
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
    this.cursor = this.order.historyCursor;
    this.older = [];
    this.partial = false;
    this.balance = undefined;
    this.attempts = [];
    this.refresh();
  }
  override refresh() {
    this.run(async () => {
      this.unavailable = false;
      await Promise.all([
        this.api.get<Settlement>(this.path + '/settlement').then((b) => (this.balance = b)),
        this.api
          .all<Attempt>(this.path + '/payments')
          .then((a) => (this.attempts = a))
          .catch(() => (this.unavailable = true)),
      ]);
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
    if (name === 'recover' && (!this.expired || !confirm('Завершить резерв ' + this.order.id + '?'))) return;
    if (name === 'revoke-link' && !confirm('Отозвать ссылку на заказ ' + this.order.id + '?')) return;
    this.run(
      async () => {
        await this.api.send(
          this.path + '/' + name,
          name === 'notes'
            ? { text: this.text.trim(), replaces: this.replaces }
            : { version: this.order.version, ...(name === 'recover' ? { reason: this.reason.trim() } : {}) },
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
