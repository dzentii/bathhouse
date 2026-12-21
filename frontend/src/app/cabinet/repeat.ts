import { isValidEmail, optionalEmail } from '../core/format';
import { Component, inject, input, output, signal, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CabinetDraft, Quote, Selection, Layout } from '../core/api/contract';
import { CheckoutStore } from '../core/checkout.store';
import { dateTimeEkb, formatMoney, timeEkb, todayEkb, addDays } from '../core/format';
import { VisitorAction, VisitorStatus, phoneNumber, phonePattern } from './visitor-api';

export function buyerData(name: string, phone: string, email = '') {
  if (!isValidEmail(email)) return null;
  const buyer = { ...optionalEmail(email), name: name.trim(), phone: phoneNumber(phone) };
  return buyer.name && [...buyer.name].length <= 100 && phonePattern.test(buyer.phone)
    ? buyer
    : null;
}

@Component({
  selector: 'cabinet-quote',
  template: `
    @let q = quote();
    <strong>{{ q.bath_name }} · {{ q.department_name }}</strong>
    <p>{{ date(q.starts_at) }} — {{ date(q.ends_at) }}</p>
    <p>
      Места и помещения ·
      @for (place of q.resources; track place.id) {
        {{ place.label }}{{ $last ? '' : ', ' }}
      } @empty {
        Без выбора места
      }
    </p>
    <p>Состав группы</p>
    @for (g of q.guests; track $index) {
      <div>
        {{
          g.age != null ? 'Возраст ' + g.age + ' лет' : g.category === 'child' ? 'Дети' : 'Взрослые'
        }}
        ×
        {{ g.count }}
      </div>
    }
    @for (line of q.lines; track $index) {
      <small
        >{{ line.description }} · {{ line.count }} × {{ money(line.rate_kopecks) }}
        @if (line.minutes) {
          · {{ line.minutes }} мин
        }
      </small>
    }
    <strong>Всего {{ money(q.amount_kopecks) }}</strong>
  `,
  styles: ':host{display:grid;gap:6px}',
})
export class CabinetQuote {
  readonly quote = input.required<Quote>();
  readonly date = dateTimeEkb;
  readonly money = formatMoney;
}

@Component({
  selector: 'repeat-order',
  imports: [FormsModule, VisitorStatus, CabinetQuote],
  providers: [VisitorAction],
  template: `
    <section [class.invalid]="action.status() === 400">
      <h2>Повторить посещение</h2>
      <p>Перерасчёт не удерживает места. Время Екатеринбурга.</p>
      @if (result(); as data) {
        <cabinet-quote [quote]="data.quote" />
        <button (click)="result.set(null); accepted = false" [disabled]="action.locked()">
          Изменить время или места
        </button>
        <label>Имя покупателя<input [(ngModel)]="name" [disabled]="action.locked()" /></label>
        <label
          >Телефон покупателя<input type="tel" [(ngModel)]="phone" [disabled]="action.locked()"
        /></label>
        <label>Почта для билета · необязательно<input type="email" maxlength="254" [(ngModel)]="email" [disabled]="action.locked()" /></label>
        @if (!validEmail(email)) { <small role="alert">Проверьте адрес почты</small> }
        <label
          ><input type="checkbox" [(ngModel)]="accepted" [disabled]="action.locked()" />Я проверил
          время, места, состав и возраст гостей и согласен со стоимостью.</label
        >
        @if (action.status() !== 403) {
          <button
            class="primary"
            [disabled]="action.locked() || !accepted || !buyer"
            (click)="create()"
          >
            Создать отдельный заказ
          </button>
        }
      } @else {
        <div class="work-row">
          <label
            >Новое начало<input
              type="datetime-local"
              [(ngModel)]="start"
              [disabled]="action.locked()"
          /></label>
          <label
            >Окончание<input
              type="datetime-local"
              [(ngModel)]="end"
              [disabled]="action.locked()"
              [attr.aria-invalid]="!!end && end <= start"
          /></label>
        </div>
        <p>По умолчанию проверим те же места. Если они заняты, выберите другие.</p>
        @if (places().length) {
          <details>
            <summary>Изменить места · {{ selected.length || 'как в прошлом заказе' }}</summary>
            <div class="work-row">
              @for (place of places(); track place.id) {
                <button
                  [disabled]="action.locked()"
                  [attr.aria-pressed]="selected.includes(place.id)"
                  (click)="toggle(place.id)"
                >
                  {{ place.label }}
                </button>
              }
            </div>
            <button [disabled]="action.locked() || !selected.length" (click)="selected = []">
              Вернуть прежние места
            </button>
          </details>
        }
        @if (action.status() !== 403) {
          <button
            class="primary"
            [disabled]="action.locked() || !start || end <= start"
            (click)="calculate()"
          >
            Рассчитать стоимость
          </button>
        }
      }
      <visitor-status />
    </section>
  `,
})
export class RepeatOrder implements OnInit {
  readonly originalStart = input.required<string>();
  readonly originalEnd = input.required<string>();
  readonly department = input.required<string>();
  readonly places = signal<Layout['resources']>([]);
  selected: string[] = [];
  toggle(id: string) {
    this.selected = this.selected.includes(id)
      ? this.selected.filter((x) => x !== id)
      : [...this.selected, id];
  }
  ngOnInit() {
    const day = addDays(todayEkb(), 1);
    const overnight =
      todayEkb(new Date(this.originalStart())) !== todayEkb(new Date(this.originalEnd()));
    this.start = day + 'T' + timeEkb(this.originalStart());
    this.end = (overnight ? addDays(day, 1) : day) + 'T' + timeEkb(this.originalEnd());
    const profile = this.action.api.state.current();
    this.name = profile?.name || '';
    this.phone = profile?.phone || '';
    void this.action.api
      .request<Layout>(
        'departments/' + encodeURIComponent(this.department()) + '/resources',
        'GET',
        undefined,
        undefined,
        '',
      )
      .then((plan) => this.places.set(plan.resources))
      .catch(() => this.places.set([]));
  }
  readonly id = input.required<string>();
  readonly added = output<string>();
  readonly action = inject(VisitorAction);
  private readonly store = inject(CheckoutStore);
  readonly result = signal<{ selection: Selection; quote: Quote } | null>(null);
  start = '';
  end = '';

  name = '';
  readonly validEmail = isValidEmail;
  email = '';
  phone = '';
  accepted = false;
  get buyer() {
    return buyerData(this.name, this.phone, this.email);
  }
  calculate() {
    const ids = this.selected;
    return this.action.send<{ selection: Selection; quote: Quote }>(
      'cabinet/orders/' + this.id() + '/repeat-quote',
      {
        starts_at: this.start + ':00+05:00',
        ends_at: this.end + ':00+05:00',
        ...(ids.length ? { resource_ids: ids } : {}),
      },
      (data) => this.result.set(data),
    );
  }
  create() {
    const data = this.result(),
      buyer = this.buyer;
    if (!data || !buyer || !this.accepted) return;
    return this.action.send<CabinetDraft>(
      'cabinet/orders',
      { selection: data.selection, buyer },
      ({ order }) => {
        this.store.useVisitor(order.id);
        this.added.emit(order.id);
      },
      {
        failed: (s) => {
          if (s === 409) {
            this.result.set(null);
            this.accepted = false;
          }
        },
      },
    );
  }
}
