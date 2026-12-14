import { Component, Directive, input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Workspace } from './workspace';
import { Scanner } from './scanner';
import { StaffError } from '../core/api/staff';
import { Ticket, TestVisit } from '../core/api/contract';

@Directive()
export abstract class Admission extends Workspace {
  code = '';
  ticket?: Ticket;
  readonly states = {
    available: 'Вход разрешён',
    too_early: 'Вход ещё не открыт',
    ended: 'Посещение завершено',
    inside: 'Гости внутри',
    exited: 'Выход уже зарегистрирован',
    other_pass_used: 'Первый проход выполнен в другом формате. Используйте тот же формат.',
  };

  clearCode() {
    this.ticket = undefined;
    this.code = '';
  }
  private async check() {
    this.ticket = undefined;
    const neutral = new Error('Билет недоступен. Проверьте код и выбранную баню.');
    if (!this.bath || !/^(?:BAN1\.[\da-f-]{36}|BAN2\.[\da-f-]{36}\.([1-9]\d?|100))\.[\w-]+$/i.test(this.code))
      throw neutral;
    try {
      const t = await this.api.send<Ticket>('tickets/verify', { code: this.code });
      if (t.visit.bath_id !== this.bath) throw neutral;
      this.ticket = t;
    } catch (e) {
      if (e instanceof StaffError && [400, 403, 404, 410].includes(e.status)) throw neutral;
      throw e;
    }
  }
  verify(code: string) {
    if (this.busy()) return;
    this.code = code.trim();
    this.run(() => this.check());
  }
  protected abstract afterVisit(): Promise<void>;
  visit(action: 'enter' | 'exit') {
    const t = this.ticket;
    if (!t || t.visit.bath_id !== this.bath || t.admission_state !== (action === 'enter' ? 'available' : 'inside'))
      return;
    this.run(
      async () => {
        const v = await this.api.send<TestVisit>('tickets/visit', { code: this.code, bath_id: this.bath, action });
        this.clearCode();
        this.note.set((action === 'enter' ? 'Вход' : 'Выход') + ' зарегистрирован · ' + v.guests + ' чел.');
        await this.afterVisit();
      },
      async () => {
        await this.check();
        await this.afterVisit();
      },
    );
  }
}

@Component({
  selector: 'ticket-check',
  imports: [FormsModule, Scanner],
  template: `
    @let p = page();
    <section>
      <h2>Проверка билета</h2>
      <div class="work-row">
        <label
          >Код с билета<input
            autocomplete="off"
            [disabled]="p.busy()"
            [(ngModel)]="p.code"
            (ngModelChange)="p.ticket = undefined"
            (keyup.enter)="p.verify(p.code)"
        /></label>
        <button [disabled]="p.busy() || !p.code" (click)="p.verify(p.code)">Проверить</button>
        <qr-scanner (found)="p.verify($event)" />
      </div>
      @if (p.ticket; as t) {
        @if (t.visit.bath_id === p.bath) {
          <strong
            >{{ t.visit.department_name }} ·
            @if (t.seat_index) {
              Место {{ t.visit.resources[t.seat_index - 1]?.label }} · проход №{{ t.seat_index }}
            } @else {
              Вся группа · {{ p.seats(t.visit) }}
            }
          </strong>
          <p>{{ p.dt(t.visit.starts_at) }} — {{ p.dt(t.visit.ends_at) }}</p>
          @if (t.entry_opens_at) {
            <p>Вход с {{ p.dt(t.entry_opens_at) }}</p>
          }
          <p role="status">{{ t.admission_state ? p.states[t.admission_state] : 'Повторите проверку' }}</p>
          @if (t.admission_state === 'available') {
            <button class="primary" [disabled]="p.busy()" (click)="p.visit('enter')">Вход</button>
          }
          @if (t.admission_state === 'inside') {
            <button class="primary" [disabled]="p.busy()" (click)="p.visit('exit')">Выход</button>
          }
        }
      }
    </section>
  `,
})
export class TicketCheck {
  page = input.required<Admission>();
}
