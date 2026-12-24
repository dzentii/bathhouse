import { refundReason } from '../finance';
import { contactResults } from '../closures';
import type { ClosurePublic } from './contract';
import { Provider, PaymentPart, WalkStatus } from './extended';
import { owesBalance, paymentDeadline, paymentAmount } from '../payments';
import { CheckoutStore } from '../checkout.store';
import { Injectable, inject } from '@angular/core';
import { HttpBackend, HttpClient, HttpErrorResponse, HttpHeaders, HttpParameterCodec, HttpParams } from '@angular/common/http';
import { Observable, catchError, defer, firstValueFrom, forkJoin, from, map, mergeMap, of, shareReplay, switchMap, takeUntil, tap, throwError, timeout, toArray } from 'rxjs';
import { environment } from '../../../environments/environment';
import { BookingApi } from './booking-api';
import {
  ADMIN_BANYA_PAGE_SIZE, ADMIN_ORDER_PAGE_SIZE, AdminBanya, AdminBanyaFields, AdminBlock, AdminOccupancyItem, AdminOrderFilter, AdminOrdersResult, AdminSeatState, ApiError, Banya, BlockRelease, Buyer, CustomerProfile, CustomerSession, DateAvailability, Department,
  DepartmentDetails, Guests, HoldResult, LoginCodeRequest, OrderStatus, OrderView, PaymentCheck, Quote, ReleaseOutcome, SaunaDay, ScheduleException,
  Selection, SessionAvailability, SessionSlot, StaffBookingChannel, TariffLine, TariffRule, TestPaymentOutcome, WeekScheduleDay,
} from '../models';
import { dateTimeEkb, TIME_ZONE, addDays, formatMoney, sortSeats, todayEkb, uuidv4 } from '../format';
import {
  GuestPass, WAttempt, WAvailability, WBath, WBlock, WBlockRelease, WBlockReleaseRequest, WCalendar, WConfig, WCreatedOrder, WDayType, WDepartment, WEmployee, WError, WGuest,
  WHeldOrder, WHistoryEntry, WLayout, WList, WManagedBath, WOrder, WPaymentRequest, WProfile, WQuote, WSelection, WSession, WSlot, WTariff, WTicket,
} from './wire';

/** Смещение Екатеринбурга: перехода на летнее время нет. */
const EKB_OFFSET = '+05:00';
const SESSION_SALE_DAYS = 7;
const SAUNA_SALE_DAYS = 31;
const CACHE_MS = 30_000;
const OPEN_END = '2100-01-01';
const PRICE_CHANGES = 'sb-price-changes';
const PAYMENT_WAIT_MS = 15_000;
const STAFF_BOOKING_WAIT_MS = 15_000;
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
const WD_SHORT = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
/** Коды бекенда, которые для интерфейса означают «срок вышел». */
const EXPIRED_CODES = new Set(['order_inactive', 'order_access_expiring', 'hold_expired', 'expired']);

const STRICT_CODEC: HttpParameterCodec = {
  encodeKey: (k) => encodeURIComponent(k),
  encodeValue: (v) => encodeURIComponent(v),
  decodeKey: (k) => decodeURIComponent(k),
  decodeValue: (v) => decodeURIComponent(v),
};

interface PriceChange { previous: number; confirmed: boolean }
interface SavedPayment {
  key: string;
  previousAttemptId?: string;
  body: WPaymentRequest;
  paymentId?: string;
  finished?: boolean;
}

function paymentTimeoutError(): Observable<never> {
  return throwError(() => ({ code: 'network', message: 'Результат оплаты ещё уточняется.' } satisfies ApiError));
}

/* ---------- Время ---------- */

const ekbParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
function ekb(iso: string): { date: string; time: string } {
  const p = Object.fromEntries(ekbParts.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return { date: `${p['year']}-${p['month']}-${p['day']}`, time: `${p['hour']}:${p['minute']}` };
}
/** Дата + минуты от полуночи (могут быть ≥ 1440) → RFC3339 по Екатеринбургу. */
function ekbIso(date: string, minutes: number): string {
  const d = addDays(date, Math.floor(minutes / 1440));
  const m = minutes % 1440;
  return `${d}T${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00${EKB_OFFSET}`;
}
function minutesOf(t: string): number { const [h, m] = t.split(':').map(Number); return h * 60 + m; }
function hm(min: number): string { return `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`; }
function weekday(date: string): number { return new Date(date + 'T12:00:00Z').getUTCDay(); }
function slotEnd(s: WSlot): number { const e = minutesOf(s.end); return e <= minutesOf(s.start) ? e + 1440 : e; }
function slotKey(s: { start: string; end: string }): string { return `${s.start}-${s.end}`; }

/* ---------- Гости ---------- */

function toWireGuests(g: Guests): WGuest[] {
  if (g.children.some((a) => a == null)) throw { code: 'validation', field: 'guests', message: 'Укажите возраст каждого ребёнка.' } satisfies ApiError;
  const res: WGuest[] = g.adults ? [{ category: 'adult', count: g.adults }] : [];
  // Keep the order of minors aligned with guardian_seats when expanding counts.
  for (const age of g.children as number[]) {
    const last=res.at(-1);
    if(last?.category === 'child' && last.age === age) last.count++;
    else res.push({category:'child', age, count:1});
  }
  return res;
}
function fromWireGuests(list: WGuest[]): Guests {
  const g: Guests = { adults: 0, children: [] };
  for (const x of list) {
    const isChild = x.category === 'child' || (x.category == null && (x.age ?? 18) < 18);
    if (isChild) for (let i = 0; i < x.count; i++) g.children.push(x.age ?? null);
    else g.adults += x.count;
  }
  return g;
}

/* ---------- Тарифы ---------- */

type PriceField = 'adult_kopecks' | 'child_kopecks' | 'hourly_kopecks' | 'extra_hourly_kopecks';
const DAY_SETS: Record<string, WDayType[]> = { 'Пн–Пт': ['weekday'], 'Сб–Вс': ['weekend'], 'Все дни': ['weekday', 'weekend', 'holiday'] };

function windowText(r: WTariff): string {
  if (r.start_minute === 0 && r.end_minute === 1440) return '';
  if (r.start_minute === 0) return `до ${hm(r.end_minute)}`;
  if (r.end_minute === 1440) return `с ${hm(r.start_minute)}`;
  return `${hm(r.start_minute)}–${hm(r.end_minute)}`;
}
function durationText(min: number): string { return `${String(min / 60).replace('.', ',')} ч`; }
function fieldsFor(mode: string): PriceField[] { return mode === 'sauna' ? ['hourly_kopecks', 'extra_hourly_kopecks'] : ['adult_kopecks', 'child_kopecks']; }
function fieldLabel(f: PriceField, base: number): string {
  return ({ adult_kopecks: 'Взрослый', child_kopecks: 'Детский', hourly_kopecks: 'Аренда, час', extra_hourly_kopecks: `Гость сверх ${base}, час` } as const)[f];
}
function conditionOf(r: WTariff, f: PriceField, mode: string, base: number): string {
  const parts = [fieldLabel(f, base)];
  if (mode !== 'sauna' && r.duration_minutes) parts.push(durationText(r.duration_minutes));
  const w = windowText(r);
  if (w) parts.push(w);
  return parts.join(' · ');
}
function daysText(types: WDayType[]): string {
  const s = new Set(types);
  if (s.has('weekday') && s.has('weekend') && s.has('holiday')) return 'Все дни';
  const parts = [s.has('weekday') ? 'Пн–Пт' : '', s.has('weekend') ? 'Сб–Вс' : '', s.has('holiday') ? 'праздники' : ''].filter(Boolean);
  return parts.join(', ');
}
function activeOn(r: WTariff, date: string): boolean { return r.valid_from <= date && date < r.valid_until; }

/* ---------- Ошибки ---------- */

export function retryMessage(e: HttpErrorResponse) {
  const h = e.headers.get('Retry-After');
  const seconds = h ? Number(h) || Math.ceil((Date.parse(h) - Date.now()) / 1000) : 0;
  return seconds > 0 ? `Повторите через ${seconds} с.` : 'Сервис временно недоступен. Повторите позже.';
}
export function salesIssue(status: number, code: string): ApiError | undefined {
  if (status === 503 && code === 'catalog_unavailable')
    return { code: 'network', salesIssue: code, message: 'Нет связи с каталогом. Повторите после восстановления связи.' };
  if (status !== 409 || (code !== 'sales_closed' && code !== 'sync_pending')) return;
  return {
    code: 'conflict', conflictKind: 'resource', salesIssue: code,
    message: code === 'sales_closed'
      ? 'Продажи закрыты. Выберите другое время или повторите после возобновления продаж.'
      : 'Отделение синхронизируется. Повторите после завершения синхронизации.',
  };
}
export function toApiError(e: unknown): ApiError {
  if (e && typeof e === 'object' && 'code' in e && 'message' in e && !(e instanceof HttpErrorResponse)) return e as ApiError;
  if (!(e instanceof HttpErrorResponse)) return { code: 'unknown', message: 'Непредвиденная ошибка. Попробуйте ещё раз.' };
  if (e.status === 0) return { code: 'network', message: 'Не удалось связаться с сервером. Проверьте соединение и попробуйте ещё раз.' };
  const body = e.error as Partial<WError> | null;
  const code = body?.error?.code ?? '';
  const message = body?.error?.message ?? 'Сервер не смог выполнить запрос.';
  const sales = salesIssue(e.status, code);
  if (sales) return sales;
  if (EXPIRED_CODES.has(code)) return { code: 'expired', message };
  switch (e.status) {
    case 400: case 422: return { code: 'validation', message };
    case 401: return { code: 'unauthorized', message };
    case 403:
      if (code === 'password_change_required') return { code, message };
      return { code: 'forbidden', message };
    case 404: case 410: return { code: 'not_found', message:'Запись недоступна или больше не существует.' };
    // Здесь в conflictSeats пока внутренние id ресурсов; в номера мест их переводит createHold.
    case 409:
      if (code === 'last_owner') return { code: 'conflict', message: 'В системе должен остаться хотя бы один активный владелец с постоянным паролем.' };
      if (code === 'guest_pass_unavailable') return { code: 'conflict', conflictKind: 'guest_pass', message: 'Этот пропуск уже нельзя передать.' };
      if (code === 'reissue_unavailable') return { code: 'conflict', conflictKind: 'reissue', message: 'Перевыпуск доступен только для полностью оплаченного веб-заказа до первого прохода и окончания визита.' };
      if (code === 'session_capacity') return { code:'conflict', conflictKind:'capacity', message:'Недостаточно вместимости для всей группы. Выберите другой сеанс.' };
      if (code === 'payment_in_progress') return { code:'conflict', conflictKind:'payment', message };
      if (code === 'request_in_progress') return { code: 'network', message };
      if (['resource_unavailable', 'counter_reserved', 'layout_pending'].includes(code))
        return { code: 'conflict', message, conflictKind: 'resource', conflictSeats: body?.error?.details?.resource_ids };
      if (code === 'price_changed') return { code: 'conflict', message, conflictKind: 'price' };
      if (code === 'version_conflict' || code === 'idempotency_conflict') {
        return { code: 'conflict', message, conflictKind: code === 'version_conflict' ? 'version' : 'idempotency' };
      }
      return { code: 'conflict', message };
    case 413:
      if (code === 'report_limit' || code === 'export_limit') {
        return { code: 'validation', message: 'Отчёт слишком большой. Сократите период или выберите отделение.' };
      }
      return { code: 'unknown', message };
    case 429: case 503: return { code:'network',message:retryMessage(e) };
    default: return { code: 'unknown', message: e.status >= 500 ? 'Сервис временно недоступен. Попробуйте ещё раз через несколько секунд.' : message };
  }
}

/**
 * Клиент бекенда MVP «Бодрость» через единый HTTP-шлюз.
 * Приводит ответы к моделям интерфейса (models.ts), поэтому страницы не знают о формате API.
 * Токен заказа и токен сотрудника передаются только в свои запросы.
 */
@Injectable()
export class HttpBookingApi extends BookingApi {
  private http = inject(HttpClient);
  // Bypass session interceptors so only the explicit bearer can be sent with a pass request.
  private passHttp = new HttpClient(inject(HttpBackend));
  private checkout = inject(CheckoutStore);
  private base = environment.apiBaseUrl;

  readonly isDemo = false;
  readonly supportsCabinet = true;

  constructor() {
    super();
    this.checkout.visitor.ended.subscribe(() => this.payments.clear());
  }

  ticketPdfUrl(ticketToken: string): string | null { return `${this.base}/tickets/${encodeURIComponent(ticketToken)}/pdf`; }

  /* ---------- HTTP ---------- */

  private headers(opts: { token?: string; key?: string } = {}): HttpHeaders {
    let h = new HttpHeaders();
    if (opts.token) h = h.set('Authorization', `Bearer ${opts.token}`);
    if (opts.key) h = h.set('X-Idempotency-Key', opts.key);
    return h;
  }
  private sessionRequest<T>(request: Observable<T>, token?: string): Observable<T> {
    const state = this.checkout.visitor;
    const visitor = token && token === state.token;
    return (visitor ? request.pipe(takeUntil(state.ended)) : request).pipe(
      catchError((e: HttpErrorResponse) => {
        if (visitor && e.status === 401 && state.token === token) state.logout();
        return throwError(() => toApiError(e));
      }),
    );
  }
  private get<T>(
    path: string,
    params?: Record<string, string | number | boolean | undefined>,
    token?: string,
  ): Observable<T> {
    // Строгое кодирование: стандартный кодировщик не экранирует «+» в «+05:00», и сервер читает его как пробел.
    let p = new HttpParams({ encoder: STRICT_CODEC });
    for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== '') p = p.set(k, String(v));
    return this.sessionRequest(this.http.get<T>(this.base + path, {
        timeout: 18000, params: p, headers: this.headers({ token }),
        ...(token || path.startsWith('/tickets/') || path === '/closures' ? { cache: 'no-store' as const } : {}),
        ...(path === '/closures' ? { credentials: 'omit' as const } : {}),
      }), token);
  }
  private send<T>(
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body: unknown,
    opts: { token?: string; key?: string } = {},
  ): Observable<T> {
    return this.sessionRequest(this.http.request<T>(method, this.base + path, {
      timeout: 18000, body, headers: this.headers(opts),
    }), opts.token);
  }

  /* ---------- Кэш справочников ---------- */

  private cache = new Map<string, { at: number; value: Observable<unknown> }>();
  private cached<T>(key: string, factory: () => Observable<T>, ttl = CACHE_MS): Observable<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.value as Observable<T>;
    const value = factory().pipe(
      catchError((e) => { this.cache.delete(key); return throwError(() => e); }),
      shareReplay({ bufferSize: 1, refCount: false }),
    );
    this.cache.set(key, { at: Date.now(), value });
    return value;
  }
  override clearCache() {
    this.cache.clear();
  }
  private invalidate(prefix: string): void { for (const k of [...this.cache.keys()]) if (k.startsWith(prefix)) this.cache.delete(k); }

  override getClosures(bathId: string, departmentId?: string) {
    return this.pages<ClosurePublic>('/closures', 0, { bath_id: bathId, department_id: departmentId });
  }
  private pages<T>(path: string, offset = 0, query: Record<string, string | undefined> = {}): Observable<T[]> {
    return this.get<WList<T>>(path, { ...query, limit: 100, offset }).pipe(
      switchMap(({ items, limit }) =>
        items.length < limit || !limit
          ? of(items)
          : this.pages<T>(path, offset + limit, query).pipe(map((rest) => [...items, ...rest])),
      ),
    );
  }
  private baths() {
    return this.cached('baths', () => this.pages<WBath>('/baths').pipe(map((rows) => rows.map(toBanya))), 60000);
  }
  private bath(id: string) {
    return this.cached('bath:' + id, () => this.get<WBath>('/baths/' + encodeURIComponent(id)).pipe(map(toBanya)));
  }
  private dept(id: string): Observable<WDepartment> { return this.cached(`dept:${id}`, () => this.get<WDepartment>(`/departments/${encodeURIComponent(id)}`), 60_000); }
  private config(id: string): Observable<WConfig> { return this.cached(`cfg:${id}`, () => this.get<WConfig>(`/departments/${encodeURIComponent(id)}/booking-config`)); }
  private layout(id: string): Observable<WLayout> { return this.cached(`layout:${id}`, () => this.get<WLayout>(`/departments/${encodeURIComponent(id)}/resources`), 60_000); }
  private availability(id: string, date: string, durationMinutes?: number): Observable<WAvailability> {
    return this.get<WAvailability>(`/departments/${encodeURIComponent(id)}/availability`, { date, duration_minutes: durationMinutes });
  }

  /* ---------- Каталог ---------- */

  getBanyas(): Observable<Banya[]> { return this.baths(); }

  getBanya(banyaId: string): Observable<{ banya: Banya; departments: Department[] }> {
    return forkJoin({
      banya: this.bath(banyaId),
      list: this.pages<WDepartment>(`/baths/${encodeURIComponent(banyaId)}/departments`).pipe(map((items) => ({ items }))),
    }).pipe(
      switchMap(({ banya, list }) => {
        if (!list.items.length) return of({ banya, departments: [] });
        // Цена «от» и вместимость — из опубликованных правил отделения.
        return forkJoin(
          list.items.map((d) =>
            d.mode === 'info'
              ? of(toDepartment(d))
              : this.config(d.id).pipe(
                  map((c) => toDepartment(d, c)),
                  catchError(() => of(toDepartment(d))),
                ),
          ),
        ).pipe(map((departments) => ({ banya, departments })));
      }),
    );
  }

  getDepartment(banyaId: string, departmentId: string): Observable<DepartmentDetails> {
    return this.dept(departmentId).pipe(
      switchMap((d) => {
        if (String(d.bath_id) !== banyaId)
          return throwError(
            () => ({ code: 'not_found', message: 'Отделение не найдено в этой бане.' }) satisfies ApiError,
          );
        return forkJoin({
          banya: this.bath(banyaId),
          walkin:
            d.mode === 'info'
              ? this.get<WalkStatus>('/walkins/' + encodeURIComponent(d.id)).pipe(catchError(() => of(undefined)))
              : of(undefined),
          cfg: d.mode === 'info' ? of(undefined) : this.config(d.id),
          layout: d.mode === 'session' ? this.layout(d.id).pipe(catchError(() => of(undefined))) : of(undefined),
        }).pipe(
          map(({ banya, cfg, layout, walkin }) => ({
            banya,
            department: { ...toDepartment(d, cfg, layout), walkin },
            scheduleRows: cfg ? scheduleRows(cfg) : [],
            tariffRows: cfg ? tariffRows(cfg) : [],
          })),
        );
      }),
    );
  }

  /* ---------- Доступность ---------- */

  getSaleDates(
    departmentId: string,
    from?: string,
    to?: string,
    durationMinutes?: number,
  ): Observable<DateAvailability[]> {
    const start = from ?? todayEkb();
    const calendar = (first: string, last: string) =>
      this.get<WCalendar>(`/departments/${encodeURIComponent(departmentId)}/availability-calendar`, {
        from: first,
        to: last,
        duration_minutes: durationMinutes,
      }).pipe(
        map((c) => c.items.map((i) => ({ date: i.date, status: i.status, hasSessions: i.status === 'available' }))),
      );
    return this.dept(departmentId).pipe(
      switchMap((d) =>
        to
          ? of(to)
          : d.mode === 'sauna'
            ? of(addDays(start, SAUNA_SALE_DAYS - 1))
            : this.config(departmentId).pipe(map((cfg) => addDays(start, cfg.advance_days ?? SESSION_SALE_DAYS))),
      ),
      switchMap((end) =>
        end <= addDays(start, 30)
          ? calendar(start, end)
          : forkJoin([calendar(start, addDays(start, 30)), calendar(addDays(start, 31), end)]).pipe(
              map((parts) => parts.flat()),
            ),
      ),
    );
  }

  getSessions(departmentId: string, date: string): Observable<SessionSlot[]> {
    return this.availability(departmentId, date).pipe(
      map((a) =>
        a.items.map((i) => ({
          id: `${i.starts_at}|${i.ends_at}`,
          start: ekb(i.starts_at).time,
          end: ekb(i.ends_at).time,
          ...(i.channel ? { channel: i.channel } : {}),
          remainingGuests: i.remaining_guests,
          free: i.resources.filter((r) => r.state === 'free').length,
        })),
      ),
    );
  }

  getSessionAvailability(departmentId: string, date: string, sessionId: string, staff?: boolean): Observable<SessionAvailability> {
    return forkJoin({
      cfg: this.config(departmentId),
      layout: this.layout(departmentId),
      a: this.availability(departmentId, date),
    }).pipe(
      switchMap(({ cfg, layout, a }) => {
        const item = a.items.find((i) => `${i.starts_at}|${i.ends_at}` === sessionId);
        if (!item)
          return throwError(
            () =>
              ({ code: 'conflict', message: 'Этот сеанс больше недоступен. Выберите другой.' }) satisfies ApiError,
          );
        const now = Date.parse(a.server_time);
        const release = Date.parse(item.starts_at) - (cfg.release_before_minutes ?? 0) * 60000;
        const publish = Date.parse(cfg.layout_publish_at ?? '');
        const counter = new Set(cfg.counter_resource_ids);
        const boundary = Math.min(
          counter.size && release > now ? release : Infinity,
          Number.isFinite(publish) ? (publish > now ? publish : now + 10000) : Infinity,
        );
        const state = new Map(item.resources.map((r) => [r.id, r.state]));
        const active = layout.resources.filter((r) => r.active !== false);
        const seats: SessionAvailability['seats'] = {};
        for (const r of active) {
          const st = state.get(r.id);
          if (staff && st === 'free' && (item.channel === 'online' || cfg.online_resource_ids?.includes(r.id))) {
            seats[r.label] = 'online';
            continue;
          }
          seats[r.label] =
            st === 'blocked' && (item.counter_available_ids?.includes(r.id) ?? (counter.has(r.id) && now < release))
              ? (staff ? 'free' : 'counter')
              : st === 'free'
                ? 'free'
                : st === 'blocked' || st === undefined
                  ? 'blocked'
                  : 'occupied';
        }
        return of({
          remainingGuests: item.remaining_guests,
          refreshAt: Number.isFinite(boundary) ? Date.now() + boundary - now : undefined,
          scheme: {
            version: String(layout.version),
            zones: [{ name: 'Места', seats: sortSeats(active.map((r) => r.label)) }],
            plan: {
              layout: layout.elements ? (layout as import('./contract').Layout) : undefined,
              width: layout.width,
              height: layout.height,
              seats: active.map((r) => ({ label: r.label, x: r.x, y: r.y })),
            },
          },
          seats,
        });
      }),
    );
  }

  getSaunaDay(departmentId: string, date: string, durationMinutes?: number, staff?: boolean): Observable<SaunaDay> {
    return this.config(departmentId).pipe(switchMap((cfg) => {
      const slots = cfg.schedule.exceptions[date] ?? cfg.schedule.week[String(weekday(date))] ?? [];
      const open = slots.length ? Math.min(...slots.map((s) => minutesOf(s.start))) : 0;
      const close = slots.length ? Math.max(...slots.map(slotEnd)) : 0;
      const max = Math.min(1440, Math.max(0, ...slots.map((s) => slotEnd(s) - minutesOf(s.start))));
      const step = cfg.start_step_minutes;
      const durations: number[] = [];
      const min = cfg.min_duration_minutes;
      if (min > 0 && cfg.duration_step_minutes > 0) {
        for (let m = min; m <= max; m += cfg.duration_step_minutes) durations.push(m);
      }
      const duration = durationMinutes != null && durations.includes(durationMinutes) ? durationMinutes : min;
      const day = { open, close, step, durations, duration, buffer: cfg.buffer_minutes };
      if (!durations.length) return of({ ...day, intervals: [] });
      return this.availability(departmentId, date, duration).pipe(map((a) => ({
        ...day,
        intervals: a.items.map((i) => {
          const room = i.resources.find((r) => staff
            ? i.channel !== 'online' && !cfg.online_resource_ids?.includes(r.id) &&
              (r.state === 'free' || i.counter_available_ids?.includes(r.id))
            : r.state === 'free');
          return {
            start: ekb(i.starts_at).time, end: ekb(i.ends_at).time,
            startsAt: i.starts_at, endsAt: i.ends_at,
            free: !!room, resourceId: room?.id, resourceLabel: room?.label,
          };
        }),
      })));
    }));
  }

  /* ---------- Расчёт и заказ ---------- */

  private toWireSelection(sel: Selection, guests: Guests): Observable<WSelection> {
    return defer(() => {
      const g = toWireGuests(guests);
      if (sel.kind === 'sauna' && sel.resourceId && sel.startsAt && sel.endsAt) {
        return of({
          department_id: sel.departmentId,
          resource_ids: [sel.resourceId],
          starts_at: sel.startsAt,
          ends_at: sel.endsAt,
          guests: g,
        });
      }
      return this.layout(sel.departmentId).pipe(
        map((layout): WSelection => {
          if (sel.kind === 'session') {
            const [starts_at, ends_at] = sel.sessionId.split('|');
            const ids = sel.seats.map((label) => layout.resources.find((r) => r.label === label)?.id);
            if (ids.some((x) => !x))
              throw { code: 'conflict', message: 'Схема зала изменилась. Выберите места заново.' } satisfies ApiError;
            return {
              department_id: sel.departmentId,
              resource_ids: ids as string[],
              starts_at,
              ends_at,
              guests: g,
              ...(guests.children.length && guests.guardianSeats ? { guardian_seats: guests.guardianSeats } : {}),
            };
          }
          const start = minutesOf(sel.start);
          const room = layout.resources.find((r) => r.active !== false) ?? layout.resources[0];
          if (!room) throw { code: 'not_found', message: 'Сауна не найдена.' } satisfies ApiError;
          return {
            department_id: sel.departmentId,
            resource_ids: [room.id],
            starts_at: sel.startsAt ?? ekbIso(sel.date, start),
            ends_at: sel.endsAt ?? ekbIso(sel.date, start + sel.minutes),
            guests: g,
          };
        }),
      );
    });
  }

  quote(selection: Selection, guests: Guests): Observable<Quote> {
    return this.toWireSelection(selection, guests).pipe(
      switchMap((s) => this.send<WQuote>('POST', '/quotes', s, { key: uuidv4() })),
      map(toQuote),
    );
  }

  override resumeDraft(): Observable<OrderView | null> {
    const k = this.checkout.visitor.token ? 'sb-visitor:draft' : 'sb-draft-operation';
    let prev: { id: string; token: string; expected: number } | null = null;
    try {
      prev = JSON.parse(sessionStorage.getItem(k) || 'null');
    } catch {}
    const token = this.checkout.visitor.token || prev?.token;
    if (!prev?.id || !token) return of(null);
    const { id, expected } = prev;
    return this.getOrder(id, token).pipe(
      map((o) => {
        if (o.status === 'draft') return o;
        if (o.quote.total !== expected && o.status === 'held') {
          this.savePriceChange(o.id, { previous: expected, confirmed: false });
        }
        sessionStorage.removeItem(k);
        return o;
      }),
      catchError((e: ApiError) => {
        if (e.code === 'expired' || e.code === 'not_found') {
          sessionStorage.removeItem(k);
          return of(null);
        }
        return throwError(() => e);
      }),
    );
  }
  override claim(id: string, secret: string, key: string) {
    return this.send<WCreatedOrder>('POST', '/orders/' + encodeURIComponent(id) + '/claim', { secret }, { key }).pipe(
      map((r) => r.order_token),
    );
  }
  override reissueTicket(id: string, token: string, version: number, key: string) {
    return this.send<WOrder>('POST', '/orders/' + encodeURIComponent(id) + '/reissue-ticket', { version }, { token, key })
      .pipe(map((order) => this.view(order)));
  }
  override requestCancellation(id: string, token: string, version: number, key: string) {
    return this.send<WOrder>(
      'POST',
      '/orders/' + encodeURIComponent(id) + '/cancellation-request',
      { version },
      { token, key },
    ).pipe(map((o) => this.view(o)));
  }
  createHold(
    selection: Selection,
    guests: Guests,
    buyer: Buyer,
    expectedTotal: number,
    idempotencyKey: string,
    customerToken?: string,
  ): Observable<HoldResult> {
    return this.toWireSelection(selection, guests).pipe(
      switchMap((wire) =>
        defer(() => {
          const k = customerToken ? 'sb-visitor:draft' : 'sb-draft-operation';
          type Draft = {
            create: string;
            body: { selection: WSelection; buyer: Buyer };
            hold: string;
            expected: number;
            id?: string;
            version?: number;
            token?: string;
            patch?: { payload: string; key: string };
          };
          let prev: Draft | undefined;
          try {
            prev = JSON.parse(sessionStorage.getItem(k) || 'null');
          } catch {}
          const body = { selection: wire, buyer };
          const state: Draft = prev ?? { body, create: idempotencyKey, hold: uuidv4(), expected: expectedTotal };
          const save = () => sessionStorage.setItem(k, JSON.stringify(state));
          const credential = () => customerToken || state.token;
          const remember = (o: WOrder) => {
            state.id = o.id;
            state.version = o.version;
            if (customerToken) this.checkout.useVisitor(o.id);
            else this.checkout.saveAccess(o.id, state.token!, o.order_number);
            save();
          };
          save();
          const load =
            state.id && credential()
              ? this.get<WOrder>('/orders/' + state.id, undefined, credential())
              : this.send<WCreatedOrder>('POST', customerToken ? '/cabinet/orders' : '/orders', state.body, { key: state.create, token: customerToken }).pipe(
                  tap(({ order, order_token }) => {
                    if (!customerToken) state.token = order_token;
                    remember(order);
                  }),
                  map((r) => r.order),
                );
          return load.pipe(
            switchMap((o) => {
              const stale = state.version !== undefined && state.version !== o.version;
              remember(o);
              if (stale && o.status === 'draft') {
                state.body = { selection: o.selection, buyer: { ...(o.buyer?.email ? {email: o.buyer.email} : {}), name: o.buyer?.name || '', phone: o.buyer?.phone || '' } };
                state.hold = uuidv4();
                save();
                throw {
                  code: 'conflict',
                  conflictKind: 'version',
                  message:
                    'Черновик изменён. Сверьте контакты, время и выбранные места с актуальным заказом перед повторным сохранением.',
                } satisfies ApiError;
              }
              if (o.status !== 'draft') return of(o);
              const changed = {
                ...(JSON.stringify(state.body.selection) !== JSON.stringify(wire) ? { selection: wire } : {}),
                ...(JSON.stringify(state.body.buyer) !== JSON.stringify(buyer) ? { buyer } : {}),
              };
              if (!Object.keys(changed).length) return of(o);
              const patch = { version: o.version, ...changed },
                payload = JSON.stringify(patch);
              if (state.patch?.payload !== payload) state.patch = { payload, key: uuidv4() };
              save();
              return this.send<WOrder>('PATCH', '/orders/' + o.id, patch, { token: credential(), key: state.patch.key }).pipe(
                tap((updated) => {
                  state.body = body;
                  state.expected = expectedTotal;
                  state.hold = uuidv4();
                  state.patch = undefined;
                  remember(updated);
                }),
              );
            }),
            switchMap((o) =>
              o.status !== 'draft'
                ? of({ order: o, price_changed: false })
                : this.send<WHeldOrder>('POST', '/orders/' + o.id + '/hold', {}, { token: credential(), key: state.hold }),
            ),
            map(({ order, price_changed }) => {
              if (order.amount_kopecks !== state.expected || price_changed)
                this.savePriceChange(order.id, { previous: state.expected, confirmed: false });
              sessionStorage.removeItem(k);
              return { order: this.view(order), accessToken: credential()! };
            }),
            catchError((e: ApiError) => {
              if (
                e.code === 'expired' ||
                e.code === 'not_found' ||
                e.code === 'unauthorized' ||
                (!state.id && e.code !== 'network' && e.code !== 'unknown')
              )
                sessionStorage.removeItem(k);
              return throwError(() => e);
            }),
          );
        }),
      ),
      catchError((e: ApiError) =>
        e.code === 'conflict' && e.conflictSeats?.length ? this.conflictWithLabels(selection, e) : throwError(() => e),
      ),
    );
  }

  /** 409 resource_unavailable: id недоступных ресурсов → номера мест для подсветки и текста. */
  private conflictWithLabels(sel: Selection, e: ApiError): Observable<never> {
    return this.layout(sel.departmentId).pipe(
      catchError(() => of(undefined)),
      switchMap((layout) => {
        if (sel.kind === 'sauna') return throwError(() => ({ ...e, conflictSeats: undefined, message: 'Это время сауны уже занято. Ничего не удержано — выберите другой интервал.' } satisfies ApiError));
        const labels = sortSeats((e.conflictSeats ?? []).map((id) => layout?.resources.find((r) => r.id === id)?.label).filter((l): l is string => !!l));
        if (!labels.length) return throwError(() => ({ ...e, conflictSeats: undefined }));
        const many = labels.length > 1;
        return throwError(() => ({
          ...e,
          conflictSeats: labels,
          message: `${many ? 'Места' : 'Место'} ${labels.join(', ')} уже ${many ? 'недоступны' : 'недоступно'}. Ничего не удержано — выберите ${many ? 'другие места' : 'другое место'}.`,
        } satisfies ApiError));
      }),
    );
  }

  private paymentHistory(id: string, token: string) {
    return this.get<WList<WAttempt> & { provider?: Provider }>(
      '/orders/' + encodeURIComponent(id) + '/payments',
      { limit: 100, offset: 0 },
      token,
    ).pipe(
      map(({ items, provider }) => ({
        provider,
        attempt: items.find((a) => a.status === 'pending') ?? items[0],
      })),
    );
  }

  override checkoutOrder(id: string, token: string): Observable<OrderView> {
    return this.getOrder(id, token).pipe(
      switchMap((order) => {
        if (order.paymentAttemptsUnavailable) return of(order);
        return this.paymentHistory(id, token).pipe(
          map(({ provider, attempt }) => ({
            ...order,
            paymentProvider: provider,
            attemptStatus: attempt?.status,
          })),
        );
      }),
    );
  }
  getOrder(orderId: string, accessToken: string): Observable<OrderView> {
    return this.get<WOrder>(`/orders/${encodeURIComponent(orderId)}`, undefined, accessToken).pipe(
      catchError((e: ApiError) => throwError(() => (e.code === 'unauthorized' ? { code: 'not_found', message: 'Оформление не найдено или доступ к нему истёк.' } : e))),
      map((o) => this.view(o)),
    );
  }

  releaseHold(orderId: string, accessToken: string, idempotencyKey: string): Observable<void> {
    return this.send<WOrder>('POST', `/orders/${encodeURIComponent(orderId)}/release`, {}, { token: accessToken, key: idempotencyKey }).pipe(map(() => undefined));
  }

  confirmNewTotal(orderId: string, accessToken: string): Observable<OrderView> {
    // Сервер не хранит согласие: сумма и price_hash подтверждаются самим платежом. Отмечаем согласие локально.
    const c = this.priceChanges()[orderId];
    if (c) this.savePriceChange(orderId, { ...c, confirmed: true });
    return this.checkoutOrder(orderId, accessToken);
  }

  payTest(
    orderId: string,
    token: string,
    outcome: TestPaymentOutcome,
    key: string,
    part: PaymentPart = 'full',
    moveHash?: string,
  ): Observable<OrderView> {
    // Serialize the history check and submission across tabs when Web Locks are available.
    // The API still arbitrates competing clients via payment_in_progress.
    const submit = () => this.submitPayment(orderId, token, outcome, key, part, moveHash);
    return navigator.locks
      ? defer(async () => await navigator.locks.request('sb-pay:' + orderId, () => firstValueFrom(submit())))
      : submit();
  }

  private submitPayment(
    orderId: string,
    token: string,
    outcome: TestPaymentOutcome,
    key: string,
    part: PaymentPart,
    moveHash?: string,
  ): Observable<OrderView> {
    const saved = this.savedPayment(orderId);
    if (saved && (!saved.finished || saved.key === key))
      return this.checkPayment(orderId, token).pipe(map((p) => p.order));

    return this.get<WOrder>('/orders/' + encodeURIComponent(orderId), undefined, token).pipe(
      switchMap((o) => {
        const order = this.view(o);
        const deadline = paymentDeadline(order);
        const amount = paymentAmount(order, part);
        if (part === 'move' && (!moveHash || o.pending_move?.price_hash !== moveHash))
          return throwError(() => ({ code: 'conflict', message: 'Условия переноса изменились. Обновите страницу и проверьте дату и сумму.' }));
        if (order.status === 'confirmed' && !owesBalance(order) && part !== 'move') return of(order);
        if (
          o.payment?.attempts_unavailable ||
          (part !== 'move' && o.payment?.status === 'accepted') ||
          ['unavailable', 'pending'].includes(o.payment?.status || '')
        )
          return paymentTimeoutError();
        if (!deadline || Date.parse(deadline) <= Date.now() || amount == null) return of(order);
        // Recheck the history immediately before submitting, including attempts in other tabs.
        return this.paymentHistory(orderId, token).pipe(
          switchMap(({ provider, attempt }) => {
            if (Date.parse(deadline) <= Date.now()) return of(order);
            if (
              attempt?.status === 'pending' ||
              (attempt?.status === 'rejected' && part !== 'move') ||
              (attempt?.status === 'accepted' && part !== 'move' && !(part === 'balance' && attempt.part === 'deposit'))
            )
              return of(order);
            const mock = provider === 'mock' || !provider; // Pre-1.22 is mock-only.
            const request: SavedPayment = {
              key,
              previousAttemptId: attempt?.id,
              body: {
                amount_kopecks: amount,
                currency: 'RUB',
                price_hash: part === 'move' ? moveHash! : o.quote.price_hash,
                ...(provider || part !== 'full' ? { part } : {}),
              },
            };
            if (mock) {
              request.body.outcome = outcome === 'decline' || outcome === 'lost-decline' ? 'declined' : 'success';
            }
            this.savePayment(orderId, request);
            return this.postPayment(orderId, token, request).pipe(
              map((a) => {
                if (mock && (outcome === 'lost' || outcome === 'lost-decline'))
                  throw { code: 'network', message: 'Ответ на оплату потерян.' };
                this.savePayment(orderId, { ...request, paymentId: a.id });
                return order;
              }),
            );
          }),
        );
      }),
      timeout({ first: PAYMENT_WAIT_MS, with: paymentTimeoutError }),
    );
  }

  override hasPaymentInProgress(orderId: string): boolean {
    const request = this.savedPayment(orderId);
    return !!request && !request.finished;
  }

  private readonly payments = new Map<string, SavedPayment>();

  private savedPayment(orderId: string): SavedPayment | undefined {
    const cached = this.payments.get(orderId);
    if (cached) return cached;
    try { return JSON.parse(sessionStorage.getItem(`sb-payment:${orderId}`) ?? 'null') ?? undefined; }
    catch { return undefined; }
  }

  private savePayment(orderId: string, request: SavedPayment): void {
    this.payments.set(orderId, request);
    try { sessionStorage.setItem(`sb-payment:${orderId}`, JSON.stringify(request)); } catch { /* Память остаётся доступной. */ }
  }

  private postPayment(orderId: string, token: string, request: SavedPayment): Observable<WAttempt> {
    return this.send<WAttempt>('POST', `/orders/${encodeURIComponent(orderId)}/payments`, request.body, { token, key: request.key }).pipe(
      catchError((error: ApiError) => {
        if (error.code !== 'network' && error.code !== 'unknown') this.savePayment(orderId, { ...request, finished: true });
        return throwError(() => error);
      }),
    );
  }

  checkPayment(orderId: string, token: string): Observable<PaymentCheck> {
    const request = this.savedPayment(orderId);
    const path = '/orders/' + encodeURIComponent(orderId) + '/payments/';
    const history = (): Observable<string | undefined> =>
      this.paymentHistory(orderId, token).pipe(map((h) => h.attempt?.id));
    const interrupted: Observable<string | undefined> =
      this.checkout.isVisitorOrder(orderId) ? history() : of(undefined);
    const attemptId: Observable<string | undefined> =
      !request || request.finished
        ? history()
        : request.paymentId
          ? of(request.paymentId)
          : interrupted.pipe(
              switchMap((id) => id && id !== request.previousAttemptId
                ? of(id)
                : this.postPayment(orderId, token, request).pipe(map(a => a.id))),
              tap((paymentId) => this.savePayment(orderId, { ...request, paymentId })),
              catchError((e: ApiError) => (e.conflictKind === 'payment' ? history() : throwError(() => e))),
            );
    return attemptId.pipe(
      switchMap((id) => (id ? this.get<WAttempt>(path + encodeURIComponent(id), undefined, token) : of(undefined))),
      switchMap((a) =>
        this.getOrder(orderId, token).pipe(
          map((order): PaymentCheck => {
            const result = paymentResult(order, a);
            if (
              request &&
              !request.finished &&
              a &&
              a.status !== 'pending' &&
              this.savedPayment(orderId)?.key === request.key
            )
              this.savePayment(orderId, { ...request, paymentId: a.id, finished: true });
            const link = a?.payment_url;
            const isBank = a?.provider === 'alfa_test' || a?.provider === 'alfa_emulator';
            return {
              order: a?.part === 'move' && a.status === 'declined' ? { ...order, moveDeclined: true } : order,
              result,
              paymentId: a?.id,
              paymentUrl:
                a?.status === 'pending' && isBank && link && /^(?:https?:\/\/|\/(?![\/\\]))/i.test(link)
                  ? link
                  : undefined,
              refundStatus: a?.refund_status,
              bankRefunded: a?.bank_refunded_kopecks,
              refundTarget: a?.refund_target_kopecks,
            };
          }),
        ),
      ),
      timeout({ first: PAYMENT_WAIT_MS, with: paymentTimeoutError }),
    );
  }

  private passRequest<T>(path: string, token: string): Observable<T> {
    return this.sessionRequest(this.passHttp.get<T>(this.base + path, {
      headers: this.headers({ token }).set('ngsw-bypass', 'true'),
      cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      timeout: 18000,
    }), token);
  }
  override shareGuestPass(orderId: string, seatIndex: number, orderToken: string) {
    const path = '/orders/' + encodeURIComponent(orderId) + '/guest-passes/' + seatIndex;
    return this.passRequest<{ guest_token: string }>(path, orderToken).pipe(map(r => r.guest_token));
  }
  override readGuestPass(guestToken: string) {
    return this.passRequest<GuestPass>('/guest-pass', guestToken);
  }

  getTicket(ticketToken: string): Observable<OrderView> {
    return this.get<WTicket>(`/tickets/${encodeURIComponent(ticketToken)}`).pipe(
      map((t): OrderView => ({
        id: t.order_id,
        order_number: t.order_number,
        status: 'confirmed',
        ...visitDetails(t.visit),
        selection: toSelection(t.visit),
        guests: fromWireGuests(t.visit.guests),
        buyer: { name: '', phone: '' },
        quote: toQuote(t.visit),
        paidAt: t.paid_at,
        createdAt: t.paid_at,
        ticketToken,
        ...seatReturns(t.visit, t.returned_seats),
        seatPasses: t.seat_passes?.filter((p) => !t.returned_seats?.includes(p.seat_index)),
        refunded: t.refunded_kopecks,
        manualCode: t.seat_passes?.length || t.returned_seats?.length ? undefined : t.manual_code,
        verificationCode: t.seat_passes?.length || t.returned_seats?.length ? undefined : t.verification_code,
        history: [],
      })),
    );
  }

  private view(o: WOrder, status?: OrderStatus): OrderView {
    return toOrderView(o, status ? undefined : this.priceChanges()[o.id], status);
  }

  private priceChanges(): Record<string, PriceChange> {
    try { return JSON.parse(sessionStorage.getItem(PRICE_CHANGES) ?? '{}') as Record<string, PriceChange>; } catch { return {}; }
  }
  private savePriceChange(orderId: string, c: PriceChange): void {
    try { sessionStorage.setItem(PRICE_CHANGES, JSON.stringify({ ...this.priceChanges(), [orderId]: c })); } catch { /* хранилище недоступно */ }
  }

  /* ---------- Личный кабинет пока не подключён в HTTP-клиенте ---------- */

  private noCabinet<T>(): Observable<T> {
    return throwError(() => ({ code: 'not_found', message: 'Личный кабинет пока недоступен. Покупка доступна без входа.' } satisfies ApiError));
  }
  requestLoginCode(): Observable<LoginCodeRequest> { return this.noCabinet(); }
  verifyLoginCode(): Observable<CustomerSession> { return this.noCabinet(); }
  customerLogout(): Observable<void> { return of(undefined); }
  getProfile(): Observable<CustomerProfile> { return this.noCabinet(); }
  updateProfile(): Observable<CustomerProfile> { return this.noCabinet(); }
  deleteAccount(): Observable<void> { return this.noCabinet(); }
  myOrders(): Observable<OrderView[]> { return this.noCabinet(); }

  /* ---------- Администратор ---------- */

  adminLogin(login: string, password: string, newPassword?: string) {
    const body = { username: login, password, ...(newPassword !== undefined && { new_password: newPassword }) };
    return defer(() => this.send<WSession>('POST', '/admin/sessions', body, { key: uuidv4() })).pipe(
      switchMap((s) =>
        this.get<WProfile>('/admin/me', undefined, s.access_token).pipe(
          map((p) => ({ token: s.access_token, csrf: s.csrf_token, profile: p, name: p.employee.display_name || p.employee.username })),
        ),
      ),
    );
  }

  adminLogout(token: string): Observable<void> {
    return this.send<void>('DELETE', '/admin/sessions/current', undefined, { token }).pipe(catchError(() => of(undefined)));
  }

  adminBanyas(token: string, offset: number): Observable<{ items: AdminBanya[]; hasNext: boolean }> {
    const limit = ADMIN_BANYA_PAGE_SIZE + 1;
    return this.get<WList<WManagedBath>>('/admin/baths', { limit, offset }, token).pipe(map(({ items }) => ({
      items: items.slice(0, ADMIN_BANYA_PAGE_SIZE).map(toAdminBanya),
      hasNext: items.length >= limit && offset + ADMIN_BANYA_PAGE_SIZE <= 10000,
    })));
  }

  adminBanya(token: string, id: string): Observable<AdminBanya> {
    return this.get<WManagedBath>(`/admin/baths/${encodeURIComponent(id)}`, undefined, token).pipe(map(toAdminBanya));
  }

  adminCreateBanya(token: string, fields: AdminBanyaFields, key: string): Observable<AdminBanya> {
    return this.saveBanya('POST', '/admin/baths', token, fields, key);
  }

  adminUpdateBanya(token: string, id: string, version: number, fields: Partial<AdminBanyaFields>, key: string): Observable<AdminBanya> {
    return this.saveBanya('PATCH', `/admin/baths/${encodeURIComponent(id)}`, token, { ...fields, version }, key);
  }

  private saveBanya(
    method: 'POST' | 'PATCH',
    path: string,
    token: string,
    body: unknown,
    key: string,
  ): Observable<AdminBanya> {
    return this.send<WManagedBath>(method, path, body, { token, key }).pipe(
      timeout({
        first: 15_000,
        with: () => throwError(() => ({ code: 'network', message: 'Сервер не подтвердил сохранение.' }) satisfies ApiError),
      }),
      tap(() => this.clearCache()),
      map(toAdminBanya),
    );
  }

  adminOrders(token: string, filter: AdminOrderFilter): Observable<AdminOrdersResult> {
    const params = {
      limit: ADMIN_ORDER_PAGE_SIZE + 1,
      offset: filter.offset,
      bath_id: filter.banyaId ? Number(filter.banyaId) : undefined,
      department_id: filter.departmentId,
      from: filter.from ? ekbIso(filter.from, 0) : undefined,
      until: filter.to ? ekbIso(addDays(filter.to, 1), 0) : undefined,
    };
    const orders =
      (filter.advanced && Object.values(filter.advanced).some((value) => value != null && value !== '')) || filter.phone || filter.orderId
        ? this.send<WList<WOrder>>(
            'POST',
            '/admin/orders/search',
            { ...params, ...filter.advanced, order_id: filter.orderId, phone: filter.phone },
            { token, key: uuidv4() },
          )
        : this.get<WList<WOrder>>('/admin/orders', params, token);
    return orders.pipe(
      map((r) => ({
        // List rows are summaries, including when an older server still returns private fields.
        items: r.items.slice(0, ADMIN_ORDER_PAGE_SIZE).map((o) =>
          this.view({ ...o, buyer: {}, ticket_url: undefined }, adminStatus(o))),
        hasNext: r.items.length > ADMIN_ORDER_PAGE_SIZE && filter.offset + ADMIN_ORDER_PAGE_SIZE <= 10000,
      })),
    );
  }

  adminOrder(token: string, orderId: string): Observable<OrderView> {
    const id = encodeURIComponent(orderId);
    type History = {
      next_before?: string;
      next_before_id?: string;
      items: WHistoryEntry[];
      payment_history_unavailable?: true;
      unavailable?: true;
    };
    return forkJoin({
      // Capture the server clock when the order arrives, even if history is slow.
      o: this.get<WOrder>(`/admin/orders/${id}`, undefined, token).pipe(
        map((o) => ({
          ...this.view(o, adminStatus(o)),
          staffActorId: o.staff_actor_id,
          handoffShiftId: o.handoff_shift_id,
          shiftNumber: o.shift_number,
          handoffShiftNumber: o.handoff_shift_number,
          shiftId: o.shift_id,
          testTender: o.test_tender,
        })),
      ),
      h: this.get<History>(`/admin/orders/${id}/history`, { limit: 100 }, token).pipe(
        catchError(() => of<History>({ items: [], unavailable: true })),
      ),
    }).pipe(
      map(({ o, h }) => ({
        ...o,
        enteredSeats: usedPasses(h.items),
        hasMoveAdjustment: h.items.some(item => !!item.details?.difference_kopecks),
        historyCursor:
          h.next_before && h.next_before_id ? { before: h.next_before, before_id: h.next_before_id } : undefined,
        history: [...h.items]
          .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
          .map((event) => ({
            noteId: event.details?.note_id,
            replaces: event.details?.replaces,
            content: event.details?.text,
            id: event.id,
            at: event.created_at,
            text: historyText(event),
            actorId: event.actor_id,
            actorName: event.actor_name || event.actor_display_name,
          })),
        historyUnavailable: h.unavailable ? 'all' : h.payment_history_unavailable ? 'payment' : undefined,
      })),
    );
  }

  override adminHistoryAuthors(token: string, actorIds: string[]): Observable<Record<string, string>> {
    if (!actorIds.length) return of({});
    const ids = [...new Set(actorIds)];
    return this.get<WProfile>('/admin/me', undefined, token).pipe(
      timeout(3000),
      switchMap(({ employee: me }) => from(ids).pipe(
        mergeMap((id) => {
          if (id === me.id) return of(me);
          if (me.role !== 'owner') return of(undefined);
          return this.get<WEmployee>(`/admin/employees/${encodeURIComponent(id)}`, undefined, token).pipe(
            timeout(3000),
            catchError(() => of(undefined)),
          );
        }, 4),
        toArray(),
        map((employees) => Object.fromEntries(employees.flatMap((e) => e?.display_name ? [[e.id, e.display_name]] : []))),
      )),
      catchError(() => of({})),
    );
  }

  adminOccupancy(
    token: string,
    departmentId: string,
    date: string,
    offset: number,
    resource?: string,
    until?: string,
  ): Observable<{ items: AdminOccupancyItem[]; hasNext: boolean }> {
    return this.get<WList<AdminOccupancyItem>>(
      `/admin/departments/${encodeURIComponent(departmentId)}/occupancy`,
      {
        resource_id: resource,
        from: ekbIso(date, 0),
        until: ekbIso(addDays(until || date, 1), 0),
        limit: ADMIN_ORDER_PAGE_SIZE + 1,
        offset,
      },
      token,
    ).pipe(
      map((r) => ({
        items: r.items.slice(0, ADMIN_ORDER_PAGE_SIZE),
        hasNext: r.items.length > ADMIN_ORDER_PAGE_SIZE && offset + ADMIN_ORDER_PAGE_SIZE <= 10000,
      })),
    );
  }

  createStaffBooking(token: string, selection: Selection, guests: Guests, buyer: Buyer, channel: StaffBookingChannel, amount: number, key: string): Observable<OrderView> {
    return this.toWireSelection(selection, guests).pipe(
      shareReplay({ bufferSize: 1, refCount: false }),
    ).pipe(
      switchMap((s) => this.staffBookingRequest('/admin/orders/staff-bookings', {
        selection: s, buyer, channel, expected_amount_kopecks: amount,
      }, token, key)),
    );
  }

  override previewMove(token: string, order: OrderView, selection: Selection) {
    return this.toWireSelection(selection, order.guests).pipe(
      switchMap(({ resource_ids, starts_at, ends_at }) =>
        this.send<import('./contract').MovePreview>(
          'POST',
          '/admin/orders/' + encodeURIComponent(order.id) + '/reschedule-preview',
          { version: order.version, resource_ids, starts_at, ends_at },
          { token, key: uuidv4() },
        ),
      ),
    );
  }
  rescheduleStaffBooking(token: string, order: OrderView, selection: Selection, reason: string, amount: number, key: string, settlement?: import('./contract').StaffBookingMove['placement']['settlement']): Observable<OrderView> {
    return this.toWireSelection(selection, order.guests).pipe(
      shareReplay({ bufferSize: 1, refCount: false }),
    ).pipe(
      switchMap(({ resource_ids, starts_at, ends_at }) => this.staffBookingRequest(`/admin/orders/${encodeURIComponent(order.id)}/reschedule`, {
        version: order.version, reason, placement: { resource_ids, starts_at, ends_at, expected_amount_kopecks: amount, ...(settlement ? { settlement } : {}) },
      }, token, key)),
    );
  }

  cancelStaffBooking(token: string, order: OrderView, reason: string, key: string): Observable<OrderView> {
    return this.staffBookingRequest(`/admin/orders/${encodeURIComponent(order.id)}/cancel`, {
      version: order.version, reason,
    }, token, key);
  }

  private staffBookingRequest(path: string, body: unknown, token: string, key: string): Observable<OrderView> {
    return this.send<WOrder>('POST', path, body, { token, key }).pipe(
      timeout({
        first: STAFF_BOOKING_WAIT_MS,
        with: () => throwError(() => ({ code: 'network', message: 'Сервер не подтвердил результат операции.' } satisfies ApiError)),
      }),
      map((o) => this.view(o, adminStatus(o))),
    );
  }

  private adminConfig(token: string, departmentId: string, kind: 'schedules' | 'tariffs'): Observable<WConfig> {
    return this.get<WConfig>(`/admin/${kind}/${encodeURIComponent(departmentId)}`, undefined, token);
  }

  adminWeekSchedule(token: string, departmentId: string, weekStart: string): Observable<{ days: WeekScheduleDay[]; exceptions: ScheduleException[] }> {
    return this.adminConfig(token, departmentId, 'schedules').pipe(map((cfg) => {
      const { week, exceptions } = cfg.schedule;
      const days: WeekScheduleDay[] = Array.from({ length: 7 }, (_, i) => {
        const date = addDays(weekStart, i);
        const template = week[String(weekday(date))] ?? [];
        const actual = exceptions[date];
        const actualKeys = new Set((actual ?? template).map(slotKey));
        const sessions = template.map((s) => ({ id: slotKey(s), start: s.start, end: s.end, cancelled: actual ? !actualKeys.has(slotKey(s)) : undefined }));
        for (const s of actual ?? []) if (!template.some((t) => slotKey(t) === slotKey(s))) sessions.push({ id: slotKey(s), start: s.start, end: s.end, cancelled: undefined });
        sessions.sort((a, b) => a.start.localeCompare(b.start));
        const genders = new Set((actual ?? template).map((s) => s.gender));
        const dayType = genders.size === 1 ? (genders.has('male') ? 'Мужской' : genders.has('female') ? 'Женский' : undefined) : undefined;
        return { date, dayType, sessions };
      });
      const list: ScheduleException[] = Object.entries(exceptions)
        .filter(([date]) => date >= todayEkb())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, slots]) => {
          const template = week[String(weekday(date))] ?? [];
          if (!slots.length) return { date, text: 'Отделение закрыто' };
          const cancelled = template.filter((t) => !slots.some((s) => slotKey(s) === slotKey(t)));
          const added = slots.filter((s) => !template.some((t) => slotKey(t) === slotKey(s)));
          const parts = [...cancelled.map((s) => `отменён ${s.start}–${s.end}`), ...added.map((s) => `добавлен ${s.start}–${s.end}`)];
          return { date, text: parts.length ? parts.join(', ').replace(/^./, (c) => c.toUpperCase()) : 'График как обычно' };
        });
      return { days, exceptions: list };
    }));
  }

  adminCancelSession(token: string, departmentId: string, date: string, sessionId: string, idempotencyKey: string): Observable<void> {
    return this.adminConfig(token, departmentId, 'schedules').pipe(switchMap((cfg) => {
      const s = cfg.schedule;
      const base = s.exceptions[date] ?? s.week[String(weekday(date))] ?? [];
      const next = base.filter((x) => slotKey(x) !== sessionId);
      // Опубликованный график меняется целиком с проверкой версии; конфликт с заказами вернёт сервер.
      return this.send<unknown>('PUT', `/admin/schedules/${encodeURIComponent(departmentId)}`, {
        version: cfg.schedule_version,
        schedule: { ...s, exceptions: { ...s.exceptions, [date]: next } },
      }, { token, key: idempotencyKey });
    }), map(() => { this.invalidate(`cfg:${departmentId}`); }));
  }

  adminTariffs(token: string, departmentId: string): Observable<TariffRule[]> {
    return this.adminConfig(token, departmentId, 'tariffs').pipe(map((cfg) => tariffRules(cfg)));
  }

  adminSaveTariff(token: string, rule: Omit<TariffRule, 'id'>, idempotencyKey: string): Observable<TariffRule> {
    return this.adminConfig(token, rule.departmentId, 'tariffs').pipe(switchMap((cfg) => {
      const plan = planTariff(cfg, rule);
      if ('error' in plan) return throwError(() => ({ code: 'validation', message: plan.error } satisfies ApiError));
      return this.send<unknown>('PUT', `/admin/tariffs/${encodeURIComponent(rule.departmentId)}`, {
        version: cfg.tariff_version, tariffs: { rules: plan.rules },
      }, { token, key: idempotencyKey }).pipe(map((): TariffRule => {
        this.invalidate(`cfg:${rule.departmentId}`);
        return { ...rule, id: plan.highlight };
      }));
    }));
  }

  adminSeatStates(token: string, departmentId: string, date: string, sessionId: string): Observable<{ scheme: { version: string; zones: { name: string; seats: AdminSeatState[] }[] } }> {
    return this.getSessionAvailability(departmentId, date, sessionId).pipe(map((a) => ({
      scheme: {
        version: a.scheme.version,
        zones: a.scheme.zones.map((z) => ({
          name: z.name,
          seats: z.seats.map((label): AdminSeatState => {
            const st = a.seats[label];
            return { label, state: st === 'free' || st === 'counter' ? 'free' : st === 'blocked' ? 'blocked' : 'sold' };
          }),
        })),
      },
    })));
  }

  adminSetBlock(token: string, departmentId: string, _date: string, sessionId: string, seats: string[], reason: string, idempotencyKey: string): Observable<void> {
    const [starts_at, ends_at] = sessionId.split('|');
    return this.layout(departmentId).pipe(
      map((layout) => seats.map((label) => layout.resources.find((r) => r.label === label && r.active !== false)?.id)),
      switchMap((ids) => {
        if (!ids.length || ids.some((id) => !id)) throw { code: 'conflict', message: 'Схема зала изменилась. Выберите места заново.' } satisfies ApiError;
        return this.send<WBlock>('POST', '/admin/resource-blocks', {
          department_id: departmentId, resource_ids: ids, starts_at, ends_at, reason: reason || 'Закрыто администратором',
        }, { token, key: idempotencyKey });
      }),
      map(() => undefined),
    );
  }

  private matchingBlocks(token: string, departmentId: string, sessionId: string, seats: string[]) {
    const [from, until] = sessionId.split('|');
    const page = (offset: number): Observable<WBlock[]> =>
      this.get<WList<WBlock>>('/admin/resource-blocks', { department_id: departmentId, active: true, from, until, limit: 100, offset }, token).pipe(
        switchMap(({ items, limit }) => items.length < limit ? of(items) : page(offset + limit).pipe(map((rest) => [...items, ...rest]))),
      );
    return forkJoin({ layout: this.layout(departmentId), blocks: page(0) }).pipe(map(({ layout, blocks }) => {
      const labels = new Map(layout.resources.map((r) => [r.id, r.label]));
      const selected = new Set(seats);
      return blocks.flatMap((block) => {
        const resourceIds = block.resource_ids.filter((id) => selected.has(labels.get(id) ?? ''));
        const startsAt = Date.parse(from) >= Date.parse(block.starts_at) ? from : block.starts_at;
        const endsAt = Date.parse(until) <= Date.parse(block.ends_at) ? until : block.ends_at;
        return block.active && resourceIds.length && Date.parse(startsAt) < Date.parse(endsAt)
          ? [{ block, labels, resourceIds, startsAt, endsAt }] : [];
      });
    }));
  }

  adminBlocksFor(token: string, departmentId: string, _date: string, sessionId: string, seats: string[]): Observable<AdminBlock[]> {
    return this.matchingBlocks(token, departmentId, sessionId, seats).pipe(map((hits) => hits.map(({ block, labels }) => ({
      id: block.id, version: block.version, seats: sortSeats(block.resource_ids.map((id) => labels.get(id) ?? id)),
      startsAt: block.starts_at, endsAt: block.ends_at, reason: block.reason,
    }))));
  }

  adminPlanRelease(token: string, departmentId: string, _date: string, sessionId: string, seats: string[]): Observable<BlockRelease[]> {
    return this.matchingBlocks(token, departmentId, sessionId, seats).pipe(map((hits) => hits.map(({ block, labels, resourceIds, startsAt, endsAt }) => ({
      blockId: block.id, version: block.version, resourceIds, seats: sortSeats(resourceIds.map((id) => labels.get(id) ?? id)),
      startsAt, endsAt, key: uuidv4(),
    }))));
  }

  adminRelease(token: string, plan: BlockRelease[]): Observable<ReleaseOutcome> {
    if (!plan.length) return of({ released: [], failed: [] });
    return forkJoin(plan.map((request) => {
      const body: WBlockReleaseRequest = {
        version: request.version, resource_ids: request.resourceIds, starts_at: request.startsAt, ends_at: request.endsAt,
      };
      return this.send<WBlockRelease>('POST', `/admin/resource-blocks/${encodeURIComponent(request.blockId)}/release`, body, { token, key: request.key }).pipe(
        map(() => ({ request, error: null })),
        catchError((error: ApiError) => of({ request, error })),
      );
    })).pipe(map((results) => ({
      released: results.filter(({ error }) => !error).map(({ request }) => request),
      failed: results.flatMap(({ request, error }) => error ? [{ request, error }] : []),
    })));
  }

  adminRemoveBlock(token: string, block: AdminBlock): Observable<void> {
    return this.send<WBlock>('DELETE', `/admin/resource-blocks/${encodeURIComponent(block.id)}?version=${block.version}`, undefined, { token }).pipe(map(() => undefined));
  }
}

