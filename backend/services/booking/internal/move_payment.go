package booking

import (
	"context"
	"errors"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type moveOffer struct {
	Difference int64     `json:"difference_kopecks"`
	Hash       string    `json:"price_hash"`
	Expires    time.Time `json:"expires_at"`
	Starts     time.Time `json:"starts_at"`
	Ends       time.Time `json:"ends_at"`
	Labels     []string  `json:"labels"`
}

type moveIntent struct {
	Offer     moveOffer          `json:"offer"`
	Request   staffBookingChange `json:"request"`
	ActorName string             `json:"actor_name"`
}

// Keep the original allocations and ticket intact until the matching payment
// is accepted. Any intervening order version change releases this reservation.
func (s *Service) reserveMove(ctx context.Context, tx pgx.Tx, d Department, o Order, in staffBookingChange) error {
	actor := platform.CurrentAdmin(ctx)
	sel := o.Selection
	sel.StartsAt, sel.EndsAt, sel.ResourceIDs = in.Placement.StartsAt.UTC(), in.Placement.EndsAt.UTC(), in.Placement.ResourceIDs
	q, err := staffBookingQuote(ctx, tx, d, sel)
	if err != nil {
		return err
	}
	if err = s.checkMove(ctx, tx, o, sel, q); err != nil {
		return err
	}
	pay := in.Placement.Settlement
	if q.Amount != in.Placement.ExpectedAmount || pay == nil || pay.Method != "web" || pay.Shift != "" || pay.Difference != q.Amount-o.Amount {
		return platform.Conflict("price_changed", "Подтвердите сумму онлайн-доплаты")
	}
	if err = requireAvailableExcept(ctx, tx, d, sel, o.ID); err != nil {
		return err
	}
	if err = s.ensureCatalogSale(ctx, d); err != nil {
		return err
	}
	if err = checkCapacity(ctx, tx, d, o.ID, sel); err != nil {
		return err
	}
	now, err := nowDB(ctx, tx)
	if err != nil {
		return err
	}
	expires := now.Add(10 * time.Minute)
	for _, start := range []time.Time{sel.StartsAt, o.Selection.StartsAt} {
		if start.Before(expires) {
			expires = start
		}
	}
	if !expires.After(now) {
		return platform.Conflict("order_inactive", "Визит уже начался")
	}
	id := uuid.NewString()
	offer := moveOffer{Difference: pay.Difference, Hash: platform.Hash(id), Expires: expires, Starts: sel.StartsAt, Ends: sel.EndsAt, Labels: moveLabels(q)}
	guests := d.AgePolicy.effective().count(sel.Guests).total()
	if sel.StartsAt.Equal(o.Selection.StartsAt) {
		guests = 0
	}
	if _, err = tx.Exec(ctx, "UPDATE orders SET version=version+1 WHERE id=$1", o.ID); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO cashier_picks(id,actor_id,department_id,resource_ids,starts_at,ends_at,busy_until,expires_at,move_order,move_data,move_guests)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, id, actor.ID, d.ID, sel.ResourceIDs, sel.StartsAt, sel.EndsAt, spanEnd(d, sel), expires, o.ID, bytesJSON(moveIntent{offer, in, actor.DisplayName}), guests)
	if err != nil {
		return err
	}
	return recordStaffBooking(ctx, tx, o.ID, actor, "order.move_offered", "web", offer)
}

func (s *Service) finishMovePayment(ctx context.Context, tx pgx.Tx, d Department, o Order, r platform.PaymentResult, decision *platform.PaymentProcessed) error {
	decision.Status, decision.Reason = "rejected", "move_unavailable"
	if o.PendingMove == nil || o.PendingMove.Hash != r.MoveHash || r.Currency != "RUB" || r.Amount != o.PendingMove.Difference {
		return nil
	}
	var intent moveIntent
	var actor platform.Admin
	err := tx.QueryRow(ctx, `DELETE FROM cashier_picks WHERE move_order=$1 AND expires_at>clock_timestamp() RETURNING move_data,actor_id::text`, o.ID).Scan(&intent, &actor.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if r.Outcome == "declined" {
		decision.Status, decision.Reason = "declined", "test_declined"
		return nil
	}
	actor.DisplayName = intent.ActorName
	o.PendingMove = nil
	in := intent.Request
	// A conflict must reject the capture for compensation without releasing
	// the old ticket. Infrastructure errors retry the entire inbox transaction.
	sp, err := tx.Begin(ctx)
	if err != nil {
		return err
	}
	defer sp.Rollback(ctx)
	if _, err = sp.Exec(ctx, "UPDATE allocations SET active=false WHERE order_id=$1 AND active", o.ID); err != nil {
		return err
	}
	details := map[string]any{"from": o.Selection.StartsAt, "to": in.Placement.StartsAt, "previous_end": o.Selection.EndsAt, "new_end": in.Placement.EndsAt, "reason": in.Reason, "ticket_reissued": true, "payment_id": r.PaymentID, "previous_resource_ids": o.Selection.ResourceIDs, "resource_ids": in.Placement.ResourceIDs}
	if err = s.moveStaffBooking(ctx, sp, d, o, in, details, actor); err != nil {
		var issue *platform.APIError
		if errors.As(err, &issue) && issue.Status < 500 {
			return nil
		}
		return err
	}
	if err = recordStaffBooking(ctx, sp, o.ID, actor, "order.staff_rescheduled", "web", details); err != nil {
		return err
	}
	if err = sp.Commit(ctx); err != nil {
		return err
	}
	decision.Status, decision.Reason = "accepted", ""
	return nil
}
