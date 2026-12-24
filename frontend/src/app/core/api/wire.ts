import type { Provider, PaymentPart, AgeConfig, QuoteDetails } from './extended';
import type { BathContact, Employee, LayoutElement, Profile } from './contract';

/**
 * Типы ответов бекенда MVP (backend/api/openapi.yaml).
 * Только те поля, которые использует фронтенд. Имена — как в контракте (snake_case).
 */

export interface WList<T> { items: T[]; limit: number; offset: number }

export interface WBath { contacts?: BathContact[]; id: number; name: string; address: string; description: string; version: number }
export interface WManagedBath extends WBath { active: boolean; sync_status: 'ready' | 'pending' | 'error' }

export type WMode = 'session' | 'sauna' | 'info';
export interface WDepartment { id: string; bath_id: number; name: string; mode: WMode; description: string; version: number }
export interface WDepartments { items: WDepartment[]; limit: number; offset: number }

export interface WGuest { category?: 'adult' | 'child'; age?: number; count: number }

export interface WSelection {
  guardian_seats?: number[];
  department_id: string;
  resource_ids: string[];
  starts_at: string;
  ends_at: string;
  guests: WGuest[];
}

export type WResourceState = 'free' | 'held' | 'booked' | 'blocked';
export interface WResource { id: string; label: string; x: number; y: number; state?: WResourceState; version?: number; active?: boolean }
export interface WLayout { elements?: LayoutElement[]; version: number; width: number; height: number; resources: WResource[] }

export type WGender = 'male' | 'female' | 'mixed';
export interface WSlot { start: string; end: string; gender: WGender }
export type WDayType = 'weekday' | 'weekend' | 'holiday';
export interface WSchedule {
  /** Ключ — день недели: 0 — воскресенье … 6 — суббота. */
  week: Record<string, WSlot[]>;
  /** Ключ — дата YYYY-MM-DD; пустой массив закрывает день. */
  exceptions: Record<string, WSlot[]>;
  calendar: Record<string, WDayType>;
}

export interface WTariff {
  id: string;
  valid_from: string;
  /** Исключительная верхняя граница. */
  valid_until: string;
  day_types: WDayType[];
  start_minute: number;
  end_minute: number;
  duration_minutes: number;
  adult_kopecks: number;
  child_kopecks: number;
  hourly_kopecks: number;
  extra_hourly_kopecks: number;
}

export interface WConfig extends AgeConfig, Pick<import('./contract').BookingConfig,
  'web_hold_minutes' | 'advance_days' | 'max_order_seats' | 'sauna_extra_from_age' |
  'online_resource_ids' | 'counter_resource_ids' | 'release_before_minutes' | 'layout_publish_at'> {
  id: string;
  bath_id: number;
  name: string;
  mode: 'session' | 'sauna';
  base_guests: number;
  max_guests: number;
  schedule: WSchedule;
  tariffs: { rules: WTariff[] };
  schedule_version: number;
  tariff_version: number;
  min_duration_minutes: number;
  duration_step_minutes: number;
  start_step_minutes: number;
  buffer_minutes: number;
  archived: boolean;
  online_sales_enabled: boolean;
  sales_paused_until: string | null;
  sales_pause_reason: string;
}

export interface WAvailabilityItem { channel?: 'online' | 'counter'; counter_available_ids?: string[]; remaining_guests?: number; starts_at: string; ends_at: string; gender: string; resources: WResource[] }
export interface WAvailability { department_id: string; date: string; server_time: string; items: WAvailabilityItem[] }

export type WCalendarStatus = 'available' | 'sold_out' | 'closed' | 'out_of_sale' | 'unavailable';
export interface WCalendar { items: { date: string; status: WCalendarStatus; available_slots: number; free_resources: number }[] }

export interface WPriceLine { description: string; tariff_id: string; minutes: number; count: number; rate_kopecks: number; numerator: number; denominator: number }
export interface WQuote extends QuoteDetails {
  department_id: string;
  bath_id: number;
  /** Снимок на момент расчёта. */
  bath_name: string;
  bath_address: string;
  department_name: string;
  mode: string;
  starts_at: string;
  ends_at: string;
  resources: WResource[];
  guests: WGuest[];
  lines: WPriceLine[];
  amount_kopecks: number;
  currency: 'RUB';
  price_hash: string;
  gender?: string;
}

