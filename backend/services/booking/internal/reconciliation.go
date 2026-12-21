package booking

import (
	"bytes"
	"context"
	"net/http"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/jackc/pgx/v5"
)

type reconciliation struct {
	Captured bool   `json:"-"`
	State    string `json:"state"`
	Expected int64  `json:"refund_kopecks"`
	Target   int64  `json:"refund_target_kopecks"`
	Executed int64  `json:"bank_refunded_kopecks"`
}
type bookedLeg struct {
	ID     string
	Part   string
	Amount int64
}
type bookedOrder struct {
	ID     string
	Valid  bool
	Refund int64
	Legs   []bookedLeg
}

func compareLedger(o bookedOrder, entries []platform.LedgerEntry) reconciliation {
	r := reconciliation{State: "matched", Expected: o.Refund}
	left := o.Refund
	expected := map[string]bookedLeg{}
	targets := map[string]int64{}
	for _, leg := range o.Legs {
		expected[leg.ID] = leg
		targets[leg.ID] = min(left, leg.Amount)
		left -= targets[leg.ID]
	}
	mismatch, pending, missing, waiting := !o.Valid || left != 0, false, false, false
	provider := ""
	for _, a := range entries {
		if a.Outcome == "success" && (a.Status == "accepted" || a.Status == "pending" || a.Refunded < a.Amount && a.Provider != "mock") {
			r.Captured = true
		}
		leg, ok := expected[a.ID]
		if a.Status == "rejected" && !ok {
			waiting = true
			continue
		}
		if a.Status == "pending" {
			pending = true
			if !ok {
				continue
			}
		}
		if !ok || a.Currency != "RUB" || a.Outcome != "success" || a.Amount != leg.Amount || a.Part != leg.Part || (a.Status != "accepted" && a.Status != "pending") || (provider != "" && provider != a.Provider) {
			mismatch = true
			continue
		}
		provider = a.Provider
		delete(expected, a.ID)
		if provider == "mock" {
			continue
		}
		r.Target += a.Target
		r.Executed += a.Refunded
		if a.Target > targets[a.ID] || a.Refunded > a.Target {
			mismatch = true
		}
		if a.Target < targets[a.ID] {
			missing = true
		}
		if a.Refunded < a.Target {
			waiting = true
		}
	}
	switch {
	case mismatch || len(expected) > 0:
		r.State = "mismatch"
	case pending:
		r.State = "payment_pending"
	case missing:
		r.State = "refund_not_received"
	case waiting:
		r.State = "refund_pending"
	case provider == "mock":
		r.State = "mock"
	}
	return r
}

// One Booking snapshot and one bounded Payment request for the entire page.
// Never interpret a service outage as a missing payment.
func (s *Service) reconcileOrders(ctx context.Context, tx pgx.Tx, ids []string) (map[string]reconciliation, error) {
	return s.compareOrders(ctx, tx, ids, true)
}

func (s *Service) compareOrders(ctx context.Context, tx pgx.Tx, ids []string, finish bool) (map[string]reconciliation, error) {
	results := map[string]reconciliation{}
	if len(ids) == 0 {
		return results, nil
	}
	rows, err := tx.Query(ctx, `SELECT o.id::text,(`+ledgerMatches+` AND o.refunded_kopecks=coalesce((SELECT sum(x.amount_kopecks) FROM test_refunds x WHERE x.order_id=o.id),0)),o.refunded_kopecks+o.move_refund_kopecks,
 (SELECT jsonb_agg(jsonb_build_object('ID',payment_id,'Part',part,'Amount',amount_kopecks) ORDER BY part='move',part='balance' DESC,created_at,payment_id)
 FROM payment_decisions WHERE order_id=o.id AND status='accepted')
 FROM orders o WHERE o.id=ANY($1::uuid[]) AND o.booking_source='web'`, ids)
	if err != nil {
		return nil, err
	}
	orders, err := pgx.CollectRows(rows, pgx.RowToStructByPos[bookedOrder])
	if err != nil {
		return nil, err
	}
	if finish {
		if err = tx.Commit(ctx); err != nil {
			return nil, err
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.Config.PaymentURL+"/internal/payment-ledger", bytes.NewReader(bytesJSON(map[string]any{"order_ids": ids})))
	if err != nil {
		return nil, err
	}
	var entries []platform.LedgerEntry
	err = internalResponse(ctx, req, s.Config.InternalKey, &entries)
	grouped := map[string][]platform.LedgerEntry{}
	for _, a := range entries {
		grouped[a.Order] = append(grouped[a.Order], a)
	}
	for _, o := range orders {
		if err != nil || entries == nil {
			results[o.ID] = reconciliation{State: "unavailable", Expected: o.Refund}
			continue
		}
		results[o.ID] = compareLedger(o, grouped[o.ID])
	}
	return results, nil
}
