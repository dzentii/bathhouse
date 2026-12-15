import { Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Guests } from '../core/models';
import { ageText } from '../core/format';

@Component({
  selector: 'app-guardians',
  imports: [FormsModule],
  template: ` @let g = guests();
    @if (g.adults > 0 && g.children.length) {
      <div class="stack gap-12">
        <label
          ><input type="checkbox" [checked]="!!g.guardianSeats" (change)="toggle()" /> Выбрать сопровождающих
          вручную</label
        >
        @if (g.guardianSeats; as seats) {
          @for (age of g.children; track $index; let i = $index) {
            <label
              >Ребёнок {{ i + 1 }} · {{ ageText(age) }}
              <select
                class="inp"
                [ngModelOptions]="{ standalone: true }"
                [ngModel]="seats[i]"
                (ngModelChange)="assign(seats, i, $event)"
              >
                @for (n of adults(); track n) {
                  <option [ngValue]="n">
                    Взрослый №{{ n }}
                    @if (labels()?.[n - 1]; as seat) {
                      · место {{ seat }}
                    }
                  </option>
                }
              </select>
            </label>
          }
        } @else {
          <small>Система распределит детей между взрослыми автоматически.</small>
        }
        <small>Дети, в том числе с отдельным местом, входят и выходят по коду сопровождающего.</small>
      </div>
    }`,
})
export class Guardians {
  guests = input.required<Guests>();
  labels = input<string[]>();
  changed = output<number[] | undefined>();
  ageText = ageText;
  adults() {
    return Array.from({ length: this.guests().adults }, (_, i) => i + 1);
  }
  assign(seats: number[], index: number, value: number) {
    this.changed.emit(seats.map((s, i) => (i === index ? value : s)));
  }
  toggle() {
    const g = this.guests();
    this.changed.emit(g.guardianSeats ? undefined : g.children.map((_, i) => (i % g.adults) + 1));
  }
}
