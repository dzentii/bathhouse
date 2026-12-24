import { orderNumber } from '../core/numbers';
import { Component } from '@angular/core';
import type {
  IntegrityIssues,
  ManagedDepartment,
  Order,
  RecoveryInput,
  SyncRetry,
} from '../core/api/contract';
import { StaffError } from '../core/api/staff';
import { uuidv4 } from '../core/format';
import { controls, dirtyGuard, Workspace } from './workspace';
import { issues } from './order-issues';

type Scope = 'orders' | 'shifts' | 'catalog';
type Issue = IntegrityIssues['items'][number];
type Request = {
  issue: Issue;
  path: string;
  body: Required<RecoveryInput> | SyncRetry;
  key: string;
};

const titles: Record<Issue['code'], string> = {
  overnight_shift: 'Смена открыта с прошлого дня',
  cash_discrepancy: 'Расхождение наличных при закрытии смены',
  booking_missing: 'Отделение отсутствует в системе бронирования',
  catalog_missing: 'Отделение отсутствует в каталоге',
  sync_pending: 'Синхронизация отделения ещё не завершена',
  sync_error: 'Ошибка синхронизации отделения',
  projection_mismatch: 'Данные каталога и бронирования расходятся',
  payment_unavailable: 'Сервис платежей недоступен',
  payment_mismatch: 'Данные об оплате расходятся',
  payment_unconfirmed: 'Деньги приняты без подтверждения заказа',
  payment_pending: 'Ожидается результат оплаты',
  refund_pending: 'Ожидается подтверждение возврата',
  expired_hold: 'Срок резерва истёк',
  cancellation_requested: 'Заявка на отмену ожидает рассмотрения',
  shift_mismatch: 'Кассовая операция неверно привязана к смене',
  desk_refund_due: 'Требуется возврат на кассе',
  refund_mismatch: 'Данные о возврате расходятся',
  refund_overdue: 'Возврат требует повторной сверки',
  resource_missing: 'Ресурс заказа отсутствует в схеме',
  balance_due: 'Остаток к оплате',
  balance_overdue: issues.balance_overdue,
  ticket_missing: 'В заказе отсутствует билет',
  ticket_mismatch: 'Данные билета расходятся',
  invalid_active_visit: 'Открытый проход не соответствует заказу',
  visit_overdue: 'Время визита истекло, выход не отмечен',
  schedule_mismatch: 'Визит не соответствует расписанию',
  allocation_mismatch: 'Занятые места не соответствуют заказу',
};

const actions = {
  expire_hold: 'Завершить истёкший резерв',
  release_stale: 'Освободить лишние места',
  retry_refund_check: 'Повторить сверку возврата',
  sync_retry: 'Повторить синхронизацию',
};

const endpoint = 'operations/issues';
const limit = 50;
const refundNotice = 'Повторная сверка не создаёт новый возврат и не подтверждает зачисление денег.';

@Component({ imports: controls, templateUrl: './issues.html', styleUrl: './issues.scss' })
export class Page extends Workspace {
  readonly tabs = [
    { scope: 'orders', label: 'Заказы' },
    { scope: 'shifts', label: 'Смены' },
    { scope: 'catalog', label: 'Каталог' },
  ] as const;
  readonly refundNotice = refundNotice;
  scope: Scope = 'orders';
  orderId = String(this.params['order_id'] || '');
  rows: Issue[] = [];
  private readonly balanceIndex = new Map<string, number>();
  scanned = 0;
  incomplete = false;
  finished = false;
  checking = false;
  stop = false;
  next?: string;
  shown = limit;
  selected?: Issue;
  reason = '';
  pending?: Request;
  order?: Pick<Order, 'order_number' | 'id' | 'status' | 'version'>;
  syncing = false;

  constructor() {
    super();
    this.run(async () => {
      await this.initScope(true, false);
      if (this.canScan) await this.scan();
    });
  }

  get canScan() {
    return this.scopeReady && !!this.baths.length && (this.scope !== 'catalog' || !!this.bath);
  }

