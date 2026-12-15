import { VisitAttendance } from './attendance';
import { Sales, RefundReport, AcquiringReport, acquiringIssues, refundReason } from '../core/finance';
import { ReconciliationView } from './reconciliation';
import { Component } from '@angular/core';
import { Workspace, controls, iso } from './workspace';
import { daysBetween } from '../core/format';
import {
  DailyOperationalReport,
  PeriodOperationalReport,
  OperationalReportOrders,
  SnapshotPage,
  SnapshotInfo,
  SavedReport,
} from '../core/api/contract';
export function reportingRange(from: string, to: string) {
  const days = daysBetween(from, to);
  return days >= 0 && days < 14;
}
export function csvCell(value: unknown) {
  const s = String(value ?? '');
  return '"' + (/^[\s]*[=+@-]/.test(s) ? "'" : '') + s.replaceAll('"', '""') + '"';
}
@Component({ imports: [...controls, ReconciliationView, VisitAttendance], templateUrl: './reports.html' })
export class Page extends Workspace {
  from = this.today;
  to = this.today;
  start = this.today + 'T00:00';
  end = this.tomorrow + 'T00:00';
  source = '';
  status = '';
  summary?: PeriodOperationalReport | DailyOperationalReport;
  sales?: Sales;
  refundOrder = String(this.params['order_id'] ?? '');
  refunds?: RefundReport;
  acquiring?: AcquiringReport;
  refundOffset = 0;
  acquiringOffset = 0;
  limit = 25;
  refundReason = refundReason;
  issues = acquiringIssues;
  showRefunds(offset = 0) {
    if (!this.valid || offset < 0 || offset > 10000) return;
    this.run(async () => {
      this.refunds = undefined;
      this.refunds = await this.api.get<RefundReport>('reports/refunds', {
        ...this.filter,
        order_id: this.refundOrder.trim() || undefined,
        limit: this.limit,
        offset,
      });
      this.refundOffset = offset;
    });
  }
  showAcquiring(offset = 0) {
    if (offset < 0 || offset > 10000) return;
    this.run(async () => {
      this.acquiring = undefined;
      this.acquiring = await this.api.get<AcquiringReport>('reports/acquiring', {
        bath_id: this.bath || undefined,
        limit: this.limit,
        offset,
      });
      this.acquiringOffset = offset;
    });
  }
  details: OperationalReportOrders['items'] = [];
  next?: OperationalReportOrders['next'];
  loaded = false;
  archive: SnapshotInfo[] = [];
  cursor?: { before: string; before_id: string };
  saved?: SavedReport;
  constructor() {
    super();
    this.run(async () => {
      await this.initScope(true, false);
      await this.fetch();
    });
  }
  get area() {
    return { bath_id: this.bath || undefined, department_id: this.dep || undefined };
  }
  get filter() {
    return { from: this.from, to: this.to, ...this.area };
  }
  get valid() {
    return reportingRange(this.from, this.to);
  }
  get paid() {
    return this.details.reduce((n, r) => n + r.test_paid_kopecks, 0);
  }
  get saleRange() {
    const span = Date.parse(iso(this.end)) - Date.parse(iso(this.start));
    return span > 0 && span <= 14 * 86400000;
  }
  reset() {
    this.next = undefined;
    this.details = [];
    this.loaded = false;
  }
  dates() {
    this.refunds = undefined;
    this.reset();
    this.summary = undefined;
  }
  change() {
    this.acquiring = undefined;
    this.dates();
    this.sales = undefined;
    this.saved = undefined;
    this.archive = [];
    this.cursor = undefined;
    this.refresh();
  }
  async fetch() {
    this.summary = undefined;
    if (!this.valid) throw new Error('Период от 1 до 14 календарных дней включительно.');
    this.summary =
      this.from === this.to
        ? await this.api.get<DailyOperationalReport>('reports/daily', { date: this.from, ...this.area })
        : await this.api.get<PeriodOperationalReport>('reports/period', this.filter);
  }
  override refresh() {
    this.run(async () => {
      this.reset();
      await this.fetch();
      if (this.sales) await this.reconcile();
    });
  }
  page(more = false) {
    this.run(async () => {
      if (!more) this.reset();
      const data = await this.api.get<OperationalReportOrders>('reports/orders', {
        ...this.filter,
        booking_source: this.source,
        status: this.status,
        limit: 50,
        ...this.next,
      });
      this.details.push(...data.items);
      this.next = data.next;
      this.loaded = true;
    });
  }
  async reconcile() {
    this.sales = await this.api.get<Sales>('reports/sales', {
      ...this.area,
      from: iso(this.start),
      until: iso(this.end),
    });
  }
  shift() {
    this.run(() => this.reconcile());
  }
  async snapshots(more = false) {
    const list = await this.api.get<SnapshotPage>('reports/snapshots', {
      ...this.area,
      limit: 25,
      ...(more ? this.cursor : {}),
    });
    this.archive = more ? [...this.archive, ...list.items] : list.items;
    this.cursor =
      list.next_before && list.next_before_id
        ? { before: list.next_before, before_id: list.next_before_id }
        : undefined;
  }
  history(more = false) {
    this.run(() => this.snapshots(more));
  }
  async read(id: string) {
    this.saved = await this.api.get<SavedReport>('reports/snapshots/' + id);
  }
  show(id: string) {
    this.run(() => this.read(id));
  }
  save() {
    this.run(async () => {
      const r = await this.api.send<SnapshotInfo>('reports/snapshots', this.filter);
      await this.read(r.id);
      await this.snapshots();
    });
  }
  print() {
    window.print();
  }
  download(r: PeriodOperationalReport | DailyOperationalReport) {
    const from = 'date' in r ? r.date : r.from,
      to = 'date' in r ? r.date : r.to;
    const lines = [
      ['Тестовые данные', from, to],
      [
        'Баня',
        'Отделение',
        'Сайт',
        'Телефон',
        'Стойка и касса',
        'Удержания',
        'Отмены',
        'Оплата, коп.',
        'Бронь, с',
        'Резерв, с',
        'Блокировки, с',
      ],
      ...r.departments.map((d) => [
        d.bath_name,
        d.department_name,
        d.confirmed_web,
        d.confirmed_phone,
        d.confirmed_front_desk,
        d.active_holds,
        d.cancelled_staff,
        d.test_paid_kopecks,
        d.confirmed_resource_seconds,
        d.held_resource_seconds,
        d.blocked_resource_seconds,
      ]),
    ];
    const a = document.createElement('a');
    a.href = URL.createObjectURL(
      new Blob(['\uFEFF' + lines.map((row) => row.map(csvCell).join(';')).join('\r\n')], {
        type: 'text/csv;charset=utf-8',
      }),
    );
    a.download = 'test-' + from + '-' + to + '.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
}
