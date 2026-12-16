import { Component, HostListener, computed, inject, input, output } from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';
import { BookingApi } from '../core/api/booking-api';
import { ClosurePublic } from '../core/api/contract';
import { overlapsVisit } from '../core/closures';
import { dateTimeEkb } from '../core/format';

@Component({
  selector: 'closure-notices',
  template: `
    @if (list.error()) {
      <p class="note" role="status">
        Не удалось проверить ограничения.
        <button class="link-btn" (click)="reload()">Проверить ещё раз</button>
      </p>
    }
    @if (relevant().length) {
      <section role="status" aria-label="Ограничения посещения">
        <strong>{{ start() && end() ? 'Ограничения на выбранное время' : 'Ограничения посещения' }}</strong>
        @for (c of relevant(); track $index) {
          <div>
            <b>{{ scope(c) }}</b> · {{ dt(c.starts_at) }} — {{ dt(c.ends_at) }} по Екатеринбургу
            <p>{{ c.public_reason }}</p>
            <small>{{
              c.mode === 'pause'
                ? 'Новые продажи приостановлены. Оформленные билеты и брони сохраняются.'
                : 'Продажи закрыты. Если вы уже оформили заказ, проверьте его статус и доступные места.'
            }}</small>
          </div>
        }
      </section>
    }
  `,
  styles: `
    :host {
      display: contents;
    }
    section {
      display: grid;
      gap: 12px;
      margin-block: 18px;
      padding: 18px;
      background: var(--surface);
      border-left: 4px solid var(--green);
      overflow-wrap: anywhere;
    }
    p {
      margin: 4px 0;
      white-space: pre-wrap;
    }
    small {
      color: var(--text-2);
    }
  `,
})
export class ClosureNotices {
  private api = inject(BookingApi);
  readonly bath = input.required<string>();
  readonly department = input<string>();
  readonly departments = input<{ id: string; name: string }[]>([]);
  readonly resources = input<{ id: string; label: string }[]>();
  readonly start = input<string>();
  readonly end = input<string>();
  readonly changed = output<void>();
  readonly dt = dateTimeEkb;
  readonly list = rxResource({
    params: () => ({ bath: this.bath(), department: this.department() }),
    stream: ({ params }) => this.api.getClosures(params.bath, params.department),
  });
  readonly relevant = computed(() => {
    if (!this.list.hasValue()) return [];
    return this.list
      .value()
      .filter(
        (c) =>
          String(c.bath_id) === this.bath() &&
          (!this.department() || !c.department_id || c.department_id === this.department()) &&
          overlapsVisit(c, this.start(), this.end()),
      );
  });
  scope(c: ClosurePublic) {
    if (!c.department_id) return 'Вся баня';
    const name = this.departments().find((d) => d.id === c.department_id)?.name;
    const department = name || (this.department() ? 'Это отделение' : 'Отделение ' + c.department_id);
    if (!c.resource_id) return department + ' · все места';
    const label = this.resources()?.find((r) => r.id === c.resource_id)?.label;
    return department + ' · место ' + (label || c.resource_id);
  }
  @HostListener('window:storage', ['$event'])
  update(event: StorageEvent) {
    if (event.key === 'sb-closures') {
      this.reload();
      this.changed.emit();
    }
  }
  @HostListener('document:visibilitychange')
  reload() {
    if (!document.hidden) this.list.reload();
  }
}
