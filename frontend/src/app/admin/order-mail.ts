import { Component, Input, OnChanges, signal } from '@angular/core';
import { Workspace, controls } from './workspace';

type History = {
  enabled: boolean;
  can_resend: boolean;
  items: {
    kind: string;
    state: string;
    attempts: number;
    created_at: string;
    next_try?: string;
    sent_at?: string;
  }[];
};

@Component({
  selector: 'order-mail',
  imports: [...controls],
  template: `
    @if (allowed) {
      <details class="no-print" (toggle)="panel.open && refreshMail()" #panel>
        <summary>Письма по заказу и повторная отправка</summary>
        @if (history(); as h) {
          @if (!h.enabled) {
            <p>Почтовая отправка отключена.</p>
          } @else {
            <p>Письма со стенда попадают только в локальный ящик.</p>
            @if (h.can_resend) {
              <button
                type="button"
                [disabled]="busy() || h.items[0]?.state === 'pending'"
                (click)="resend()"
              >
                Отправить билет ещё раз
              </button>
            }
          }
          @for (m of h.items; track $index) {
            <p>
              {{ dt(m.created_at) }} · {{ kinds[m.kind] }} · {{ states[m.state] }}
              @if (m.attempts) {
                · Попыток {{ m.attempts }}
              }
              @if (m.next_try && m.attempts) {
                · Следующая попытка {{ dt(m.next_try) }}
              }
            </p>
          } @empty {
            <p>Писем по этому заказу пока нет.</p>
          }
        }
        <button type="button" [disabled]="busy()" (click)="refreshMail()">Обновить журнал</button>
        <work-status [page]="this" />
      </details>
    }
  `,
})
export class OrderMail extends Workspace implements OnChanges {
  @Input({ required: true }) orderId = '';
  readonly history = signal<History | null>(null);
  readonly kinds: Record<string, string> = {
    ticket: 'Билет',
    deposit: 'Предоплата',
    balance: 'Доплата',
    refund: 'Возврат',
    move: 'Перенос',
    reissue: 'Перевыпуск',
    resend: 'Копия билета',
  };
  readonly states: Record<string, string> = {
    pending: 'В очереди',
    failed: 'Ошибка отправки',
    sent: 'Принято почтовым сервером',
    cancelled: 'Отменено',
  };
  get allowed() {
    return ['owner', 'admin', 'cashier'].includes(this.auth.employee()?.role || '');
  }
  ngOnChanges() {
    this.history.set(null);
    this.note.set('');
    this.error.set('');
  }
  refreshMail() {
    return this.run(() => this.loadHistory(this.orderId));
  }
  private async loadHistory(id: string) {
    const data = await this.api.get<History>('orders/' + id + '/mail');
    if (this.orderId === id) this.history.set(data);
  }
  resend() {
    const id = this.orderId;
    return this.run(async () => {
      await this.api.send('orders/' + id + '/mail', {});
      if (id !== this.orderId) return;
      this.note.set('Билет поставлен в очередь на отправку.');
      await this.loadHistory(id);
    });
  }
}