/* ---------- Преобразования ---------- */

function toBanya(b: WBath): Banya {
  return { id: String(b.id), name: b.name, contacts:b.contacts??[],address: b.address, shortAddress: b.address.replace(/^[^,]*Екатеринбург,\s*/, ''), description: b.description };
}

function toAdminBanya(b: WManagedBath): AdminBanya {
  return {
    id: String(b.id), name: b.name, contacts:b.contacts??[],address: b.address, description: b.description,
    active: b.active, version: b.version, syncStatus: b.sync_status,
  };
}

function toDepartment(d: WDepartment, cfg?: WConfig, layout?: WLayout): Department {
  const today = todayEkb();
  const rules = (cfg?.tariffs.rules ?? []).filter((r) => activeOn(r, today));
  const prices = rules.map((r) => (d.mode === 'sauna' ? r.hourly_kopecks : r.adult_kopecks)).filter((p) => p > 0);
  const genders = new Set(Object.values(cfg?.schedule.week ?? {}).flat().map((s) => s.gender));
  return {
    id: d.id,
    banyaId: String(d.bath_id),
    name: d.name,
    mode: d.mode,
    description: d.description,
    tags: [], minDuration:cfg?.min_duration_minutes,hours:cfg?scheduleRows(cfg).map(r=>r.days+' '+r.value):[],
    pause:cfg&&cfg.online_sales_enabled===false?'Продажи приостановлены '+(cfg.sales_paused_until?'до '+dateTimeEkb(cfg.sales_paused_until):'')+' '+cfg.sales_pause_reason:undefined,
    gender: genders.size === 1 && genders.has('male') ? 'male' : genders.size === 1 && genders.has('female') ? 'female' : undefined,
    priceFrom: prices.length ? Math.min(...prices) : undefined,
    baseGuests: d.mode === 'sauna' ? cfg?.base_guests ?? null : undefined,
    maxGuests: cfg?.max_guests,
    advanceDays: cfg?.advance_days,
    ageConfig: cfg && {child_from_age:cfg.child_from_age, full_from_age:cfg.full_from_age, max_minors_per_adult:cfg.max_minors_per_adult, age_schedule:cfg.age_schedule},
    maxOrderSeats: cfg?.max_order_seats,
    saunaExtraFromAge: d.mode === 'sauna' ? cfg?.sauna_extra_from_age ?? 13 : undefined,
    webHoldMinutes: cfg?.web_hold_minutes,
    layoutPublishAt: cfg?.layout_publish_at,
    rules: [],
    seatsTotal: layout ? layout.resources.filter((r) => r.active !== false).length : undefined,
  };
}

