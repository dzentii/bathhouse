import type { BathContact, Layout } from './api/contract';
import type { AgeConfig, OrderSearch, Provider, WalkStatus, QuoteDetails } from './api/extended';

/**
 * Логическая модель данных по ФЗ (раздел II).
 * Поля и названия состояний — предварительные: окончательный контракт придёт вместе с бекендом.
 * Даты — 'YYYY-MM-DD', время — 'HH:mm' по Екатеринбургу; деньги — целые копейки.
 */

export type Kopecks = number;
export type VisitMode = 'session' | 'sauna' | 'info';
export type Gender = 'male' | 'female';

export interface Banya {
  contacts?: BathContact[];
  id: string;
  name: string;
  address: string;
  shortAddress: string;
  description: string;
  phone?: string;
}

export interface Department {
  walkin?: WalkStatus;
  ageConfig?: AgeConfig;
  advanceDays?: number;
  maxOrderSeats?: number;
  saunaExtraFromAge?: number;
  webHoldMinutes?: number;
  layoutPublishAt?: string;
  pause?: string;
  hours?: string[];
  minDuration?: number;
  id: string;
  banyaId: string;
  name: string;
  mode: VisitMode;
  description: string;
  tags: string[];
  gender?: Gender;
  /** Сеансовый зал: цена места от. Сауна: цена часа от. */
  priceFrom?: Kopecks;
  /** Сауна: гостей включено в цену и безопасная вместимость (могут быть не согласованы). */
  baseGuests?: number | null;
  maxGuests?: number | null;
  rules: string[];
  /** Справочный режим. */
  info?: { schedule: string; priceOnSite: string; howToBuy: string };
  seatsTotal?: number;
}

export interface SeatZone { name: string; seats: string[] }
/** Места с координатами 0–1000 из готовой схемы зала (если сервер их отдаёт). */
export interface SeatPlan { layout?: Layout; width: number; height: number; seats: { label: string; x: number; y: number }[] }
export interface SeatScheme { version: string; zones: SeatZone[]; plan?: SeatPlan }

export interface SessionSlot {
  channel?: 'online' | 'counter';
  remainingGuests?: number;
  id: string;
  start: string;
  end: string;
  free: number;
}

/** Статус даты — как в серверном календаре (availability-calendar). */
export type DateStatus = 'available' | 'sold_out' | 'closed' | 'out_of_sale' | 'unavailable';

export interface DateAvailability {
  date: string;
  hasSessions: boolean;
  /** Серверный статус даты; у демо-данных может отсутствовать. */
  status?: DateStatus;
}

export type SeatState = 'online' | 'counter' | 'free' | 'occupied' | 'blocked';
export interface SessionAvailability {
  remainingGuests?: number;
  refreshAt?: number;
  scheme: SeatScheme;
  seats: Record<string, SeatState>;
}

/** Интервал сауны, который вернул сервер для выбранной длительности. */
export interface SaunaInterval {
  start: string;    // 'HH:mm' по Екатеринбургу
  end: string;      // 'HH:mm' (может быть после полуночи)
  startsAt: string; // точный RFC3339 от сервера
  endsAt: string;
  free: boolean;
  resourceId?: string;
  resourceLabel?: string;
}

/** День сауны. Время — в минутах от полуночи даты (close может быть ≥ 1440). */
export interface SaunaDay {
  open: number;
  close: number;
  /** Шаг начала аренды (start_step_minutes). */
  step: number;
  buffer: number;
  /** Допустимые длительности, минуты (min_duration_minutes + k·duration_step_minutes). */
  durations: number[];
  /** Длительность, для которой сервер вернул интервалы. */
  duration: number;
  /** Все начала для этой длительности; free=false — занято или пересекается с перерывом. */
  intervals: SaunaInterval[];
}

export interface TariffLine { label: string; weekday: string; weekend: string }

export interface DepartmentDetails {
  department: Department;
  banya: Banya;
  scheduleRows: { days: string; value: string }[];
  tariffRows: TariffLine[];
}

/* ---------- Заказ ---------- */

export interface SessionSelection {
  kind: 'session';
  banyaId: string;
  departmentId: string;
  date: string;
  sessionId: string;
  start: string;
  end: string;
  seats: string[];
}

