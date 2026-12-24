import { orderNumber } from '../core/numbers';
import { Component, Directive, input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Workspace } from './workspace';
import { Scanner } from './scanner';
import { StaffError } from '../core/api/staff';
import { VisitAttendance } from './attendance';
import { uuidv4 } from '../core/format';
import { groupText } from '../core/family';
import type { Attendance, TestVisit, Ticket, ScanVisit } from '../core/api/contract';

type Lookup = { order_number: string; order_id: string; starts_at: string; ends_at: string; attendance?: Attendance };

@Directive()
export abstract class Admission extends Workspace {
  ageChecked = false;
  number = '';
  found?: Lookup;
  code = '';
  private verified?: string;
  private retryPass?: { action: string; key: string };
  get canCheck() {
    return !!this.bath && !!this.dep && ['controller', 'cashier', 'admin', 'owner'].includes(this.workRole);
  }
  get validNumber() {
    return orderNumber.test(this.number.trim());
  }
  changeNumber(value: string) {
    this.clearCode();
    this.number = value;
  }
  lookup() {
    if (!this.canCheck || !this.validNumber || this.busy()) return;
    this.changeNumber(this.number.trim());
    const body = { order_id: this.number, bath_id: this.bath, department_id: this.dep };
    return this.run(async () => {
      try {
        const card = await this.api.send<Lookup>('tickets/lookup', body);
        if (body.order_id === this.number && body.bath_id === this.bath && body.department_id === this.dep)
          this.found = card;
      } catch (e) {
        if (e instanceof StaffError && e.status === 404)
          throw new Error('Билет не найден. Проверьте номер заказа, баню и отделение.');
        throw e;
      }
    });
  }
  ticket?: Ticket;
  readonly states = {
    available: 'Вход разрешён',
    too_early: 'Вход ещё не открыт',
    ended: 'Посещение завершено',
    inside: 'Гости внутри',
    exited: 'Выход уже зарегистрирован',
    other_pass_used: 'Первый проход выполнен в другом формате. Используйте тот же формат.',
  };

  groups(t: Ticket) {
    const labels = t.visit.resources.map((r) => r.label);
    return (
      t.visit.admission_groups
        ?.filter(
          (g) =>
            (!t.seat_index || g.guardian_seat === t.seat_index) && !t.returned_seats?.includes(g.guardian_seat),
        )
        .map((g) => groupText(g, labels)) ?? []
    );
  }
  clearCode() {
    this.ageChecked = false;
    this.ticket = this.found = this.verified = this.retryPass = undefined;
    this.code = this.number = '';
  }
  changeCode(code: string) {
    if (this.code !== code) this.clearCode();
    this.code = code;
  }
  // Keep the key for an uncertain scan only while this form still holds the same code.
  private async passRequest<T>(action: 'verify' | ScanVisit['action']) {
    const key = this.retryPass?.action === action ? this.retryPass.key : uuidv4();
    const body = { code: this.code, bath_id: this.bath, department_id: this.dep };
    this.retryPass = undefined;
    try {
      return await this.api.send<T>(
        action === 'verify' ? 'tickets/verify' : 'tickets/visit',
        action === 'verify' ? body : { ...body, action, ...(action === 'enter' && this.ticket?.visit.age_checks && this.ageChecked ? { age_checked: true } : {}) },
        'POST',
        {},
        false,
        key,
      );
    } catch (e) {
      if (e instanceof StaffError && e.uncertain) this.retryPass = { action, key };
      throw e;
    }
  }
  verify(code: string, scanned = false) {
    if (this.busy()) return;
    if (!this.canCheck || /^(?:[a-z][\w+.-]*:|\/)/i.test(code.trim())) {
      this.clearCode();
      this.error.set('Билет недоступен. Выберите баню и отделение и используйте код с билета.');
      return;
    }
    this.changeCode(code);
    this.ageChecked = false;
    this.ticket = this.verified = undefined;
    return this.run(async () => {
      if (
        !code ||
        code.length > 128 ||
        (!scanned && !code.includes('.') && !/^[0-9A-HJKMNP-TV-Z]{24}$/i.test(code.replace(/[ -]/g, '')))
      )
        throw new Error('Введите 24 знака с билета или отсканируйте QR.');
      const neutral = new Error('Билет недоступен. Проверьте билет, баню и отделение прохода.');
      try {
        const t = await this.passRequest<Ticket>('verify');
        if (code !== this.code || t.visit.bath_id !== this.bath || t.visit.department_id !== this.dep)
          throw neutral;
        this.ticket = t;
        this.verified = code;
      } catch (e) {
        if (e instanceof StaffError && [400, 403, 404, 410].includes(e.status)) throw neutral;
        throw e;
      }
    });
  }
  protected abstract afterVisit(): Promise<void>;
  visit(action: 'enter' | 'exit') {
    const t = this.ticket;
    if (
      !t ||
      !this.canCheck ||
      (action === 'enter' && !!t.visit.age_checks && !this.ageChecked) ||
      this.code !== this.verified ||
      t.visit.department_id !== this.dep ||
      t.visit.bath_id !== this.bath ||
      t.admission_state !== (action === 'enter' ? 'available' : 'inside')
    )
      return;
    return this.run(
      async () => {
        let v: TestVisit;
        try {
          v = await this.passRequest<TestVisit>(action);
        } catch (e) {
          if (!this.retryPass) this.clearCode();
          throw e;
        }
        this.clearCode();
        this.note.set(
          (action === 'enter' ? 'Вход' : 'Выход') +
            ' зарегистрирован · ' +
            v.guests +
            ' чел.' +
            (action === 'exit' ? ' · Итоговая доплата ' + this.money(v.overtime_kopecks ?? 0) : ''),
        );
        await this.afterVisit();
      },
      () => this.afterVisit(),
    );
  }
}

