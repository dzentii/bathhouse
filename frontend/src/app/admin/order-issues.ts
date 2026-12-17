import type { OrderSearch } from '../core/api/contract';

export const issues = {
  balance_due: 'Есть остаток к оплате',
  balance_overdue: 'Начало посещения наступило, есть остаток',
  refund_overdue: 'Возврат без сверки от 10 минут',
  expired_hold: 'Просроченный резерв',
  allocation_mismatch: 'Расхождение мест',
  payment_mismatch: 'Расхождение оплаты',
  cancellation_requested: 'Заявка на отмену',
} satisfies Record<NonNullable<OrderSearch['issue']>, string>;

export const issueKeys = Object.keys(issues) as (keyof typeof issues)[];