function scheduleRows(cfg: WConfig): { days: string; value: string }[] {
  const text = (wd: number) => {
    const slots = cfg.schedule.week[String(wd)] ?? [];
    return slots.length ? slots.map((s) => `${s.start}–${s.end}`).join(', ') : 'Выходной';
  };
  const rows: { from: number; to: number; value: string }[] = [];
  WEEK_ORDER.forEach((wd, i) => {
    const v = text(wd);
    const last = rows[rows.length - 1];
    if (last && last.value === v && last.to === i - 1) last.to = i;
    else rows.push({ from: i, to: i, value: v });
  });
  const label = (i: number) => WD_SHORT[WEEK_ORDER[i]];
  return rows.map((r) => ({ days: r.from === r.to ? label(r.from) : `${label(r.from)}–${label(r.to)}`, value: r.value }));
}

function tariffRows(cfg: WConfig): TariffLine[] {
  const today = todayEkb();
  const rules = cfg.tariffs.rules.filter((r) => activeOn(r, today));
  const cell = (f: PriceField, dt: WDayType, filter: (r: WTariff) => boolean) => {
    const list = rules.filter((r) => r.day_types.includes(dt) && filter(r)).sort((a, b) => a.start_minute - b.start_minute);
    if (!list.length) return '—';
    const uniq = new Set(list.map((r) => r[f]));
    if (uniq.size === 1) return formatMoney(list[0][f]);
    return list.map((r) => `${formatMoney(r[f])} ${windowText(r)}`.trim()).join(' · ');
  };
  const rows: TariffLine[] = [];
  if (cfg.mode === 'sauna') {
    for (const f of fieldsFor('sauna')) {
      if (!rules.some((r) => r[f] > 0)) continue;
      rows.push({ label: fieldLabel(f, cfg.base_guests), weekday: cell(f, 'weekday', () => true), weekend: cell(f, 'weekend', () => true) });
    }
    return rows;
  }
  const durations = [...new Set(rules.map((r) => r.duration_minutes))].sort((a, b) => a - b);
  for (const f of fieldsFor('session')) {
    for (const dur of durations) {
      const filter = (r: WTariff) => r.duration_minutes === dur;
      const label = durations.length > 1 && dur ? `${fieldLabel(f, 0)} · ${durationText(dur)}` : fieldLabel(f, 0);
      rows.push({ label, weekday: cell(f, 'weekday', filter), weekend: cell(f, 'weekend', filter) });
    }
  }
  return rows;
}

