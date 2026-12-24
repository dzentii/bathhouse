import { Component, inject, output, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CheckoutStore } from '../core/checkout.store';
import { VisitorCode } from './code';
import { VisitorAction, VisitorStatus, orderNumber } from './visitor-api';

@Component({
  selector: 'attach-order',
  imports: [FormsModule, VisitorCode, VisitorStatus],
  providers: [VisitorAction],
  template: ` <details #panel [class.invalid]="action.status() === 400">
    <summary>Добавить покупку в кабинет</summary>
    <div class="work-row">
      <button [attr.aria-pressed]="!cash" [disabled]="locked" (click)="reset(false)">Заказ на сайте</button>
      <button [attr.aria-pressed]="cash" [disabled]="locked" (click)="reset(true)">Покупка в кассе</button>
    </div>
    <label
      >Номер заказа<input inputmode="numeric"
        [ngModel]="id"
        (ngModelChange)="change($event)"
        [disabled]="locked"
        [attr.aria-invalid]="!!id && !orderNumber.test(id)"
    /></label>
    @if (cash) {
      <p>Для абонемента введите номер заказа, указанный рядом с кодом кассира. После подтверждения телефона все доступные даты появятся в кабинете.</p>
      <label
        >Код от кассира<input type="password" autocomplete="off" [(ngModel)]="secret" [disabled]="locked"
      /></label>
      <small>Действует до 10 минут. Если код выдан повторно, используйте последний.</small>
      <label
        ><input type="checkbox" [(ngModel)]="contact" [disabled]="locked" />Кассир указал, что нужно
        подтвердить телефон покупки</label
      >
    } @else if (saved) {
      <p class="work-note">Ключ заказа найден в этой вкладке.</p>
    } @else {
      <label
        >Ключ гостевого заказа<input
          type="password"
          autocomplete="off"
          [(ngModel)]="secret"
          [disabled]="locked"
      /></label>
    }
    @if (!cash || contact) {
      <label
        >Исходный телефон покупки<input
          type="tel"
          placeholder="+7 999 123-45-67"
          [(ngModel)]="phone"
          [disabled]="locked"
      /></label>
      <visitor-code purpose="claim" [phone]="phone" [orderId]="id" [disabled]="action.locked()" />
    }
    <visitor-status />
    @if (action.status() !== 403) {
      <button class="primary" [disabled]="locked || !valid" (click)="attach(panel)">Привязать покупку</button>
    }
  </details>`,
})
export class AttachOrder {
  readonly added = output<string>();
  readonly action = inject(VisitorAction);
  private readonly store = inject(CheckoutStore);
  private readonly verification = viewChild(VisitorCode);
  readonly orderNumber = orderNumber;
  cash = false;
  contact = false;
  id = '';
  secret = '';
  phone = '';
  get saved() {
    return !this.cash && orderNumber.test(this.id) ? this.store.guestAccess(this.id) : null;
  }
  get locked() {
    return this.action.locked() || !!this.verification()?.action.locked();
  }
  get valid() {
    return (
      orderNumber.test(this.id) &&
      (this.saved || this.secret.trim()) &&
      ((this.cash && !this.contact) || this.verification()?.proof())
    );
  }
  change(id: string) {
    this.id = id.trim();
    this.secret = '';
    this.verification()?.clear();
    this.action.reset();
  }
  reset(cash: boolean) {
    this.cash = cash;
    this.contact = false;
    this.phone = '';
    this.change('');
  }
  attach(panel: HTMLDetailsElement) {
    if (!this.valid) return;
    const id = this.id,
      proof = this.verification()?.proof();
    const data = this.cash
      ? { claim_code: this.secret.trim() }
      : { order_token: this.saved || this.secret.trim() };
    return this.action.send(
      'cabinet/orders/' + id + '/attach',
      { ...data, ...(proof ? { proof } : {}) },
      () => {
        this.reset(false);
        panel.open = false;
        this.added.emit(id);
      },
      {
        failed: (s) => {
          if ([401, 404, 409].includes(s)) this.verification()?.clear();
        },
      },
    );
  }
}
