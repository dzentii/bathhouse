import { Component, ElementRef, inject, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { BathReadiness } from '../../core/api/extended';
import { Staff } from '../../core/api/staff';
import { AdminAuth } from '../../core/admin-auth.service';
import { dateTimeEkb } from '../../core/format';

@Component({
  selector: 'archive-review',
  imports: [RouterLink],
  styles: `
    dialog {
      width: min(94vw, 620px);
      max-height: 85vh;
      border: 1px solid var(--line);
      color: var(--text);
      padding: 24px;
    }
    dialog::backdrop {
      background: rgb(20 30 25 / 45%);
    }
  `,
  template: `
    <dialog #dialog aria-labelledby="archive-title" (close)="finish()">
      @if (report(); as r) {
        <div class="work">
          <h2 id="archive-title">Архивировать {{ department ? 'отделение' : 'баню' }}?</h2>
          <small>Данные на {{ dt(r.checked_at) }} по Екатеринбургу. К моменту сохранения они могут измениться.</small>
          <div class="work-list">
            @for (d of r.items; track d.department_id) {
              <div>
                <strong>{{ d.name }}</strong>
                <p>Действующих заказов — {{ d.active_orders }} · Гостей внутри — {{ d.inside_guests }}</p>
              </div>
            } @empty {
              Нет отделений
            }
          </div>
          <p>
            Заказы и билеты сохранятся. Для отмены посещений используйте раздел
            @if (auth.can('closures')) {
              <a routerLink="/admin/closures" [queryParams]="{ bath_id: r.bath_id }" (click)="dialog.close()"
                >«Аварийные закрытия»</a
              >.
            } @else {
              «Аварийные закрытия». Обратитесь к администратору.
            }
          </p>
          <div class="work-row">
            <button type="button" autofocus (click)="dialog.close()">Отмена</button>
            <button type="button" class="primary" (click)="dialog.close('archive')">Архивировать</button>
          </div>
        </div>
      }
    </dialog>
  `,
})
export class ArchiveReview {
  private readonly api = inject(Staff);
  readonly auth = inject(AdminAuth);
  readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');
  readonly report = signal<BathReadiness | undefined>(undefined);
  readonly dt = dateTimeEkb;
  department = '';
  private resolve?: (accepted: boolean) => void;

  async ask(bath: string | number, department = '') {
    const report = await this.api.get<BathReadiness>('baths/' + encodeURIComponent(bath) + '/readiness');
    this.department = department;
    const items = report.items.filter((d) => !department || d.department_id === department);
    if (department && !items.length) throw new Error('В сводке нет этого отделения. Обновите карточку.');
    this.report.set({ ...report, items });
    const dialog = this.dialog().nativeElement;
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise<boolean>((resolve) => (this.resolve = resolve));
  }

  finish() {
    this.resolve?.(this.dialog().nativeElement.returnValue === 'archive');
    this.resolve = undefined;
    this.report.set(undefined);
  }
}
