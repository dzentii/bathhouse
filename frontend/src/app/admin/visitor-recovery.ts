import { Component } from '@angular/core';
import { Workspace, controls } from './workspace';
import { phoneNumber, phonePattern, profileNumber } from '../cabinet/visitor-api';
import { StaffError } from '../core/api/staff';
import { uuidv4 } from '../core/format';

@Component({
  imports: [...controls],
  template: ` <div class="work">
    <h1 class="admin-h1">Восстановление доступа посетителя</h1>
    <section [class.invalid]="invalid">
      <p>
        Проверьте личность посетителя. После одобрения у него будет 10 минут для входа с действующим паролем и
        кодом нового номера.
      </p>
      <label
        >Номер профиля<input inputmode="numeric"
          [(ngModel)]="id"
          [attr.aria-invalid]="!!id && !profileNumber.test(id.trim())"
          [disabled]="busy()"
      /></label>
      <label
        >Новый телефон<input
          type="tel"
          placeholder="+7 999 123-45-67"
          [(ngModel)]="phone"
          [attr.aria-invalid]="!!phone && !validPhone"
          [disabled]="busy()"
      /></label>
      <label
        >Причина · от 10 до 500 символов, без реквизитов документов
        <textarea
          [(ngModel)]="reason"
          [disabled]="busy()"
          [attr.aria-invalid]="!!reason && !validReason"
        ></textarea>
      </label>
      @if (bytes > 500) { <small>Сократите текст причины.</small> }
      <label
        ><input type="checkbox" [(ngModel)]="verified" [disabled]="busy()" />Я проверил личность посетителя и
        новый номер</label
      >
      @if (!denied) {
        <button class="primary" [disabled]="busy() || !valid" (click)="approve()">
          Одобрить смену номера
        </button>
      }
      <work-status [page]="this" />
    </section>
  </div>`,
})
export class Page extends Workspace {
  readonly profileNumber = profileNumber;
  id = '';
  phone = '';
  reason = '';
  verified = false;
  invalid = false;
  denied = false;
  private pending?: { signature: string; key: string; deadline: number };
  get validPhone() {
    return phonePattern.test(phoneNumber(this.phone));
  }
  get bytes() {
    return new TextEncoder().encode(this.reason.trim()).length;
  }
  get validReason() {
    return [...this.reason.trim()].length >= 10 && this.bytes <= 500;
  }
  get valid() {
    return (
      this.auth.role() === 'owner' &&
      this.verified &&
      profileNumber.test(this.id.trim()) &&
      this.validPhone &&
      this.validReason
    );
  }
  approve() {
    if (!this.valid) return;
    const body = { visitor_id: this.id.trim(), phone: phoneNumber(this.phone), reason: this.reason.trim() };
    return this.run(async () => {
      this.invalid = false;
      const signature = JSON.stringify(body);
      if (this.pending?.signature !== signature) {
        this.pending = { signature, key: uuidv4(), deadline: Date.now() + 180000 };
      }
      if (this.pending.deadline <= Date.now()) {
        this.pending = undefined;
        this.verified = false;
        throw new Error('Срок повтора истёк. Проверьте результат у посетителя перед новым одобрением.');
      }
      try {
        await this.api.send('visitor-recovery', body, 'POST', {}, false, this.pending.key);
      } catch (e) {
        if (e instanceof StaffError && !e.uncertain && e.status !== 429) {
          this.pending = undefined;
          this.invalid = e.status === 400 || e.code === 'visitor_denied';
          this.denied = e.status === 403;
          if (e.code === 'visitor_denied')
            throw new Error('Проверьте номер профиля и новый номер.');
        }
        throw e;
      }
      this.pending = undefined;
      this.id = this.phone = this.reason = '';
      this.verified = false;
      this.note.set('Смена номера одобрена. Посетитель может завершить её в разделе «Нет доступа к номеру».');
    });
  }
}
