import { Observable, of, throwError } from 'rxjs';
import {
  AdminBanya, AdminBanyaFields, AdminBlock, AdminOccupancyItem, AdminOrderFilter, AdminOrdersResult, AdminSeatState, Banya, BlockRelease, Buyer, CustomerProfile, CustomerSession, DateAvailability, Department,
  DepartmentDetails, Guests, HoldResult, LoginCodeRequest, OrderView, PaymentCheck, ProfilePatch, Quote, ReleaseOutcome, SaunaDay, ScheduleException, Selection, SessionAvailability, SessionSlot,
  StaffBookingChannel, TariffRule, TestPaymentOutcome, WeekScheduleDay,
} from '../models';

/**
 * Единая точка обмена с сервером. Компоненты знают только этот контракт.
 *
 * Реализации: HttpBookingApi — бекенд MVP (api/openapi.yaml), DemoBookingApi — данные в памяти браузера.
 * Выбор — environment.api (см. src/environments).
 *
 * Ошибки приходят как ApiError (см. models.ts) через throwError.
 */
export abstract class BookingApi {
  getClosures(bathId: string, departmentId?: string): Observable<import('./contract').ClosurePublic[]> {
    return of([]);
  }
  shareGuestPass(orderId: string, seatIndex: number, orderToken: string): Observable<string> {
    return throwError(() => new Error('В деморежиме нет гостевых пропусков.'));
  }
  readGuestPass(guestToken: string): Observable<import('./wire').GuestPass> {
    return throwError(() => new Error('В деморежиме нет гостевых пропусков.'));
  }
  checkoutOrder(id: string, token: string) { return this.getOrder(id, token); }
  resumeDraft(): Observable<OrderView | null> { return of(null); }
  claim(id: string, secret: string, key: string): Observable<string> {
    return throwError(() => new Error('В деморежиме нет ссылок на оплату.'));
  }
  reissueTicket(id: string, token: string, version: number, key: string): Observable<OrderView> {
    return throwError(() => new Error('В деморежиме нет перевыпуска билетов.'));
  }
  requestCancellation(id: string, token: string, version: number, key: string): Observable<OrderView> {
    return throwError(() => new Error('В деморежиме нет заявок на отмену.'));
  }
  previewMove(token: string, order: OrderView, selection: Selection): Observable<import('./contract').MovePreview> {
    return throwError(() => new Error('Для проверки переноса требуется подключение к API.'));
  }
  clearCache(): void {}
  /** true — данные демонстрационные, не с сервера. */
  abstract readonly isDemo: boolean;
  /** Для выбранного клиента API реализован личный кабинет покупателя. */
  abstract readonly supportsCabinet: boolean;
  /** Ссылка на PDF-билет, если сервер его формирует. */
  abstract ticketPdfUrl(ticketToken: string): string | null;

  // Каталог
  abstract getBanyas(): Observable<Banya[]>;
  abstract getBanya(banyaId: string): Observable<{ banya: Banya; departments: Department[] }>;
  abstract getDepartment(banyaId: string, departmentId: string): Observable<DepartmentDetails>;

  // Доступность
  /**
   * Календарь продаж. Без from/to — первая порция: горизонт из правил отделения для сеансов, до 31 дня для сауны.
   * Доступность даты определяет сервер (status), клиент своё правило не вводит. Один запрос — не больше 31 дня.
   */
  abstract getSaleDates(departmentId: string, from?: string, to?: string, durationMinutes?: number): Observable<DateAvailability[]>;
  abstract getSessions(departmentId: string, date: string): Observable<SessionSlot[]>;
  abstract getSessionAvailability(departmentId: string, date: string, sessionId: string, staff?: boolean): Observable<SessionAvailability>;
  /** Интервалы сауны для выбранной длительности (минуты); без неё — минимальная длительность отделения. */
  abstract getSaunaDay(departmentId: string, date: string, durationMinutes?: number, staff?: boolean): Observable<SaunaDay>;

  // Расчёт, удержание, оплата
  abstract quote(selection: Selection, guests: Guests): Observable<Quote>;
  /** Переход к оплате: сервер проверяет весь выбор и удерживает его до expires_at («всё или ничего»). */
  /** customerToken — если покупатель вошёл в кабинет, заказ привязывается к нему. */
  abstract createHold(selection: Selection, guests: Guests, buyer: Buyer, expectedTotal: number, idempotencyKey: string, customerToken?: string): Observable<HoldResult>;
  abstract getOrder(orderId: string, accessToken: string): Observable<OrderView>;
  /** Явный возврат к выбору: снимает всё неоплаченное удержание. */
  abstract releaseHold(orderId: string, accessToken: string, idempotencyKey: string): Observable<void>;
  abstract confirmNewTotal(orderId: string, accessToken: string): Observable<OrderView>;
  /**
   * Создать попытку оплаты. Состояние попытки и ссылку банка возвращает checkPayment.
   * При потере ответа повторяем исходный запрос с сохранённым ключом.
   */
  abstract payTest(orderId: string, accessToken: string, outcome: TestPaymentOutcome, idempotencyKey: string, part?: import('./extended').PaymentPart, moveHash?: string): Observable<OrderView>;
  hasPaymentInProgress(_orderId: string): boolean { return false; }
  /** Уточнить итог по сохранённой попытке оплаты и состоянию заказа. */
  abstract checkPayment(orderId: string, accessToken: string): Observable<PaymentCheck>;
  abstract getTicket(ticketToken: string): Observable<OrderView>;

