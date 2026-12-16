import type * as Api from './contract';

// Inline schema of GET /admin/cashier/handoffs. No buyer data before acceptance.
export type IncomingHold = Pick<Api.Order, 'version' | 'department_id' | 'amount_kopecks'> & {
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
export type QuoteDetails = Pick<Api.Quote, 'deposit_kopecks' | 'admission_groups' | 'age_policy'>;
