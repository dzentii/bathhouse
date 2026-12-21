import { OrderView } from './models';
import { PaymentPart } from './api/extended';

export function owesBalance(order: OrderView): boolean {
  return (
    order.status === 'confirmed' &&
    order.selection.kind === 'sauna' &&
    (order.bookingSource ?? 'web') === 'web' &&
    !order.fullyReturned &&
    !order.refunded &&
    !order.returnedSeats?.length &&
    !order.balancePaidAt &&
    (order.balanceDue ?? 0) > 0
  );
}

export function canDeposit(order: OrderView): boolean {
  return (
    order.status === 'held' &&
    order.selection.kind === 'sauna' &&
    (order.bookingSource ?? 'web') === 'web' &&
    !order.paidAmount &&
    !order.depositPaid &&
    (order.quote.deposit_kopecks ?? 0) > 0
  );
}

export function paymentDeadline(order: OrderView) {
  if (order.pendingMove) return order.moveDeadline;
  if (owesBalance(order)) return order.balanceDeadline;
  if (order.status === 'held' && !order.depositPaid && !order.paidAmount) return order.holdExpiresAt;
  return undefined;
}

export function paymentAmount(o: OrderView, part: PaymentPart) {
  if (part === 'move') return o.pendingMove?.difference_kopecks;
  if (part === 'balance') return owesBalance(o) ? o.balanceDue : undefined;
  if (part === 'deposit') return canDeposit(o) ? o.quote.deposit_kopecks : undefined;
  return o.status === 'held' ? o.quote.total : undefined;
}
