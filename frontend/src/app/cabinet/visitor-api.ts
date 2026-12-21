import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../environments/environment';
import { VisitorState } from '../core/visitor-session';
import { uuidv4 } from '../core/format';
import type { VisitorProfile } from '../core/api/contract';

export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const phonePattern = /^\+[1-9]\d{9,14}$/;
export function phoneNumber(value: string) {
  const digits = value.replace(/[\s()-]/g, '');
  return /^[78]\d{10}$/.test(digits) ? '+7' + digits.slice(1) : digits;
}
export function passwordValid(value: string) {
  const size = new TextEncoder().encode(value).length;
  return size >= 12 && size <= 72;
}

@Injectable({ providedIn: 'root' })
export class VisitorApi {
  readonly state = inject(VisitorState);
  private readonly http = inject(HttpClient);
  async request<T>(
    path: string,
    method = 'GET',
    body?: unknown,
    key?: string,
    token = this.state.token,
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = 'Bearer ' + token;
    if (method === 'POST' || method === 'PATCH') headers['X-Idempotency-Key'] = key || uuidv4();
    try {
      const value = await firstValueFrom(
        this.http.request<T>(method, environment.apiBaseUrl + '/' + path, {
          body,
          headers,
          credentials: 'omit',
          cache: 'no-store',
          timeout: 18000,
          redirect: 'error',
          referrerPolicy: 'no-referrer',
        }),
      );
      if (token && token !== this.state.token) throw new Error('Сеанс изменён.');
      return value;
    } catch (e) {
      if (e instanceof HttpErrorResponse && e.status === 401 && token && token === this.state.token) {
        if (path === 'visitor/phone' || path === 'visitor/close' || path.endsWith('/attach')) {
          // A failed password or contact proof also returns 401.
          await this.me().catch(() => undefined);
        } else this.state.logout();
      }
      throw e;
    }
  }

  async me() {
    const profile = await this.request<VisitorProfile>('visitor/me');
    this.state.update(profile);
    return profile;
  }
}

export function failure(e: unknown) {
  if (!(e instanceof HttpErrorResponse)) return 'Не удалось обновить данные. Повторите проверку.';
  switch (e.status) {
    case 0:
      return 'Нет связи с сервером. Проверьте подключение и повторите действие.';
    case 400:
    case 422:
      return 'Проверьте введённые данные.';
    case 401:
      return 'Проверьте код и данные подтверждения. При необходимости запросите новый код.';
    case 403:
      return 'Действие недоступно.';
    case 404:
      return 'Заказ или данные для привязки недоступны.';
    case 409:
      return 'Данные изменились. Проверьте актуальные сведения перед повтором.';
    case 429:
      return 'Превышен лимит запросов. Повторите позже.';
    default:
      return e.error?.error?.code === 'delivery_disabled'
        ? 'Доставка кодов отключена. Повторите позже.'
        : 'Сервис временно недоступен. Повторите позже.';
  }
}

// A single form owns its retry. Secrets in the frozen request live only in memory.
@Injectable()
export class VisitorAction {
  readonly api = inject(VisitorApi);
  private readonly life = inject(DestroyRef);
  readonly busy = signal(false);
  readonly message = signal('');
  readonly status = signal(0);
  readonly waiting = signal(0);
  readonly pending = signal<(() => Promise<void>) | null>(null);
  readonly locked = computed(() => this.busy() || !!this.pending() || !!this.waiting());
  private timer?: ReturnType<typeof setInterval>;
  constructor() {
    const sub = this.api.state.ended.subscribe(() => this.reset());
    this.life.onDestroy(() => {
      sub.unsubscribe();
      this.reset();
    });
  }
  reset() {
    clearInterval(this.timer);
    this.waiting.set(0);
    this.pending.set(null);
    this.message.set('');
    this.status.set(0);
  }
  private wait(e: HttpErrorResponse) {
    const value = e.headers.get('Retry-After');
    if (!value) return;
    const until = Number.isFinite(+value) ? Date.now() + 1000 * Number(value) : Date.parse(value);
    if (!(until > Date.now())) return;
    const tick = () => {
      this.waiting.set(Math.max(0, Math.ceil((until - Date.now()) / 1000)));
      if (!this.waiting()) clearInterval(this.timer);
    };
    tick();
    this.timer = setInterval(tick, 1000);
  }

  send<T>(
    path: string,
    payload: object,
    done: (value: T) => void | Promise<void>,
    options: {
      public?: boolean;
      method?: 'POST' | 'PATCH';
      failed?: (status: number) => void;
    } = {},
  ) {
    if (this.locked()) return;
    const body = structuredClone(payload);
    const token = options.public ? '' : this.api.state.token;
    if (!token && !options.public) {
      this.api.state.logout();
      return;
    }
    const key = uuidv4();
    const deadline = path.startsWith('visitor/') ? Date.now() + 180000 : Infinity;
    const execute = async () => {
      if (this.busy() || this.waiting() || this.life.destroyed) return;
      if (Date.now() >= deadline || (token && token !== this.api.state.token)) {
        this.reset();
        this.message.set('Срок повтора истёк. Обновите данные и начните заново.');
        return;
      }
      this.busy.set(true);
      this.message.set('');
      this.status.set(0);
      let received = false;
      try {
        const value = await this.api.request<T>(path, options.method || 'POST', body, key, token);
        received = true;
        this.pending.set(null);
        if (!this.life.destroyed) await done(value);
      } catch (e) {
        if (this.life.destroyed || (token && token !== this.api.state.token)) return;
        const status = e instanceof HttpErrorResponse ? e.status : 0;
        this.status.set(status);
        this.message.set(failure(e));
        if (e instanceof HttpErrorResponse && [429, 503].includes(status)) this.wait(e);
        const uncertain =
          !received &&
          (status === 0 ||
            status >= 500 ||
            (status === 429 && this.pending() === execute) ||
            (e instanceof HttpErrorResponse && e.error?.error?.code === 'request_in_progress'));
        this.pending.set(uncertain ? execute : null);
        if (!uncertain) options.failed?.(status);
      } finally {
        this.busy.set(false);
      }
    };
    return execute();
  }
}

@Component({
  selector: 'visitor-status',
  template: `
    @if (action.busy()) {
      <small role="status">Выполняем запрос…</small>
    }
    @if (action.message()) {
      <p class="work-error" role="alert">{{ action.message() }}</p>
    }
    @if (action.waiting()) {
      <small>Повтор через {{ action.waiting() }} с</small>
    }
    @if (action.pending(); as retry) {
      <p>Ответ не подтверждён. Повторите исходный запрос без изменения данных.</p>
      <button [disabled]="action.busy() || !!action.waiting()" (click)="retry()">Повторить запрос</button>
    }
  `,
  styles: ':host {display:contents}',
})
export class VisitorStatus {
  readonly action = inject(VisitorAction);
}
