import type * as Api from './contract';

// Inline response of GET /admin/baths/{bathID}/readiness.
export type BathReadiness = Pick<Api.ManagedBath, 'active' | 'version'> & {
  bath_id: number;
  checked_at: string;
  checked_through: string;
  ready: boolean;
  has_availability: boolean;
  issues: string[];
  items: Array<
    Pick<Api.ManagedDepartment, 'name' | 'mode' | 'version' | 'active' | 'sync_status'> & {
      department_id: string;
      configuration: Api.Readiness | null;
      active_orders: number;
      inside_guests: number;
      ready: boolean;
      has_availability: boolean;
      issues: string[];
    }
  >;
};

// Inline schema of GET /admin/cashier/handoffs. No buyer data before acceptance.
export type IncomingHold = Pick<Api.Order, 'order_number' | 'version' | 'department_id' | 'amount_kopecks'> & {
  order_id: string;
  bath_id: number;
  shift_id: string;
  expires_at: string;
};

export type {
  AdmissionGroup,
  AgePolicy,
  BookingConfig,
  BookingPolicy,
  OrderSearch,
  TariffPreview,
  Ticket,
  WalkPolicy,
  WalkStatus,
} from './contract';

export type Provider = NonNullable<Api.Attempt['provider']>;
export type PaymentPart = NonNullable<Api.Attempt['part']>;
export type AgeConfig = Pick<Api.BookingConfig, keyof Api.AgePolicy | 'age_schedule'>;
export type QuoteDetails = Pick<Api.Quote, 'deposit_kopecks' | 'admission_groups' | 'age_policy' | 'benefits' | 'benefit_seats' | 'extra_from_age' | 'base_guests' | 'overtime_minutes' | 'overtime_kopecks'>;
