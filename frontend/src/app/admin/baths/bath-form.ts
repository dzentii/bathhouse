import { HostListener, Component, DestroyRef, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { ArchiveReview } from './archive';
import { rxResource, takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { Observable } from 'rxjs';
import { AdminAuth } from '../../core/admin-auth.service';
import { BookingApi } from '../../core/api/booking-api';
import { asApiError, uuidv4 } from '../../core/format';
import { AdminBanya, AdminBanyaFields } from '../../core/models';
import { LoadError } from '../../shared/load-error';
import { adminErrorHandler } from '../admin-common';

const EMPTY_FIELDS: AdminBanyaFields = { name: '', address: '', description: '', active: false };
const FIELD_LABELS = {
  contacts: 'контакты',
  name: 'название',
  address: 'адрес',
  description: 'описание',
  active: 'видимость',
} as const;

function fieldsOf({ contacts, name, address, description, active }: AdminBanyaFields): AdminBanyaFields {
  return { contacts, name, address, description, active };
}

function diffFields(before: AdminBanyaFields, after: AdminBanyaFields): Partial<AdminBanyaFields> {
  const { name, address, description, active } = after;
  return {
    ...(JSON.stringify(before.contacts ?? []) !== JSON.stringify(after.contacts ?? [])
      ? { contacts: after.contacts ?? [] }
      : {}),
    ...(before.name !== name ? { name } : {}),
    ...(before.address !== address ? { address } : {}),
    ...(before.description !== description ? { description } : {}),
    ...(before.active !== active ? { active } : {}),
  };
}

@Component({
  selector: 'app-admin-banya-form',
  imports: [FormsModule, RouterLink, LoadError, ArchiveReview],
  templateUrl: './bath-form.html',
  styleUrl: './bath-form.scss',
})
export class AdminBanyaFormPage {
  private readonly api = inject(BookingApi);
  private readonly auth = inject(AdminAuth);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  private readonly archive = viewChild.required(ArchiveReview);
  private reconfirm = false;
  readonly err = adminErrorHandler();
  readonly demo = this.api.isDemo;
  readonly banyaId = input<string>();
  readonly editing = computed(() => !!this.banyaId());

  readonly record = rxResource({
    params: () => (this.demo ? undefined : this.banyaId()),
    stream: ({ params }) => this.api.adminBanya(this.auth.token, params),
  });
  private readonly baseline = signal<AdminBanya | undefined>(undefined);
  readonly bath = computed(() => {
    const saved = this.baseline();
    return saved?.id === this.banyaId() ? saved : undefined;
  });
  readonly draft = signal<AdminBanyaFields>(EMPTY_FIELDS);
  readonly saving = signal(false);
  readonly needsRefresh = signal(false);
  readonly attempted = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly retryRequest = signal<Observable<AdminBanya> | undefined>(undefined);
  readonly locked = computed(() => this.saving() || this.record.isLoading() || this.needsRefresh() || !!this.retryRequest());

  private readonly cleaned = computed(() => {
    const draft = this.draft();
    return {
      ...draft,
      contacts: draft.contacts?.map((c) => ({
        label: c.label.trim(),
        phone: c.phone?.trim() || undefined,
        email: c.email?.trim() || undefined,
      })),
      name: draft.name.trim(),
      address: draft.address.trim(),
    };
  });
  readonly nameError = computed(() => this.requiredTextError(this.cleaned().name, 200, 'Укажите название.'));
  readonly addressError = computed(() => this.requiredTextError(this.cleaned().address, 500, 'Укажите адрес.'));
  readonly descriptionError = computed(() => (this.draft().description.length > 12_000 ? 'Максимум 12 000 символов.' : ''));
  readonly hasChanges = computed(() => {
    const saved = this.bath();
    return !saved || Object.keys(diffFields(saved, this.cleaned())).length > 0;
  });

  constructor() {
    effect(() => {
      const id = this.banyaId();
      untracked(() => {
        this.reconfirm = false;
        this.baseline.set(undefined);
        this.draft.set(EMPTY_FIELDS);
        this.saving.set(false);
        this.needsRefresh.set(false);
        this.attempted.set(false);
        this.error.set('');
        this.retryRequest.set(undefined);
        this.notice.set(id && history.state?.createdBanyaId === id ? 'Баня создана.' : '');
      });
    });
    effect(() => {
      const id = this.banyaId();
      const loaded = this.record.hasValue() ? this.record.value() : undefined;
      if (!loaded || loaded.id !== id || this.record.isLoading()) return;
      sessionStorage.setItem('sb-staff:bath', String(id));
      untracked(() => this.loadFields(loaded));
    });
    effect(onCleanup => {
      if (this.bath()?.syncStatus !== 'pending' || this.record.isLoading() || this.record.error()) return;
      const timer = setTimeout(() => this.record.reload(), 2500);
      onCleanup(() => clearTimeout(timer));
    });
  }

  setField<K extends keyof AdminBanyaFields>(key: K, value: AdminBanyaFields[K]): void {
    this.draft.update((draft) => ({ ...draft, [key]: value }));
  }

  dirty(): boolean {
    const form = this.draft();
    if (this.saving() || !this.hasChanges()) return false;
    return this.editing()
      ? !!this.bath()
      : !!(form.name || form.address || form.description || form.active || form.contacts?.length);
  }

  @HostListener('window:beforeunload', ['$event']) leave(e: BeforeUnloadEvent) {
    if (this.dirty()) e.preventDefault();
  }
  contact(i: number, key: 'label' | 'phone' | 'email', v: string) {
    const rows = [...(this.draft().contacts ?? [])];
    rows[i] = { ...rows[i], label: rows[i]?.label || '', [key]: v };
    this.setField('contacts', rows);
  }
  remove(i: number) {
    this.setField(
      'contacts',
      this.draft().contacts?.filter((_, j) => i !== j),
    );
  }
  async save() {
    if (this.draft().contacts?.some((c) => !c.label.trim() || (!c.phone?.trim() && !c.email?.trim()))) {
      this.error.set('Укажите подпись и телефон или почту для каждого контакта.');
      return;
    }
    this.attempted.set(true);
    if (this.demo || this.locked() || this.nameError() || this.addressError() || this.descriptionError()) return;
    const saved = this.bath();
    if (this.editing() && !saved) return;
    const fields = this.cleaned();
    const key = uuidv4();
    if (saved) {
      const changes = diffFields(saved, fields);
      if (!Object.keys(changes).length || saved.syncStatus === 'pending') return;
      if (changes.active === false) {
        this.saving.set(true);
        this.error.set('');
        try {
          if (!await this.archive().ask(saved.id) || this.destroyRef.destroyed || this.banyaId() !== saved.id) return;
        } catch (e) {
          this.error.set('Не удалось проверить заказы перед архивированием. ' + this.err(e));
          return;
        } finally {
          this.saving.set(false);
        }
      } else if (changes.active) {
        if (!confirm('Восстановить баню? Отдельно архивированные отделения останутся в архиве.')) return;
      } else if (this.reconfirm && !confirm('Сохранить изменения после обновления карточки?')) return;
      this.reconfirm = false;
      this.send(this.api.adminUpdateBanya(this.auth.token, saved.id, saved.version, changes, key), saved.id);
    } else {
      this.send(this.api.adminCreateBanya(this.auth.token, fields, key), undefined);
    }
  }

  retrySave(): void {
    const request = this.retryRequest();
    if (request && !this.saving()) this.send(request, this.banyaId());
  }

  private send(request: Observable<AdminBanya>, editingId: string | undefined): void {
    this.saving.set(true);
    this.error.set('');
    this.notice.set('');
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (saved) => {
        if (this.banyaId() !== editingId) return;
        this.retryRequest.set(undefined);
        this.attempted.set(false);
        if (!editingId) {
          void this.router.navigate(['/admin/baths', saved.id], { replaceUrl: true, state: { createdBanyaId: saved.id } });
          return;
        }
        this.baseline.set(saved);
        this.draft.set(fieldsOf(saved));
        this.record.set(saved);
        this.notice.set(saved.syncStatus === 'pending' ? 'Изменения приняты. Ждём синхронизации.' : 'Изменения сохранены.');
        this.saving.set(false);
      },
      error: (e: unknown) => {
        if (this.banyaId() !== editingId) return;
        this.saving.set(false);
        const error = asApiError(e);
        this.retryRequest.set(error.code === 'network' || error.code === 'unknown' ? request : undefined);
        this.needsRefresh.set(error.conflictKind === 'version');
        if (this.needsRefresh()) {
          this.reconfirm = true;
          this.record.reload();
        }
        this.error.set(
          this.needsRefresh()
            ? 'Другой сотрудник изменил баню. Загрузите актуальные данные перед сохранением.'
            : this.err(e),
        );
      },
    });
  }

  private loadFields(bath: AdminBanya): void {
    const previous = this.bath();
    const draft = this.draft();
    const changes = previous ? diffFields(previous, draft) : {};
    if (previous?.syncStatus === 'pending' && bath.syncStatus !== 'pending' && !this.needsRefresh()) {
      this.notice.set(bath.syncStatus === 'ready' ? 'Синхронизация завершена.' : 'Синхронизация завершилась с ошибкой.');
    } else if (previous && (this.needsRefresh() || previous.version !== bath.version)) {
      const conflicts = (Object.keys(changes) as (keyof AdminBanyaFields)[])
        .filter(
          (key) =>
            JSON.stringify(bath[key]) !== JSON.stringify(previous[key]) &&
            JSON.stringify(bath[key]) !== JSON.stringify(draft[key]),
        )
        .map((key) => FIELD_LABELS[key]);
      this.error.set('');
      this.notice.set(
        conflicts.length
          ? `Данные обновлены. Другой сотрудник менял поля: ${conflicts.join(', ')}. В форме оставлены ваши значения. Проверьте их перед сохранением.`
          : 'Данные обновлены. Ваши несохранённые изменения остались в форме.',
      );
    }
    this.baseline.set(bath);
    this.draft.set({ ...fieldsOf(bath), ...changes });
    this.needsRefresh.set(false);
  }

  private requiredTextError(value: string, limit: number, blank: string): string {
    return !value ? blank : value.length > limit ? `Максимум ${limit} символов.` : '';
  }
}
