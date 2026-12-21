import { Injectable, computed, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { CanActivateFn, CanActivateChildFn, Router } from '@angular/router';
import { Subject, retry, takeUntil, timer, catchError, map, of, switchMap, tap, throwError } from 'rxjs';
import { BookingApi } from './api/booking-api';
import { Employee, Profile } from './api/contract';
import { environment } from '../../environments/environment';

type Role = Employee['role'];
export const roles: Record<Role, string> = {
  owner: 'Владелец',
  admin: 'Администратор',
  manager: 'Заведующий',
  cashier: 'Кассир',
  controller: 'Контролёр',
  accountant: 'Бухгалтер',
};
const main: Role[] = ['owner', 'admin'],
  manage: Role[] = [...main, 'manager'],
  sell: Role[] = [...main, 'cashier'];
export const sections: [string, string, Role[]][] = [
  ['today', 'Бронирования', [...manage, 'cashier']],
  ['operations', 'Главная', main],
  ['issues', 'Требует внимания', main],
  ['orders', 'Заказы', main],
  ['cashier', 'Касса', sell],
  ['shifts', 'Смены', [...sell, 'accountant']],
  ['closures', 'Аварийные закрытия', sell],
  ['visits', 'Посещения', [...manage, 'cashier', 'controller']],
  ['baths', 'Бани', [...manage, 'cashier', 'accountant']],
  ['departments', 'Отделения', manage],
  ['schedule', 'Расписание', [...manage, 'cashier']],
  ['tariffs', 'Тарифы', manage],
  ['booking-changes', 'Изменить несколько дат', manage],
  ['blocks', 'Блокировки', manage],
  ['hall', 'Схема зала', ['owner', 'manager']],
  ['reports', 'Отчёты', [...main, 'accountant']],
  ['logs', 'Журналы', manage],
  ['employees', 'Сотрудники', ['owner']],
  ['visitor-recovery', 'Смена номера посетителя', ['owner']],
  ['profile', 'Мой профиль', Object.keys(roles) as Role[]],
];
export function allowed(role: Role, path: string, all: boolean) {
  if (path === 'baths/new') return main.includes(role) && all;
  if (path.startsWith('baths/')) return manage.includes(role);
  return !!sections.find(([key]) => key === path.split('/')[0])?.[2].includes(role);
}
const KEY = 'sb-admin-session';
type Session = { token: string; name: string; csrf?: string; profile?: Profile };
@Injectable({ providedIn: 'root' })
export class AdminAuth {
  readonly ended = new Subject<void>();
  private api = inject(BookingApi);
  private router = inject(Router);
  private http = inject(HttpClient);
  readonly session = signal<Session | null>(this.restore());
  readonly employee = computed(() => this.session()?.profile?.employee);
  private readonly workspace = signal<Role>('owner');
  readonly role = computed(() => {
    const actual = this.employee()?.role;
    return actual === 'owner' ? this.workspace() : actual ?? (this.api.isDemo ? 'owner' : '');
  });
  async switchWorkspace(role: Role) {
    if (this.employee()?.role !== 'owner' || !Object.hasOwn(roles, role)) return;
    const previous = this.workspace();
    const token = this.token;
    this.workspace.set(role);
    let navigated = false;
    try {
      const target = '/admin/' + this.home();
      navigated = this.router.url === target || await this.router.navigateByUrl(target);
    } finally {
      if (!navigated && token === this.token) this.workspace.set(previous);
    }
  }
  readonly isLoggedIn = computed(() => !!this.token);
  readonly home = computed(
    () =>
      ({
        controller: 'visits',
        manager: 'baths',
        cashier: 'cashier',
        accountant: 'reports',
        owner: this.api.isDemo ? 'today' : 'operations',
        admin: this.api.isDemo ? 'today' : 'operations',
        '': 'login',
      })[this.role()],
  );
  readonly can = (path: string) => {
    const r = this.role();
    return (
      !!r &&
      allowed(r, path, this.employee()?.bath_ids == null) &&
      (!this.api.isDemo || ['today', 'orders', 'baths', 'schedule', 'tariffs', 'blocks'].includes(path.split('/')[0]))
    );
  };
  private restore(): Session | null {
    try {
      const t = JSON.parse(sessionStorage.getItem(KEY) || 'null');
      return t?.token ? { token: t.token, name: t.name, csrf: t.csrf } : null;
    } catch {
      return null;
    }
  }
  get token() {
    return this.session()?.token ?? '';
  }
  private save(s: Session) {
    this.session.set(s);
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ name: s.name, token: s.token, csrf: s.csrf }));
    } catch {}
  }
  login(login: string, password: string, newPassword?: string) {
    return this.api.adminLogin(login, password, newPassword).pipe(
      tap((s) => {
        this.clear();
        this.save(s);
      }),
      switchMap(() => this.validate()),
    );
  }
  validate(force = false) {
    const token = this.token;
    if (!token) return of(false);
    if (this.api.isDemo || (!force && this.employee())) return of(true);
    return this.http
      .get<Profile>(environment.apiBaseUrl + '/admin/me', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store', timeout: 18000 })
      .pipe(
        map((profile) => {
          if (this.token !== token) return false;
          const prev = this.employee(),
            e = profile.employee;
          if (!e.active) {
            this.expired();
            return false;
          }
          if (
            prev &&
            (e.id !== prev.id || prev.role !== e.role || JSON.stringify(prev.bath_ids) !== JSON.stringify(e.bath_ids))
          ) {
            this.expired();
            return false;
          }
          this.save({ token, name: e.display_name || e.username, profile, csrf: this.session()?.csrf });
          return true;
        }),
      );
  }
  logout() {
    const token = this.token;
    this.clear();
    if (token) this.api.adminLogout(token).subscribe();
    void this.router.navigate(['/admin/login']);
  }
  expired() {
    this.clear();
    void this.router.navigate(['/admin/login'], { queryParams: { expired: 1 } });
  }
  private clear() {
    this.ended.next();
    this.session.set(null);
    this.workspace.set('owner');
    this.api.clearCache();
    try {
      sessionStorage.removeItem(KEY);
      for (const k of Object.keys(sessionStorage)) if (k.startsWith('sb-staff:')) sessionStorage.removeItem(k);
    } catch {}
  }
}
export const adminGuard: CanActivateFn = () => {
  const auth = inject(AdminAuth),
    url = inject(Router).createUrlTree(['/admin/login']);
  return auth.validate().pipe(
    map((ok) => ok || url),
    catchError(() => of(url)),
  );
};
export const sectionGuard: CanActivateChildFn = (route) => {
  const auth = inject(AdminAuth);
  return auth.can(route.routeConfig?.path ?? '') || inject(Router).createUrlTree(['/admin', auth.home()]);
};
// Retry reads only. A failed write is retried explicitly with its original operation key.
export const retryReadInterceptor: HttpInterceptorFn = (req, next) => {
  if (req.method !== 'GET' || !req.url.startsWith(environment.apiBaseUrl + '/')) return next(req);
  return next(req).pipe(
    retry({
      count: 1,
      delay: (e: HttpErrorResponse) => {
        const h = e.headers?.get('Retry-After');
        if (!h || ![429, 503].includes(e.status)) return throwError(() => e);
        const ms = Number.isFinite(+h) ? Number(h) * 1000 : Date.parse(h) - Date.now();
        return ms >= 0 && ms <= 15000 ? timer(ms) : throwError(() => e);
      },
    }),
  );
};
export const staffInterceptor: HttpInterceptorFn = (req, next) => {
  if (!req.url.startsWith(environment.apiBaseUrl + '/admin/') ||
      req.url === environment.apiBaseUrl + '/admin/sessions') return next(req);
  const auth = inject(AdminAuth),
    token = req.headers.get('Authorization');
  // The profile fetched during login already uses the new token. Clearing the previous
  // session must only cancel requests that belong to that previous session.
  if (token && token !== 'Bearer ' + auth.token) return next(req);
  const csrf = auth.session()?.csrf;
  if (csrf && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    req = req.clone({ setHeaders: { 'X-CSRF-Token': csrf } });
  }
  if (!token) return next(req);
  return next(req).pipe(
    takeUntil(auth.ended),
    catchError((e: HttpErrorResponse) => {
      const visitorDenied = req.url === environment.apiBaseUrl + '/admin/visitor-recovery' &&
        e.error?.error?.code === 'visitor_denied';
      if (e.status === 401 && !visitorDenied && token === 'Bearer ' + auth.token) auth.expired();
      return throwError(() => e);
    }),
  );
};
