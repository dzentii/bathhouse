package booking

import (
	"context"
	"errors"

	"banya.local/backend/internal/platform"
	"github.com/jackc/pgx/v5"
)

// Gross receipts stay visible after cancellation. A returned sauna has no debt.
func (o Order) received() int64 {
	if o.Status != "confirmed" {
		return 0
	}
	if o.DepositPaid > 0 && o.BalancePaidAt == nil {
		return o.DepositPaid
	}
	return o.Amount
}
func (o Order) due() int64 {
	if o.DepositPaid == 0 || len(o.Returned) > 0 {
		return 0
	}
	return o.Amount - o.received()
}

// Match every accepted leg, including its amount. Equal halves are not interchangeable.
const ledgerMatches = `(o.move_refund_kopecks=coalesce((SELECT -sum(difference) FROM move_adjustments WHERE order_id=o.id AND method='web' AND difference<0),0)
 AND o.move_paid_kopecks=coalesce((SELECT sum(difference) FROM move_adjustments WHERE order_id=o.id AND method='web' AND difference>0),0)
 AND (SELECT
 count(*) FILTER(WHERE part='full')=CASE WHEN o.status='confirmed' AND o.deposit_paid_kopecks=0 THEN 1 ELSE 0 END
 AND count(*) FILTER(WHERE part='deposit')=CASE WHEN o.deposit_paid_kopecks>0 THEN 1 ELSE 0 END
 AND count(*) FILTER(WHERE part='balance')=CASE WHEN o.balance_paid_at IS NOT NULL THEN 1 ELSE 0 END
 AND coalesce(sum(p.amount_kopecks) FILTER(WHERE part='move'),0)=o.move_paid_kopecks
 AND count(*) FILTER(WHERE part<>'move' AND p.amount_kopecks IS DISTINCT FROM
 CASE part WHEN 'full' THEN o.amount_kopecks+o.move_refund_kopecks-o.move_paid_kopecks WHEN 'deposit' THEN o.deposit_paid_kopecks ELSE o.amount_kopecks+o.move_refund_kopecks-o.move_paid_kopecks-o.deposit_paid_kopecks END)=0
 FROM payment_decisions p WHERE p.order_id=o.id AND p.status='accepted'))`

// A split booking needs both accepted amounts even if a damaged row has a ticket.
const settledForEntry = `(o.deposit_paid_kopecks=0 OR (o.balance_paid_at IS NOT NULL AND ` + ledgerMatches + `))`

// Refund the balance first. Each gateway transaction has its own cumulative target.
func emitRefunds(ctx context.Context, tx pgx.Tx, id string, total int64) error {
	rows, err := tx.Query(ctx, `SELECT payment_id::text,amount_kopecks FROM payment_decisions
 WHERE order_id=$1 AND status='accepted' ORDER BY part='move',part='balance' DESC,created_at,payment_id`, id)
	if err != nil {
		return err
	}
	type leg struct {
		ID     string
		Amount int64
	}
	parts, err := pgx.CollectRows(rows, pgx.RowToStructByPos[leg])
	if err != nil {
		return err
	}
	for _, p := range parts {
		target := min(total, p.Amount)
		if err = platform.Emit(ctx, tx, "booking.web_refund", id, platform.WebRefund{PaymentID: p.ID, OrderID: id, Total: target}); err != nil {
			return err
		}
		total -= target
		if total == 0 {
			return nil
		}
	}
	return errors.New("refund exceeds accepted payments")
}