function toQuote(q: WQuote): Quote {
  return {
    benefits: q.benefits, benefit_seats: q.benefit_seats,
    extra_from_age: q.extra_from_age, base_guests: q.base_guests,
    overtime_minutes: q.overtime_minutes, overtime_kopecks: q.overtime_kopecks,
    admission_groups:q.admission_groups, age_policy:q.age_policy, deposit_kopecks:q.deposit_kopecks,
    resourceLabels:q.resources.map(r=>r.label),
    lines: q.lines.map((l) => ({
      label: l.count > 1 ? `${l.description} × ${l.count}` : l.description,
      amount: q.mode==='info'?l.rate_kopecks*l.count:l.denominator ? Math.round(l.numerator / l.denominator) : l.rate_kopecks * l.count,
    })),
    total: q.amount_kopecks,
    currency: q.currency,
    tariffName: '',
  };
}

function visitDetails(q: WQuote): Pick<OrderView, 'banya' | 'department'> {
  const id = String(q.bath_id);
  const address = q.bath_address ?? '';
  return {
    banya: { id, name: q.bath_name || `Баня №${id}`, address, shortAddress: address, description: '' },
    department: { id: q.department_id, banyaId: id, name: q.department_name, mode: q.mode==='info'?'info':q.mode === 'sauna' ? 'sauna' : 'session', description: '', tags: [], rules: [] },
  };
}

