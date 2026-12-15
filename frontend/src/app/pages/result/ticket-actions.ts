import { Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { BookingApi } from '../../core/api/booking-api';
import { CheckoutStore } from '../../core/checkout.store';
import { asApiError, uuidv4 } from '../../core/format';
import type { OrderView } from '../../core/models';

export function eligibleForReissue(o: OrderView, now: number) {
  return (
    !!o.ticketToken &&
    !!o.version &&
    o.status === 'confirmed' &&
    (o.bookingSource ?? 'web') === 'web' &&
    !o.balanceDue &&
    !o.fullyReturned &&
    !o.enteredSeats?.length &&
    o.paymentStatus !== 'partially_paid' &&
    Date.parse(o.visitDeadline ?? '') > now
  );
}

@Component({
  selector: 'ticket-actions',
  template: `
    <div class="cluster">
      <button class="btn btn-primary" [disabled]="busy()" (click)="open()">Открыть билет</button>
      <button class="btn btn-ghost" [disabled]="busy()" (click)="open(true)">
        {{ copied() ? 'Ссылка скопирована' : 'Скопировать ссылку' }}
      </button>
    </div>
    <p class="note">Если потеряли файл, откройте билет и скачайте PDF ещё раз.</p>
    @if (pending()) {
      <p>Результат перевыпуска неизвестен. Повторите тот же запрос.</p>
      <button class="btn btn-ghost" [disabled]="busy()" (click)="reissue()">Повторить запрос перевыпуска</button>
    } @else if (canReissue()) {
      @if (confirming()) {
        <p>
          Прежняя ссылка, общий QR, все индивидуальные QR и ручные коды потеряют силу. Ранее скачанные PDF останутся
          на устройствах, но пройти по ним уже не получится. Гостевые ссылки тоже перестанут действовать.
          Разошлите новые ссылки всем получателям.
        </p>
        <div class="cluster">
          <button class="btn btn-primary" [disabled]="busy()" (click)="reissue()">Подтвердить перевыпуск</button>
          <button class="btn btn-ghost" [disabled]="busy()" (click)="confirming.set(undefined)">Отмена</button>
        </div>
      } @else {
        <p class="note">Если копия попала к постороннему, до первого прохода можно заменить билет.</p>
        <button class="link-btn" [disabled]="busy()" (click)="confirming.set(order().version)">
          Отозвать старый билет и получить новый
        </button>
      }
    }
    @if (message()) {
      <p role="alert">{{ message() }}</p>
    }
  `,
  styles: ':host { display: grid; gap: 12px; max-width: 100%; } .link-btn { text-align: left; }',
})
export class TicketActions {
  private api = inject(BookingApi);
  private store = inject(CheckoutStore);
  private router = inject(Router);
  private life = inject(DestroyRef);
  readonly order = input.required<OrderView>();
  readonly now = input.required<number>();
  readonly updated = output<OrderView>();
  readonly copied = signal(false);
  readonly busy = signal(false);
  readonly message = signal('');
  readonly confirming = signal<number | undefined>(undefined);
  readonly pending = signal<{ version: number; key: string } | undefined>(undefined);
  private blocked = signal(false);
  readonly canReissue = computed(
    () =>
      !this.api.isDemo &&
      !this.blocked() &&
      !!this.store.access(this.order().id) &&
      eligibleForReissue(this.order(), this.now()),
  );

  private async latest(id: string, token: string) {
    const order = await firstValueFrom(this.api.getOrder(id, token));
    if (this.life.destroyed || this.order().id !== id) return;
    this.updated.emit(order);
    return order.ticketToken;
  }
  async open(copy = false) {
    const { id } = this.order();
    const token = this.store.access(id);
    if (!token || this.busy()) return;
    this.busy.set(true);
    this.message.set('');
    this.confirming.set(undefined);
    try {
      const current = await this.latest(id, token);
      if (!current) this.message.set('Ссылка на билет больше недоступна.');
      else if (copy) {
        try {
          await navigator.clipboard.writeText(location.origin + '/ticket/' + encodeURIComponent(current));
          this.copied.set(true);
          setTimeout(() => this.copied.set(false), 2500);
        } catch {
          this.message.set('Не удалось скопировать ссылку. Откройте билет.');
        }
      } else {
        await this.router.navigate(['/ticket', current], { state: { orderId: id } });
      }
    } catch (e) {
      this.message.set(asApiError(e).message);
    } finally {
      this.busy.set(false);
    }
  }
  async reissue() {
    const { id } = this.order();
    const token = this.store.access(id);
    const retry = this.pending();
    const version = retry?.version ?? this.confirming();
    if (this.busy() || !token || !version || (!retry && !this.canReissue())) return;
    const request = retry ?? { version, key: uuidv4() };
    this.busy.set(true);
    this.message.set('');
    this.confirming.set(undefined);
    this.copied.set(false);
    try {
      try {
        await firstValueFrom(this.api.reissueTicket(id, token, request.version, request.key));
      } catch (e) {
        const error = asApiError(e);
        if (error.code === 'network' || error.code === 'unknown') {
          this.pending.set(request);
          this.message.set(error.message);
          return;
        }
        this.pending.set(undefined);
        if (error.conflictKind === 'reissue') this.blocked.set(true);
        this.message.set(
          error.conflictKind === 'version'
            ? 'Заказ изменился. Проверьте обновлённый заказ и подтвердите перевыпуск заново.'
            : error.code === 'not_found'
              ? 'Проверьте доступ к исходному заказу в браузере покупки.'
              : error.message,
        );
        if (error.code === 'conflict' || error.code === 'not_found') await this.latest(id, token);
        return;
      }
      this.pending.set(undefined);
      this.blocked.set(true);
      try {
        localStorage.setItem('sb-ticket-reissued', uuidv4());
      } catch {
        /* Other tabs also refresh on focus. */
      }
      // An idempotent replay may contain a link that was subsequently revoked.
      const current = await this.latest(id, token);
      if (current) await this.router.navigate(['/ticket', current], { state: { orderId: id } });
      else this.message.set('Перевыпуск завершён. Билет сейчас недоступен.');
    } catch {
      this.message.update(
        (m) => (m || 'Билет перевыпущен.') + ' Не удалось обновить заказ. Повторите открытие билета.',
      );
    } finally {
      this.busy.set(false);
    }
  }
}
