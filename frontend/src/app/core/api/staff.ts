import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { forkJoin, firstValueFrom, Observable, of, switchMap, map, catchError, throwError } from 'rxjs';
import { AdminAuth } from '../admin-auth.service';
import { BookingApi } from './booking-api';
import { environment } from '../../../environments/environment';
import { uuidv4 } from '../format';
import { toApiError } from './http-booking-api';
import type { ManagedBath, ManagedDepartment } from './contract';

export type Query = Record<string, string | number | boolean | null | undefined>;
export function compact(q: Query) {
  return Object.fromEntries(Object.entries(q).filter(
    (entry): entry is [string, string | number | boolean] => entry[1] != null && entry[1] !== '',
  ));
}
export class StaffError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public uncertain: boolean,
  ) {
    super(message);
  }
}
@Injectable({ providedIn: 'root' })
export class Staff {
  private http = inject(HttpClient);
  private auth = inject(AdminAuth);
  private api = inject(BookingApi);
  private retry = new Map<string, string>();
  private readonly cooldown = new Map<string, number>();
  constructor() {
    this.auth.ended.subscribe(() => {
      this.retry.clear();
      this.cooldown.clear();
    });
  }
  call<T>(
    path: string,
    method = 'GET',
    data?: unknown,
    query: Query = {},
    publicApi = false,
    key?: string,
  ): Observable<T> {
    const token = this.auth.token;
    if (!token) return throwError(() => new Error('Войдите заново'));
    const url = environment.apiBaseUrl + (publicApi ? '/' : '/admin/') + path;
    const body = data == null ? undefined : structuredClone(data);
    const headers: Record<string, string> = {};
    if (!publicApi) headers['Authorization'] = 'Bearer ' + token;
    const params = Object.entries(compact(query))
      .map(([k, v]) => k + '=' + encodeURIComponent(String(v)))
      .join('&');
    const write = !['GET', 'DELETE'].includes(method);
    const signature = key ?? JSON.stringify([this.auth.session()?.profile?.session_id, method, url, body, params]);
    if (write) headers['X-Idempotency-Key'] = key ?? this.retry.get(signature) ?? uuidv4();
    // A throttled report must not prevent unrelated operations such as ticket checks.
    const endpoint = method + ' ' + url;
    const now = Date.now();
    for (const [key, until] of this.cooldown) if (until <= now) this.cooldown.delete(key);
    const remaining = (this.cooldown.get(endpoint) ?? 0) - now;
    if (remaining > 0)
      return throwError(() => new Error('Повторите через ' + Math.ceil(remaining / 1000) + ' с.'));
    return this.http.request<T>(method, url + (params ? '?' + params : ''), {
      headers, body, timeout: 18000,
      ...((!publicApi && method === 'GET') || path.startsWith('closures') ? { cache: 'no-store' as const } : {}),
    }).pipe(
      map((res) => {
        this.retry.delete(signature);
        if (this.auth.token !== token) throw new Error('Сессия изменена');
        if (method !== 'GET') this.api.clearCache();
        return res;
      }),
      catchError((e: HttpErrorResponse) => {
        const code = e.error?.error?.code || '';
        const uncertain = e.status === 0 || e.status >= 500 || code === 'request_in_progress';
        if (uncertain && write && !key) this.retry.set(signature, headers['X-Idempotency-Key']);
        else this.retry.delete(signature);
        if (e.status === 429 || e.status === 503) {
          const h = e.headers.get('Retry-After');
          if (h && this.auth.token === token) {
            const until = Number.isFinite(+h) ? Date.now() + 1000 * Number(h) : Date.parse(h);
            if (until > Date.now()) this.cooldown.set(endpoint, until);
          }
        }
        if (e.status === 413 && path.startsWith('reports/'))
          return throwError(() => new Error('Отчёт слишком большой. Сократите период или выберите отделение.'));
        return throwError(() => new StaffError(e.status, code,
          e.status===404 && (path.startsWith('tickets/') || path.endsWith('/manual-exit'))
            ? 'Проверьте билет, баню и отделение прохода.' : toApiError(e).message, write && uncertain));
      }),
    );
  }
  get<T>(path: string, query: Query = {}, publicApi = false) {
    return firstValueFrom(this.call<T>(path, 'GET', undefined, query, publicApi));
  }
  send<T>(path: string, body: unknown, method = 'POST', query: Query = {}, pub = false, key?: string) {
    return firstValueFrom(this.call<T>(path, method, body, query, pub, key));
  }
  pages<T>(path: string, query: Query = {}, offset = 0): Observable<T[]> {
    return this.call<{ items: T[]; limit: number }>(path, 'GET', undefined, { ...query, limit: 100, offset }).pipe(
      switchMap(({ items, limit }) =>
        !limit || items.length < limit
          ? of(items)
          : this.pages<T>(path, query, offset + limit).pipe(map((rest) => [...items, ...rest])),
      ),
    );
  }
  all<T>(path: string, query: Query = {}) {
    return firstValueFrom(this.pages<T>(path, query));
  }
  catalog() {
    return this.pages<ManagedBath>('baths').pipe(
      switchMap((rows) =>
        rows.length
          ? forkJoin(
              rows.map((b) =>
                this.pages<ManagedDepartment>('baths/' + b.id + '/departments').pipe(
                  map((ds) => ({
                    banya: { ...b, id: String(b.id), shortAddress: b.address },
                    departments: ds.map((d) => ({ ...d, banyaId: String(b.id), tags: [], rules: [] })),
                  })),
                ),
              ),
            )
          : of([]),
      ),
    );
  }
}