function toSelection(q: WQuote): Selection {
  const s = ekb(q.starts_at), e = ekb(q.ends_at);
  const base = { banyaId: String(q.bath_id), departmentId: q.department_id, date: s.date, start: s.time, end: e.time };
  if (q.mode === 'sauna') {
    const resource = q.resources[0];
    return {
      kind: 'sauna', ...base, minutes: (Date.parse(q.ends_at) - Date.parse(q.starts_at)) / 60_000,
      startsAt: q.starts_at, endsAt: q.ends_at, resourceId: resource?.id, resourceLabel: resource?.label,
    };
  }
  return { kind: 'session', ...base, sessionId: `${q.starts_at}|${q.ends_at}`, seats: sortSeats(q.resources.map((r) => r.label)) };
}

// seat_index refers to the original quote order, even after a partial refund.
function seatReturns(q: WQuote, returned: number[] = []) {
  const originalSeats = q.resources.map((r) => r.label);
  const returnedLabels = originalSeats.filter((_, i) => returned.includes(i + 1));
  return {
    originalSeats,
    returnedSeats: returned,
    returnedLabels,
    fullyReturned: (q.mode === 'info' && returned.includes(1)) ||
      (originalSeats.length > 0 && returnedLabels.length === originalSeats.length),
  };
}

