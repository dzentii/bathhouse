import { isValidEmail } from '../core/format';
import { KeyValuePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, DestroyRef, computed, inject, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { CabinetPage, Department, Order } from '../core/api/contract';
import { CheckoutStore } from '../core/checkout.store';
import { dateTimeEkb, formatMoney, timeEkb, todayEkb } from '../core/format';
import { TicketPage } from '../pages/ticket/ticket';
import { AttachOrder } from './attach';
import { CabinetQuote, RepeatOrder, buyerData } from './repeat';
import { VisitorAction, VisitorStatus, failure, orderNumber } from './visitor-api';

type Row = CabinetPage['items'][number];
type Action = Row['actions'][number];
const tabs = {
  orders: 'Заказы',
  visits: 'Посещения',
  tickets: 'Билеты',
  passes: 'Абонементы',
  payments: 'Платежи',
  refunds: 'Возвраты',
};
type Tab = keyof typeof tabs;

@Component({
  imports: [
    KeyValuePipe,
    RouterLink,
    FormsModule,
    VisitorStatus,
    AttachOrder,
    RepeatOrder,
    CabinetQuote,
    TicketPage,
  ],
  providers: [VisitorAction],
  templateUrl: './history.html',
  styleUrl: './history.scss',
})
export class HistoryPage {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly store = inject(CheckoutStore);
  private readonly life = inject(DestroyRef);
  readonly action = inject(VisitorAction);
  readonly api = this.action.api;
  readonly repeat = viewChild(RepeatOrder);
  readonly tabs = tabs;
  readonly keys = Object.keys(tabs) as Tab[];
  readonly money = formatMoney;
  readonly date = dateTimeEkb;
  readonly time = timeEkb;
  sameDay(start: string, end: string) {
    return todayEkb(new Date(start)) === todayEkb(new Date(end));
  }
  readonly rooms = signal<Record<string, string>>({});
  readonly hints = {
    orders:
      'Здесь появятся заказы, оформленные после входа. Покупку без входа можно добавить по номеру заказа.',
    passes: 'Добавьте кассовый заказ по номеру и коду. Все даты абонемента появятся вместе.',
    tickets: 'После оплаты здесь появится билет. На входе покажите QR-код или назовите код билета.',
    visits: 'После проверки билета здесь появятся время входа и выхода.',
    payments: 'Здесь будут суммы оплат и доплат за посещения.',
    refunds: 'Здесь появятся проведённые возвраты.',
  };
  readonly secondary: Action[] = [
    'release',
    'reissue_ticket',
    'request_cancellation',
    'share_pass',
  ];
  otherActions(row: Row) {
    return row.actions.filter(
      (a) => this.secondary.includes(a) && !this.blocked().has(row.order_id + a),
    );
  }
  get filtered() {
    return !!(this.orderId || this.department || this.status);
  }
  private async room(id: string) {
    if (!id || Object.hasOwn(this.rooms(), id)) return;
    this.rooms.update((rooms) => ({ ...rooms, [id]: id }));
    try {
      const room = await this.api.request<Department>(
        'departments/' + encodeURIComponent(id),
        'GET',
        undefined,
        undefined,
        '',
      );
      this.rooms.update((rooms) => ({ ...rooms, [id]: room.name }));
    } catch {
      /* Archived departments may no longer be in the public catalogue. */
    }
  }

  readonly statuses: Record<string, string> = {
    draft: 'Черновик',
    held: 'Удерживается',
    released: 'Освобождён',
    expired: 'Истёк',
    confirmed: 'Подтверждён',
  };
  readonly kinds = {
    order: 'Заказ',
    visit: 'Проход',
    ticket: 'Билет',
    refund: 'Возврат',
    move_charge: 'Доплата при переносе',
    move_refund: 'Возврат разницы при переносе',
    deposit: 'Аванс',
    balance: 'Доплата остатка',
    overtime: 'Сверхурочное время',
  };
  readonly sources: Record<string, string> = {
    web: 'Сайт',
    cashier: 'Касса',
    phone: 'Телефон',
    front_desk: 'Стойка',
  };
  readonly buttons: Record<Action, string> = {
    read: 'Подробнее',
    edit: 'Изменить покупателя',
    hold: 'Удержать места',
    release: 'Освободить',
    pay: 'Оплатить',
    pay_move: 'Доплатить за перенос',
    pay_balance: 'Доплатить',
    request_cancellation: 'Запросить отмену',
    ticket: 'Открыть билет',
    share_pass: 'Передать пропуск',
    reissue_ticket: 'Перевыпустить билет',
    repeat_quote: 'Повторить посещение',
  };
  readonly orderNumber = orderNumber;
  tab: Tab = this.route.snapshot.queryParams['tab'] === 'passes' ? 'passes'
    : this.route.snapshot.queryParams['tab'] === 'tickets' ? 'tickets' : 'orders';
  orderId = this.route.snapshot.queryParamMap.get('order_id') || '';
  department = '';
  manualRoom = false;
  status = '';
  offset = 0;
  get limit() { return this.tab === 'passes' ? 5 : 25; }
  readonly passLabels = {
    upcoming: 'Предстоит', inside: 'В бане', visited: 'Посещение завершено',
    returned: 'Возврат оформлен', cancelled: 'Отменено', past: 'Сеанс прошёл',
    unavailable: 'Билет недоступен',
  };
  readonly passes = computed(() => {
    const groups = new Map<string, Row[]>();
    for (const row of this.page()?.items ?? []) {
      if (!row.pass_id) continue;
      const group = groups.get(row.pass_id) ?? [];
      group.push(row);
      groups.set(row.pass_id, group);
    }
    return [...groups.values()].map(rows => ({
      first: rows[0], rows,
      next: rows.find(row => row.pass_state === 'inside' || row.pass_state === 'upcoming'),
      remaining: rows.filter(row => row.pass_state === 'upcoming').length,
    }));
  });
  readonly page = signal<CabinetPage | null>(null);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly detail = signal<{ row: Row; order?: Order; action: Action } | null>(null);
  readonly ticket = signal<{ token: string; share: boolean } | null>(null);
  readonly blocked = signal(new Set<string>());
  name = '';
  readonly validEmail = isValidEmail;
  email = '';
  phone = '';
  private sequence = 0;
  constructor() {
    void this.load();
  }
  get locked() {
    return this.loading() || this.action.locked() || !!this.repeat()?.action.locked();
  }
  get buyer() {
    return buyerData(this.name, this.phone, this.email);
  }
  close() {
    this.detail.set(null);
    this.ticket.set(null);
    this.email = this.name = this.phone = '';
  }
  filter() {
    if (!this.action.locked()) this.action.reset();
    this.offset = 0;
    this.page.set(null);
    this.notice.set('');
    this.close();
    this.error.set('');
  }
  async load(offset = 0, tab = this.tab) {
    this.filter();
    this.offset = offset;
    this.tab = tab;
    if (tab === 'passes') {
      this.orderId = this.department = this.status = '';
      this.manualRoom = false;
    }
    if (this.orderId.trim() && !orderNumber.test(this.orderId.trim())) {
      this.error.set('Проверьте номер заказа.');
      return;
    }
    const seq = ++this.sequence;
    const params = new URLSearchParams({ limit: String(this.limit), offset: String(offset) });
    if (this.orderId.trim()) params.set('order_id', this.orderId.trim());
    if (this.department.trim()) params.set('department_id', this.department.trim());
    if (this.status) params.set('status', this.status);
    this.loading.set(true);
    try {
      if (tab === 'passes') params.set('passes', 'true');
      const path = tab === 'passes' ? 'orders' : tab;
      const data = await this.api.request<CabinetPage>('cabinet/' + path + '?' + params);
      if (seq === this.sequence) {
        this.page.set(data);
        for (const row of data.items) void this.room(row.department_id);
      }
    } catch (e) {
      if (seq === this.sequence) this.error.set(failure(e));
    } finally {
      if (seq === this.sequence) this.loading.set(false);
    }
  }
  clear() {
    this.manualRoom = false;
    this.orderId = this.department = this.status = '';
    void this.load();
  }
  async added(id: string) {
    this.manualRoom = false;
    this.department = this.status = '';
    this.orderId = id;
    await this.load(0, 'orders');
    if (this.page()?.items[0]?.pass_id) {
      await this.load(0, 'passes');
      if (!this.error()) this.notice.set('Абонемент добавлен. Выберите дату, чтобы открыть билет.');
    } else if (!this.error()) this.notice.set('Заказ добавлен в кабинет.');
  }
  resend(row: Row) {
    if (this.locked || !row.can_email_ticket) return;
    this.notice.set('');
    this.action.reset();
    return this.action.send('cabinet/orders/' + row.order_id + '/mail', {}, () => {
      this.notice.set('Билет поставлен в очередь на отправку на почту из заказа. На стенде используется локальный ящик.');
    });
  }

  async act(row: Row, action: Action, save = false) {
    const ticketShortcut = action === 'ticket' && row.actions.includes('share_pass');
    if (
      this.locked ||
      (!ticketShortcut && !row.actions.includes(action)) ||
      this.blocked().has(row.order_id + action)
    )
      return;
    const id = row.order_id,
      kind = action === 'ticket' || action === 'share_pass' ? 'tickets' : 'orders';
    const buyer = this.buyer;
    if (save && !buyer) return;
    this.action.reset();
    this.error.set('');
    this.notice.set('');
    this.loading.set(true);
    if (!save) this.close();
    try {
      const fresh = (
        await this.api.request<CabinetPage>(
          'cabinet/' + kind + '?order_id=' + encodeURIComponent(id) + '&limit=1&offset=0',
        )
      ).items[0];
      if (
        !fresh ||
        fresh.order_id !== id ||
        fresh.version !== row.version ||
        !fresh.actions.includes(action)
      ) {
        await this.changed();
        return;
      }
      const path = 'orders/' + encodeURIComponent(id);
      let order: Order | undefined;
      if (fresh.booking_source === 'web' && fresh.actions.includes('read')) {
        order = await this.api.request<Order>(path);
        if (order.id !== id || order.version !== fresh.version) {
          await this.changed();
          return;
        }
        this.store.useVisitor(id);
      }
      if (this.life.destroyed) return;
      if (action === 'ticket' || action === 'share_pass') {
        const token =
          fresh.actions.includes('ticket') &&
          fresh.ticket_url?.match(/\/tickets\/([a-zA-Z0-9_-]+)$/)?.[1];
        if (!token) {
          await this.changed();
          return;
        }
        this.ticket.set({ token, share: !!order && fresh.actions.includes('share_pass') });
        window.scrollTo(0, 0);
        return;
      }
      if (action === 'repeat_quote' || action === 'read' || (action === 'edit' && !save)) {
        this.name = String(order?.buyer?.name || '');
        this.email = String(order?.buyer?.email || '');
        this.phone = String(order?.buyer?.phone || '');
        this.detail.set({ row: fresh, order, action });
        window.scrollTo(0, 0);
        return;
      }
      if (!order) return;
      if (action === 'pay' || action === 'pay_balance' || action === 'pay_move') {
        await this.router.navigate(['/payment', id]);
        return;
      }
      const prompts = {
        request_cancellation: 'Отправить заявку на отмену? Возврат не производится автоматически.',
        reissue_ticket: 'Заменить билет? Все старые QR, ссылки и пропуска станут недействительны.',
        release: 'Освободить места и завершить оформление?',
        hold: 'Удержать места по текущей цене ' + formatMoney(order.amount_kopecks) + '?',
      };
      if (action !== 'edit' && !confirm(prompts[action])) return;
      const suffix = {
        edit: '',
        hold: '/hold',
        release: '/release',
        request_cancellation: '/cancellation-request',
        reissue_ticket: '/reissue-ticket',
      }[action];
      const body =
        action === 'edit'
          ? { version: order.version, buyer }
          : action === 'hold' || action === 'release'
            ? {}
            : { version: order.version };
      await this.action.send<{ price_changed?: boolean }>(
        path + suffix,
        body,
        async (result) => {
          if (action === 'reissue_ticket') {
            try {
              localStorage.setItem('sb-ticket-reissued', String(Date.now()));
            } catch {}
          }
          await this.load(this.offset);
          const messages = {
            edit: 'Данные покупателя сохранены.',
            hold: 'Места зарезервированы. Завершите оплату до окончания резерва.',
            release: 'Места освобождены.',
            request_cancellation: 'Заявка на отмену отправлена. Возврат требует рассмотрения.',
            reissue_ticket: 'Билет перевыпущен. Передайте гостям новые пропуска.',
          };
          this.notice.set(
            result?.price_changed
              ? 'Цена изменилась. Проверьте сумму перед оплатой.'
              : messages[action],
          );
        },
        {
          method: action === 'edit' ? 'PATCH' : 'POST',
          failed: (s) => this.failed(s, row, action),
        },
      );
    } catch (e) {
      this.error.set(failure(e));
      if (e instanceof HttpErrorResponse) this.failed(e.status, row, action);
    } finally {
      this.loading.set(false);
    }
  }
  private failed(status: number, row: Row, action: Action) {
    if (status === 403) {
      this.blocked.update((previous) => new Set(previous).add(row.order_id + action));
      this.close();
    }
    if (status === 404 || status === 409) void this.changed();
  }
  private async changed() {
    await this.load(this.offset);
    this.notice.set('Список обновлён. Проверьте доступные действия и актуальные данные.');
  }
}