@Component({
  selector: 'ticket-check',
  imports: [FormsModule, Scanner, VisitAttendance],
  template: `
    @let p = page();
    @if (p.canCheck) {
      <details>
        <summary>Найти билет по номеру заказа</summary>
        <div class="work-row">
          <label
            >Номер заказа
            <input
              autocomplete="off"
              [disabled]="p.busy()"
              inputmode="numeric" [ngModel]="p.number"
              (ngModelChange)="p.changeNumber($event)"
              (keyup.enter)="p.lookup()"
            />
          </label>
          <button [disabled]="p.busy() || !p.validNumber" (click)="p.lookup()">Найти билет</button>
        </div>
        @if (p.found; as f) {
          <strong>Заказ {{ f.order_number }}</strong>
          <p>{{ p.dt(f.starts_at) }} — {{ p.dt(f.ends_at) }} по Екатеринбургу</p>
          <visit-attendance [data]="f.attendance" />
          <p>Номер заказа не даёт права прохода. Проверьте код билета.</p>
          <button (click)="p.clearCode(); codeInput.focus()">Ввести код билета</button>
        }
      </details>
      <section>
        <h2>Проверка билета</h2>
        <div class="work-row">
          <label
            >Код с билета (24 знака)
            <input
              #codeInput
              autocomplete="off"
              autocapitalize="characters"
              spellcheck="false"
              maxlength="128"
              [disabled]="p.busy()"
              [ngModel]="p.code"
              (ngModelChange)="p.changeCode($event)"
              (keyup.enter)="p.verify(p.code)"
            />
          </label>
          <button [disabled]="p.busy() || !p.code" (click)="p.verify(p.code)">Проверить</button>
          <qr-scanner #camera (found)="p.verify($event, true)" />
          @if (p.code || p.number || camera.active()) {
            <button [disabled]="p.busy()" (click)="camera.stop(); p.clearCode()">Закрыть</button>
          }
        </div>
        @if (p.ticket; as t) {
          @if (t.visit.bath_id === p.bath) {
            @if (t.visit.admission_groups?.length) {
              <strong
                >{{ t.visit.department_name }} ·
                {{ t.seat_index ? 'Группа сопровождающего' : 'Все группы' }}</strong
              >
              @for (line of p.groups(t); track $index) {
                <p>{{ line }}</p>
              }
              <p>Группа входит и выходит вместе.</p>
            } @else {
              <strong
                >{{ t.visit.department_name }} ·
                @if (t.seat_index) {
                  Место {{ t.visit.resources[t.seat_index - 1]?.label }} · проход №{{ t.seat_index }}
                } @else {
                  Вся группа · {{ p.seats(t.visit) }}
                }
              </strong>
            }
            <p>{{ p.dt(t.visit.starts_at) }} — {{ p.dt(t.visit.ends_at) }}</p>
            @if (t.entry_opens_at) {
              <p>Вход с {{ p.dt(t.entry_opens_at) }}</p>
            }
            <p role="status">{{ t.admission_state === 'available' && t.visit.age_checks && !p.ageChecked ? 'Проверьте документы перед входом' : t.admission_state ? p.states[t.admission_state] : 'Повторите проверку' }}</p>
            @if (t.admission_state === 'available') {
              @if (t.visit.age_checks) {
                <p>Доплата за гостя с {{ t.visit.extra_from_age }} лет. Детей младше этого возраста — {{ t.visit.age_checks }}.</p>
                <label><input type="checkbox" [(ngModel)]="p.ageChecked" [disabled]="p.busy()" /> Проверил возраст детей по документам</label>
              }
              <button class="primary" [disabled]="p.busy() || (!!t.visit.age_checks && !p.ageChecked)" (click)="p.visit('enter')">Вход</button>
            }
            @if (t.admission_state === 'inside') {
              <button class="primary" [disabled]="p.busy()" (click)="p.visit('exit')">Выход</button>
            }
          }
        }
      </section>
    }
  `,
})
export class TicketCheck {
  page = input.required<Admission>();
}