  title(row: Issue) {
    return Object.hasOwn(titles, row.code) ? titles[row.code] : 'Неизвестная проблема';
  }

  action(row: Issue) {
    if (
      !Object.hasOwn(titles, row.code) ||
      !row.version ||
      row.version < 1 ||
      row.action === 'review' ||
      !Object.hasOwn(actions, row.action)
    )
      return '';
    const id = row.action === 'sync_retry' ? row.department_id : row.order_id;
    return id ? actions[row.action] : '';
  }

  private query(after?: string) {
    const bath_id = this.bath || undefined;
    const department_id = this.dep || undefined;
    const scope = this.scope;
    if (scope === 'catalog') return { scope, bath_id, department_id };
    const order_id = scope === 'orders' && this.orderId.trim();
    return {
      scope,
      bath_id,
      limit,
      ...(scope === 'orders' && { department_id }),
      ...(order_id ? { order_id } : after ? { after_id: after } : {}),
    };
  }

  changeScope(scope: Scope) {
    if (this.busy() || this.pending || scope === this.scope || !dirtyGuard(this)) return;
    this.scope = scope;
    this.dep = '';
    this.orderId = '';
    this.changed();
  }

  changed(check = true) {
    this.clear();
    this.note.set('');
    this.error.set('');
    if (check && this.canScan) this.run(() => this.scan());
  }

  private clear() {
    this.cancel();
    this.rows = [];
    this.balanceIndex.clear();
    this.shown = limit;
    this.scanned = 0;
    this.incomplete = this.finished = false;
    this.next = undefined;
    this.order = undefined;
  }

  override refresh() {
    if (!this.busy() && !this.selected && this.canScan) this.changed();
  }

  resume() {
    if (this.next && !this.selected) this.run(() => this.scan());
  }

  private append(row: Issue) {
    if (row.code !== 'balance_due' && row.code !== 'balance_overdue') {
      this.rows.push(row);
      return;
    }

    // Both findings describe the same balance. Keep its position across cursor pages.
    const balance: Issue = { ...row, action: 'review' };
    if (row.order_id) {
      const index = this.balanceIndex.get(row.order_id);
      if (index !== undefined) {
        if (row.code === 'balance_overdue') this.rows[index] = balance;
        return;
      }
      this.balanceIndex.set(row.order_id, this.rows.length);
    }
    this.rows.push(balance);
  }

  private async scan() {
    if (this.scope === 'orders' && this.orderId.trim() && !orderNumber.test(this.orderId.trim()))
      throw new Error('Введите номер заказа цифрами.');
    this.checking = true;
    this.stop = false;
    try {
      do {
        const page = await this.api.get<IntegrityIssues>(endpoint, this.query(this.next));
        if (this.life.destroyed) return;
        this.scanned += page.scanned;
        for (const item of page.items) this.append(item);
        this.incomplete ||= !page.complete;
        const cursor = this.scope === 'catalog' || this.orderId.trim() ? undefined : page.next_after_id;
        if (cursor && cursor === this.next) {
          this.next = undefined;
          throw new Error('Сервер повторил курсор. Начните проверку заново.');
        }
        this.next = cursor;
        this.cd.markForCheck();
      } while (this.next && !this.stop);
      this.finished = !this.next;
    } catch (e) {
      if (e instanceof StaffError && [401, 403, 404].includes(e.status)) this.clear();
      throw e;
    } finally {
      this.checking = false;
    }
  }

  edit(row: Issue) {
    if (this.busy() || this.pending || !this.action(row) || !dirtyGuard(this)) return;
    this.cancel();
    this.selected = row;
    this.error.set('');
    this.note.set('');
  }

  cancel() {
    this.selected = this.pending = undefined;
    this.reason = '';
    this.dirty = false;
  }

  get maxReason() {
    return this.selected?.action === 'sync_retry' ? 500 : 300;
  }

