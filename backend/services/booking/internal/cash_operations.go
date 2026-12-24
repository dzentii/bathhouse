package booking

import (
	"context"
	"net/http"
	"strings"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

// No buyer details until the recipient explicitly takes responsibility.
func (s *Service) incomingHolds(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	limit, offset, err := platform.Page(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	rows, err := s.DB.Query(ctx, `SELECT o.order_number::text,o.id::text AS order_id,o.version,o.department_id,o.expires_at,o.amount_kopecks,s.bath_id,s.id::text AS shift_id
 FROM cash_shifts s JOIN orders o ON o.handoff_shift_id=s.id JOIN departments d ON d.id=o.department_id AND d.bath_id=s.bath_id
 WHERE s.actor_id=$1 AND s.closed_at IS NULL AND (NOT $2::boolean OR s.bath_id=ANY($3::int[]))
 AND o.status='held' AND o.booking_source='cashier' AND o.expires_at>statement_timestamp()
 ORDER BY o.expires_at,o.id LIMIT $4 OFFSET $5`, a.ID, a.RestrictedBaths(), a.BathIDs, limit, offset)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	items, err := pgx.CollectRows(rows, pgx.RowToMap)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, map[string]any{"items": items, "limit": limit, "offset": offset})
}

func (s *Service) offerHold(w http.ResponseWriter, r *http.Request)  { s.handoff(w, r, false) }
func (s *Service) acceptHold(w http.ResponseWriter, r *http.Request) { s.handoff(w, r, true) }

func (s *Service) handoff(w http.ResponseWriter, r *http.Request, accept bool) {
	var in struct {
		Version int64  `json:"version" validate:"min=1"`
		Shift   string `json:"shift_id" validate:"required,uuid"`
		Action  string `json:"action" validate:"required,oneof=offer withdraw accept"`
		Reason  string `json:"reason" validate:"max=500"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	in.Reason = strings.TrimSpace(in.Reason)
	if accept != (in.Action == "accept") || (!accept && !platform.SafeText(in.Reason, 3, 500, false)) || (accept && in.Reason != "") {
		platform.Fail(w, platform.Bad("Проверьте действие и причину передачи"))
		return
	}
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	tx, d, o, err := s.lockedOrder(ctx, chi.URLParam(r, "orderID"), "", true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer tx.Rollback(ctx)
	op, err := platform.LoadOperation(r, tx, "cashier:handoff:"+a.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	unavailable := platform.Conflict("handoff_unavailable", "Проверьте срок удержания, назначение и открытую смену в той же бане")
	var target string
	err = tx.QueryRow(ctx, `SELECT actor_id::text FROM cash_shifts WHERE id=$1 AND bath_id=$2 AND (closed_at IS NULL OR $3) FOR UPDATE`, in.Shift, d.BathID, in.Action == "withdraw").Scan(&target)
	if err == pgx.ErrNoRows || err == nil && accept && (target != a.ID || o.HandoffShift == nil || *o.HandoffShift != in.Shift) {
		platform.Fail(w, platform.Err(404, "not_found", "Назначение или смена не найдены"))
		return
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if o.Version != in.Version {
		platform.Fail(w, platform.Conflict("version_conflict", "Обновите оформление"))
		return
	}
	if o.BookingSource != "cashier" || o.Status != "held" || o.StaffActorID == nil || target == *o.StaffActorID {
		platform.Fail(w, unavailable)
		return
	}
	next := *o.StaffActorID
	var pending *string
	action := "order.cashier_offered"
	switch in.Action {
	case "offer":
		if o.HandoffShift != nil {
			platform.Fail(w, unavailable)
			return
		}
		pending = &in.Shift
	case "withdraw":
		if o.HandoffShift == nil || *o.HandoffShift != in.Shift {
			platform.Fail(w, unavailable)
			return
		}
		action = "order.cashier_withdrawn"
	case "accept":
		next = target
		action = "order.cashier_accepted"
	}
	tag, err := tx.Exec(ctx, `UPDATE orders SET staff_actor_id=$2,handoff_shift_id=$3,version=version+1 WHERE id=$1 AND expires_at>clock_timestamp()`, o.ID, next, pending)
	if err == nil && tag.RowsAffected() != 1 {
		err = unavailable
	}
	if err == nil {
		err = recordCashChange(ctx, tx, o.ID, action, map[string]any{"from_actor_id": *o.StaffActorID, "to_actor_id": target, "shift_id": in.Shift, "reason": in.Reason, "version": o.Version + 1})
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	op.Commit(w, r, 200, map[string]any{"order_id": o.ID, "version": o.Version + 1, "action": in.Action})
}

// Correct only the simulated tender of a ticket. Never rewrite a closed shift,
// an existing refund, or an online payment. Lock orders before shifts as in checkout.
func (s *Service) correctTender(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Version      int64  `json:"version" validate:"min=1"`
		Shift        string `json:"shift_id" validate:"required,uuid"`
		ShiftVersion int64  `json:"shift_version" validate:"min=1"`
		Tender       string `json:"test_tender" validate:"required,oneof=cash card"`
		Amount       int64  `json:"expected_amount_kopecks" validate:"min=1"`
		Reason       string `json:"reason" validate:"required,max=500"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	in.Reason = strings.TrimSpace(in.Reason)
	if !platform.SafeText(in.Reason, 3, 500, false) {
		platform.Fail(w, platform.Bad("Укажите причину исправления"))
		return
	}
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	tx, d, o, err := s.lockedOrder(ctx, chi.URLParam(r, "orderID"), "", true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer tx.Rollback(ctx)
	op, err := platform.LoadOperation(r, tx, "cashier:tender:"+a.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	unavailable := platform.Conflict("tender_unavailable", "Допустима только смена способа расчёта за билет без возвратов в открытой смене")
	if o.BookingSource != "cashier" || o.Status != "confirmed" || o.ShiftID == nil || *o.ShiftID != in.Shift || o.TestTender == in.Tender || o.Refunded != 0 || len(o.Returned) > 0 {
		platform.Fail(w, unavailable)
		return
	}
	if _, err = tx.Exec(ctx, "SELECT id FROM cash_shifts WHERE id=$1 FOR UPDATE", in.Shift); err != nil {
		platform.Fail(w, err)
		return
	}
	current, err := readShift(ctx, tx, in.Shift)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if current.Closed != nil || current.Bath != int32(d.BathID) {
		platform.Fail(w, unavailable)
		return
	}
	if o.Version != in.Version || current.Version != in.ShiftVersion {
		platform.Fail(w, platform.Conflict("version_conflict", "Обновите заказ и смену"))
		return
	}
	if o.Amount != in.Amount {
		platform.Fail(w, platform.Conflict("price_changed", "Проверьте сумму продажи"))
		return
	}
	if in.Tender == "card" && current.Expected < o.Amount {
		platform.Fail(w, platform.Conflict("insufficient_cash", "Остаток наличных станет отрицательным"))
		return
	}
	tag, err := tx.Exec(ctx, `UPDATE orders SET test_tender=$2,version=version+1 WHERE id=$1 AND pass_id IS NULL AND NOT EXISTS(SELECT FROM test_refunds WHERE order_id=$1) AND NOT EXISTS(SELECT FROM move_adjustments WHERE order_id=$1)`, o.ID, in.Tender)
	if err == nil && tag.RowsAffected() != 1 {
		err = unavailable
	}
	if err == nil {
		_, err = tx.Exec(ctx, "UPDATE cash_shifts SET version=version+1 WHERE id=$1", in.Shift)
	}
	if err == nil {
		err = recordCashChange(ctx, tx, o.ID, "order.tender_corrected", map[string]any{"previous_tender": o.TestTender, "test_tender": in.Tender, "amount_kopecks": o.Amount, "shift_id": in.Shift, "reason": in.Reason, "version": o.Version + 1, "shift_version": current.Version + 1})
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	updated, err := readShift(ctx, tx, in.Shift)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	op.Commit(w, r, 200, updated)
}

// Keep staff identities and reasons in the internal audit only.
func recordCashChange(ctx context.Context, tx pgx.Tx, id, action string, details map[string]any) error {
	if err := operationalEvent(ctx, tx, action, id, details); err != nil {
		return err
	}
	return platform.Emit(ctx, tx, action, id, map[string]string{"order_id": id, "channel": "cashier"})
}
