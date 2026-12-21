import { Component, ElementRef, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import type {
  BookingConfig,
  ChangeApply,
  ChangeInput,
  ChangePlan,
  ChangeResult,
  History,
  ManagedBath,
  ManagedDepartment,
} from '../../core/api/contract';
import { StaffError } from '../../core/api/staff';
import { uuidv4 } from '../../core/format';
import { Status, Workspace } from '../workspace';
import { ChangeDraft, DayDraft, dayDraftSummary, copyParts, isBookingAudit, newSlot, priceFields } from './draft';
import { comparePlan, Difference, PlanItem } from './comparison';

type Coverage = {
  from: string;
  through: string;
  limit: number;
  offset: number;
  items: {
    department_id: string;
    name: string;
    last_scheduled_date: string;
    unpriced_dates: string[];
    no_upcoming_slots: boolean;
  }[];
};
type Review = {
  input: ChangeInput;
  plan: ChangePlan;
  rows: { item: PlanItem; config: BookingConfig; changes: Difference[] }[];
};
type Published = { config: BookingConfig; last?: string };

@Component({
  imports: [FormsModule, RouterLink, Status],
  templateUrl: './page.html',
  styleUrl: './page.scss',
})
export class Page extends Workspace {
  readonly copyParts = copyParts;
  readonly priceFields = priceFields;
  readonly newSlot = newSlot;
  private readonly feedback = viewChild('feedback', { read: ElementRef<HTMLElement> });
  private readonly coveragePicker = viewChild('coveragePicker', { read: ElementRef<HTMLElement> });
  private readonly operationSection = viewChild('operationSection', { read: ElementRef<HTMLElement> });
  days = 60;
  limit = 50;
  coverage?: Coverage;
  selected: ManagedDepartment[] = [];
  sourceBath = 0;
  sources: ManagedDepartment[] = [];
  draft = new ChangeDraft();
  openDay: DayDraft | undefined = this.draft.days[0];
  readonly daySummary = dayDraftSummary;
  review?: Review;
  pending?: { key: string; body: ChangeInput & ChangeApply };
  published: Published[] = [];
  warning = '';

  constructor() {
    super();
    this.run(async () => {
      await this.catalog(!this.params['restore_before']);
      if (!this.dep && !this.params['restore_before']) return;
      const target = this.deps.find((d) => d.id === this.dep && d.bath_id === Number(this.params['bath_id']));
      if (!target) throw new Error('Отделение недоступно. Проверьте выбор бани и отделения.');
      this.selected = [target];
      if (this.params['restore_before']) {
        const id = String(this.params['restore_before']);
        if (!isBookingAudit(id)) throw new Error('Выберите запись в истории отделения.');
        this.draft.action = 'restore';
        this.draft.restore = id;
      }
    });
  }

  private async departments(bath: number) {
    if (!this.baths.some((b) => b.id === bath)) return [];
    const items = await this.api.all<ManagedDepartment>('baths/' + bath + '/departments');
    return items.filter((d) => d.bath_id === bath && d.active && d.mode !== 'info' && d.sync_status === 'ready');
  }

  override updateBaths(rows: ManagedBath[]) {
    super.updateBaths(rows.filter((b) => b.active));
  }

  override retainsAccess(ids: number[]) {
    return (
      super.retainsAccess(ids) &&
      ids.includes(this.sourceBath) &&
      this.selected.every((d) => ids.includes(d.bath_id)) &&
      !this.published.length
    );
  }

  private async catalog(withCoverage = true) {
    this.updateBaths(await this.api.all<ManagedBath>('baths'));
    if (!this.baths.some((b) => b.id === this.bath)) this.bath = this.baths[0]?.id || 0;
    this.scopeReady = true;
    await this.loadBath(withCoverage);
    this.sourceBath = this.bath;
    this.sources = this.deps;
  }

  private async loadBath(withCoverage = true) {
    this.coverage = undefined;
    this.deps = [];
    if (!this.bath) return;
    this.deps = await this.departments(this.bath);
    if (withCoverage) await this.loadCoverage();
  }

  private async loadCoverage(offset = 0) {
    this.coverage = undefined;
    if (!Number.isInteger(this.days) || this.days < 1 || this.days > 90)
      throw new Error('Период сводки должен составлять от 1 до 90 дней.');
    this.coverage = await this.api.get<Coverage>('booking-coverage', {
      bath_id: this.bath,
      days: this.days,
      limit: this.limit,
      offset,
    });
  }

  override refresh() {
    if (!this.selected.length) this.run(() => this.catalog());
  }

  filtersChanged() {
    this.coverage = undefined;
    this.review = undefined;
    this.warning = '';
    this.error.set('');
  }

  addDraftDay() {
    this.draft.addDay();
    this.openDay = this.draft.days.at(-1);
    this.invalidate();
  }

  removeDraftDay(index: number) {
    const [removed] = this.draft.days.splice(index, 1);
    if (this.openDay === removed) this.openDay = this.draft.days[index] ?? this.draft.days.at(-1);
    this.invalidate();
  }

  dayToggled(day: DayDraft, open: boolean) {
    if (open) this.openDay = day;
    else if (this.openDay === day) this.openDay = undefined;
  }

  changeBath(id: number) {
    this.filtersChanged();
    this.bath = id;
    sessionStorage.setItem('sb-staff:bath', String(id));
    this.run(() => this.loadBath());
  }

  show(offset = 0) {
    this.filtersChanged();
    this.run(() => this.loadCoverage(offset));
  }

  changeSource(id: number) {
    this.invalidate();
    this.sourceBath = id;
    this.draft.source = '';
    this.sources = [];
    this.run(async () => {
      this.sources = id === this.bath ? this.deps : await this.departments(id);
    });
  }

  get mode() {
    const mode = this.selected[0]?.mode;
    return mode && mode !== 'info' && this.selected.every((d) => d.mode === mode) ? mode : undefined;
  }

  get candidates() {
    const mode = this.mode;
    return this.sources.filter((d) => d.mode === mode && !this.chosen(d.id));
  }

  chosen(id: string) {
    return this.selected.some((d) => d.id === id);
  }

  available(id: string) {
    return this.deps.find((d) => d.id === id);
  }

  select(id: string) {
    if (this.draft.action === 'restore' || this.pending || this.busy()) return;
    const previousCount = this.selected.length;
    const previous = this.mode;
    if (this.chosen(id)) this.selected = this.selected.filter((d) => d.id !== id);
    else {
      const dep = this.available(id);
      if (!dep || this.selected.length >= 20) return;
      this.selected.push(dep);
    }
    if (previous !== this.mode) this.draft.fields.clear();
    if (!this.candidates.some((d) => d.id === this.draft.source)) this.draft.source = '';
    this.invalidate();
    if (!this.selected.length) this.dirty = false;
    if (previousCount === 0 && this.selected.length > 0) {
      requestAnimationFrame(() =>
        this.operationSection()?.nativeElement.scrollIntoView?.({ block: 'start', behavior: 'smooth' }),
      );
    } else if (previousCount > 0 && this.selected.length === 0) {
      requestAnimationFrame(() =>
        this.coveragePicker()?.nativeElement.scrollIntoView?.({ block: 'start', behavior: 'smooth' }),
      );
    }
  }

  toggle<T>(set: Set<T>, key: T) {
    if (set.has(key)) set.delete(key);
    else set.add(key);
    this.invalidate();
  }

  invalidate() {
    this.dirty = true;
    this.review = undefined;
    this.warning = '';
    this.published = [];
    this.error.set('');
    this.note.set('');
  }

  private config(id: string) {
    return this.api.get<BookingConfig>('schedules/' + encodeURIComponent(id));
  }

  private revealFeedback() {
    requestAnimationFrame(() => this.feedback()?.nativeElement.scrollIntoView({ block: 'start' }));
  }

  preview() {
    if (this.pending) return;
    this.run(async () => {
      this.invalidate();
      const input = this.draft.build(
        this.selected,
        this.candidates.find((d) => d.id === this.draft.source),
      );
      await this.inspect(input);
    }).then(() => this.revealFeedback());
  }

  private async inspect(input: ChangeInput) {
    this.review = undefined;
    try {
      // Staff reuses the UUID only for a retry of the same POST after a transport failure.
      const plan = await this.api.send<ChangePlan>('booking-changes/preview', input);
      const rows = await Promise.all(
        plan.items.map(async (item) => {
          const config = await this.config(item.department_id);
          return { item, config, changes: comparePlan(config, item) };
        }),
      );
      this.review = { input, plan, rows };
    } catch (e) {
      await this.failure(e);
    }
  }

  publish() {
    const review = this.review;
    if (this.busy() || !review?.plan.can_apply) return;
    if (!this.pending) {
      if (
        !confirm(
          'Опубликовать проверенные изменения? Отделений с изменениями — ' + review.plan.changed_departments + '.',
        )
      )
        return;
      this.pending = { key: uuidv4(), body: { ...review.input, preview_hash: review.plan.preview_hash } };
    }
    const { key, body } = this.pending;
    this.run(async () => {
      let result: ChangeResult;
      try {
        result = await this.api.send<ChangeResult>('booking-changes/apply', body, 'POST', {}, false, key);
      } catch (e) {
        if (!(e instanceof StaffError) || e.uncertain) throw e;
        this.pending = undefined;
        this.review = undefined;
        if (e.status === 409 && ['preview_changed', 'change_blocked'].includes(e.code)) {
          this.warning =
            e.code === 'preview_changed'
              ? 'Данные изменились. Сверьте новый предпросмотр перед повторным подтверждением. Изменение уже могли опубликовать в другой вкладке.'
              : 'Публикация заблокирована. Проверьте конфликты заказов и даты без тарифов.';
          await this.inspect(review.input);
          return;
        }
        await this.failure(e);
        return;
      }
      await this.afterPublication(review.plan, result);
    }).then(() => this.revealFeedback());
  }

  private async afterPublication(plan: ChangePlan, result: ChangeResult) {
    // A failed refresh must never turn a successful publication into a retry.
    this.pending = undefined;
    this.review = undefined;
    this.warning = '';
    this.dirty = false;
    this.selected = [];
    this.draft = new ChangeDraft();
    this.openDay = this.draft.days[0];
    this.note.set('Опубликовано. Изменено отделений — ' + result.changed_departments + '.');
    if (this.params['restore_before'] || this.params['department_id'])
      void this.router.navigate([], { relativeTo: this.route, queryParams: { bath_id: this.bath }, replaceUrl: true });
    const changed = plan.items.filter((i) => i.proposed_schedule || i.proposed_tariffs || i.proposed_policy);
    try {
      const [, updated] = await Promise.all([
        this.loadCoverage(this.coverage?.offset),
        Promise.all(
          changed.map(async ({ department_id: id }) => {
            const [config, history] = await Promise.all([
              this.config(id),
              this.api.get<History>('departments/' + encodeURIComponent(id) + '/history', { limit: 1 }),
            ]);
            return { config, last: history.items[0]?.created_at };
          }),
        ),
      ]);
      this.published = updated;
    } catch {
      this.error.set('Не удалось обновить все данные после публикации. Обновите сводку и проверьте журнал.');
    }
  }

  private async failure(e: unknown) {
    if (!(e instanceof StaffError)) throw e;
    if (e.status === 404 || e.code === 'archived_department') {
      this.selected = [];
      this.sources = [];
      this.deps = [];
      this.coverage = undefined;
      this.draft.source = '';
      this.draft.fields.clear();
      if (this.draft.action === 'restore') {
        this.draft = new ChangeDraft();
        this.openDay = this.draft.days[0];
      }
      this.dirty = false;
      await this.catalog();
      throw new Error(
        (e.status === 404 ? 'Отделение или запись недоступны.' : 'Отделение в архиве.') +
          ' Список обновлён. Выберите отделения заново.',
      );
    }
    if (e.code === 'tariff_limit')
      throw new Error('Сократите число тарифных правил до 200 с учётом разделения периодов.');
    if (e.code === 'change_blocked') throw new Error('Проверьте конфликты с заказами и даты без тарифов. ' + e.message);
    if (e.status === 400) throw new Error('Проверьте параметры изменения. ' + e.message);
    throw e;
  }
}