  async submit() {
    const row = this.selected;
    const reason = this.reason.trim();
    if (
      this.busy() ||
      this.pending ||
      !row?.version ||
      row.action === 'review' ||
      !this.action(row) ||
      !reason ||
      reason.length > this.maxReason
    )
      return;
    const warning = row.action === 'retry_refund_check' ? '\n' + refundNotice : '';
    if (!confirm(this.action(row) + '?\n' + (row.order_number || row.department_id) + '\n' + reason + warning))
      return;
    const version = row.version;
    const operation =
      row.action === 'sync_retry'
        ? {
            path: 'departments/' + encodeURIComponent(row.department_id!) + '/sync-retry',
            body: { version, reason },
          }
        : {
            path: 'orders/' + encodeURIComponent(row.order_id!) + '/recover',
            body: { version, reason, action: row.action },
          };
    const request: Request = { issue: row, key: uuidv4(), ...operation };
    await this.run(() => this.apply(request));
  }

  retry() {
    const request = this.pending;
    if (request) return this.run(() => this.apply(request));
    return;
  }

  private async stillApplies(row: Issue) {
    const page = await this.api.get<IntegrityIssues>(endpoint, {
      bath_id: row.bath_id,
      department_id: row.department_id,
      ...(row.action === 'sync_retry'
        ? { scope: 'catalog' }
        : { scope: 'orders', order_id: row.order_id, limit }),
    });
    return (
      page.complete &&
      page.items.some(
        (x) =>
          x.code === row.code &&
          x.action === row.action &&
          x.version === row.version &&
          x.bath_id === row.bath_id &&
          x.department_id === row.department_id &&
          x.order_id === row.order_id,
      )
    );
  }

  private async apply(request: Request) {
    const row = request.issue;
    try {
      // A replay must reach the original receipt even if the first write already resolved the issue.
      if (!this.pending && !(await this.stillApplies(row))) {
        this.note.set('Результат проверки изменился. Исправление не отправлено. Проверьте данные ещё раз.');
        await this.reload(row);
        return;
      }
      if (this.life.destroyed) return;
      try {
        await this.api.send(request.path, request.body, 'POST', {}, false, request.key);
      } catch (e) {
        if (e instanceof StaffError && e.uncertain) {
          this.pending = request;
          this.dirty = true;
        }
        throw e;
      }
      this.cancel();
      this.note.set(
        row.action === 'retry_refund_check'
          ? 'Сверка поставлена в очередь. ' + refundNotice
          : row.action === 'sync_retry'
            ? 'Синхронизация запущена.'
            : 'Заказ обновлён.',
      );
      await this.reload(row);
    } catch (e) {
      if (!(e instanceof StaffError)) throw e;
      if ([401, 403, 404].includes(e.status)) {
        this.clear();
        throw new Error('Объект больше недоступен. Повторите проверку.');
      }
      if (e.status === 409 && !e.uncertain) {
        this.error.set(e.message + ' Проверьте обновлённые данные перед повтором.');
        await this.reload(row);
        return;
      }
      if (e.status === 503) throw new Error('Сервис временно недоступен. Повторите сверку позже.');
      throw e;
    }
  }

  private async reload(row: Issue) {
    this.clear();
    if (this.life.destroyed) return;
    if (row.order_id) {
      const { id, order_number, status, version } = await this.api.get<Order>('orders/' + encodeURIComponent(row.order_id));
      this.order = { id, order_number, status, version };
    } else if (row.department_id) {
      await this.waitForSync(row.department_id);
    }
    if (!this.life.destroyed) await this.scan();
  }

  private async waitForSync(id: string) {
    this.syncing = true;
    this.stop = false;
    try {
      while (!this.life.destroyed && !this.stop) {
        const dep = await this.api.get<ManagedDepartment>('departments/' + encodeURIComponent(id));
        if (dep.sync_status !== 'pending') {
          if (dep.sync_status === 'ready') this.note.set('Синхронизация завершена.');
          else this.error.set('Ошибка синхронизации. ' + dep.sync_error);
          return;
        }
        this.cd.markForCheck();
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    } finally {
      this.syncing = false;
    }
  }
}
