import { orderNumber } from '../../core/numbers';
import type { ManagedLayout, Employee } from '../../core/api/contract';
import { validDate } from '../booking-changes/draft';
import { ActivatedRoute } from '@angular/router';
import { issues, issueKeys } from '../order-issues';
import { OrderSearch } from '../../core/api/extended';
import { compact, Staff } from '../../core/api/staff';
import { HostListener, Component, computed, inject, resource, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { rxResource } from '@angular/core/rxjs-interop';
import { BookingApi } from '../../core/api/booking-api';
import { AdminAuth } from '../../core/admin-auth.service';
import { hasBathAccess } from '../../core/staff-access';
import { ADMIN_ORDER_PAGE_SIZE, OrderStatus, OrderView } from '../../core/models';
import {
  addDays, STATUS_LABEL,
  dateLong,
  dateTimeEkb,
  guestsText,
  isValidPhone,
  normalizePhone,
  resourcesText,
  todayEkb,
} from '../../core/format';
import { MoneyPipe } from '../../shared/money.pipe';
import { Notice } from '../../shared/notice';
import { LoadError } from '../../shared/load-error';
import { adminErrorHandler, adminOrderStatusLabel, catalogResource } from '../admin-common';

@Component({
  selector: 'app-admin-orders',
  imports: [FormsModule, RouterLink, MoneyPipe, Notice, LoadError],
  templateUrl: './orders.html',
  styleUrl: './orders.scss',
})
export class AdminOrdersPage {
  private api = inject(BookingApi);
  readonly auth = inject(AdminAuth);
  readonly deadline = dateTimeEkb;
  private staff = inject(Staff);
  readonly expanded = signal(false);
  readonly seatOptions = resource({
    params: () => this.expanded() && this.departmentId() && this.auth.can('hall') ? this.departmentId() : undefined,
    loader: async ({params,abortSignal}) => {
      const seats: ManagedLayout['resources'] = [];
      while (!abortSignal.aborted) {
        const page = await this.staff.get<ManagedLayout>('departments/' + encodeURIComponent(params) + '/resources', {limit:100, offset:seats.length});
        seats.push(...page.resources);
        if (!page.resources.length || !page.limit || page.resources.length < page.limit) break;
      }
      return seats;
    },
  });
  readonly staffOptions = resource({
    params: () => this.expanded() && this.auth.can('employees') ? true : undefined,
    loader: () => this.staff.all<Employee>('employees'),
  });
  readonly today = todayEkb();
  readonly tomorrow = addDays(this.today, 1);
  get period() {
    const date = (value: string) => value.split('-').reverse().join('.');
    if (this.from() && this.from() === this.to()) return date(this.from());
    if (!this.from() && !this.to()) return 'За всё время';
    return [this.from() && 'с ' + date(this.from()), this.to() && 'по ' + date(this.to())].filter(Boolean).join(' ');
  }
  day(offset: number) {
    const date = addDays(todayEkb(), offset);
    this.from.set(date);
    this.to.set(date);
    this.resetPage();
  }
  changeDepartment(id: string) {
    this.departmentId.set(id);
    this.extra.resource_id = undefined;
    this.advanced.update(f => ({...f,resource_id:undefined}));
    this.resetPage();
  }
  readonly err = adminErrorHandler();
  readonly catalog = catalogResource();

  private params = inject(ActivatedRoute).snapshot.queryParams;
  readonly demo = this.api.isDemo;
  readonly issueLabels = issues;
  readonly issueKeys = issueKeys;
  readonly advanced = signal<OrderSearch>({ issue: this.issueKeys.find((k) => k === this.params['issue']) });
  extra: OrderSearch = {};
  filter(issue?: OrderSearch['issue']) {
    this.advanced.set({ ...compact({ ...this.extra }), issue });
    if (issue) {
      this.from.set('');
      this.to.set('');
    }
    this.resetPage();
  }
  reset() {
    this.banyaId.set('');
    this.departmentId.set('');
    this.to.set('');
    this.from.set('');
    this.extra = {};
    this.filter();
    this.clearSearch();
  }
  readonly banyaId = signal<string>(this.params['bath_id'] || '');
  readonly departmentId = signal<string>(this.params['department_id'] || '');
  private initialDate(key: 'from' | 'to') {
    const value = this.params[key];
    return typeof value === 'string' && (value === '' || validDate(value))
      ? value : this.advanced().issue ? '' : this.today;
  }
  readonly from = signal<string>(this.initialDate('from'));
  readonly to = signal<string>(this.initialDate('to'));
  // Keep customer, ticket and employee searches out of the URL.
  readonly cardParams = computed(() => ({
    bath_id: this.banyaId() || null,
    department_id: this.departmentId() || null,
    from: this.from(),
    to: this.to(),
    issue: this.advanced().issue,
  }));
  readonly offset = signal(0);
  readonly lookup = signal<{ phone?: string; orderId?: string }>({});
  readonly searching = computed(() => !!(this.lookup().phone || this.lookup().orderId));
  readonly searchError = signal('');
  searchText = '';
  readonly status = signal<OrderStatus | 'all'>('all');

  readonly departments = computed(() => {
    const all = (this.catalog.hasValue() ? this.catalog.value() : undefined) ?? [];
    return all.filter((c) => !this.banyaId() || c.banya.id === this.banyaId()).flatMap((c) => c.departments);
  });

  retainsAccess(ids: number[]) {
    return ids.includes(Number(this.banyaId())) && !this.searching();
  }

  readonly orders = rxResource({
    params: () => ({
      banyaId: this.banyaId() || undefined,
      departmentId: this.departmentId() || undefined,
      from: this.from() || undefined,
      to: this.to() || undefined,
      advanced: this.demo ? undefined : this.advanced(),
      ...this.lookup(),
      offset: this.offset(),
    }),
    stream: ({ params }) => this.api.adminOrders(this.auth.token, params),
  });

  readonly list = computed(() => {
    const employee = this.auth.employee();
    const rows = this.orders.hasValue() ? this.orders.value().items : [];
    return employee ? rows.filter((o) => hasBathAccess(employee, Number(o.banya.id))) : rows;
  });
  readonly page = computed(() => this.offset() / ADMIN_ORDER_PAGE_SIZE + 1);
  readonly hasNext = computed(() => this.orders.hasValue() && this.orders.value().hasNext);

  readonly tabs = computed(() => {
    const list = this.list();
    const keys: (OrderStatus | 'all')[] = [
      'all',
      'confirmed',
      'held',
      'pending',
      'declined',
      'expired',
      'released',
      'draft',
    ];
    return keys
      .map((k) => ({
        key: k,
        label: k === 'all' ? 'Все' : STATUS_LABEL[k],
        count: k === 'all' ? list.length : list.filter((o) => o.status === k).length,
      }))
      .filter((t) => t.key === 'all' || t.count > 0 || t.key === this.status());
  });

  readonly activeFilters = computed(() => {
    const filters = this.advanced();
    return Object.keys(filters).filter(k => k !== 'issue' && filters[k as keyof OrderSearch] != null).length;
  });
  readonly rows = computed(() => this.list().filter((o) => this.status() === 'all' || o.status === this.status()));

  search(): void {
    const term = this.searchText.trim();
    this.searchError.set('');
    if (this.extra.ticket_id && !orderNumber.test(this.extra.ticket_id.trim())) {
      this.searchError.set('Введите номер с билета цифрами.');
      return;
    }
    if (!term) {
      this.lookup.set({});
    } else if (orderNumber.test(term) && !isValidPhone(term)) {
      this.lookup.set({ orderId: term });
    } else if (isValidPhone(term)) {
      this.lookup.set({ phone: normalizePhone(term) });
    } else {
      this.searchError.set('Введите номер телефона или номер заказа.');
      return;
    }
    if (term || this.extra.ticket_id) {
      this.from.set('');
      this.to.set('');
    }
    this.filter(this.advanced().issue);
  }

  clearSearch(): void {
    this.searchText = '';
    this.search();
  }

  resetPage(): void {
    this.offset.set(0);
    this.status.set('all');
  }

  goPage(delta: number): void {
    this.offset.update((n) => Math.max(0, n + delta * ADMIN_ORDER_PAGE_SIZE));
    this.status.set('all');
  }

  @HostListener('document:visibilitychange') refresh() {
    if (!document.hidden) this.orders.reload();
  }
  label = adminOrderStatusLabel;
  long(d: string): string {
    return dateLong(d);
  }
  res(o: OrderView): string {
    return o.department.mode === 'info' ? 'Без выбора места' : resourcesText(o.selection);
  }
  guests(o: OrderView): string {
    return guestsText(o.guests);
  }
}
