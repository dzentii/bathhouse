import { Component, resource, signal } from '@angular/core';
import { Workspace, controls } from './workspace';
import { History, HistoryEntry, Audit } from '../core/api/contract';
import { isBookingAudit } from './booking-changes/draft';

const fields: Record<string, string> = {
  name: 'Название',
  address: 'Адрес',
  active: 'Активность',
  role: 'Роль',
  bath_ids: 'Бани',
  display_name: 'Имя',
  version: 'Версия',
  reason: 'Причина',
  label: 'Метка',
  x: 'X',
  y: 'Y',
  mode: 'Режим',
  starts_at: 'Начало',
  ends_at: 'Конец',
  status: 'Статус',
  amount_kopecks: 'Сумма, коп.',
  online_sales_enabled: 'Продажи',
  base_guests: 'Базовая вместимость',
  max_guests: 'Максимум гостей',
  buffer_minutes: 'Уборка',
  duration_minutes: 'Длительность',
  capacity: 'Вместимость',
  enabled: 'Включено',
  count: 'Количество',
  scheme_version: 'Версия схемы',
  resource_ids: 'Места',
  department_id: 'Отделение',
  bath_id: 'Баня',
  row: 'Ряд',
  rotation: 'Поворот',
  width: 'Ширина',
  height: 'Высота',
  schedule: 'Расписание',
  tariffs: 'Тарифы',
  rules: 'Правила',
  resources: 'Места',
  elements: 'Объекты',
  week: 'Неделя',
  exceptions: 'Исключения',
  calendar: 'Дни',
  description: 'Описание',
  contacts: 'Контакты',
};
function display(v: unknown) {
  if (v === null) return 'все';
  if (Array.isArray(v))
    return v.every((x) => typeof x === 'number' || typeof x === 'string')
      ? v.join(', ') || 'нет'
      : 'записей ' + v.length;
  if (typeof v === 'boolean') return v ? 'да' : 'нет';
  if (typeof v === 'object') return 'обновлено';
  return String(v ?? '—').slice(0, 200);
}
export function changes(a: unknown, b: unknown) {
  if (typeof b === 'number' || typeof a === 'number') return ['Версия ' + display(a) + ' → ' + display(b)];
  const old = (a || {}) as Record<string, unknown>,
    now = (b || {}) as Record<string, unknown>;
  return Object.keys(fields)
    .filter((k) => JSON.stringify(old[k]) !== JSON.stringify(now[k]))
    .map((k) => fields[k] + ' · ' + display(old[k]) + ' → ' + display(now[k]));
}
@Component({ imports: controls, templateUrl: './logs.html' })
export class Page extends Workspace {
  tab = 'department';
  cashierOnly = false;
  cashierActor = '';
  showCashier(actor = '') {
    this.cashierActor = actor;
    this.refresh();
  }
  readonly peopleOpen = signal(false);
  readonly people = resource({
    params: () => this.peopleOpen() && this.workRole === 'owner' ? true : undefined,
    loader: () => this.api.all<import('../core/api/contract').Employee>('employees'),
  });
  actor = '';
  employee = '';
  from = '';
  to = '';
  action = '';
  entries: HistoryEntry[] = [];
  diff = changes;
  readonly actions: Record<string, string> = {
    'resource.update': 'Изменены параметры места',
    'resource.create': 'Добавлено место',
    'resource.block': 'Места заблокированы',
    'resource.block_updated': 'Изменена блокировка мест',
    'resource.unblock': 'Блокировка мест снята',
    'layout.draft': 'Сохранён черновик схемы зала',
    'layout.publish': 'Опубликована схема зала',
    'layout.published': 'Опубликована схема зала',
    'layout.schedule': 'Назначена публикация схемы зала',
    'layout.discard': 'Удалён черновик схемы зала',
    'schedule.update': 'Изменено расписание',
    'tariff.update': 'Изменены тарифы',
    'policy.update': 'Изменены правила бронирования',
    'shift.opened': 'Открыта смена',
    'shift.closed': 'Закрыта смена',
    'order.staff_cancelled': 'Сотрудник отменил бронь',
    'order.staff_rescheduled': 'Сотрудник перенёс бронь',
    'order.staff_held': 'Сотрудник зарезервировал сауну до оплаты',
    'order.staff_confirmed': 'Сотрудник подтвердил бронь',
    'order.cashier_confirmed': 'Оплата на кассе',
    'extras.product': 'Обновлён справочник товаров и услуг',
    'extras.sale': 'Продажа товара, услуги или абонемента',
    'extras.return': 'Закрыта выдача',
    'order.cashier_released': 'Снят резерв на кассе',
    'order.cashier_held': 'Создан резерв на кассе',
    'order.test_refund': 'Тестовый возврат',
    'order.confirmed': 'Заказ подтверждён',
    'order.held': 'Создан резерв',
    'order.expired': 'Истёк срок резерва',
    'order.released': 'Резерв снят',
    'employee.created': 'Добавлен сотрудник',
    'employee.updated': 'Изменены данные сотрудника',
    'employee.temporary_access_changed': 'Изменён временный доступ сотрудника',
    'employee.sessions_revoked': 'Завершены все сеансы сотрудника',
    'employee.password_reset': 'Выдан временный пароль',
    'employee.password_recovered': 'Восстановление завершено, установлен личный пароль',
  };
  readonly actionCodes = Object.keys(this.actions);
  canRestore(e: HistoryEntry) {
    return e.entity_id === this.dep && isBookingAudit(e.id) &&
      (e.action === 'schedule.update' || e.action === 'tariff.update');
  }
  next?: { before?: string; before_id?: string; offset?: number };
  constructor() {
    super();
    this.run(async () => {
      await this.initScope();
      await this.fetch();
    });
  }
  mode(tab: string) {
    if (this.busy() || this.tab === tab) return;
    this.actor = this.employee = this.action = this.from = this.to = '';
    this.cashierOnly = false;
    this.cashierActor = '';
    this.tab = tab;
    if (!this.bath && tab === 'department')
      this.run(async () => {
        await this.initScope();
        await this.fetch();
      });
    else this.refresh();
  }
  override refresh() {
    this.run(() => this.fetch());
  }
  more() {
    this.run(() => this.fetch(true));
  }
  async fetch(more = false) {
    if (!more) {
      this.entries = [];
      this.next = undefined;
    }
    if (this.tab === 'audit') {
      const data = await this.api.get<Audit>('audit', {
        bath_id: this.bath || undefined,
        admin_id: this.actor,
        action: this.action,
        from: this.from,
        to: this.to,
        limit: 50,
        offset: this.next?.offset || 0,
      });
      this.entries.push(
        ...data.items.map((e) => ({ ...e, id: String(e.id), actor_id: e.admin_id, source: 'booking' as const })),
      );
      this.next = data.items.length === 50 ? { offset: data.offset + 50 } : undefined;
    } else {
      const secure = this.tab === 'security';
      if (!secure && !this.dep) return;
      const data = await this.api.get<History>(secure ? 'security-events' : this.base + '/history', {
        limit: 50,
        ...this.next,
        ...(!secure && this.cashierOnly ? { scope: 'cashier', actor_id: this.cashierActor || undefined } : {}),
        ...(secure ? { actor_id: this.actor, employee_id: this.employee, action: this.action } : {}),
      });
      this.entries.push(...data.items);
      this.next =
        data.next_before && data.next_before_id
          ? { before: data.next_before, before_id: data.next_before_id }
          : undefined;
    }
  }
}
