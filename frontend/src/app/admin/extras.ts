import { Component, Input, OnInit, output } from '@angular/core';
import { Workspace, controls } from './workspace';
import { CashVisitorCode } from './visitor-code';
import { addDays, dateLong, isValidEmail, optionalEmail, isValidPhone, normalizePhone, nowEkbMinutes, toMinutes } from '../core/format';
import { daySlots } from '../core/closures';
import type { BookingConfig, ExtraCatalog, ExtraProduct, ExtraIssues, ExtraRequest, ExtraReceipt, Layout, ManagedDepartment } from '../core/api/contract';

type Kind = ExtraProduct['kind'];
const kinds: Kind[] = ['drink', 'hygiene', 'rental', 'storage', 'service', 'pass'];
export function passDays(cfg: BookingConfig, first: string, start: string, end: string) {
  const days: string[] = [];
  for (let date = first; date.slice(0, 7) === first.slice(0, 7); date = addDays(date, 1)) {
    if (daySlots(cfg.schedule, date).some(s => s.start === start && s.end === end && s.channel !== 'online')) days.push(date);
  }
  return days;
}

@Component({
  selector: 'extra-sales',
  imports: [...controls, CashVisitorCode],
  templateUrl: './extras.html',
  styleUrl: './extras.scss',
})
export class Extras extends Workspace implements OnInit {
  @Input({ required: true }) unit!: ManagedDepartment;
  @Input() manage = false;
  @Input() shiftId?: string;
  readonly paid = output<void>();
  readonly long = dateLong;
  items: ExtraProduct[] = [];
  issued: ExtraIssues['items'] = [];
  draft?: ExtraProduct;
  selected?: ExtraProduct;
  rubles: number | null = null;
  quantity = 1;
  method: 'cash' | 'card' = 'cash';
  receipt?: ExtraReceipt;
  lastName = '';
  config?: BookingConfig;
  layout?: Layout;
  first = '';
  interval = '';
  dates: string[] = [];
  seat = '';
  visitor = '';
  readonly validEmail = isValidEmail;
  email = '';
  phone = '';
  search = '';
  get path() { return this.base + '/extras'; }
  get kinds() { return kinds.filter(k => k !== 'pass' || this.unit.mode === 'session'); }
  get shown() {
    return this.items.filter(p => (this.manage || p.active) &&
      (p.name + ' ' + this.names[p.kind]).toLowerCase().includes(this.search.trim().toLowerCase()));
  }
  get slots() {
    if (!this.config || !this.first) return [];
    const cutoff = this.first === this.today ? nowEkbMinutes() : -1;
    return daySlots(this.config.schedule, this.first).filter(s => s.channel !== 'online' && toMinutes(s.start) > cutoff);
  }
  get eligible() {
    const [start, end] = this.interval.split('|');
    return this.config && this.first && end ? passDays(this.config, this.first, start, end) : [];
  }
  get total() { return (this.selected?.unit_kopecks ?? 0) * this.quantity; }
  get canSell() {
    const p = this.selected;
    return !!this.shiftId && !!p && this.unit.active && Number.isInteger(this.quantity) && this.quantity >= 1 &&
      this.quantity <= Math.min(100, p.stock ?? 100) &&
      (p.kind !== 'pass' || (!!this.seat && !!this.interval && this.first >= this.today && this.first <= this.lastStart && this.dates.length > 0 && !!this.visitor.trim() && isValidPhone(this.phone) && isValidEmail(this.email)));
  }
  ngOnInit() {
    this.dep = this.unit.id;
    this.refresh();
  }
  override refresh() {
    this.run(() => this.reload());
  }
  async reload() {
    const [catalog, issues] = await Promise.all([
      this.api.get<ExtraCatalog>(this.path),
      this.manage ? [] : this.api.all<ExtraIssues['items'][number]>(this.path + '/issued'),
    ]);
    this.items = catalog.items;
    this.issued = issues;
  }
  edit(p?: ExtraProduct) {
    this.draft = p ? { ...p } : { name: '', kind: 'drink', unit_kopecks: 0, stock: 0, active: true, version: 0 };
    this.rubles = p ? p.unit_kopecks / 100 : null;
    this.note.set('');
    this.error.set('');
  }
  save(p: ExtraProduct) {
    const price = Math.round((this.rubles ?? 0) * 100);
    const tracked = p.kind !== 'service' && p.kind !== 'pass';
    if (!p.name.trim() || price <= 0 || price > 100000000 || Math.abs(price - (this.rubles ?? 0) * 100) > 0.00001 ||
        (tracked && (!Number.isInteger(p.stock) || p.stock! < 0))) {
      this.error.set('Проверьте название, цену с точностью до копейки и доступный остаток.');
      return;
    }
    this.run(async () => {
      await this.api.send(this.path, { ...p, name: p.name.trim(), unit_kopecks: price, stock: tracked ? p.stock : undefined }, 'PUT');
      this.draft = undefined;
      this.note.set('Позиция сохранена.');
      this.search = '';
      await this.reload();
    }, () => this.reload());
  }
  choose(p: ExtraProduct) {
    this.selected = p;
    this.quantity = 1;
    this.note.set('');
    this.error.set('');
    this.receipt = undefined;
    if (p.kind !== 'pass') return;
    this.config = this.layout = undefined;
    this.visitor = this.email = this.phone = this.seat = '';
    this.run(async () => {
      const [cfg, layout] = await Promise.all([
        this.api.get<BookingConfig>(this.base + '/booking-config', {}, true),
        this.api.get<Layout>(this.base + '/resources', {}, true),
      ]);
      this.config = cfg;
      this.layout = layout;
      this.first = this.today;
      while (!this.slots.length && this.first < this.lastStart) this.first = addDays(this.first, 1);
      this.resetDates();
    });
  }
  get lastStart() { return addDays(this.today, this.config?.advance_days ?? 7); }
  resetDates() {
    const slot = this.slots[0];
    this.interval = slot ? slot.start + '|' + slot.end : '';
    this.dates = slot ? [this.first] : [];
  }
  toggle(date: string) {
    if (date === this.first) return;
    this.dates = this.dates.includes(date) ? this.dates.filter(d => d !== date) : [...this.dates, date].sort();
  }
  sell() {
    const p = this.selected;
    if (!this.canSell || !p?.id || !this.shiftId || this.busy()) return;
    const body: ExtraRequest = {
      product_id: p.id, version: p.version, quantity: this.quantity, test_tender: this.method,
      expected_amount_kopecks: this.total, shift_id: this.shiftId,
    };
    let summary = p.name + ' × ' + this.quantity;
    if (p.kind === 'pass') {
      const [start, end] = this.interval.split('|');
      body.pass = { dates: this.dates, start, end, resource_id: this.seat,
        buyer: { name: this.visitor.trim(), phone: normalizePhone(this.phone), ...optionalEmail(this.email) } };
      summary += ' · место ' + this.layout?.resources.find(r => r.id === this.seat)?.label +
        ' · ' + start + '–' + end + '\n' + this.dates.map(dateLong).join(', ');
    }
    if (!confirm(summary + '\n' + this.names[this.method] + ' · ' + this.money(this.total) + '. Подтвердить оплату?')) return;
    this.run(async () => {
      this.receipt = await this.api.send<ExtraReceipt>(this.path + '/sales', body);
      this.lastName = summary;
      this.selected = undefined;
      this.visitor = this.email = this.phone = this.search = '';
      this.paid.emit();
      await this.reload();
    }, async () => {
      await this.reload();
      if (!this.items.some(i => i.id === p.id && i.version === p.version && i.active)) this.selected = undefined;
    });
  }
  closeIssue(i: ExtraIssues['items'][number]) {
    if (!confirm(i.name + ' × ' + i.quantity + ' · закрыть выдачу? Остаток восстановится. Оплата сохранится.')) return;
    this.run(async () => {
      await this.api.send(this.path + '/return', { sale_id: i.id });
      this.note.set('Выдача закрыта, остаток восстановлен.');
      await this.reload();
    }, () => this.reload());
  }
}
