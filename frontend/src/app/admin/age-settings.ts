import { Component, input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AgeConfig, TariffPreview } from '../core/api/extended';
import { policyText } from '../core/family';
import { MoneyPipe } from '../shared/money.pipe';

@Component({
  selector: 'age-fields',
  imports: [FormsModule],
  template: ` @let p = policy();
    <div class="work-row">
      <label>Детский тариф с возраста<input type="number" min="1" max="17" [(ngModel)]="p.child_from_age" /></label>
      <label>Полный тариф с возраста<input type="number" min="2" max="18" [(ngModel)]="p.full_from_age" /></label>
      <label
        >Детей до 18 лет на взрослого<input type="number" min="0" max="1000" [(ngModel)]="p.max_minors_per_adult"
      /></label>
    </div>`,
})
export class AgeFields {
  policy = input.required<AgeConfig>();
}

@Component({
  selector: 'price-impact',
  imports: [MoneyPipe],
  template: `
    @let p = preview();
    @if (p.proposed_age_policy; as rule) {
      <p>{{ policyText(rule) }}</p>
    }
    @if (p.required_seats != null) {
      <p>Требуется мест · {{ p.required_seats }}</p>
    }
    @if (p.selection_compatible === false) {
      <p role="alert">Выбор несовместим с правилами. Измените состав или число мест.</p>
    } @else if (p.selection_compatible) {
      <p>Выбор совместим с правилами.</p>
    }
    @if (p.current_quote; as q) {
      <p>Текущая цена {{ q.amount_kopecks | money }}</p>
    }
    @if (p.proposed_quote; as q) {
      <p>Новая цена {{ q.amount_kopecks | money }}</p>
    }
    @if (p.price_difference_kopecks != null) {
      <p>Разница {{ p.price_difference_kopecks | money }}</p>
    }
  `,
})
export class PriceImpact {
  preview = input.required<TariffPreview>();
  policyText = policyText;
}
