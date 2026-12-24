import { Component } from '@angular/core';
import type {
  BookingConfig,
  ClosureAdmin,
  ClosureConfirmation,
  ClosureContact,
  ClosureCreated,
  ClosureImpact,
  ClosureOrder,
  ClosurePlan,
  ClosureRequest,
  ClosureSettlement,
  LayoutEditor,
  Schedule,
  Settlement,
  Shift,
} from '../core/api/contract';
import {
  closureModes,
  closurePeriods,
  closurePeriod,
  closureReasonValid,
  closureStates,
  contactResults,
  daySlots,
  sessionPeriod,
} from '../core/closures';
import { StaffError } from '../core/api/staff';
import { uuidv4 } from '../core/format';
import { requireShift } from './shifts';
import { ReconciliationView } from './reconciliation';
import { controls, iso, local, Workspace } from './workspace';

const path = 'closures';
type Filter = '' | 'inside' | 'desk_due' | 'contact';
type Preview = { request: ClosureRequest; plan: ClosurePlan };
const ordersPath = (row: ClosureAdmin) =>
  path + '/' + encodeURIComponent(row.closure_id) + '/orders';
const itemPath = (row: ClosureAdmin, item: ClosureOrder) =>
  ordersPath(row) + '/' + encodeURIComponent(item.order_id);

@Component({
  imports: [...controls, ReconciliationView],
  templateUrl: './emergency.html',
  styleUrl: './emergency.scss',
})
export class Page extends Workspace {
  readonly modes = closureModes;
  readonly states = closureStates;
  readonly periods = closurePeriods;
  readonly contacts = { pending: 'Нужно связаться', ...contactResults };
  readonly outcomes = Object.keys(contactResults) as ClosureContact['contact'][];
  readonly validReason = closureReasonValid;
  readonly methods = { none: 'Без оплаты', web: 'Онлайн', cash: 'Наличные', card: 'Карта' };
  section: 'new' | 'journal' | 'orders' = 'journal';
  mode: ClosureRequest['mode'] = 'pause';
  from = local(new Date().toISOString());
  until = local(new Date(Date.now() + 3600000).toISOString());
  reason = '';
  resource = '';
  resources: LayoutEditor['published']['resources'] = [];
  sessionDate = this.today;
  slot = -1;
  schedule?: Schedule;
  preview?: Preview;
  created?: ClosureCreated;
  rows: ClosureAdmin[] = [];
  selected?: ClosureAdmin;
  resumeReason = '';
  filter: Filter = '';
  items: ClosureOrder[] = [];
  settlement?: Settlement;
  shift?: Shift;
  pending?: () => Promise<void>;
  now = Date.now();
  private polling?: ReturnType<typeof setInterval>;
  private pollVersion = 0;
  pollError = false;
  readonly targetOrder = String(this.params['order_id'] || '');

