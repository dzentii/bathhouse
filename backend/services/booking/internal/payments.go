package booking

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type PaymentAttempt struct {
	Part      string    `json:"part,omitempty"`
	ID        string    `json:"id"`
	OrderID   string    `json:"order_id"`
	Amount    int64     `json:"amount_kopecks"`
	Currency  string    `json:"currency"`
	Outcome   string    `json:"outcome"`
	Status    string    `json:"status"`
	Reason    string    `json:"reason"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}
type PaymentSummary struct {
	Status              string          `json:"status"`
	Paid                int64           `json:"paid_kopecks"`
	Currency            string          `json:"currency"`
	TestMode            bool            `json:"test_mode"`
	AttemptsUnavailable bool            `json:"attempts_unavailable,omitempty"`
	LastAttempt         *PaymentAttempt `json:"last_attempt,omitempty"`
}

// A nil map means attempt data is unavailable. An empty map is a successful
// response for orders whose payment attempts have not started.
func (s *Service) latestPaymentAttempts(ctx context.Context, ids []string) map[string]PaymentAttempt {
	ctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.Config.PaymentURL+"/internal/order-payment-summaries", bytes.NewReader(bytesJSON(map[string]any{"order_ids": ids})))
	if err != nil {
		return nil
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Internal-Key", s.Config.InternalKey)
	// #nosec G704 -- PaymentURL is a validated service origin and Client forbids redirects.
	res, err := platform.Client.Do(req)
	if err != nil {
		return nil
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != 200 {
		return nil
	}
	var response struct {
		Items map[string]PaymentAttempt `json:"items"`
	}
	const maxSummaryBytes = 256 << 10
	body, err := io.ReadAll(io.LimitReader(res.Body, maxSummaryBytes+1))
	if err != nil || len(body) > maxSummaryBytes || json.Unmarshal(body, &response) != nil || response.Items == nil {
		return nil
	}
	requested := make(map[string]bool, len(ids))
	for _, id := range ids {
		requested[id] = true
	}
	for id, attempt := range response.Items {
		if !requested[id] || attempt.OrderID != id || uuid.Validate(attempt.ID) != nil {
			return nil
		}
		switch attempt.Status {
		case "pending", "accepted", "declined", "rejected":
		default:
			return nil
		}
	}
	return response.Items
}

func (s *Service) paymentSummaries(r *http.Request, orders []Order) error {
	if len(orders) == 0 {
		return nil
	}
	ids := make([]string, len(orders))
	payable := make([]string, 0, len(orders))
	for i := range orders {
		ids[i] = orders[i].ID
		if orders[i].StaffActorID == nil {
			payable = append(payable, orders[i].ID)
		}
	}
	var attempts map[string]PaymentAttempt
	if len(payable) > 0 {
		attempts = s.latestPaymentAttempts(r.Context(), payable)
	}
	if err := r.Context().Err(); err != nil {
		return err
	}
	if len(payable) > 0 && attempts == nil {
		platform.RecordPaymentSummaryUnavailable()
	}
	tx, err := s.DB.BeginTx(r.Context(), pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	// A draft may have moved to another bath since the initial ID lookup.
	actor := platform.CurrentAdmin(r.Context())
	rows, err := tx.Query(r.Context(), "SELECT "+orderColumns+" FROM orders WHERE id=ANY($1::uuid[]) AND (NOT $2::boolean OR department_id IN (SELECT id FROM departments WHERE bath_id=ANY($3::integer[])))", ids, actor.RestrictedBaths(), actor.BathIDs)
	if err != nil {
		return err
	}
	currentByID := make(map[string]Order, len(ids))
	for rows.Next() {
		current, scanErr := scanOrder(rows)
		if scanErr != nil {
			rows.Close()
			return scanErr
		}
		currentByID[current.ID] = current
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	type decision struct {
		status, reason string
		at             time.Time
	}
	decisions := map[string]decision{}
	paymentIDs := make([]string, 0, len(attempts))
	for _, a := range attempts {
		paymentIDs = append(paymentIDs, a.ID)
	}
	if len(paymentIDs) > 0 {
		rows, err = tx.Query(r.Context(), "SELECT payment_id::text,order_id::text,status,reason,created_at FROM payment_decisions WHERE payment_id=ANY($1::uuid[]) AND order_id=ANY($2::uuid[])", paymentIDs, ids)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id, orderID string
			var d decision
			if err = rows.Scan(&id, &orderID, &d.status, &d.reason, &d.at); err != nil {
				rows.Close()
				return err
			}
			decisions[orderID+":"+id] = d
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return err
		}
	}
	for i, original := range orders {
		id := original.ID
		current, ok := currentByID[id]
		if !ok {
			return platform.Err(404, "not_found", "Заказ не найден")
		}
		if current.Status == "held" && current.ExpiresAt != nil && !current.ServerTime.Before(current.holdDeadline()) {
			current.Status = "expired"
		}
		s.decorate(&current)
		orders[i] = current
		o := &orders[i]
		if o.StaffActorID != nil {
			// A staff confirmation reserves capacity without recording a payment.
			continue
		}
		summary := &PaymentSummary{Status: "none", Currency: "RUB", TestMode: true, AttemptsUnavailable: attempts == nil}
		if summary.AttemptsUnavailable {
			summary.Status = "unavailable"
		}
		if attempt, ok := attempts[o.ID]; ok {
			if d, found := decisions[o.ID+":"+attempt.ID]; found {
				attempt.Status = d.status
				attempt.Reason = d.reason
				attempt.UpdatedAt = d.at
			}
			// Booking decides whether a payment confirmed the order. A result
			// from Payment alone cannot replace that decision.
			if attempt.Status != "accepted" {
				summary.Status = attempt.Status
			} else {
				summary.Status = "pending"
			}
			summary.LastAttempt = &attempt
		}
		if o.Status == "confirmed" {
			summary.Status = "accepted"
			summary.Paid = o.received() + o.MoveRefund
			if o.due() > 0 {
				summary.Status = "partially_paid"
			}
		}
		o.Payment = summary
	}
	return tx.Commit(r.Context())
}