export type WOrderStatus = 'draft' | 'held' | 'confirmed' | 'released' | 'expired';
export interface WPaymentSummary {
  status: 'partially_paid' | 'none' | 'pending' | 'accepted' | 'declined' | 'rejected' | 'unavailable';
  paid_kopecks: number;
  attempts_unavailable?: true;
}
export interface WOrder extends Pick<import('./contract').Order,
  'order_number' | 'shift_number' | 'handoff_shift_number' | 'processing_until' | 'returned_seats' | 'refunded_kopecks' | 'staff_actor_id' | 'handoff_shift_id' | 'shift_id' | 'test_tender' |
  'closure_reason' | 'closure_due_kopecks'> {
  deposit_paid_kopecks?: number;
  balance_due_kopecks?: number;
  balance_paid_at?: string;
  pending_move?: import('./contract').Order['pending_move'];
  move_paid_kopecks?: number;
  move_refund_kopecks?: number;
  cancellation_requested_at?: string;
  cancellation_reviewed_at?: string;
  payment_link_status?: string;
  id: string;
  booking_source?: 'cashier' | 'web' | 'phone' | 'front_desk';
  department_id: string;
  status: WOrderStatus;
  selection: WSelection;
  buyer: { name?: string; phone?: string; email?: string };
  quote: WQuote;
  amount_kopecks: number;
  created_at: string;
  held_at?: string;
  expires_at?: string;
  confirmed_at?: string;
  ticket_url?: string;
  server_time: string;
  payment?: WPaymentSummary;
  version: number;
}
export interface WCreatedOrder { order: WOrder; order_token: string }
export interface WHeldOrder { order: WOrder; price_changed: boolean }

export type WAttemptStatus = 'pending' | 'accepted' | 'declined' | 'rejected';
export interface WAttempt {
  provider?: Provider;
  part?: PaymentPart;
  payment_url?: string;
  refund_status?: string;
  bank_refunded_kopecks?: number;
  refund_target_kopecks?: number;
  id: string;
  order_id: string;
  status: WAttemptStatus;
  reason: string;
}
export interface WPaymentRequest {
  amount_kopecks: number;
  currency: 'RUB';
  price_hash: string;
  part?: PaymentPart;
  outcome?: 'success' | 'declined';
}

export interface WTicket extends Pick<import('./contract').Ticket, 'order_number' | 'returned_seats' | 'seat_passes' | 'manual_code' | 'refunded_kopecks'> { verification_code?: string; order_id: string; status: 'confirmed'; paid_at: string; test_mode: true; warning: string; visit: WQuote }

export interface WSession { access_token: string; csrf_token: string; expires_at: string }

/** GET /guest-pass is an inline OpenAPI response with no buyer or order information. */
export interface GuestPass {
  bath_name: string;
  bath_address: string;
  department_name: string;
  starts_at: string;
  ends_at: string;
  entry_opens_at: string;
  seat_index: number;
  labels: string[];
  guests: number;
  verification_code: string;
  manual_code: string;
  inside: boolean;
  test_mode: boolean;
  warning: string;
}
export type WEmployee = Employee;
export type WProfile = Profile;

export interface WHistoryEntry {
  id: string;
  source: string;
  action: string;
  created_at: string;
  actor_id?: string;
  actor_name?: string;
  actor_display_name?: string;
  details?: {
    action?: string;
    from?: string;
    to?: string;
    ticket_reissued?: boolean;
    difference_kopecks?: number;
    previous_labels?: string[];
    new_labels?: string[];
    previous_tender?: 'cash' | 'card';
    contact?: import('./contract').ClosureContact['contact'];
    seat_indices?: number[];
    age_checks?: number;
    refund_kopecks?: number;
    withheld_kopecks?: number;
    test_tender?: 'cash' | 'card' | 'web';
    seat_index?: number;
    correction?: { seat_index: number; reason: string };
    comment?: string;
    note_id?: number;
    replaces?: number;
    text?: string;
    reason?: string;
  };
}

export interface WBlock { id: string; department_id: string; resource_ids: string[]; starts_at: string; ends_at: string; reason: string; version: number; active: boolean }

/** POST /admin/resource-blocks/{blockID}/release — адресное снятие части блокировки (1.4.0). */
export interface WBlockReleaseRequest { version: number; resource_ids: string[]; starts_at: string; ends_at: string }
export interface WBlockRelease {
  /** Исходная запись: выключена, версия увеличена. */
  original: WBlock;
  /** 0–3 новые активные записи-остатки (с новыми id). */
  remaining: WBlock[];
  /** Применённый запрос. */
  released: WBlockReleaseRequest;
}

/** details.resource_ids — у 409 resource_unavailable при удержании: недоступные ресурсы выбора (внутренние id, не номера мест). */
export interface WError { error: { code: string; message: string; details?: { resource_ids: string[] } } }