export interface SaunaSelection {
  kind: 'sauna';
  banyaId: string;
  departmentId: string;
  date: string;
  start: string;
  /** Длительность в минутах — без округления до часа. */
  minutes: number;
  end: string;
  /** Точные границы RFC3339 из ответа сервера; без них считаются от date+start. */
  startsAt?: string;
  endsAt?: string;
  resourceId?: string;
  resourceLabel?: string;
}

export type Selection = SessionSelection | SaunaSelection;

export interface Guests {
  guardianSeats?: number[];
  adults: number;
  /** Возраст каждого ребёнка в полных годах на дату посещения; null — ещё не указан. От возраста зависят тариф и место. */
  children: (number | null)[];
}

export interface Buyer { name: string; phone: string; email?: string }

export interface QuoteLine { label: string; amount: Kopecks }
export interface Quote extends QuoteDetails { resourceLabels?: string[]; lines: QuoteLine[]; total: Kopecks; tariffName: string; currency?: 'RUB' }

/** draft — черновик без удержания (бывает после конфликта при переходе к оплате). */
export type OrderStatus = 'draft' | 'held' | 'confirmed' | 'declined' | 'expired' | 'released' | 'pending';
export type StaffBookingChannel = 'phone' | 'front_desk';
export type OrderPaymentStatus = 'partially_paid' | 'none' | 'pending' | 'accepted' | 'declined' | 'rejected' | 'unavailable';

export interface OrderView {
  order_number?: string;
  paymentProvider?: Provider;
  attemptStatus?: import('./api/wire').WAttemptStatus;
  balanceDue?: number;
  pendingMove?: import('./api/contract').Order['pending_move'];
  moveDeadline?: string;
  movePaid?: number;
  moveDeclined?: boolean;
  moveRefund?: number;
  depositPaid?: number;
  balancePaidAt?: string;
  balanceDeadline?: string;
  id: string;
  version?: number;
  bookingSource?: 'web' | 'cashier' | StaffBookingChannel;
  staffActorId?: string;
  handoffShiftId?: string;
  shiftNumber?: string;
  handoffShiftNumber?: string;
  closureReason?: string;
  closureDue?: number;
  shiftId?: string;
  hasMoveAdjustment?: boolean;
  testTender?: 'cash' | 'card';
  status: OrderStatus;
  banya: Banya;
  department: Department;
  selection: Selection;
  guests: Guests;
  buyer: Buyer;
  quote: Quote;
  /** Сумма предварительного расчёта, если при удержании она изменилась. */
  previousTotal?: Kopecks;
  /** Покупатель явно подтвердил изменившуюся сумму. */
  newTotalConfirmed?: boolean;
  holdExpiresAt?: string; // ISO, задаёт сервер
  serverHoldExpiresAt?: string; // исходное expires_at для отображения по Екатеринбургу
  paidAt?: string;
  paymentStatus?: OrderPaymentStatus;
  paymentAttemptsUnavailable?: true;
  createdAt: string;
  ticketToken?: string;
  processingUntil?: string;
  holdSeconds?: number;
  seatPasses?: import('./api/contract').Ticket['seat_passes'];
  originalSeats?: string[];
  enteredSeats?: number[];
  returnedSeats?: number[];
  returnedLabels?: string[];
  fullyReturned?: boolean;
  refunded?: number;
  verificationCode?: string;
  manualCode?: string;
  visitDeadline?: string;
  cancelledAt?: string;
  reviewedAt?: string;
  canRequest?: boolean;
  paidAmount?: Kopecks;
  linkStatus?: string;
  serverTime?: string;
  historyCursor?: { before: string; before_id: string };
  history: {
    id?: string;
    at: string;
    text: string;
    actorId?: string;
    actorName?: string;
    noteId?: number;
    replaces?: number;
    content?: string;
  }[];
  historyUnavailable?: 'payment' | 'all';
}

export interface HoldResult {
  order: OrderView;
  /** Секрет доступа покупателя к своему оформлению (номер заказа сам по себе доступа не даёт). */
  accessToken: string;
}

/** Варианты lost имитируют потерю ответа после отправки запроса. */
export type TestPaymentOutcome = 'success' | 'decline' | 'lost' | 'lost-decline';