  constructor() {
    super();
    this.bath = Number(this.params['bath_id']) || 0;
    const clock = setInterval(() => {
      if (document.hidden || this.section === 'new') return;
      this.now = Date.now();
      this.cd.markForCheck();
    }, 30000);
    this.life.onDestroy(() => {
      clearInterval(clock);
      this.stopPolling();
    });
    this.run(async () => {
      await this.initScope(true, false);
      await this.journal();
      if (this.targetOrder) await this.findDue();
    });
  }
  get slots() {
    return this.schedule && this.sessionDate ? daySlots(this.schedule, this.sessionDate) : [];
  }
  get request(): ClosureRequest | undefined {
    if (!this.admin || !this.bath || !closureReasonValid(this.reason)) return;
    if (this.resource && (!this.dep || !this.resources.some((r) => r.id === this.resource))) return;
    const slot = this.slots[this.slot];
    if (this.mode === 'session' && (!slot || this.current?.mode !== 'session')) return;
    const period =
      this.mode === 'session'
        ? sessionPeriod(this.sessionDate, slot)
        : { starts_at: iso(this.from), ends_at: iso(this.until) };
    const end = Date.parse(period.ends_at);
    const length = end - Date.parse(period.starts_at);
    if (!(length > 0 && length <= 366 * 86400000 && end > Date.now())) return;
    return {
      bath_id: this.bath,
      ...(this.dep ? { department_id: this.dep } : {}),
      ...(this.resource ? { resource_id: this.resource } : {}),
      mode: this.mode,
      ...period,
      public_reason: this.reason.trim(),
    };
  }
  invalidate() {
    this.preview = undefined;
  }
  resetSlot() {
    this.slot = -1;
    this.invalidate();
  }
  scopeChanged() {
    this.rows = [];
    this.created = undefined;
    this.resource = '';
    this.schedule = undefined;
    this.resources = [];
    this.resetSlot();
    if (this.mode === 'session' && this.current?.mode !== 'session') this.mode = 'pause';
    this.refresh();
  }
  show(section: 'new' | 'journal') {
    if (this.busy() || this.pending || (section === 'new' && !this.admin)) return;
    this.stopPolling();
    this.selected = undefined;
    this.items = [];
    this.section = section;
    this.invalidate();
    if (section === 'new') {
      this.mode = 'pause';
      this.created = undefined;
      this.reason = '';
      this.resource = '';
    }
    this.refresh();
  }
  override refresh() {
    if (this.pending) return;
    this.run(async () => {
      if (!this.scopeReady) await this.initScope(true, false);
      if (this.section === 'new') {
        this.resetSlot();
        if (this.current && this.current.mode !== 'info') {
          const layout = await this.api.get<LayoutEditor>(this.base + '/layout');
          this.resources = layout.published.resources;
        }
        if (this.mode === 'session') await this.readSchedule();
      } else {
        await this.journal();
        if (this.selected) await this.readItems(this.filter);
      }
    });
  }
  modeChanged() {
    this.resetSlot();
    if (this.mode === 'session') this.run(() => this.readSchedule());
  }
  private async readSchedule() {
    this.resetSlot();
    this.schedule = undefined;
    if (this.current?.mode === 'session')
      this.schedule = (
        await this.api.get<BookingConfig>('schedules/' + encodeURIComponent(this.dep))
      ).schedule;
  }
  // Keep the exact payload and key in memory only. A failed follow-up read must never repeat a completed POST.
  private async write<T>(
    url: string,
    body: object,
    done: (result: T) => Promise<void> | void,
    conflict?: (e: StaffError) => Promise<void>,
  ) {
    const key = uuidv4();
    const send = async () => {
      this.dirty = true;
      let result: T;
      try {
        result = await this.api.send<T>(url, body, 'POST', {}, false, key);
      } catch (e) {
        if (
          e instanceof StaffError &&
          !e.uncertain &&
          e.status !== 408 &&
          !(this.pending && e.status === 429)
        ) {
          this.pending = undefined;
          this.dirty = false;
          if (e.status === 409 && conflict) return conflict(e);
        } else {
          this.pending = send;
        }
        throw e;
      }
      this.pending = undefined;
      this.dirty = false;
      await done(result);
    };
    await send();
  }
  retry() {
    if (this.pending) return this.run(this.pending);
    return;
  }
  inspect() {
    const request = this.request;
    if (!request || this.pending) return;
    return this.run(() => this.calculate(request));
  }
  private async calculate(request: ClosureRequest) {
    this.invalidate();
    await this.write<ClosurePlan>(
      path + '/preview',
      request,
      (plan) => {
        if (JSON.stringify(this.request) === JSON.stringify(request))
          this.preview = { request, plan };
      },
      (e) => this.planError(e),
    );
  }
  private async planError(e: StaffError) {
    this.invalidate();
    switch (e.code) {
      case 'closure_limit':
        throw new Error(
          'В отмене может быть не более 500 заказов. Сначала поставьте продажи на паузу, затем разделите отмену по отделениям или периодам.',
        );
      case 'session_changed':
        await this.readSchedule();
        throw new Error('Расписание изменилось. Выберите сеанс заново и проверьте последствия.');
      case 'payment_mismatch':
      case 'allocation_mismatch':
      case 'group_review':
        throw new Error('Нужна проверка оплаты, занятости мест или состава группы. ' + e.message);
      case 'duplicate_closure':
        this.section = 'journal';
        await this.journal();
        this.note.set('Закрытие уже зарегистрировано. Проверьте журнал.');
        return;
      default:
        throw e;
    }
  }
  apply() {
    const p = this.preview;
    if (
      this.busy() ||
      this.pending ||
      !p ||
      JSON.stringify(p.request) !== JSON.stringify(this.request)
    )
      return;
    const { request, plan } = p;
    const summary =
      request.mode === 'pause'
        ? 'Поставить продажи на паузу? Оформленные заказы сохранятся.'
        : 'Отменить посещения? Затронуто заказов — ' +
          plan.items.length +
          '. К возврату ' +
          this.money(plan.refund_kopecks) +
          '. Снятие запрета не восстановит посещения.';
    if (
      !confirm(
        [
          summary,
          this.objectName(request),
          this.dt(request.starts_at) + ' — ' + this.dt(request.ends_at),
          plan.inside_guests ? 'Организуйте выход гостей. Внутри — ' + plan.inside_guests : '',
        ]
          .filter(Boolean)
          .join('\n'),
      )
    )
      return;
    const body: ClosureConfirmation = { ...request, preview_hash: plan.preview_hash };
    return this.run(() =>
      this.write<ClosureCreated>(
        path,
        body,
        async (result) => {
          this.invalidate();
          this.created = result;
          this.section = 'journal';
          this.announce(request.mode !== 'pause');
          await this.journal();
        },
        async (e) => {
          if (e.code !== 'closure_changed') return this.planError(e);
          await this.calculate(request);
          this.error.set(
            'Состав заказов или суммы изменились. Проверьте новый расчёт и подтвердите решение заново.',
          );
        },
      ),
    );
  }
  private announce(refund: boolean) {
    try {
      localStorage.setItem('sb-closures', String(Date.now()));
      if (refund) localStorage.setItem('sb-refund', String(Date.now()));
    } catch {}
  }
  departmentName(id: string) {
    return this.deps.find((d) => d.id === id)?.name ?? id;
  }
  objectName(row: ClosureRequest) {
    const department = this.deps.find((d) => d.id === row.department_id)?.name ?? row.department_id;
    const place = this.resources.find((r) => r.id === row.resource_id)?.label ?? row.resource_id;
    return [
      this.bathName(row.bath_id),
      department || 'Все отделения',
      place ? 'Место ' + place : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }
  places(item: ClosureImpact) {
    if (!item.seat_indices?.length) return 'Весь заказ';
    if (this.deps.some((d) => d.id === item.department_id && d.mode === 'info'))
      return 'Весь пропуск';
    return 'Индексы мест · ' + item.seat_indices.join(', ');
  }
  group(index: number) {
    return this.rows.filter((row) => closurePeriod(row, this.now) === index);
  }
  private async journal() {
    const id = this.selected?.closure_id;
    this.rows = await this.api.all<ClosureAdmin>(path, {
      bath_id: this.bath || undefined,
      department_id: this.dep || undefined,
    });
    this.now = Date.now();
    if (id) {
      this.selected = this.rows.find((row) => row.closure_id === id);
      if (!this.selected) {
        this.section = 'journal';
        this.items = [];
        this.stopPolling();
      }
    }
  }
  canResume(c: ClosureAdmin) {
    return this.admin && !c.resumed_at && Date.parse(c.ends_at) > Date.now();
  }
  resume(c: ClosureAdmin) {
    if (
      this.pending ||
      c !== this.selected ||
      !this.canResume(c) ||
      !closureReasonValid(this.resumeReason)
    )
      return;
    if (
      !confirm(
        'Снять это ограничение? Другие запреты сохранятся. Отменённые билеты не восстановятся, возвраты нужно завершить.',
      )
    )
      return;
    return this.run(() =>
      this.write(
        path + '/' + encodeURIComponent(c.closure_id) + '/resume',
        { version: c.version, reason: this.resumeReason.trim() },
        async () => {
          this.announce(false);
          this.resumeReason = '';
          this.note.set('Ограничение снято. Доступность зависит и от остальных ограничений.');
          await this.journal();
        },
        async () => {
          await this.journal();
          throw new Error('Состояние закрытия изменилось. Проверьте журнал.');
        },
      ),
    );
  }
  private async findDue() {
    for (const c of this.rows.filter((c) => c.desk_due_kopecks > 0)) {
      const due = await this.list(c, 'desk_due');
      if (due.some((i) => i.order_id === this.targetOrder)) {
        this.select(c);
        this.filter = 'desk_due';
        this.items = due.sort(
          (a, b) =>
            Number(b.order_id === this.targetOrder) - Number(a.order_id === this.targetOrder),
        );
        return;
      }
    }
    this.note.set(
      'Назначенная выплата по этому заказу не найдена. Проверьте журнал и состояние заказа.',
    );
  }
  private select(c: ClosureAdmin) {
    this.section = 'orders';
    this.selected = c;
    this.resumeReason = '';
    this.shift = undefined;
    this.settlement = undefined;
    this.items = [];
  }
  open(c: ClosureAdmin, filter: Filter = '') {
    if (this.pending || this.busy() || (!this.admin && filter === 'contact')) return;
    this.select(c);
    return this.run(() => this.readItems(filter));
  }
  private async list(c: ClosureAdmin, filter: Filter) {
    const rows = await this.api.all<ClosureOrder>(ordersPath(c), filter ? { filter } : {});
    return this.admin
      ? rows
      : rows
          .filter((i) => i.state === 'desk_paid' || i.state === 'desk_due')
          .map((i) => ({
            ...i,
            phone: null,
            buyer_name: null,
            contacted_at: null,
            contacted_by: null,
          }));
  }
  changeFilter(filter: Filter) {
    if (!this.selected || this.pending || (!this.admin && filter === 'contact')) return;
    return this.run(() => this.readItems(filter));
  }
  private stopPolling() {
    ++this.pollVersion;
    clearInterval(this.polling);
    this.pollError = false;
  }
  private async readItems(filter: Filter) {
    this.stopPolling();
    this.items = [];
    this.settlement = undefined;
    this.filter = filter;
    const c = this.selected!;
    this.items = await this.list(c, filter);
    if (filter !== 'inside' || !this.items.length || this.life.destroyed) return;
    const generation = this.pollVersion;
    let reading = false;
    this.polling = setInterval(async () => {
      if (document.hidden || this.busy() || this.pending || reading) return;
      reading = true;
      try {
        const rows = await this.list(c, 'inside');
        if (generation !== this.pollVersion || this.busy() || this.pending) return;
        this.items = rows;
        this.pollError = false;
        if (!rows.length) this.stopPolling();
      } catch {
        if (generation === this.pollVersion) this.pollError = true;
      } finally {
        reading = false;
        this.cd.markForCheck();
      }
    }, 15000);
  }
  checkPayment(item: ClosureOrder) {
    if (!this.admin || item.state !== 'web_queued' || this.pending) return;
    return this.run(async () => {
      this.settlement = undefined;
      this.settlement = await this.api.get<Settlement>(
        'orders/' + encodeURIComponent(item.order_id) + '/settlement',
      );
    });
  }
  private async refreshItem(c: ClosureAdmin, item: ClosureOrder, shiftId?: string) {
    this.items = [];
    const [all, , , shift] = await Promise.all([
      this.filter ? this.list(c, '') : undefined,
      this.readItems(this.filter),
      this.journal(),
      shiftId ? this.api.get<Shift>('cashier/shifts/' + encodeURIComponent(shiftId)) : undefined,
    ]);
    this.shift = shift;
    return (all ?? this.items).find((i) => i.order_id === item.order_id);
  }
  contact(item: ClosureOrder, outcome: ClosureContact['contact']) {
    const c = this.selected;
    if (
      !this.admin ||
      !c ||
      this.pending ||
      !this.items.includes(item) ||
      !this.outcomes.includes(outcome)
    )
      return;
    const body: ClosureContact = { version: item.version, contact: outcome };
    return this.run(() =>
      this.write(
        itemPath(c, item) + '/contact',
        body,
        async () => {
          this.note.set('Результат связи записан.');
          const current = await this.refreshItem(c, item);
          if (current?.contacted_at)
            this.note.set(
              [
                this.contacts[current.contact],
                this.dt(current.contacted_at),
                current.contacted_by,
              ].join(' · '),
            );
        },
        async () => {
          await this.refreshItem(c, item);
          throw new Error('Строка изменилась. Сверьте результат связи перед повтором.');
        },
      ),
    );
  }
  settle(item: ClosureOrder) {
    const c = this.selected;
    if (
      !c ||
      this.pending ||
      !this.items.includes(item) ||
      !this.auth.can('cashier') ||
      item.state !== 'desk_due' ||
      !['cash', 'card'].includes(item.method) ||
      item.refund_kopecks <= 0
    )
      return;
    return this.run(async () => {
      const [due, shift_id] = await Promise.all([
        this.list(c, 'desk_due'),
        requireShift(this.api, this.me.id, c.bath_id),
      ]);
      const fresh = due.find((i) => i.order_id === item.order_id);
      if (
        !fresh ||
        fresh.state !== 'desk_due' ||
        fresh.version !== item.version ||
        fresh.refund_kopecks !== item.refund_kopecks ||
        fresh.method !== item.method
      ) {
        await this.refreshItem(c, item, shift_id);
        throw new Error('Данные выплаты изменились. Проверьте актуальные сумму и статус.');
      }
      if (
        this.life.destroyed ||
        !confirm(
          [
            'Подтвердить выдачу тестового возврата по заказу ' + item.order_number + '?',
            this.money(fresh.refund_kopecks) + ' · ' + this.methods[fresh.method],
            this.places(fresh),
            'Смена ' + shift_id,
          ].join('\n'),
        )
      )
        return;
      const body: ClosureSettlement = {
        version: fresh.version,
        shift_id,
        expected_amount_kopecks: fresh.refund_kopecks,
      };
      await this.write(
        itemPath(c, item) + '/settle',
        body,
        async () => {
          this.note.set('Тестовый возврат зарегистрирован. Повторно выдавать деньги не нужно.');
          this.announce(true);
          await this.refreshItem(c, item, shift_id);
        },
        async (e) => {
          await this.refreshItem(c, item, shift_id);
          if (e.code === 'insufficient_cash')
            throw new Error('В смене недостаточно наличных. Задача остаётся открытой.');
          throw new Error(
            'Изменились сумма, статус или смена. Проверьте данные перед новой выдачей.',
          );
        },
      );
    });
  }
}