  // Личный кабинет покупателя (вход по телефону и одноразовому коду)
  abstract requestLoginCode(phone: string): Observable<LoginCodeRequest>;
  abstract verifyLoginCode(phone: string, code: string): Observable<CustomerSession>;
  abstract customerLogout(token: string): Observable<void>;
  abstract getProfile(token: string): Observable<CustomerProfile>;
  abstract updateProfile(token: string, patch: ProfilePatch, idempotencyKey: string): Observable<CustomerProfile>;
  abstract deleteAccount(token: string): Observable<void>;
  /** Оплаченные заказы покупателя (по аккаунту и подтверждённому номеру телефона). */
  abstract myOrders(token: string): Observable<OrderView[]>;

  // Администратор
  abstract adminLogin(login: string, password: string, newPassword?: string): Observable<{ token: string; name: string; csrf?: string }>;
  abstract adminLogout(token: string): Observable<void>;
  abstract adminBanyas(token: string, offset: number): Observable<{ items: AdminBanya[]; hasNext: boolean }>;
  abstract adminBanya(token: string, id: string): Observable<AdminBanya>;
  abstract adminCreateBanya(token: string, fields: AdminBanyaFields, key: string): Observable<AdminBanya>;
  abstract adminUpdateBanya(token: string, id: string, version: number, fields: Partial<AdminBanyaFields>, key: string): Observable<AdminBanya>;
  abstract adminOrders(token: string, filter: AdminOrderFilter): Observable<AdminOrdersResult>;
  abstract adminOrder(token: string, orderId: string): Observable<OrderView>;
  adminHistoryAuthors(_token: string, _actorIds: string[]): Observable<Record<string, string>> { return of({}); }
  abstract adminOccupancy(token: string, departmentId: string, date: string, offset: number, resource?: string, until?: string): Observable<{ items: AdminOccupancyItem[]; hasNext: boolean }>;
  abstract createStaffBooking(token: string, selection: Selection, guests: Guests, buyer: Buyer, channel: StaffBookingChannel, amount: number, key: string): Observable<OrderView>;
  abstract rescheduleStaffBooking(token: string, order: OrderView, selection: Selection, reason: string, amount: number, key: string, settlement?: import('./contract').StaffBookingMove['placement']['settlement']): Observable<OrderView>;
  abstract cancelStaffBooking(token: string, order: OrderView, reason: string, key: string): Observable<OrderView>;
  abstract adminWeekSchedule(token: string, departmentId: string, weekStart: string): Observable<{ days: WeekScheduleDay[]; exceptions: ScheduleException[] }>;
  abstract adminCancelSession(token: string, departmentId: string, date: string, sessionId: string, idempotencyKey: string): Observable<void>;
  abstract adminTariffs(token: string, departmentId: string): Observable<TariffRule[]>;
  abstract adminSaveTariff(token: string, rule: Omit<TariffRule, 'id'>, idempotencyKey: string): Observable<TariffRule>;
  abstract adminSeatStates(token: string, departmentId: string, date: string, sessionId: string): Observable<{ scheme: { version: string; zones: { name: string; seats: AdminSeatState[] }[] } }>;
  /** Закрыть выбранные места на время сеанса одной записью. */
  abstract adminSetBlock(token: string, departmentId: string, date: string, sessionId: string, seats: string[], reason: string, idempotencyKey: string): Observable<void>;
  /** Действующие записи блокировок, которые пересекают выбранные места и сеанс, — с полным составом. */
  abstract adminBlocksFor(token: string, departmentId: string, date: string, sessionId: string, seats: string[]): Observable<AdminBlock[]>;
  /**
   * План адресного снятия: для каждой пересекающей записи — только выбранные места и только время сеанса.
   * Выбор сотрудника не расширяется.
   */
  abstract adminPlanRelease(token: string, departmentId: string, date: string, sessionId: string, seats: string[]): Observable<BlockRelease[]>;
  /**
   * Выполнить план: по каждой записи свой запрос со своим ключом, общей транзакции нет — возможен частичный успех.
   * Невыполненные запросы можно повторить как есть (тот же ключ и тело).
   */
  abstract adminRelease(token: string, plan: BlockRelease[]): Observable<ReleaseOutcome>;
  /** Отдельное действие «снять всю запись»: все её места на весь её период. */
  abstract adminRemoveBlock(token: string, block: AdminBlock): Observable<void>;
}