function toOrderView(o: WOrder, change: PriceChange | undefined, status?: OrderStatus): OrderView {
  const visit = o.quote;
  const returns = seatReturns(visit, o.returned_seats);
  if (visit.mode==='sauna' && (o.refunded_kopecks ?? 0)>0) returns.fullyReturned=true;
  // Срок удержания пересчитываем по часам сервера: часы устройства могут спешить или отставать.
  const skew = Date.now() - Date.parse(o.server_time);
  const ticket = o.ticket_url ? decodeURIComponent(o.ticket_url.replace(/\/+$/, '').split('/').pop() ?? '') : undefined;
  return {
    id: o.id,
    order_number: o.order_number,
    version: o.version,
    bookingSource: o.booking_source,
    closureReason: o.closure_reason,
    closureDue: o.closure_due_kopecks,
    serverTime: o.server_time,
    visitDeadline: new Date(Date.parse(visit.ends_at) + skew).toISOString(),
    paidAmount: o.payment?.paid_kopecks,
    pendingMove: o.pending_move,
    movePaid: o.move_paid_kopecks,
    moveDeadline: o.pending_move ? new Date(Date.parse(o.pending_move.expires_at) + skew).toISOString() : undefined,
    moveRefund: o.move_refund_kopecks,
    depositPaid:o.deposit_paid_kopecks, balanceDue:o.balance_due_kopecks, balancePaidAt:o.balance_paid_at,
    balanceDeadline: o.balance_due_kopecks ? new Date(Date.parse(o.selection?.starts_at ?? visit.starts_at) + skew).toISOString() : undefined,
    linkStatus: o.payment_link_status,
    cancelledAt: o.cancellation_requested_at,
    reviewedAt: o.cancellation_reviewed_at,
    ...returns,
    refunded: o.refunded_kopecks,
    processingUntil: o.processing_until ? new Date(Date.parse(o.processing_until) + skew).toISOString() : undefined,
    holdSeconds: o.expires_at && o.held_at ? (Date.parse(o.expires_at) - Date.parse(o.held_at)) / 1000 : undefined,
    canRequest:
      !returns.fullyReturned &&
      (o.booking_source ?? 'web') === 'web' &&
      o.status === 'confirmed' &&
      !o.cancellation_requested_at &&
      Date.parse(o.quote.starts_at) > Date.parse(o.server_time),
    status: status ?? publicStatus(o.status),
    ...visitDetails(visit),
    selection: toSelection(visit),
    guests: {...fromWireGuests(visit.guests), guardianSeats:o.selection?.guardian_seats},
    buyer: { ...(o.buyer?.email ? {email: o.buyer.email} : {}), name: o.buyer?.name ?? '', phone: o.buyer?.phone ?? '' },
    quote: {...toQuote(visit), total:o.amount_kopecks},
    previousTotal: change && change.previous !== o.amount_kopecks ? change.previous : undefined,
    newTotalConfirmed: change?.confirmed,
    holdExpiresAt: o.expires_at ? new Date(Date.parse(o.expires_at) + skew).toISOString() : undefined,
    serverHoldExpiresAt: o.expires_at,
    paidAt: o.booking_source === 'phone' || o.booking_source === 'front_desk' ? undefined : o.confirmed_at,
    paymentStatus: o.payment?.status,
    paymentAttemptsUnavailable: o.payment?.attempts_unavailable,
    createdAt: o.created_at,
    ticketToken: o.status === 'confirmed' && !returns.fullyReturned ? ticket || undefined : undefined,
    history: [],
  };
}

function publicStatus(s: WOrder['status']): OrderStatus { return s; }

