package booking

import (
	"context"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
)

func (s *Service) runRefundChecks(ctx context.Context) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			work, cancel := context.WithTimeout(ctx, 10*time.Second)
			err := s.checkRefunds(work)
			cancel()
			if err != nil && ctx.Err() == nil {
				slog.Warn("refund reconciliation deferred")
			}
		}
	}
}

// Claim a small batch without holding a connection across the Payment call.
// A crash leaves a lease with a finite expiry. A later partial refund
// supersedes the whole check, including any result still in flight.
func (s *Service) checkRefunds(ctx context.Context) error {
	tx, err := s.DB.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, `UPDATE refund_checks SET next_check=now()+interval '1 minute',checks=checks+1
 WHERE order_id IN (SELECT order_id FROM refund_checks WHERE next_check<=now() ORDER BY next_check LIMIT 50 FOR UPDATE SKIP LOCKED)
 RETURNING order_id::text`)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil || len(ids) == 0 {
		return err
	}
	results, err := s.reconcileOrders(ctx, tx, ids)
	if err != nil {
		return err
	}
	for _, id := range ids {
		result, ok := results[id]
		if !ok {
			continue
		}
		if err = s.saveRefundCheck(ctx, id, result); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) saveRefundCheck(ctx context.Context, id string, r reconciliation) error {
	if r.State == "matched" || r.State == "mock" {
		_, err := s.DB.Exec(ctx, "DELETE FROM refund_checks WHERE order_id=$1 AND expected=$2", id, r.Expected)
		return err
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, `UPDATE refund_checks SET last_state=$3,
 next_check=now()+least(checks,30)*interval '1 minute'
 WHERE order_id=$1 AND expected=$2
 AND NOT EXISTS (SELECT FROM outbox WHERE aggregate_id=$1::uuid::text AND delivered_at IS NULL AND payload->>'type'='booking.web_refund')`, id, r.Expected, r.State)
	if err != nil {
		return err
	}
	// Only missing targets may be replayed. Never infer a refund from a timeout,
	// a mismatching ledger or a bank that has yet to confirm execution.
	if tag.RowsAffected() == 1 && r.State == "refund_not_received" {
		if err = emitRefunds(ctx, tx, id, r.Expected); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
