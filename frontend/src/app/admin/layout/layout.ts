import { Component, DestroyRef, effect, inject, HostListener, computed, signal, viewChild } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize } from 'rxjs';
import { Workspace } from '../workspace';
import { effectiveBaths, nextBoundary } from '../../core/staff-access';
import { ManagedBath } from '../../core/api/contract';
import { Staff } from '../../core/api/staff';
import { AdminAuth, sections } from '../../core/admin-auth.service';
import { BookingApi } from '../../core/api/booking-api';

@Component({
  selector: 'app-admin-layout',
  imports: [RouterLink, RouterLinkActive, RouterOutlet],
  templateUrl: './layout.html',
  styleUrl: './layout.scss',
})
export class AdminLayout {
  readonly auth = inject(AdminAuth);
  readonly api = inject(BookingApi);
  readonly links = computed(() =>
    sections.filter(([p]) => this.auth.can(p)).map(([p, label]) => ({ path: '/admin/' + p, label })),
  );
  private readonly staff = inject(Staff);
  private readonly router = inject(Router);
  private readonly life = inject(DestroyRef);
  private readonly outlet = viewChild(RouterOutlet);
  private checking = false;
  private retry?: ReturnType<typeof setTimeout>;
  readonly chooseAgain = signal(false);
  readonly baths = signal<ManagedBath[]>([]);
  readonly accessError = signal('');

  constructor() {
    this.router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (event instanceof NavigationEnd) this.chooseAgain.set(false);
    });
    this.life.onDestroy(() => clearTimeout(this.retry));
    effect((onCleanup) => {
      const grant = this.auth.employee()?.temporary_access;
      const next = nextBoundary(grant);
      if (!Number.isFinite(next)) return;
      const timer = setTimeout(() => this.refresh(), Math.min(2147483647, next - Date.now() + 100));
      onCleanup(() => clearTimeout(timer));
    });
  }

  @HostListener('window:focus')
  @HostListener('document:visibilitychange')
  refresh() {
    const previous = this.auth.employee();
    if (document.hidden || !previous || this.checking) return;
    clearTimeout(this.retry);
    this.checking = true;
    const boundary = nextBoundary(previous.temporary_access);
    this.auth
      .validate(true)
      .pipe(
        takeUntilDestroyed(this.life),
        finalize(() => (this.checking = false)),
      )
      .subscribe({
        next: (ok) => {
          const current = this.auth.employee();
          if (!ok || !current) return;
          // A request sent just before a boundary may have returned the old scope.
          if (boundary <= Date.now()) this.retry = setTimeout(() => this.refresh(), 150);
          const before = effectiveBaths(previous),
            ids = effectiveBaths(current);
          const removed = ids != null && (before == null || before.some((id) => !ids.includes(id)));
          const outlet = this.outlet();
          const page = outlet?.isActivated
            ? (outlet.component as { retainsAccess?(ids: number[]): boolean })
            : undefined;
          const route = outlet?.isActivated ? outlet.activatedRoute.snapshot : undefined;
          const path = route?.routeConfig?.path;
          this.accessError.set('');
          if (removed) {
            this.api.clearCache();
            this.clearExpiredSelections(ids);
            const retained = page?.retainsAccess?.(ids) ?? ids.includes(Number(route?.params['banyaId']));
            if (retained && page instanceof Workspace) page.updateBaths(page.baths);
            if (!retained && path !== 'baths' && path !== 'profile') {
              this.baths.set([]);
              this.chooseAgain.set(true);
            }
          }
          // Scope selectors must also refresh while a form has unsaved edits.
          if (this.chooseAgain() || (page instanceof Workspace && page.scopeReady) || current.temporary_access) {
            this.staff
              .pages<ManagedBath>('baths')
              .pipe(takeUntilDestroyed(this.life))
              .subscribe({
                next: (rows) => {
                  if (this.auth.employee() !== current) return;
                  const allowed = rows.filter((b) => ids == null || ids.includes(b.id));
                  this.baths.set(allowed);
                  if (page instanceof Workspace && !page.life.destroyed) page.updateBaths(allowed);
                },
                error: () => {
                  if (this.auth.employee() === current) this.accessError.set('Не удалось обновить список бань.');
                },
              });
          }
        },
        error: () => {
          this.accessError.set('Не удалось обновить доступ. Повторим проверку через несколько секунд.');
          const grant = previous.temporary_access;
          if (
            grant &&
            Date.parse(grant.ends_at) <= Date.now() &&
            grant.bath_ids.some((id) => effectiveBaths(previous)?.includes(id))
          ) {
            this.api.clearCache();
            this.clearExpiredSelections(previous.bath_ids ?? []);
            this.baths.set([]);
            this.chooseAgain.set(true);
          }
          this.retry = setTimeout(() => this.refresh(), 5000);
        },
      });
  }

  private clearExpiredSelections(ids: number[]) {
    if (!ids.includes(Number(sessionStorage.getItem('sb-staff:bath')))) sessionStorage.removeItem('sb-staff:bath');
    for (const key of ['sb-staff:today', 'sb-staff:operation']) {
      const saved = sessionStorage.getItem(key);
      if (!saved) continue;
      try {
        if (ids.includes(Number(JSON.parse(saved).bath))) continue;
      } catch {}
      sessionStorage.removeItem(key);
    }
  }

  choose(id: number) {
    sessionStorage.setItem('sb-staff:bath', String(id));
    const path = this.auth.can('departments') ? 'departments' : this.auth.home();
    void this.router
      .navigate(['/admin', path], { queryParams: { bath_id: id } })
      .then(() => this.chooseAgain.set(false));
  }
}