function paymentResult(order: OrderView, attempt?: WAttempt): PaymentCheck['result'] {
  if (attempt?.status === 'pending') return 'pending';
  if (!order.pendingMove && (attempt?.status === 'rejected' || (!attempt && order.paymentStatus === 'rejected'))) return 'rejected';
  if (order.status === 'confirmed') {
    if (owesBalance(order)) {
      if (attempt?.part === 'balance' && attempt.status === 'accepted') return 'pending';
      if (
        order.paymentStatus === 'pending' ||
        order.paymentStatus === 'unavailable' ||
        order.paymentAttemptsUnavailable
      )
        return 'pending';
      if (attempt?.part === 'balance' && attempt.status === 'declined') return 'declined';
    }
    return 'confirmed';
  }
  if (order.status === 'expired' || order.status === 'released') return order.status;
  if (order.status === 'draft') return 'released';
  if (order.paymentAttemptsUnavailable || ['pending', 'accepted', 'unavailable'].includes(order.paymentStatus || ''))
    return 'pending';
  if (attempt?.status === 'accepted') return 'pending';
  if (order.holdExpiresAt && Date.parse(order.holdExpiresAt) <= Date.now()) return 'expired';
  if (attempt?.status === 'declined') return 'declined';
  return 'unknown';
}

function adminStatus(o: WOrder): OrderStatus {
  if (o.status === 'held' && o.payment?.status === 'declined') return 'declined';
  if (o.status === 'held' && o.payment?.status === 'pending') return 'pending';
  return publicStatus(o.status);
}

function usedPasses(history: WHistoryEntry[]) {
  // The history API returns newest first. An exit still counts as a used pass.
  const used = new Set<number>();
  for (const { action, details } of [...history].reverse()) {
    if (action === 'visit.enter' || action === 'visit.exit') used.add(details?.seat_index ?? 0);
    if (action === 'visit.undo_enter' && details?.correction) used.delete(details.correction.seat_index);
    if (action === 'visit.undo_exit' && details?.correction) used.add(details.correction.seat_index);
  }
  return [...used];
}

export function historyText(h: WHistoryEntry): string {
  if (h.action === 'order.facility_cancelled') {
    const seats = h.details?.seat_indices;
    return ['Отмена по инициативе бани', seats?.length ? 'места ' + seats.join(', ') : '',
      h.details?.refund_kopecks != null ? formatMoney(h.details.refund_kopecks) : ''].filter(Boolean).join(' · ');
  }
  if (h.action === 'order.closure_contact')
    return 'Связь по отмене посещения' + (h.details?.contact ? ' · ' + contactResults[h.details.contact] : '');
  if (h.action === 'order.tender_corrected') {
    const tender = { cash: 'наличные', card: 'карта', web: 'онлайн' };
    const { previous_tender, test_tender, reason } = h.details ?? {};
    const change = previous_tender && test_tender && tender[previous_tender] + ' → ' + tender[test_tender];
    return ['Исправлен способ расчёта', change, reason].filter(Boolean).join(' · ');
  }
  if (h.action === 'order.recovered') {
    // В записях до API 1.31 не было поля action.
    switch (h.details?.action || 'expire_hold') {
      case 'expire_hold': return 'Завершено просроченное удержание';
      case 'release_stale': return 'Освобождены лишние места';
      case 'retry_refund_check': return 'Запрошена повторная сверка возврата';
      default: return 'Выполнено исправление по заказу';
    }
  }
  if (h.action === 'visit.enter' && h.details?.age_checks) return 'Зарегистрирован вход · Возраст детей проверен по документам · ' + h.details.age_checks;
  if (h.action === 'order.test_refund') return [
    'Тестовый возврат',
    h.details?.refund_kopecks != null ? formatMoney(h.details.refund_kopecks) : '',
    h.details?.withheld_kopecks ? 'Удержано ' + formatMoney(h.details.withheld_kopecks) : '',
    refundReason(h.details?.reason), h.details?.comment,
  ].filter(Boolean).join(' · ');
  if(h.action==='order.note')return (h.details?.replaces?'Исправление комментария':'Комментарий')+' · '+(h.details?.text||'Текст удалён по сроку хранения');
  const known: Record<string, string> = {
    'order.link_created':'Создана ссылка на оплату','order.link_claimed':'Ссылка открыта покупателем','order.link_revoked':'Ссылка отозвана',
    'order.cashier_confirmed':'Кассовая продажа подтверждена',
    'order.cashier_held': 'Создан кассовый резерв',
    'order.cashier_released': 'Кассир освободил резерв',
    'order.cashier_offered': 'Предложена передача резерва',
    'order.cashier_withdrawn': 'Передача резерва отозвана',
    'order.cashier_accepted': 'Кассир принял резерв',
    'order.cancellation_requested':'Покупатель запросил отмену','order.cancellation_reviewed':'Заявка на отмену рассмотрена',
    'order.created': 'Создан черновик заказа',
    'order.updated': 'Черновик изменён',
    'order.test_refund': 'Тестовый возврат',
    'visit.overtime_paid': 'Зарегистрирована доплата за время',
    'visit.enter': 'Зарегистрирован вход',
    'visit.exit': 'Зарегистрирован выход',
    'visit.undo_enter': 'Отменён ошибочный вход',
    'visit.undo_exit': 'Отменён ошибочный выход',
    'ticket.reissued': 'Билет перевыпущен',
    'order.held': 'Выбор удержан до срока оплаты',
    'order.released': 'Удержание снято покупателем',
    'order.expired': 'Удержание истекло',
    'order.confirmed': 'Заказ подтверждён',
    'order.staff_held': 'Сотрудник зарезервировал сауну до оплаты',
    'order.staff_confirmed': 'Бронь подтверждена сотрудником',
    'order.staff_cancelled': 'Бронь отменена сотрудником',
    'order.move_offered': 'Запрошена доплата за перенос',
    'order.staff_rescheduled': 'Бронь перенесена сотрудником',
    'payment.created': 'Создана попытка тестовой оплаты',
    'payment.accepted': 'Тестовая оплата принята',
    'payment.declined': 'Тестовая оплата отклонена',
  };
  const label = known[h.action] ?? h.action;
  if (h.details?.correction) {
    const {seat_index, reason} = h.details.correction;
    return [label, seat_index ? 'Проход №' + seat_index : 'Вся группа', reason].filter(Boolean).join(' · ');
  }
  if (h.action === 'order.staff_rescheduled' && h.details?.from && h.details.to) {
    const placement = (at: string, labels?: string[]) =>
      [dateTimeEkb(at), labels?.join(', ')].filter(Boolean).join(' · ');
    const from = placement(h.details.from, h.details.previous_labels);
    const to = placement(h.details.to, h.details.new_labels);
    const diff = h.details.difference_kopecks;
    const adjustment = diff ? [
      diff > 0 ? 'Доплата' : 'Возврат разницы',
      formatMoney(Math.abs(diff)),
      h.details.test_tender === 'web' ? (diff > 0 ? 'онлайн' : 'на исходный онлайн-платёж') : h.details.test_tender === 'cash' ? 'наличными' : diff > 0 ? 'картой' : 'на карту',
    ].join(' ') : '';
    return [h.details.ticket_reissued ? 'Билет перенесён и перевыпущен' : label,
      from + ' → ' + to, adjustment, h.details.reason].filter(Boolean).join(' · ');
  }
  if (h.action.startsWith('order.cashier_') && h.details?.reason) return label + ' · ' + h.details.reason;
  return h.action.startsWith('order.staff_') && h.details?.reason ? `${label}. Причина: ${h.details.reason}` : label;
}

/* ---------- Админка: тарифы ---------- */

function tariffRules(cfg: WConfig): TariffRule[] {
  const res: TariffRule[] = [];
  for (const r of [...cfg.tariffs.rules].sort((a, b) => a.valid_from.localeCompare(b.valid_from) || a.start_minute - b.start_minute)) {
    for (const f of fieldsFor(cfg.mode)) {
      if (f === 'child_kopecks' && !r.child_kopecks && !r.adult_kopecks) continue;
      if (f === 'extra_hourly_kopecks' && !r.extra_hourly_kopecks && !r.hourly_kopecks) continue;
      res.push({
        id: `${r.id}|${f}`,
        departmentId: cfg.id,
        condition: conditionOf(r, f, cfg.mode, cfg.base_guests),
        days: daysText(r.day_types),
        time: windowText(r) || 'Весь день',
        from: r.valid_from,
        to: r.valid_until >= OPEN_END ? undefined : addDays(r.valid_until, -1),
        price: r[f],
        unit: cfg.mode === 'sauna' ? 'час' : 'место',
      });
    }
  }
  return res;
}

/**
 * Новое правило по образцу действующих: разрезает пересекающиеся правила той же области
 * (длительность и время суток) по периоду и дням, в новых кусках меняет одну цену.
 */
function planTariff(cfg: WConfig, input: Omit<TariffRule, 'id'>): { rules: WTariff[]; highlight: string } | { error: string } {
  const days = DAY_SETS[input.days];
  if (!days) return { error: 'Выберите дни действия правила.' };
  const from = input.from;
  const until = input.to ? addDays(input.to, 1) : OPEN_END;
  if (until <= from) return { error: 'Дата окончания раньше даты начала.' };
  if (from <= todayEkb()) return { error: 'Новое правило можно начать не раньше завтрашнего дня.' };

  let field: PriceField | null = null;
  let scope: WTariff | null = null;
  for (const r of cfg.tariffs.rules) for (const f of fieldsFor(cfg.mode)) {
    if (!field && conditionOf(r, f, cfg.mode, cfg.base_guests) === input.condition) { field = f; scope = r; }
  }
  if (!field || !scope) return { error: 'Условие не найдено в действующих правилах.' };
  const f = field, sc = scope;
  const sameScope = (r: WTariff) => r.duration_minutes === sc.duration_minutes && r.start_minute === sc.start_minute && r.end_minute === sc.end_minute;

  const out: WTariff[] = [];
  let highlight = '';
  let touched = 0;
  const nid = () => `rule-${uuidv4().slice(0, 8)}`;
  for (const r of cfg.tariffs.rules) {
    const inter = r.day_types.filter((d) => days.includes(d));
    const overlaps = sameScope(r) && inter.length > 0 && r.valid_from < until && from < r.valid_until;
    if (!overlaps) { out.push(r); continue; }
    touched++;
    const rest = r.day_types.filter((d) => !days.includes(d));
    if (rest.length) out.push({ ...r, day_types: rest });
    if (r.valid_from < from) out.push({ ...r, id: rest.length ? nid() : r.id, day_types: inter, valid_until: from });
    if (until < r.valid_until) out.push({ ...r, id: nid(), day_types: inter, valid_from: until });
    const piece: WTariff = { ...r, id: nid(), day_types: inter, valid_from: r.valid_from > from ? r.valid_from : from, valid_until: r.valid_until < until ? r.valid_until : until, [f]: input.price };
    out.push(piece);
    if (!highlight) highlight = `${piece.id}|${f}`;
  }
  if (!touched) return { error: 'В выбранный период и дни нет действующего правила с этим условием — его нечем заменить.' };
  if (out.length > 200) return { error: 'Слишком много правил у отделения (максимум 200).' };
  return { rules: out, highlight };
}
