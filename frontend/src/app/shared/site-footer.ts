import { toSignal } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { catchError, of } from 'rxjs';
import { Component, inject } from '@angular/core';
import { BookingApi } from '../core/api/booking-api';

@Component({
  imports: [RouterLink],
  selector: 'app-site-footer',
  template: `
    <footer id="contacts" class="foot">
      <div class="container grid">
        <div class="col">
          <span class="name">Сандуновские бани</span>
          <span>Онлайн-запись в бани Екатеринбурга</span>
        </div>
        @for (bath of baths(); track bath.id) {
          <div class="col">
            <a [routerLink]="['/banya', bath.id]"><strong>{{ bath.name }}</strong></a>
            <span>{{ bath.address }}</span>
            @if (bath.phone) { <a [href]="'tel:' + bath.phone">{{ bath.phone }}</a> }
            @for (contact of bath.contacts; track $index) {
              <span>{{contact.label}}
                @if (contact.phone) { <a [href]="'tel:' + contact.phone">{{contact.phone}}</a> }
                @if (contact.email) { <a [href]="'mailto:' + contact.email">{{contact.email}}</a> }
              </span>
            }
          </div>
        }
        <div class="col">
          <strong>Тестовый режим</strong>
          <span>Оплата и билеты тестовые: деньги не списываются, билет не даёт права прохода.</span>
          @if (api.isDemo) { <span>Сейчас показаны демо-данные — сервер не подключён.</span> }
        </div>
      </div>
    </footer>
  `,
  styles: `
    .foot { margin-top: 112px; border-top: 1px solid var(--line); background: var(--surface); }
    .grid { padding-top: 48px; padding-bottom: 48px; display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 32px; font-size: 14px; color: var(--muted); line-height: 1.7; }
    .col { overflow-wrap: anywhere; display: flex; flex-direction: column; gap: 2px; }
    .name { font-family: var(--serif); font-weight: 600; font-size: 24px; color: var(--text); line-height: 1.2; }
    strong { color: var(--text); font-weight: 600; }
  `,
})
export class SiteFooter {
  readonly api = inject(BookingApi);
  readonly baths = toSignal(this.api.getBanyas().pipe(catchError(() => of([]))), { initialValue: [] });
}