/** Ошибка API в едином виде для интерфейса. */
export interface ApiError {
  code: 'conflict' | 'declined' | 'validation' | 'not_found' | 'expired' | 'forbidden' | 'unauthorized' | 'network' | 'unknown' | 'password_change_required';
  message: string;
  field?: string;
  conflictSeats?: string[];
  salesIssue?: 'sales_closed' | 'sync_pending' | 'catalog_unavailable';
  /** 409: конфликт ресурса, цены, версии записи или ключа повтора. */
  conflictKind?: 'capacity' | 'payment' | 'resource' | 'price' | 'version' | 'idempotency' | 'reissue' | 'guest_pass';
}

/** Результат проверки тестовой оплаты по сохранённой попытке и заказу. */
export interface PaymentCheck {
  order: OrderView;
  /** Итог для экрана результата. 'unknown' — ответа пока нет, это не отказ и не успех. */
  result: 'rejected' | 'confirmed' | 'declined' | 'pending' | 'expired' | 'released' | 'unknown';
  /** Попытка оплаты, если клиент её знает. */
  paymentId?: string;
  paymentUrl?: string;
  refundStatus?: string;
  refundTarget?: number;
  bankRefunded?: number;
}

/* ---------- Личный кабинет покупателя ---------- */
/* Выходит за рамки ТЗ v0.2: кабинет необязательный, вход по телефону и коду из SMS. */

export interface CustomerProfile {
  id: string;
  phone: string;
  phoneVerified: boolean;
  firstName: string;
  lastName?: string;
  email?: string;
  notify: { smsReminder: boolean; emailTicket: boolean; news: boolean };
  consentAt: string; // ISO — согласие на обработку персональных данных
}

export type ProfilePatch = Partial<Pick<CustomerProfile, 'firstName' | 'lastName' | 'email' | 'notify'>>;

export interface LoginCodeRequest {
  /** Через сколько секунд можно запросить код повторно. */
  resendInSec: number;
  /** Только в демо-режиме: SMS не отправляются, код показывается на экране. */
  demoCode?: string;
}

export interface CustomerSession { token: string; profile: CustomerProfile }

/* ---------- Админка ---------- */

export const ADMIN_BANYA_PAGE_SIZE = 20;

export interface AdminBanyaFields {
  contacts?: BathContact[];
  name: string;
  address: string;
  description: string;
  active: boolean;
}

export interface AdminBanya extends AdminBanyaFields {
  id: string;
  version: number;
  syncStatus: 'ready' | 'pending' | 'error';
}

export interface AdminOrderFilter {
  advanced?: OrderSearch;
  banyaId?: string;
  departmentId?: string;
  from?: string;
  to?: string;
  phone?: string;
  orderId?: string;
  offset: number;
}

export const ADMIN_ORDER_PAGE_SIZE = 40;
export interface AdminOrdersResult { items: OrderView[]; hasNext: boolean }

export interface AdminOccupancyItem {
  resource_id?: string;
  block_id?: string;
  id: string;
  resource_label: string;
  state: 'held' | 'booked' | 'blocked';
  starts_at: string;
  ends_at: string;
  visit_ends_at?: string;
  order_id?: string;
  reason?: string;
}

export interface WeekScheduleDay {
  date: string;
  dayType?: 'Мужской' | 'Женский';
  sessions: { id: string; start: string; end: string; cancelled?: boolean }[];
}

export interface ScheduleException { date: string; text: string; conflict?: boolean }

export interface TariffRule {
  id: string;
  departmentId: string;
  condition: string;
  days: string;
  time: string;
  from: string;
  to?: string;
  price: Kopecks;
  unit: 'место' | 'час' | 'гость';
}

export interface AdminSeatState { label: string; state: 'free' | 'sold' | 'blocked'; orderId?: string }

/** Действующая блокировка (запись целиком) — для показа полного состава перед снятием всей записи. */
export interface AdminBlock {
  id: string;
  version: number;
  seats: string[];
  startsAt: string;
  endsAt: string;
  reason: string;
}

/**
 * Запрос адресного снятия по одной записи: пересечение выбранных мест и периода с этой записью.
 * Ключ повтора создаётся один раз; повтор после потери ответа отправляет тот же запрос с тем же ключом.
 */
export interface BlockRelease {
  blockId: string;
  version: number;
  resourceIds: string[];
  seats: string[];
  startsAt: string;
  endsAt: string;
  key: string;
}

/** Итог адресного снятия: по каждой записи отдельный запрос, общей транзакции нет. */
export interface ReleaseOutcome {
  released: BlockRelease[];
  failed: { request: BlockRelease; error: ApiError }[];
}
