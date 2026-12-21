import type { RefundInput, Attempt, AcquiringIssue, RefundLine } from './api/contract';
export type { Settlement as OrderSettlement, SalesReport as Sales, Reconciliation } from './api/contract';

export const reasons = {
  customer_request: 'По просьбе клиента',
  duplicate: 'Дубликат',
  staff_error: 'Ошибка сотрудника',
  other: 'Другое',
};
export type RefundReason = keyof typeof reasons;
export function refundReason(value?: string) {
  if (value === 'move_refund') return 'Возврат разницы при переносе';
  if (value === 'facility_closure') return 'Отмена по инициативе бани';
  return value && Object.hasOwn(reasons, value) ? reasons[value as RefundReason] : 'Причина не указана';
}
export type Refund = RefundInput & { reason: RefundReason; comment: string };
export type Operation = Omit<Attempt, 'outcome'>;
export const reconciliationStates = {
  matched: 'Суммы совпадают',
  mock: 'Тестовая имитация без банковского расчёта',
  payment_pending: 'Ожидается результат оплаты',
  refund_not_received: 'Задание на возврат доставлено не полностью. Дождитесь повторной сверки.',
  refund_pending: 'Ожидается подтверждение возврата шлюзом',
  mismatch: 'Расхождение. Проверьте суммы и идентификаторы.',
  unavailable: 'Сверка недоступна. Обновите данные.',
};
export type RefundReport = {
  count: number;
  refund_kopecks: number;
  withheld_kopecks: number;
  items: RefundLine[];
};
export const acquiringIssues = {
  configuration: 'Ошибка настройки',
  status_mismatch: 'Статусы расходятся',
  refund_pending: 'Ожидается возврат',
  booking_pending: 'Ожидается подтверждение заказа',
  registration_pending: 'Ожидается регистрация платежа',
  expired_unconfirmed: 'Срок истёк без подтверждения',
  missing_link: 'Нет ссылки на оплату',
  gateway_unavailable: 'Шлюз недоступен',
};
export type AcquiringReport = { items: AcquiringIssue[] };
