import {
  Component,
  DestroyRef,
  effect,
  inject,
  HostListener,
  computed,
  signal,
  viewChild,
} from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize } from 'rxjs';
import { Workspace } from '../workspace';
import { effectiveBaths, nextBoundary } from '../../core/staff-access';
import { ManagedBath } from '../../core/api/contract';
import { Staff } from '../../core/api/staff';
import { AdminAuth, roles, sections } from '../../core/admin-auth.service';
import { BookingApi } from '../../core/api/booking-api';

const management = [
  'baths',
  'departments',
  'schedule',
  'tariffs',
  'hall',
  'blocks',
  'booking-changes',
];
type NavLink = { path: string; label: string };

const keywords: Record<string, string> = {
  today: 'создать бронь занятость места',
  operations: 'сводка сегодня',
  orders: 'найти заказ телефон возврат отмена',
  cashier: 'продать билет оплата брони открыть смену qr',
  visits: 'вход выход доплата гости qr',
  shifts: 'закрыть смену сверка',
  tariffs: 'цены стоимость',
  reports: 'выручка продажи',
  hall: 'места',
  employees: 'доступ персонал',
  issues: 'ошибки проблемы обращения',
};

export function findSections(links: NavLink[], query: string) {
  const normalize = (value: string) => value.toLowerCase().replaceAll('ё', 'е');
  const words = normalize(query.trim()).split(/\s+/);
  return links.filter(({ path, label }) => {
    const terms = normalize(label + ' ' + (keywords[path.slice('/admin/'.length)] ?? ''));
    return words.every((word) => terms.includes(word));
  });
}

export function staffMenu(first: string, links: NavLink[]) {
  const available = (keys: string[]) =>
    keys.flatMap((key) => links.filter((l) => l.path === '/admin/' + key));
  const primary = ['operations', 'today', 'orders', 'cashier', 'visits', 'reports'];
  const main = available([first, ...primary.filter((key) => key !== first)]);
  const groups = [
    { name: 'Смены и проверки', keys: ['shifts', 'issues', 'closures', 'logs'] },
    { name: 'Настройки бани', keys: management },
    { name: 'Сотрудники и доступ', keys: ['employees', 'visitor-recovery'] },
  ]
    .map((group) => ({
      name: group.name,
      links: available(group.keys.filter((key) => key !== first)),
    }))
    .filter((group) => group.links.length);
  return { main, groups };
}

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
    sections
      .filter(([p]) => this.auth.can(p))
      .map(([p, label]) => ({ path: '/admin/' + p, label })),
  );
  readonly roles = roles;
  readonly workspaces = Object.keys(roles) as (keyof typeof roles)[];
  async changeWorkspace(select: HTMLSelectElement) {
    select.disabled = true;
    try {
      await this.auth.switchWorkspace(select.value as keyof typeof roles);
      this.closeMenu();
    } finally {
      select.value = this.auth.role();
      select.disabled = false;
    }
  }
  readonly menuOpen = signal(false);
  readonly query = signal('');
  readonly matches = computed(() => findSections(this.links(), this.query()));
  readonly icons: Record<string, string> = {
    '/admin/operations': 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
    '/admin/today': 'M3 5h18v16H3z M7 3v4 M17 3v4 M3 10h18 M8 15h2 M14 15h2',
    '/admin/orders': 'M5 3h14v18l-3.5-2-3.5 2-3.5-2L5 21z M9 8h6 M9 12h6',
    '/admin/cashier': 'M3 5h18v14H3z M3 10h18 M7 15h3',
    '/admin/visits': 'M4 21V3h11v4 M15 17v4H4 M9 12h12 M17 8l4 4-4 4',
    '/admin/reports': 'M4 4v16h17 M9 16v-5 M14 16V5 M19 16V8',
    '/admin/baths':
      'M2 10h20 M4 10v4a5 5 0 0 0 5 5h6a5 5 0 0 0 5-5v-4 M5 10V5a2 2 0 0 1 4 0 M7 19v2 M17 19v2',
  };

  closeMenu() {
    this.menuOpen.set(false);
    this.query.set('');
  }
  readonly menu = computed(() => staffMenu(this.auth.home(), this.links()));
  readonly main = computed(() => this.menu().main);
  readonly groups = computed(() => this.menu().groups);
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
      if (event instanceof NavigationEnd) this.closeMenu();
      this.chooseAgain.set(false);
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
            const retained =
              page?.retainsAccess?.(ids) ?? ids.includes(Number(route?.params['banyaId']));
            if (retained && page instanceof Workspace) page.updateBaths(page.baths);
            if (!retained && path !== 'baths' && path !== 'profile') {
              this.baths.set([]);
              this.chooseAgain.set(true);
            }
          }
          // Scope selectors must also refresh while a form has unsaved edits.
          if (
            this.chooseAgain() ||
            (page instanceof Workspace && page.scopeReady) ||
            current.temporary_access
          ) {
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
                  if (this.auth.employee() === current)
                    this.accessError.set('Не удалось обновить список бань.');
                },
              });
          }
        },
        error: () => {
          this.accessError.set(
            'Не удалось обновить доступ. Повторим проверку через несколько секунд.',
          );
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
    if (!ids.includes(Number(sessionStorage.getItem('sb-staff:bath'))))
      sessionStorage.removeItem('sb-staff:bath');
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
